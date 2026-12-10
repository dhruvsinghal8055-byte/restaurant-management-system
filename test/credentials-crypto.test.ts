import test from "node:test";
import assert from "node:assert/strict";

import {
  decryptProviderCredentials,
  encryptProviderCredentials,
  resolveCredentialEncryptionKey,
} from "../server/payments/credentials-crypto";

function withEnv(
  vars: Record<string, string | undefined>,
  fn: () => void
) {
  const prev: Record<string, string | undefined> = {};
  for (const key of Object.keys(vars)) {
    prev[key] = process.env[key];
    if (vars[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = vars[key];
    }
  }
  try {
    fn();
  } finally {
    for (const key of Object.keys(vars)) {
      if (prev[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev[key];
      }
    }
  }
}

test("resolveCredentialEncryptionKey supports PAYMENT_CREDENTIALS_ENCRYPTION_KEY, CREDENTIALS_ENCRYPTION_KEY, and PAYMENT_CREDENTIALS_KEY fallback", () => {
  const keyPrimary = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const keySecondary = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
  const keyTertiary = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

  withEnv(
    {
      NODE_ENV: "production",
      PAYMENT_CREDENTIALS_ENCRYPTION_KEY: keyPrimary,
      CREDENTIALS_ENCRYPTION_KEY: keySecondary,
      PAYMENT_CREDENTIALS_KEY: keyTertiary,
    },
    () => {
      assert.equal(resolveCredentialEncryptionKey().toString("hex"), keyPrimary);
    }
  );

  withEnv(
    {
      NODE_ENV: "production",
      PAYMENT_CREDENTIALS_ENCRYPTION_KEY: undefined,
      CREDENTIALS_ENCRYPTION_KEY: keySecondary,
      PAYMENT_CREDENTIALS_KEY: keyTertiary,
    },
    () => {
      assert.equal(resolveCredentialEncryptionKey().toString("hex"), keySecondary);
    }
  );

  withEnv(
    {
      NODE_ENV: "production",
      PAYMENT_CREDENTIALS_ENCRYPTION_KEY: undefined,
      CREDENTIALS_ENCRYPTION_KEY: undefined,
      PAYMENT_CREDENTIALS_KEY: keyTertiary,
    },
    () => {
      assert.equal(resolveCredentialEncryptionKey().toString("hex"), keyTertiary);
      const encrypted = encryptProviderCredentials(
        { apiKey: "test-value" },
        { restaurantId: "rest-1", provider: "stripe" }
      );
      const decrypted = decryptProviderCredentials(encrypted, {
        restaurantId: "rest-1",
        provider: "stripe",
      });
      assert.equal(decrypted?.apiKey, "test-value");
    }
  );
});

test("resolveCredentialEncryptionKey throws in production when all encryption key env vars are missing", () => {
  withEnv(
    {
      NODE_ENV: "production",
      PAYMENT_CREDENTIALS_ENCRYPTION_KEY: undefined,
      CREDENTIALS_ENCRYPTION_KEY: undefined,
      PAYMENT_CREDENTIALS_KEY: undefined,
    },
    () => {
      assert.throws(
        () => resolveCredentialEncryptionKey(),
        /PAYMENT_CREDENTIALS_ENCRYPTION_KEY, CREDENTIALS_ENCRYPTION_KEY, or PAYMENT_CREDENTIALS_KEY/
      );
    }
  );
});
