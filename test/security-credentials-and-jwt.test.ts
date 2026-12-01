import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import * as schema from "../shared/schema";
import { setDatabaseForTesting } from "../server/db";
import { resetSchemaCapabilitiesCache } from "../server/db-compat";
import { clearFeatureCache } from "../server/auth/feature-gating";
import {
  encryptProviderCredentials,
  decryptProviderCredentials,
  isEncryptedCredentialsEnvelope,
  maskProviderCredentials,
} from "../server/payments/credentials-crypto";
import {
  getJwtSecret,
  getJwtRefreshSecret,
  generateAccessToken,
  verifyAccessToken,
} from "../server/auth/jwt";
import {
  generateCustomerTrackingToken,
  verifyCustomerTrackingToken,
} from "../server/auth/socket-auth";
import {
  IsolatedDrizzleDatabase,
  createIsolatedTestApp,
  dispatchExpressRequest,
} from "./helpers/isolated-drizzle-db";

test("Security Hardening: AES-256-GCM Payment Credentials & Unified JWT Secret", async (t) => {
  await t.test("1. AES-256-GCM round-trip, key formats, tamper detection & AAD tenant isolation", () => {
    const prevEnv = process.env.NODE_ENV;
    const prevKey = process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY;
    const prevAltKey = process.env.CREDENTIALS_ENCRYPTION_KEY;

    try {
      const hexKey = crypto.randomBytes(32).toString("hex");
      process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY = hexKey;
      delete process.env.CREDENTIALS_ENCRYPTION_KEY;

      const creds = {
        secretKey: "sk_test_super_secret_1234",
        publishableKey: "pk_test_pub_5678",
        webhookSecret: "whsec_secret_9999",
      };
      const envelope = encryptProviderCredentials(creds, { restaurantId: "rest-1", provider: "stripe" });
      assert.equal(isEncryptedCredentialsEnvelope(envelope), true);
      assert.equal(envelope.alg, "aes-256-gcm");
      assert.ok(!JSON.stringify(envelope).includes("sk_test_super_secret_1234"));
      assert.ok(!JSON.stringify(envelope).includes("whsec_secret_9999"));

      const decrypted = decryptProviderCredentials(envelope, { restaurantId: "rest-1", provider: "stripe" });
      assert.deepEqual(decrypted, creds);

      // Base64 32-byte key format
      process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
      const b64Env = encryptProviderCredentials(creds, { restaurantId: "rest-1", provider: "stripe" });
      assert.deepEqual(decryptProviderCredentials(b64Env, { restaurantId: "rest-1", provider: "stripe" }), creds);

      // Wrong tenant/provider AAD must fail authentication
      assert.throws(() => {
        decryptProviderCredentials(b64Env, { restaurantId: "rest-2", provider: "stripe" });
      });

      // Tampered ciphertext must fail authentication
      const tampered = { ...b64Env, ciphertext: Buffer.from("tampered").toString("base64") };
      assert.throws(() => {
        decryptProviderCredentials(tampered, { restaurantId: "rest-1", provider: "stripe" });
      });

      // Production requires explicit encryption key
      process.env.NODE_ENV = "production";
      delete process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY;
      delete process.env.CREDENTIALS_ENCRYPTION_KEY;
      assert.throws(() => {
        encryptProviderCredentials(creds, { restaurantId: "rest-1", provider: "stripe" });
      }, /PAYMENT_CREDENTIALS_ENCRYPTION_KEY/);
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevKey !== undefined) process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY = prevKey;
      else delete process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY;
      if (prevAltKey !== undefined) process.env.CREDENTIALS_ENCRYPTION_KEY = prevAltKey;
      else delete process.env.CREDENTIALS_ENCRYPTION_KEY;
    }
  });

  await t.test("2. Legacy plaintext credentials remain readable and maskProviderCredentials hides secrets", () => {
    const legacyPlaintext = {
      secretKey: "sk_test_legacy_9876",
      publishableKey: "pk_test_legacy_1234",
      webhookSecret: "whsec_legacy_4321",
    };
    const readBack = decryptProviderCredentials(legacyPlaintext, { restaurantId: "rest-legacy", provider: "stripe" });
    assert.deepEqual(readBack, legacyPlaintext);

    const masked = maskProviderCredentials(readBack);
    assert.equal(masked.configured, true);
    assert.equal(masked.publishableKey, "pk_test_legacy_1234");
    assert.equal(masked.secretKey, "••••9876");
    assert.equal(masked.webhookSecret, "••••4321");
  });

  await t.test("3. PUT /payment-credentials/:provider encrypts at rest, preserves omitted webhookSecret, and keeps online payments OFF by default", async () => {
    const isoDb = new IsolatedDrizzleDatabase();
    setDatabaseForTesting(isoDb.createExecutor());
    resetSchemaCapabilitiesCache();
    clearFeatureCache();

    const prevKey = process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY;
    process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");

    const restId = "11111111-1111-4111-8111-111111111111";
    const userId = "22222222-2222-4222-8222-222222222222";

    isoDb.seedTable(schema.restaurants, [
      {
        id: restId,
        name: "Encrypted Creds Bistro",
        slug: "encrypted-creds-bistro",
        currency: "INR",
        country: "IN",
        timezone: "Asia/Kolkata",
        taxRate: "5.0000",
        taxRateBasis: "percentage",
        isActive: true,
      },
    ]);
    isoDb.seedTable(schema.restaurantFeatureAllowlist, [
      { restaurantId: restId, featureKey: "stripe_payments", isEnabled: true },
      { restaurantId: restId, featureKey: "counter_payments", isEnabled: true },
      { restaurantId: restId, featureKey: "pos", isEnabled: true },
    ]);

    const { app, httpServer } = await createIsolatedTestApp();
    try {
      const token = generateAccessToken({
        userId,
        email: "mgr@example.test",
        isSuperAdmin: false,
        restaurantId: restId,
        roleName: "Manager",
        permissions: ["*"],
      }).token;

      // Save initial Stripe credentials with webhookSecret
      const save1 = await dispatchExpressRequest(app, {
        method: "PUT",
        path: `/api/restaurants/${restId}/payment-credentials/stripe`,
        headers: { Authorization: `Bearer ${token}` },
        body: {
          secretKey: "sk_test_initial_1111",
          publishableKey: "pk_test_initial_1111",
          webhookSecret: "whsec_preserved_7777",
        },
      });
      assert.equal(save1.status, 200);
      assert.equal(save1.body.credentials.secretKey, "••••1111");
      assert.equal(save1.body.credentials.webhookSecret, "••••7777");

      // Verify DB row is AES-256-GCM encrypted (no plaintext secrets stored)
      const storedRow1 = isoDb
        .getTableRows(schema.restaurantSettings)
        .find((s: any) => s.restaurantId === restId && s.settingKey === "stripe_credentials");
      assert.ok(storedRow1);
      assert.equal(isEncryptedCredentialsEnvelope(storedRow1.settingValue), true);
      assert.ok(!JSON.stringify(storedRow1.settingValue).includes("sk_test_initial_1111"));
      assert.ok(!JSON.stringify(storedRow1.settingValue).includes("whsec_preserved_7777"));

      // Update publishableKey & secretKey WITHOUT re-sending webhookSecret -> existing webhookSecret MUST be preserved!
      const save2 = await dispatchExpressRequest(app, {
        method: "PUT",
        path: `/api/restaurants/${restId}/payment-credentials/stripe`,
        headers: { Authorization: `Bearer ${token}` },
        body: {
          secretKey: "sk_test_rotated_2222",
          publishableKey: "pk_test_rotated_2222",
        },
      });
      assert.equal(save2.status, 200);
      assert.equal(save2.body.credentials.secretKey, "••••2222");
      assert.equal(save2.body.credentials.webhookSecret, "••••7777");

      const storedRow2 = isoDb
        .getTableRows(schema.restaurantSettings)
        .find((s: any) => s.restaurantId === restId && s.settingKey === "stripe_credentials");
      const decrypted2 = decryptProviderCredentials(storedRow2.settingValue, { restaurantId: restId, provider: "stripe" });
      assert.equal(decrypted2?.secretKey, "sk_test_rotated_2222");
      assert.equal(decrypted2?.webhookSecret, "whsec_preserved_7777");

      // GET /settings masks decrypted credentials and keeps onlinePaymentsEnabled OFF by default while cash is ON
      const settingsRes = await dispatchExpressRequest(app, {
        method: "GET",
        path: `/api/restaurants/${restId}/settings`,
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(settingsRes.status, 200);
      assert.equal(settingsRes.body.settings.stripe_credentials.secretKey, "••••2222");
      assert.equal(settingsRes.body.settings.stripe_credentials.webhookSecret, "••••7777");
      assert.equal(settingsRes.body.paymentConfig.onlinePaymentsEnabled, false);
      assert.equal(settingsRes.body.paymentConfig.cashPaymentsEnabled, true);
    } finally {
      httpServer.close();
      clearFeatureCache();
      resetSchemaCapabilitiesCache();
      setDatabaseForTesting(null);
      if (prevKey !== undefined) process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY = prevKey;
      else delete process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY;
    }
  });

  await t.test("4. Unified JWT secret across HTTP and Socket.IO; production requires JWT_SECRET", () => {
    const prevEnv = process.env.NODE_ENV;
    const prevSecret = process.env.JWT_SECRET;
    const prevRefresh = process.env.JWT_REFRESH_SECRET;

    try {
      // With explicit JWT_SECRET, both HTTP and Socket.IO use it identically
      process.env.NODE_ENV = "test";
      process.env.JWT_SECRET = "unified-test-secret-xyz";
      delete process.env.JWT_REFRESH_SECRET;

      assert.equal(getJwtSecret(), "unified-test-secret-xyz");
      assert.equal(getJwtRefreshSecret(), "unified-test-secret-xyz-refresh");

      const access = generateAccessToken({
        userId: "u1",
        email: "u1@test.com",
        isSuperAdmin: false,
        restaurantId: "r1",
      });
      assert.equal(verifyAccessToken(access.token)?.userId, "u1");

      const custToken = generateCustomerTrackingToken("ord-1", "r1", "tbl-1");
      assert.equal(verifyCustomerTrackingToken(custToken)?.orderId, "ord-1");

      // In non-production without JWT_SECRET, both use the same dev secret (never the old mismatched socket secret)
      delete process.env.JWT_SECRET;
      const devSecret = getJwtSecret();
      assert.equal(devSecret, "dev-jwt-secret-for-testing-only");
      const devCustToken = generateCustomerTrackingToken("ord-2", "r1");
      assert.equal(verifyCustomerTrackingToken(devCustToken)?.orderId, "ord-2");

      // In production without JWT_SECRET, both HTTP and Socket.IO fail fast
      process.env.NODE_ENV = "production";
      delete process.env.JWT_SECRET;
      assert.throws(() => getJwtSecret(), /JWT_SECRET environment variable is required in production/);
      assert.throws(() => getJwtRefreshSecret(), /JWT_SECRET environment variable is required in production/);
      assert.throws(
        () => generateAccessToken({ userId: "u1", email: "u1@test.com", isSuperAdmin: false }),
        /JWT_SECRET/
      );
      assert.throws(() => generateCustomerTrackingToken("ord-1", "r1"), /JWT_SECRET/);
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevSecret !== undefined) process.env.JWT_SECRET = prevSecret;
      else delete process.env.JWT_SECRET;
      if (prevRefresh !== undefined) process.env.JWT_REFRESH_SECRET = prevRefresh;
      else delete process.env.JWT_REFRESH_SECRET;
    }
  });
});
