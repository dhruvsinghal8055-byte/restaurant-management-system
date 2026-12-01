import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { eq } from "drizzle-orm";

const TEST_DB_URL = process.env.TEST_DATABASE_URL;
if (!TEST_DB_URL) {
  throw new Error("TEST_DATABASE_URL must be set to an isolated PostgreSQL test database (never restaurant_pos)");
}
const dbName = new URL(TEST_DB_URL).pathname.replace(/^\//, "");
if (dbName === "restaurant_pos") {
  throw new Error("Refusing to run integration tests against live restaurant_pos database");
}
process.env.DATABASE_URL = TEST_DB_URL;

test("PostgreSQL Integration: Cash, Counter, Refunds, Idempotency & Currency Consistency (Post-0002/0004)", async (t) => {
  const { db, pool } = await import("../server/db");
  const schema = await import("../shared/schema");
  const { resetSchemaCapabilitiesCache } = await import("../server/db-compat");
  const { clearFeatureCache } = await import("../server/auth/feature-gating");
  const { generateAccessToken } = await import("../server/auth/jwt");
  const { createIsolatedTestApp, dispatchExpressRequest } = await import("./helpers/isolated-drizzle-db");

  resetSchemaCapabilitiesCache();
  clearFeatureCache();

  const { app, httpServer } = await createIsolatedTestApp();

  // Super admin token backed by an existing user or synthetic user
  const adminUserId = crypto.randomUUID();
  await db.insert(schema.users).values({
    id: adminUserId,
    email: `pg-test-admin-${Date.now()}@example.test`,
    password: "not-used-in-jwt-test",
    firstName: "PG",
    lastName: "Tester",
    isSuperAdmin: true,
    isActive: true,
  });

  const superAdminToken = generateAccessToken({
    userId: adminUserId,
    email: "pg-test-admin@example.test",
    isSuperAdmin: true,
    permissions: ["*"],
  }).token;

  let testRestId = "";
  let managerToken = "";
  let menuItemId = "";
  let orderId1 = "";
  let orderId2 = "";
  let cashPaymentId = "";

  try {
    await t.test("1. Preserves The Flying Fork USD configuration & POS-20261120-0001 in migrated schema", async () => {
      const flyingForkId = "c83e373f-c04c-49ec-b3f7-bb96466bbe5a";
      const [ff] = await db
        .select()
        .from(schema.restaurants)
        .where(eq(schema.restaurants.id, flyingForkId));
      assert.ok(ff, "The Flying Fork must exist");
      assert.equal(ff.currency, "USD");
      assert.equal(ff.country, "US");
      assert.equal(ff.timezone, "America/Los_Angeles");
      assert.equal(ff.taxRate, "0.0875");
      assert.equal(ff.taxRateBasis, "fraction");

      const [histOrder] = await db
        .select()
        .from(schema.orders)
        .where(eq(schema.orders.orderNumber, "POS-20261120-0001"));
      assert.ok(histOrder, "Historical order POS-20261120-0001 must exist");
      assert.equal(histOrder.currency, "USD");
      assert.equal(histOrder.total, "16.00");
      assert.equal(histOrder.taxAmount, "0.01");
    });

    await t.test("2. New Indian restaurant receives INR defaults and online payments are OFF by default", async () => {
      const slug = `spice-pg-test-${Date.now()}`;
      const createRestRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: "/api/admin/restaurants",
        headers: { Authorization: `Bearer ${superAdminToken}` },
        body: {
          name: "Spice PG Test Kitchen",
          slug,
          taxRate: "5.0000",
          adminEmail: `spice-admin-${Date.now()}@example.test`,
          adminPassword: "TestPassword123!",
        },
      });
      assert.equal(createRestRes.status, 201, `Expected 201 creating restaurant, got ${createRestRes.status}: ${createRestRes.text}`);
      const rest = createRestRes.body.restaurant;
      testRestId = rest.id;
      assert.equal(rest.currency, "INR");
      assert.equal(rest.country, "IN");
      assert.equal(rest.timezone, "Asia/Kolkata");
      assert.equal(rest.taxRateBasis, "percentage");

      // Ensure POS + counter features are enabled for the test restaurant
      await db.insert(schema.restaurantFeatureAllowlist).values([
        { restaurantId: testRestId, featureKey: "pos", isEnabled: true },
        { restaurantId: testRestId, featureKey: "counter_payments", isEnabled: true },
        { restaurantId: testRestId, featureKey: "stripe_payments", isEnabled: true },
      ]).onConflictDoNothing();
      clearFeatureCache(testRestId);

      managerToken = generateAccessToken({
        userId: adminUserId,
        email: "pg-test-admin@example.test",
        isSuperAdmin: false,
        restaurantId: testRestId,
        roleName: "Manager",
        permissions: ["*"],
      }).token;

      const settingsRes = await dispatchExpressRequest(app, {
        method: "GET",
        path: `/api/restaurants/${testRestId}/settings`,
        headers: { Authorization: `Bearer ${managerToken}` },
      });
      assert.equal(settingsRes.status, 200);
      const payConfig = settingsRes.body.paymentConfig;
      assert.ok(payConfig, "paymentConfig must be included in settings response");
      assert.equal(payConfig.onlinePaymentsEnabled, false, "Online payments MUST be OFF by default");
      assert.equal(payConfig.cashPaymentsEnabled, true, "Cash payments MUST be ON by default");
      assert.equal(payConfig.stripeEnabled, false);
      assert.equal(payConfig.paypalEnabled, false);
      assert.equal(payConfig.razorpayEnabled, false);
      assert.equal(payConfig.upiEnabled, false);
    });

    await t.test("3. Cash and counter payments work when online payments are OFF or explicitly disabled", async () => {
      // Seed a menu, category, and item for the test restaurant
      const [menu] = await db
        .insert(schema.menus)
        .values({ restaurantId: testRestId, name: "Main Menu", isActive: true })
        .returning();
      const [category] = await db
        .insert(schema.categories)
        .values({ restaurantId: testRestId, menuId: menu.id, name: "Mains", isActive: true })
        .returning();
      const [item] = await db
        .insert(schema.menuItems)
        .values({
          restaurantId: testRestId,
          categoryId: category.id,
          name: "Paneer Tikka",
          price: "200.00",
          isAvailable: true,
        })
        .returning();
      menuItemId = item.id;

      // Create Order 1 in INR (200.00 + 5% = 210.00)
      const order1Res = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${testRestId}/orders`,
        headers: { Authorization: `Bearer ${managerToken}` },
        body: {
          orderType: "dine_in",
          items: [{ menuItemId, quantity: 1 }],
        },
      });
      assert.equal(order1Res.status, 201, `Create order 1 failed: ${order1Res.text}`);
      orderId1 = order1Res.body.order.id;
      assert.equal(order1Res.body.order.currency, "INR");
      assert.equal(order1Res.body.order.total, "210.00");

      // Cash payment succeeds while onlinePaymentsEnabled === false
      const cashRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${testRestId}/orders/${orderId1}/payments`,
        headers: { Authorization: `Bearer ${managerToken}` },
        body: { amount: "210.00", method: "cash", tipAmount: "10.00" },
      });
      assert.equal(cashRes.status, 201, `Cash payment failed: ${cashRes.text}`);
      cashPaymentId = cashRes.body.payment.id;
      assert.equal(cashRes.body.payment.currency, "INR");
      assert.equal(cashRes.body.payment.method, "cash");
      assert.equal(cashRes.body.order.paidAmount, "210.00");

      // Explicitly set online_payments_enabled = false and verify Stripe create-intent is blocked while counter works
      const disableOnlineRes = await dispatchExpressRequest(app, {
        method: "PATCH",
        path: `/api/restaurants/${testRestId}/settings/online_payments_enabled`,
        headers: { Authorization: `Bearer ${managerToken}` },
        body: { value: false },
      });
      assert.equal(disableOnlineRes.status, 200);

      const order2Res = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${testRestId}/orders`,
        headers: { Authorization: `Bearer ${managerToken}` },
        body: {
          orderType: "takeaway",
          items: [{ menuItemId, quantity: 1 }],
        },
      });
      assert.equal(order2Res.status, 201);
      orderId2 = order2Res.body.order.id;

      const blockedStripeRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${testRestId}/payments/stripe/create-intent`,
        headers: { Authorization: `Bearer ${managerToken}` },
        body: { orderId: orderId2 },
      });
      assert.equal(blockedStripeRes.status, 403);

      // Counter payment request + mark-paid succeeds with online_payments_enabled = false
      const counterReqRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/order/${orderId2}/payment/counter`,
        body: {},
      });
      assert.equal(counterReqRes.status, 201, `Counter request failed: ${counterReqRes.text}`);
      assert.equal(counterReqRes.body.payment.currency, "INR");
      assert.equal(counterReqRes.body.payment.method, "counter");
      assert.equal(counterReqRes.body.payment.status, "pending");

      const markPaidRes = await dispatchExpressRequest(app, {
        method: "PATCH",
        path: `/api/restaurants/${testRestId}/payments/${counterReqRes.body.payment.id}/mark-paid`,
        headers: { Authorization: `Bearer ${managerToken}` },
        body: { tipAmount: "0.00" },
      });
      assert.equal(markPaidRes.status, 200, `Mark paid failed: ${markPaidRes.text}`);
      assert.equal(markPaidRes.body.payment.status, "completed");
      assert.equal(markPaidRes.body.payment.currency, "INR");
    });

    await t.test("4. Order/payment currency immutability, refunds & refund idempotency in real PostgreSQL", async () => {
      // Switch restaurant operating currency from INR -> USD; historical INR order & payment must stay INR
      const patchRestRes = await dispatchExpressRequest(app, {
        method: "PATCH",
        path: `/api/admin/restaurants/${testRestId}`,
        headers: { Authorization: `Bearer ${superAdminToken}` },
        body: { currency: "USD" },
      });
      assert.equal(patchRestRes.status, 200);

      // Create a partial-paid INR order before restaurant change? Let's test refund on historical orderId1 (INR)!
      // Also test attempting USD currency on historical INR order payment fails
      const order3Res = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${testRestId}/orders`,
        headers: { Authorization: `Bearer ${managerToken}` },
        body: { orderType: "dine_in", items: [{ menuItemId, quantity: 1 }] },
      });
      assert.equal(order3Res.status, 201);
      assert.equal(order3Res.body.order.currency, "USD", "New order after currency change uses new restaurant currency");

      // Historical orderId1 is INR; verify mismatched currency refund is rejected
      const mismatchRefundRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${testRestId}/orders/${orderId1}/payments/${cashPaymentId}/refund`,
        headers: {
          Authorization: `Bearer ${managerToken}`,
          "Idempotency-Key": "pg-mismatch-cur",
        },
        body: { amount: "50.00", currency: "USD", reason: "Mismatch test" },
      });
      assert.equal(mismatchRefundRes.status, 400);

      // Empty Idempotency-Key rejected even with X-Idempotency-Key
      const emptyKeyRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${testRestId}/orders/${orderId1}/payments/${cashPaymentId}/refund`,
        headers: {
          Authorization: `Bearer ${managerToken}`,
          "Idempotency-Key": "   ",
          "X-Idempotency-Key": "fallback-key",
        },
        body: { amount: "50.00", reason: "Empty key test" },
      });
      assert.equal(emptyKeyRes.status, 400);

      // Conflicting headers rejected
      const conflictKeyRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${testRestId}/orders/${orderId1}/payments/${cashPaymentId}/refund`,
        headers: {
          Authorization: `Bearer ${managerToken}`,
          "Idempotency-Key": "key-1",
          "X-Idempotency-Key": "key-2",
        },
        body: { amount: "50.00", reason: "Conflict key test" },
      });
      assert.equal(conflictKeyRes.status, 400);

      // Concurrent same-key refund requests in real PostgreSQL (row lock + pg_advisory_xact_lock + unique index)
      const [conc1, conc2] = await Promise.all([
        dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${testRestId}/orders/${orderId1}/payments/${cashPaymentId}/refund`,
          headers: {
            Authorization: `Bearer ${managerToken}`,
            "Idempotency-Key": "pg-concurrent-refund-1",
          },
          body: { amount: "50.00", reason: "Partial refund 1" },
        }),
        dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${testRestId}/orders/${orderId1}/payments/${cashPaymentId}/refund`,
          headers: {
            Authorization: `Bearer ${managerToken}`,
            "Idempotency-Key": "pg-concurrent-refund-1",
          },
          body: { amount: "50.00", reason: "Partial refund 1" },
        }),
      ]);
      assert.equal(conc1.status, 200, `Conc 1 failed: ${conc1.text}`);
      assert.equal(conc2.status, 200, `Conc 2 failed: ${conc2.text}`);
      const dupFlags = [Boolean(conc1.body.duplicate), Boolean(conc2.body.duplicate)].sort();
      assert.deepEqual(dupFlags, [false, true]);

      const refundRows = await db
        .select()
        .from(schema.orderRefunds)
        .where(eq(schema.orderRefunds.paymentId, cashPaymentId));
      assert.equal(refundRows.length, 1);
      assert.equal(refundRows[0].currency, "INR", "Refund currency must match immutable INR payment currency");
      assert.equal(refundRows[0].amount, "50.00");

      const [updatedPay] = await db.select().from(schema.payments).where(eq(schema.payments.id, cashPaymentId));
      const [updatedOrd] = await db.select().from(schema.orders).where(eq(schema.orders.id, orderId1));
      assert.equal(updatedPay.refundedAmount, "50.00");
      assert.equal(updatedOrd.paidAmount, "160.00");

      // Distinct idempotency key partial refund succeeds cumulatively; overpayment fails
      const secondRefundRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${testRestId}/orders/${orderId1}/payments/${cashPaymentId}/refund`,
        headers: {
          Authorization: `Bearer ${managerToken}`,
          "Idempotency-Key": "pg-partial-refund-2",
        },
        body: { amount: "60.00", reason: "Partial refund 2" },
      });
      assert.equal(secondRefundRes.status, 200);
      assert.equal(Boolean(secondRefundRes.body.duplicate), false);

      const overRefundRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${testRestId}/orders/${orderId1}/payments/${cashPaymentId}/refund`,
        headers: {
          Authorization: `Bearer ${managerToken}`,
          "Idempotency-Key": "pg-over-refund-3",
        },
        body: { amount: "150.00", reason: "Exceeds remaining 100.00" },
      });
      assert.equal(overRefundRes.status, 400);
    });
  } finally {
    httpServer.close();
    await pool.end();
  }
});
