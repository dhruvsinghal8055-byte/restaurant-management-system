import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import * as schema from "../shared/schema";
import { setDatabaseForTesting } from "../server/db";
import { resetSchemaCapabilitiesCache } from "../server/db-compat";
import { clearFeatureCache } from "../server/auth/feature-gating";
import { generateAccessToken } from "../server/auth/jwt";
import { clearMockGateways, registerMockPayPalCapture, setMockPayPalCredentials } from "../server/payments/gateway-verification";
import {
  IsolatedDrizzleDatabase,
  createIsolatedTestApp,
  dispatchExpressRequest,
} from "./helpers/isolated-drizzle-db";

function signStripeWebhook(payload: string, secret: string): string {
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac("sha256", secret).update(`${ts}.${payload}`).digest("hex");
  return `t=${ts},v1=${sig}`;
}

test("Milestone B: Automatic Inventory Deduction & Restoration", async (t) => {
  async function withIsolatedInventoryApp(
    fn: (ctx: {
      isoDb: IsolatedDrizzleDatabase;
      app: any;
      restaurantId: string;
      token: string;
      invFlourId: string;
      invCheeseId: string;
      invSauceId: string;
      menuItemId: string;
      modExtraCheeseId: string;
    }) => Promise<void>,
    hasInventoryOrderColumns = true
  ) {
    const isoDb = new IsolatedDrizzleDatabase();
    isoDb._setMockCapabilities({ hasInventoryOrderColumns });
    setDatabaseForTesting(isoDb.createExecutor());
    resetSchemaCapabilitiesCache();
    clearFeatureCache();
    clearMockGateways();

    const restaurantId = "11111111-1111-4111-8111-111111111111";
    const userId = "22222222-2222-4222-8222-222222222222";
    const invCheeseId = "inv-001-cheese";
    const invFlourId = "inv-002-flour";
    const invSauceId = "inv-003-sauce";
    const menuItemId = "mi-pizza-1";
    const modExtraCheeseId = "mod-extra-cheese";

    isoDb.seedTable(schema.restaurants, [
      {
        id: restaurantId,
        name: "Bistro Inventory Test",
        slug: "bistro-inv-test",
        currency: "INR",
        country: "IN",
        timezone: "Asia/Kolkata",
        taxRate: "5.0000",
        taxRateBasis: "percentage",
        isActive: true,
      },
    ]);
    isoDb.seedTable(schema.restaurantFeatureAllowlist, [
      { restaurantId, featureKey: "pos", isEnabled: true },
      { restaurantId, featureKey: "counter_payments", isEnabled: true },
      { restaurantId, featureKey: "stripe_payments", isEnabled: true },
      { restaurantId, featureKey: "paypal_payments", isEnabled: true },
      { restaurantId, featureKey: "inventory_management", isEnabled: true },
    ]);
    isoDb.seedTable(schema.restaurantSettings, [
      { restaurantId, settingKey: "counter_payments_enabled", settingValue: true },
      { restaurantId, settingKey: "online_payments_enabled", settingValue: true },
      { restaurantId, settingKey: "stripe_enabled", settingValue: true },
      { restaurantId, settingKey: "paypal_enabled", settingValue: true },
      {
        restaurantId,
        settingKey: "stripe_credentials",
        settingValue: {
          secretKey: "sk_test_inv",
          publishableKey: "pk_test_inv",
          webhookSecret: "whsec_inv_secret",
          mode: "test",
        },
      },
      {
        restaurantId,
        settingKey: "paypal_credentials",
        settingValue: { clientId: "pp_id", clientSecret: "pp_sec", mode: "sandbox" },
      },
    ]);

    isoDb.seedTable(schema.inventoryItems, [
      {
        id: invSauceId,
        restaurantId,
        name: "Tomato Sauce",
        unit: "litre",
        currentStock: "5.00",
        minStockLevel: "2.00",
        costPerUnit: "120.00",
        isActive: true,
      },
      {
        id: invFlourId,
        restaurantId,
        name: "Pizza Flour",
        unit: "kg",
        currentStock: "10.00",
        minStockLevel: "9.00",
        costPerUnit: "60.00",
        isActive: true,
      },
      {
        id: invCheeseId,
        restaurantId,
        name: "Mozzarella",
        unit: "kg",
        currentStock: "1.00",
        minStockLevel: "0.50",
        costPerUnit: "400.00",
        isActive: true,
      },
    ]);

    isoDb.seedTable(schema.menuItemRecipes, [
      { id: "rec-flour", restaurantId, menuItemId, modifierId: null, inventoryItemId: invFlourId, quantity: "0.3335", unit: "kg" },
      { id: "rec-cheese", restaurantId, menuItemId, modifierId: null, inventoryItemId: invCheeseId, quantity: "0.2500", unit: "kg" },
      { id: "rec-extra-cheese", restaurantId, menuItemId, modifierId: modExtraCheeseId, inventoryItemId: invCheeseId, quantity: "0.1000", unit: "kg" },
    ]);

    const { app, httpServer } = await createIsolatedTestApp();
    try {
      const token = generateAccessToken({
        userId,
        email: "mgr@inv.test",
        isSuperAdmin: false,
        restaurantId,
        roleName: "Manager",
        permissions: ["*"],
      }).token;

      await fn({
        isoDb,
        app,
        restaurantId,
        token,
        invFlourId,
        invCheeseId,
        invSauceId,
        menuItemId,
        modExtraCheeseId,
      });
    } finally {
      httpServer.close();
      clearMockGateways();
      clearFeatureCache();
      resetSchemaCapabilitiesCache();
      setDatabaseForTesting(null);
    }
  }

  await t.test("1. Confirms order, locks inventory in deterministic order, deducts exact recipe+modifier quantities, creates alerts & restores once on cancel", async () => {
    await withIsolatedInventoryApp(async ({ isoDb, app, restaurantId, token, invFlourId, invCheeseId, menuItemId, modExtraCheeseId }) => {
      const orderId = "ord-inv-1";
      isoDb.seedTable(schema.orders, [
        {
          id: orderId,
          restaurantId,
          orderNumber: "ORD-INV-1",
          orderType: "dine_in",
          status: "pending",
          currency: "INR",
          subtotal: "300.00",
          taxAmount: "15.00",
          total: "315.00",
          paidAmount: "315.00",
        },
      ]);
      isoDb.seedTable(schema.orderItems, [
        {
          id: "oi-1",
          orderId,
          menuItemId,
          name: "Margherita",
          quantity: 3, // Flour: 0.3335 * 3 = 1.0005 -> 1.00; Cheese: (0.25 + 0.10) * 3 = 1.05 -> 1.05 (1.00 - 1.05 = -0.05 out_of_stock!)
          unitPrice: "100.00",
          totalPrice: "300.00",
          modifiers: [{ id: modExtraCheeseId, name: "Extra Cheese", price: "20.00" }],
          status: "pending",
        },
        {
          id: "oi-cancelled",
          orderId,
          menuItemId,
          name: "Cancelled Item",
          quantity: 2,
          unitPrice: "100.00",
          totalPrice: "200.00",
          modifiers: [],
          status: "cancelled",
        },
      ]);

      isoDb.lockLog = [];
      const confirmRes = await dispatchExpressRequest(app, {
        method: "PATCH",
        path: `/api/restaurants/${restaurantId}/orders/${orderId}/status`,
        headers: { Authorization: `Bearer ${token}` },
        body: { status: "confirmed" },
      });
      assert.equal(confirmRes.status, 200);
      assert.equal(confirmRes.body.order.status, "confirmed");

      // Deterministic sorted locking order: inv-001-cheese < inv-002-flour
      const invLocks = isoDb.lockLog.filter((l) => l.table === "inventory_items").flatMap((l) => l.ids);
      assert.deepEqual(invLocks, [invCheeseId, invFlourId]);

      const invRows1 = isoDb.getTableRows(schema.inventoryItems);
      assert.equal(invRows1.find((i: any) => i.id === invFlourId)!.currentStock, "9.00"); // 10.00 - 1.00 (low_stock alert <= 9.00)
      assert.equal(invRows1.find((i: any) => i.id === invCheeseId)!.currentStock, "-0.05"); // 1.00 - 1.05 (out_of_stock alert <= 0)

      const alertsAfterDeduct = isoDb.getTableRows(schema.inventoryAlerts);
      assert.equal(alertsAfterDeduct.some((a: any) => a.inventoryItemId === invFlourId && a.alertType === "low_stock" && !a.isResolved), true);
      assert.equal(alertsAfterDeduct.some((a: any) => a.inventoryItemId === invCheeseId && a.alertType === "out_of_stock" && !a.isResolved), true);

      // Repeated transitions (confirmed -> preparing -> ready) MUST NOT double-deduct
      const prepRes = await dispatchExpressRequest(app, {
        method: "PATCH",
        path: `/api/restaurants/${restaurantId}/orders/${orderId}/status`,
        headers: { Authorization: `Bearer ${token}` },
        body: { status: "preparing" },
      });
      assert.equal(prepRes.status, 200);
      assert.equal(isoDb.getTableRows(schema.inventoryTransactions).filter((tx: any) => tx.type === "sale").length, 2);

      // Edit recipe AFTER deduction; cancellation must still restore the exact previously deducted amounts!
      isoDb.seedTable(schema.menuItemRecipes, [
        { id: "rec-extra-late", restaurantId, menuItemId, modifierId: null, inventoryItemId: invFlourId, quantity: "5.0000", unit: "kg" },
      ]);

      const cancelRes = await dispatchExpressRequest(app, {
        method: "PATCH",
        path: `/api/restaurants/${restaurantId}/orders/${orderId}/status`,
        headers: { Authorization: `Bearer ${token}` },
        body: { status: "cancelled", notes: "Guest changed mind" },
      });
      assert.equal(cancelRes.status, 200);

      const invRowsRestored = isoDb.getTableRows(schema.inventoryItems);
      assert.equal(invRowsRestored.find((i: any) => i.id === invFlourId)!.currentStock, "10.00");
      assert.equal(invRowsRestored.find((i: any) => i.id === invCheeseId)!.currentStock, "1.00");
      assert.equal(isoDb.getTableRows(schema.inventoryTransactions).filter((tx: any) => tx.type === "return").length, 2);

      // Alerts auto-resolved once stock restored above minStockLevel
      const alertsAfterRestore = isoDb.getTableRows(schema.inventoryAlerts);
      assert.equal(alertsAfterRestore.every((a: any) => a.isResolved === true), true);

      // Repeated cancellation is idempotent and never double-restores
      const cancelAgain = await dispatchExpressRequest(app, {
        method: "PATCH",
        path: `/api/restaurants/${restaurantId}/orders/${orderId}/status`,
        headers: { Authorization: `Bearer ${token}` },
        body: { status: "cancelled" },
      });
      assert.equal(cancelAgain.status, 200);
      assert.equal(isoDb.getTableRows(schema.inventoryItems).find((i: any) => i.id === invFlourId)!.currentStock, "10.00");
      assert.equal(isoDb.getTableRows(schema.inventoryTransactions).filter((tx: any) => tx.type === "return").length, 2);
    });
  });

  await t.test("2. Payment autoConfirm, Stripe webhook & PayPal capture deduct inventory; concurrent confirmation deducts once; mid-tx error rolls back", async () => {
    await withIsolatedInventoryApp(async ({ isoDb, app, restaurantId, token, invFlourId, invCheeseId, menuItemId }) => {
      // A) POS payment autoConfirm
      const ordAuto = "ord-inv-autoconfirm";
      const ordStripe = "ord-inv-stripe";
      const ordPaypal = "ord-inv-paypal";
      const ordRollback = "ord-inv-rollback";

      isoDb.seedTable(schema.orders, [
        { id: ordAuto, restaurantId, orderNumber: "ORD-AUTO", orderType: "dine_in", status: "pending", currency: "INR", subtotal: "100.00", taxAmount: "5.00", total: "105.00", paidAmount: "0.00" },
        { id: ordStripe, restaurantId, orderNumber: "ORD-STR", orderType: "dine_in", status: "pending", currency: "INR", subtotal: "100.00", taxAmount: "5.00", total: "105.00", paidAmount: "0.00" },
        { id: ordPaypal, restaurantId, orderNumber: "ORD-PP", orderType: "dine_in", status: "pending", currency: "INR", subtotal: "100.00", taxAmount: "5.00", total: "105.00", paidAmount: "0.00" },
        { id: ordRollback, restaurantId, orderNumber: "ORD-RB", orderType: "dine_in", status: "pending", currency: "INR", subtotal: "100.00", taxAmount: "5.00", total: "105.00", paidAmount: "105.00" },
      ]);
      for (const oid of [ordAuto, ordStripe, ordPaypal, ordRollback]) {
        isoDb.seedTable(schema.orderItems, [
          { id: `oi-${oid}`, orderId: oid, menuItemId, name: "Margherita", quantity: 1, unitPrice: "100.00", totalPrice: "100.00", modifiers: [], status: "pending" },
        ]);
      }

      // 1) Rollback test: inject failure during inventory_transactions insert -> status & stock must NOT change
      isoDb._injectErrorOnce("inventory_transactions", "insert", new Error("Simulated inventory tx failure"));
      const rbRes = await dispatchExpressRequest(app, {
        method: "PATCH",
        path: `/api/restaurants/${restaurantId}/orders/${ordRollback}/status`,
        headers: { Authorization: `Bearer ${token}` },
        body: { status: "confirmed" },
      });
      assert.equal(rbRes.status, 500);
      assert.equal(isoDb.getTableRows(schema.orders).find((o: any) => o.id === ordRollback)!.status, "pending");
      assert.equal(isoDb.getTableRows(schema.inventoryItems).find((i: any) => i.id === invCheeseId)!.currentStock, "1.00");

      // 2) Payment autoConfirm: true -> deducts 0.25 cheese & 0.33 flour
      const payAutoRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/orders/${ordAuto}/payments`,
        headers: { Authorization: `Bearer ${token}` },
        body: { amount: "105.00", method: "cash", autoConfirm: true },
      });
      assert.equal(payAutoRes.status, 201);
      assert.equal(payAutoRes.body.order.status, "confirmed");
      assert.equal(isoDb.getTableRows(schema.inventoryItems).find((i: any) => i.id === invCheeseId)!.currentStock, "0.75");

      // 3) Stripe webhook with autoConfirm: "true" -> deducts 0.25 cheese
      const stripeBody = JSON.stringify({
        id: "evt_inv_stripe_1",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: "pi_inv_stripe_1",
            status: "succeeded",
            amount: 10500,
            currency: "inr",
            metadata: { orderId: ordStripe, restaurantId, autoConfirm: "true" },
          },
        },
      });
      const stripeRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/payments/stripe/webhook`,
        headers: { "stripe-signature": signStripeWebhook(stripeBody, "whsec_inv_secret") },
        rawBodyString: stripeBody,
      });
      assert.equal(stripeRes.status, 200);
      assert.equal(isoDb.getTableRows(schema.inventoryItems).find((i: any) => i.id === invCheeseId)!.currentStock, "0.50");

      // 4) PayPal capture with autoConfirm: true -> deducts 0.25 cheese
      setMockPayPalCredentials({ clientId: "pp_id", clientSecret: "pp_sec", mode: "sandbox" });
      registerMockPayPalCapture({
        id: "PP_INV_CAP_1",
        status: "COMPLETED",
        amount: { value: "105.00", currency_code: "INR" },
        custom_id: `${restaurantId}:${ordPaypal}`,
      });
      const ppRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/payments/paypal/capture-order`,
        headers: { Authorization: `Bearer ${token}` },
        body: { captureId: "PP_INV_CAP_1", orderId: ordPaypal, autoConfirm: true },
      });
      assert.equal(ppRes.status, 200);
      assert.equal(isoDb.getTableRows(schema.inventoryItems).find((i: any) => i.id === invCheeseId)!.currentStock, "0.25");

      // 5) Concurrent confirmation of ordRollback -> deducts ONCE only (final cheese = 0.00)
      const [c1, c2] = await Promise.all([
        dispatchExpressRequest(app, {
          method: "PATCH",
          path: `/api/restaurants/${restaurantId}/orders/${ordRollback}/status`,
          headers: { Authorization: `Bearer ${token}` },
          body: { status: "confirmed" },
        }),
        dispatchExpressRequest(app, {
          method: "PATCH",
          path: `/api/restaurants/${restaurantId}/orders/${ordRollback}/status`,
          headers: { Authorization: `Bearer ${token}` },
          body: { status: "confirmed" },
        }),
      ]);
      assert.equal(c1.status, 200);
      assert.equal(c2.status, 200);
      assert.equal(isoDb.getTableRows(schema.inventoryItems).find((i: any) => i.id === invCheeseId)!.currentStock, "0.00");
      assert.equal(isoDb.getTableRows(schema.inventoryItems).find((i: any) => i.id === invFlourId)!.currentStock, "8.68"); // 10.00 - 4 * 0.33 = 8.68
    });
  });

  await t.test("3. Pre-0005 compatibility mode (no order_id/idempotency_key columns) deducts & restores safely without 42703", async () => {
    await withIsolatedInventoryApp(async ({ isoDb, app, restaurantId, token, invCheeseId, menuItemId }) => {
      isoDb._setMockCapabilities({ hasInventoryOrderColumns: false });
      resetSchemaCapabilitiesCache();

      const orderId = "ord-pre0005-inv";
      isoDb.seedTable(schema.orders, [
        { id: orderId, restaurantId, orderNumber: "ORD-PRE-INV", orderType: "dine_in", status: "pending", currency: "INR", subtotal: "100.00", taxAmount: "5.00", total: "105.00", paidAmount: "105.00" },
      ]);
      isoDb.seedTable(schema.orderItems, [
        { id: "oi-pre", orderId, menuItemId, name: "Margherita", quantity: 2, unitPrice: "100.00", totalPrice: "200.00", modifiers: [], status: "pending" },
      ]);

      const conf = await dispatchExpressRequest(app, {
        method: "PATCH",
        path: `/api/restaurants/${restaurantId}/orders/${orderId}/status`,
        headers: { Authorization: `Bearer ${token}` },
        body: { status: "confirmed" },
      });
      assert.equal(conf.status, 200);
      assert.equal(isoDb.getTableRows(schema.inventoryItems).find((i: any) => i.id === invCheeseId)!.currentStock, "0.50");

      const canc = await dispatchExpressRequest(app, {
        method: "PATCH",
        path: `/api/restaurants/${restaurantId}/orders/${orderId}/status`,
        headers: { Authorization: `Bearer ${token}` },
        body: { status: "cancelled" },
      });
      assert.equal(canc.status, 200);
      assert.equal(isoDb.getTableRows(schema.inventoryItems).find((i: any) => i.id === invCheeseId)!.currentStock, "1.00");
    });
  });

  if (process.env.TEST_DATABASE_URL) {
    await t.test("4. Real PostgreSQL (pre-0005 schema): transactional deduction, concurrency, rollback & restoration", async () => {
      const testDbUrl = process.env.TEST_DATABASE_URL!;
      if (new URL(testDbUrl).pathname.replace(/^\//, "") === "restaurant_pos") {
        throw new Error("Refusing to run test against live restaurant_pos");
      }
      process.env.DATABASE_URL = testDbUrl;
      setDatabaseForTesting(null);
      resetSchemaCapabilitiesCache();
      clearFeatureCache();

      const { db, pool } = await import("../server/db");
      const { app, httpServer } = await createIsolatedTestApp();

      const adminUserId = crypto.randomUUID();
      await db.insert(schema.users).values({
        id: adminUserId,
        email: `pg-inv-admin-${Date.now()}@example.test`,
        password: "not-used-in-jwt-test",
        firstName: "PG",
        lastName: "Inv",
        isSuperAdmin: true,
        isActive: true,
      });

      const superToken = generateAccessToken({
        userId: adminUserId,
        email: "pg-inv-admin@example.test",
        isSuperAdmin: true,
        permissions: ["*"],
      }).token;

      try {
        const restRes = await dispatchExpressRequest(app, {
          method: "POST",
          path: "/api/admin/restaurants",
          headers: { Authorization: `Bearer ${superToken}` },
          body: {
            name: "PG Inv Kitchen",
            slug: `pg-inv-${Date.now()}`,
            taxRate: "5.0000",
            adminEmail: `pg-inv-mgr-${Date.now()}@example.test`,
            adminPassword: "TestPassword123!",
          },
        });
        assert.equal(restRes.status, 201);
        const restId = restRes.body.restaurant.id;
        await db.insert(schema.restaurantFeatureAllowlist).values([
          { restaurantId: restId, featureKey: "pos", isEnabled: true },
          { restaurantId: restId, featureKey: "inventory_management", isEnabled: true },
        ]).onConflictDoNothing();
        clearFeatureCache(restId);

        const mgrToken = generateAccessToken({
          userId: adminUserId,
          email: "pg-inv-admin@example.test",
          isSuperAdmin: false,
          restaurantId: restId,
          roleName: "Manager",
          permissions: ["*"],
        }).token;

        const invCreateRes = await dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${restId}/inventory`,
          headers: { Authorization: `Bearer ${mgrToken}` },
          body: {
            name: "Basmati Rice",
            unit: "kg",
            currentStock: "5.00",
            minStockLevel: "4.50",
            costPerUnit: "80.00",
          },
        });
        assert.equal(invCreateRes.status, 201, JSON.stringify(invCreateRes.body));
        const invItem = invCreateRes.body;

        const getPgStock = async (id: string) => {
          const r = await dispatchExpressRequest(app, {
            method: "GET",
            path: `/api/restaurants/${restId}/inventory`,
            headers: { Authorization: `Bearer ${mgrToken}` },
          });
          assert.equal(r.status, 200);
          return r.body.find((i: any) => i.id === id)?.currentStock;
        };

        const [menu] = await db.insert(schema.menus).values({ restaurantId: restId, name: "Main", isActive: true }).returning();
        const [cat] = await db.insert(schema.categories).values({ restaurantId: restId, menuId: menu.id, name: "Rice", isActive: true }).returning();
        const [menuItem] = await db.insert(schema.menuItems).values({
          restaurantId: restId,
          categoryId: cat.id,
          name: "Biryani",
          price: "200.00",
          isAvailable: true,
        }).returning();

        await db.insert(schema.menuItemRecipes).values({
          restaurantId: restId,
          menuItemId: menuItem.id,
          inventoryItemId: invItem.id,
          quantity: "0.4000",
          unit: "kg",
        });

        const ordRes = await dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${restId}/orders`,
          headers: { Authorization: `Bearer ${mgrToken}` },
          body: { orderType: "dine_in", items: [{ menuItemId: menuItem.id, quantity: 2 }] },
        });
        assert.equal(ordRes.status, 201);
        const ordId = ordRes.body.order.id;

        const payRes = await dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${restId}/orders/${ordId}/payments`,
          headers: { Authorization: `Bearer ${mgrToken}` },
          body: { amount: ordRes.body.order.total, method: "cash", autoConfirm: true },
        });
        assert.equal(payRes.status, 201);
        assert.equal(payRes.body.order.status, "confirmed");

        assert.equal(await getPgStock(invItem.id), "4.20"); // 5.00 - 0.80

        const alerts1 = await db.select().from(schema.inventoryAlerts).where(eq(schema.inventoryAlerts.inventoryItemId, invItem.id));
        assert.equal(alerts1.some((a) => a.alertType === "low_stock" && !a.isResolved), true);

        // Cancel restores exactly once
        const cancelRes = await dispatchExpressRequest(app, {
          method: "PATCH",
          path: `/api/restaurants/${restId}/orders/${ordId}/status`,
          headers: { Authorization: `Bearer ${mgrToken}` },
          body: { status: "cancelled" },
        });
        assert.equal(cancelRes.status, 200);

        assert.equal(await getPgStock(invItem.id), "5.00");

        // Also verify pre-0005 manual inventory endpoints + confirmed-order item changes against real PostgreSQL
        const manualCreateRes = await dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${restId}/inventory`,
          headers: { Authorization: `Bearer ${mgrToken}` },
          body: { name: "PG Manual Beans", unit: "kg", currentStock: "4.00", minStockLevel: "1.00", costPerUnit: "12.00" },
        });
        assert.equal(manualCreateRes.status, 201);
        const pgManualId = manualCreateRes.body.id;

        const manualTx1 = await dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${restId}/inventory/${pgManualId}/transactions`,
          headers: { Authorization: `Bearer ${mgrToken}` },
          body: { type: "restock", quantity: "2.50", notes: "PG restock" },
        });
        assert.equal(manualTx1.status, 201);
        assert.equal(manualTx1.body.newStock, "6.50");

        const manualTx2 = await dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${restId}/inventory-transactions`,
          headers: { Authorization: `Bearer ${mgrToken}` },
          body: { inventoryItemId: pgManualId, type: "waste", quantity: "-6.00", notes: "PG waste" },
        });
        assert.equal(manualTx2.status, 201);
        assert.equal(manualTx2.body.newStock, "0.50");

        const listItemTxRes = await dispatchExpressRequest(app, {
          method: "GET",
          path: `/api/restaurants/${restId}/inventory/${pgManualId}/transactions`,
          headers: { Authorization: `Bearer ${mgrToken}` },
        });
        assert.equal(listItemTxRes.status, 200);
        assert.equal(listItemTxRes.body.length, 3);

        const listAllTxRes = await dispatchExpressRequest(app, {
          method: "GET",
          path: `/api/restaurants/${restId}/inventory-transactions`,
          headers: { Authorization: `Bearer ${mgrToken}` },
        });
        assert.equal(listAllTxRes.status, 200);
        assert.ok(listAllTxRes.body.length >= 3);

        // Confirmed-order item add -> cancel item -> delete item on real PostgreSQL
        const ord2Res = await dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${restId}/orders`,
          headers: { Authorization: `Bearer ${mgrToken}` },
          body: {
            orderType: "dine_in",
            items: [{ menuItemId: menuItem.id, quantity: 1 }],
          },
        });
        assert.equal(ord2Res.status, 201);
        const ord2Id = ord2Res.body.order.id;

        assert.equal((await dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${restId}/orders/${ord2Id}/payments`,
          headers: { Authorization: `Bearer ${mgrToken}` },
          body: { amount: ord2Res.body.order.total, method: "cash", autoConfirm: true },
        })).status, 201);
        assert.equal(await getPgStock(invItem.id), "4.60");

        const addRes = await dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${restId}/orders/${ord2Id}/items`,
          headers: { Authorization: `Bearer ${mgrToken}` },
          body: { items: [{ menuItemId: menuItem.id, quantity: 2 }] },
        });
        assert.equal(addRes.status, 201, JSON.stringify(addRes.body));
        const addedItemId = addRes.body.items[0].id;
        assert.equal(await getPgStock(invItem.id), "3.80");

        const cancelItemRes = await dispatchExpressRequest(app, {
          method: "PATCH",
          path: `/api/restaurants/${restId}/orders/${ord2Id}/items/${addedItemId}`,
          headers: { Authorization: `Bearer ${mgrToken}` },
          body: { status: "cancelled" },
        });
        assert.equal(cancelItemRes.status, 200);
        assert.equal(await getPgStock(invItem.id), "4.60");
      } finally {
        httpServer.close();
        await pool.end();
      }
    });
  }

  await t.test("5. Pre-0005 compatibility for all 5 manual inventory endpoints (no 42703)", async () => {
    await withIsolatedInventoryApp(async ({ isoDb, app, restaurantId, token }) => {
    // 1. POST /inventory
    const createRes = await dispatchExpressRequest(app, {
      method: "POST",
      path: `/api/restaurants/${restaurantId}/inventory`,
      headers: { Authorization: `Bearer ${token}` },
      body: { name: "Pre0005 Sugar", unit: "kg", currentStock: "5.00", minStockLevel: "2.00", costPerUnit: "3.00" },
    });
    assert.equal(createRes.status, 201);
    const invId = createRes.body.id;

    // 2. POST /inventory/:itemId/transactions
    const txItemRes = await dispatchExpressRequest(app, {
      method: "POST",
      path: `/api/restaurants/${restaurantId}/inventory/${invId}/transactions`,
      headers: { Authorization: `Bearer ${token}` },
      body: { type: "restock", quantity: "1.25", notes: "Morning delivery" },
    });
    assert.equal(txItemRes.status, 201);
    assert.equal(txItemRes.body.newStock, "6.25");

    // 3. POST /inventory-transactions (triggers low_stock alert)
    const txGlobalRes = await dispatchExpressRequest(app, {
      method: "POST",
      path: `/api/restaurants/${restaurantId}/inventory-transactions`,
      headers: { Authorization: `Bearer ${token}` },
      body: { inventoryItemId: invId, type: "usage", quantity: "-5.00", notes: "Batch prep" },
    });
    assert.equal(txGlobalRes.status, 201);
    assert.equal(txGlobalRes.body.newStock, "1.25");

    // 4. GET /inventory/:itemId/transactions
    const getItemTxRes = await dispatchExpressRequest(app, {
      method: "GET",
      path: `/api/restaurants/${restaurantId}/inventory/${invId}/transactions`,
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(getItemTxRes.status, 200);
    assert.equal(getItemTxRes.body.length, 3);

    // 5. GET /inventory-transactions
    const getAllTxRes = await dispatchExpressRequest(app, {
      method: "GET",
      path: `/api/restaurants/${restaurantId}/inventory-transactions`,
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(getAllTxRes.status, 200);
    assert.equal(getAllTxRes.body.length, 3);

    const alerts = isoDb.getTableRows(schema.inventoryAlerts).filter((a: any) => a.inventoryItemId === invId);
    assert.equal(alerts.some((a: any) => a.alertType === "low_stock" && !a.isResolved), true);
  }, false);
});

  await t.test("6. Confirmed-order item add, qty delta, recipe edit preservation, delete, concurrency, and rollback", async () => {
  await withIsolatedInventoryApp(async ({
    isoDb,
    app,
    restaurantId,
    token,
    invFlourId,
    invCheeseId,
    menuItemId,
    modExtraCheeseId,
  }) => {
    const getStock = (invId: string) =>
      isoDb.getTableRows(schema.inventoryItems).find((i: any) => i.id === invId)?.currentStock;

    isoDb.seedTable(schema.menuItems, [
      { id: menuItemId, restaurantId, name: "Margherita", price: "100.00", isAvailable: true },
    ]);

    // Seed & confirm order with qty=1 (deducts 0.3335->0.33 Flour, 0.25 Cheese)
    const orderId = "ord-item-sync-1";
    const item1Id = "oi-sync-1";
    isoDb.seedTable(schema.orders, [
      {
        id: orderId,
        restaurantId,
        orderNumber: "ORD-SYNC-1",
        orderType: "dine_in",
        status: "pending",
        currency: "INR",
        subtotal: "100.00",
        taxAmount: "5.00",
        total: "105.00",
        paidAmount: "105.00",
      },
    ]);
    isoDb.seedTable(schema.orderItems, [
      {
        id: item1Id,
        orderId,
        menuItemId,
        name: "Margherita",
        quantity: 1,
        unitPrice: "100.00",
        modifiersPrice: "0.00",
        totalPrice: "100.00",
        modifiers: [],
        status: "pending",
      },
    ]);

    assert.equal((await dispatchExpressRequest(app, {
      method: "PATCH",
      path: `/api/restaurants/${restaurantId}/orders/${orderId}/status`,
      headers: { Authorization: `Bearer ${token}` },
      body: { status: "confirmed" },
    })).status, 200);
    assert.equal(getStock(invFlourId), "9.67");
    assert.equal(getStock(invCheeseId), "0.75");

    // Add item2 qty=3 + Extra Cheese modifier (deducts 3*0.3335=1.0005->1.00 Flour, 3*(0.25+0.10)=1.05 Cheese)
    const addRes = await dispatchExpressRequest(app, {
      method: "POST",
      path: `/api/restaurants/${restaurantId}/orders/${orderId}/items`,
      headers: { Authorization: `Bearer ${token}` },
      body: {
        items: [{
          menuItemId,
          quantity: 3,
          modifiers: [{ id: modExtraCheeseId, name: "Extra Cheese", price: "20.00" }],
        }],
      },
    });
    assert.equal(addRes.status, 201, JSON.stringify(addRes.body));
    const item2Id = addRes.body.items[0].id;
    assert.equal(getStock(invFlourId), "8.67");
    assert.equal(getStock(invCheeseId), "-0.30");

    // Edit recipe AFTER deduction (Flour 0.3335 -> 2.0000, Cheese 0.2500 -> 1.0000)
    const testDb = isoDb.createExecutor();
    await testDb.update(schema.menuItemRecipes).set({ quantity: "2.0000" }).where(eq(schema.menuItemRecipes.id, "rec-flour"));
    await testDb.update(schema.menuItemRecipes).set({ quantity: "1.0000" }).where(eq(schema.menuItemRecipes.id, "rec-cheese"));

    // Reduce item2 qty 3 -> 1: MUST restore exact 2/3 of original deduction (0.67 Flour, 0.70 Cheese), NOT new recipe!
    const reduceRes = await dispatchExpressRequest(app, {
      method: "PATCH",
      path: `/api/restaurants/${restaurantId}/orders/${orderId}/items/${item2Id}`,
      headers: { Authorization: `Bearer ${token}` },
      body: { quantity: 1 },
    });
    assert.equal(reduceRes.status, 200);
    assert.equal(getStock(invFlourId), "9.34");
    assert.equal(getStock(invCheeseId), "0.40");

    // Cancel item1: MUST restore original 0.33 Flour, 0.25 Cheese (not edited recipe!)
    const cancelItem1Res = await dispatchExpressRequest(app, {
      method: "PATCH",
      path: `/api/restaurants/${restaurantId}/orders/${orderId}/items/${item1Id}`,
      headers: { Authorization: `Bearer ${token}` },
      body: { status: "cancelled" },
    });
    assert.equal(cancelItem1Res.status, 200);
    assert.equal(getStock(invFlourId), "9.67");
    assert.equal(getStock(invCheeseId), "0.65");

    // Increase item2 qty 1 -> 2: deducts 1 unit at CURRENT recipe (2.00 Flour + 1.10 Cheese)
    const incRes = await dispatchExpressRequest(app, {
      method: "PATCH",
      path: `/api/restaurants/${restaurantId}/orders/${orderId}/items/${item2Id}`,
      headers: { Authorization: `Bearer ${token}` },
      body: { quantity: 2 },
    });
    assert.equal(incRes.status, 200);
    assert.equal(getStock(invFlourId), "7.67");
    assert.equal(getStock(invCheeseId), "-0.45");

    // Delete item2: restores remaining net deducted (2.33 Flour + 1.45 Cheese -> back to 10.00 / 1.00)
    const delRes = await dispatchExpressRequest(app, {
      method: "DELETE",
      path: `/api/restaurants/${restaurantId}/orders/${orderId}/items/${item2Id}`,
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(delRes.status, 200);
    assert.equal(getStock(invFlourId), "10.00");
    assert.equal(getStock(invCheeseId), "1.00");

    // Cancel whole order now -> zero double restoration
    assert.equal((await dispatchExpressRequest(app, {
      method: "PATCH",
      path: `/api/restaurants/${restaurantId}/orders/${orderId}/status`,
      headers: { Authorization: `Bearer ${token}` },
      body: { status: "cancelled" },
    })).status, 200);
    assert.equal(getStock(invFlourId), "10.00");
    assert.equal(getStock(invCheeseId), "1.00");

    // Rollback test: injecting error during add-items on a confirmed order rolls back orderItems + stock
    const ordBId = "ord-item-sync-b";
    isoDb.seedTable(schema.orders, [
      {
        id: ordBId,
        restaurantId,
        orderNumber: "ORD-SYNC-B",
        orderType: "dine_in",
        status: "pending",
        currency: "INR",
        subtotal: "100.00",
        taxAmount: "5.00",
        total: "105.00",
        paidAmount: "105.00",
      },
    ]);
    isoDb.seedTable(schema.orderItems, [
      {
        id: "oi-sync-b1",
        orderId: ordBId,
        menuItemId,
        name: "Margherita",
        quantity: 1,
        unitPrice: "100.00",
        modifiersPrice: "0.00",
        totalPrice: "100.00",
        modifiers: [],
        status: "pending",
      },
    ]);
    await dispatchExpressRequest(app, {
      method: "PATCH",
      path: `/api/restaurants/${restaurantId}/orders/${ordBId}/status`,
      headers: { Authorization: `Bearer ${token}` },
      body: { status: "confirmed" },
    });
    const flourBeforeFail = getStock(invFlourId);

    isoDb._injectErrorOnce("inventory_transactions", "insert", new Error("Simulated inventory failure"));
    const failAddRes = await dispatchExpressRequest(app, {
      method: "POST",
      path: `/api/restaurants/${restaurantId}/orders/${ordBId}/items`,
      headers: { Authorization: `Bearer ${token}` },
      body: { items: [{ menuItemId, quantity: 1 }] },
    });
    assert.equal(failAddRes.status, 500);
    assert.equal(getStock(invFlourId), flourBeforeFail);
    const itemsAfterFail = isoDb.getTableRows(schema.orderItems).filter((i: any) => i.orderId === ordBId);
    assert.equal(itemsAfterFail.length, 1);

    // Concurrent item additions on confirmed order serialize cleanly (2 additions * 2.00 Flour = 4.00 Flour)
    const [conc1, conc2] = await Promise.all([
      dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/orders/${ordBId}/items`,
        headers: { Authorization: `Bearer ${token}` },
        body: { items: [{ menuItemId, quantity: 1 }] },
      }),
      dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/orders/${ordBId}/items`,
        headers: { Authorization: `Bearer ${token}` },
        body: { items: [{ menuItemId, quantity: 1 }] },
      }),
    ]);
    assert.equal(conc1.status, 201);
    assert.equal(conc2.status, 201);
    assert.equal(getStock(invFlourId), "4.00");
  });
});
});
