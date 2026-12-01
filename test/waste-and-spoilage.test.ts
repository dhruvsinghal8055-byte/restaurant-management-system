import test from "node:test";
import assert from "node:assert/strict";
import * as schema from "../shared/schema";
import { setDatabaseForTesting } from "../server/db";
import { resetSchemaCapabilitiesCache } from "../server/db-compat";
import { clearFeatureCache } from "../server/auth/feature-gating";
import { generateAccessToken } from "../server/auth/jwt";
import {
  IsolatedDrizzleDatabase,
  createIsolatedTestApp,
  dispatchExpressRequest,
} from "./helpers/isolated-drizzle-db";

test("Milestone B: Waste & Spoilage Management", async (t) => {
  async function withIsolatedWasteApp(
    fn: (ctx: {
      isoDb: IsolatedDrizzleDatabase;
      app: any;
      restaurantId: string;
      otherRestaurantId: string;
      mgrToken: string;
      serverToken: string;
      invFlourId: string;
      invMilkId: string;
    }) => Promise<void>,
    opts?: { inventoryEnabled?: boolean; hasWasteTables?: boolean }
  ) {
    const isoDb = new IsolatedDrizzleDatabase();
    if (opts?.hasWasteTables !== undefined) {
      isoDb._setMockCapabilities({ hasWasteTables: opts.hasWasteTables });
    }
    setDatabaseForTesting(isoDb.createExecutor());
    resetSchemaCapabilitiesCache();
    clearFeatureCache();

    const restaurantId = "11111111-1111-4111-8111-111111111111";
    const otherRestaurantId = "99999999-9999-4999-8999-999999999999";
    const mgrId = "22222222-2222-4222-8222-222222222222";
    const srvId = "33333333-3333-4333-8333-333333333333";
    const invFlourId = "inv-waste-flour";
    const invMilkId = "inv-waste-milk";

    isoDb.seedTable(schema.restaurants, [
      {
        id: restaurantId,
        name: "Waste Kitchen",
        slug: "waste-kitchen",
        currency: "USD",
        country: "US",
        timezone: "America/New_York",
        taxRate: "0.0875",
        taxRateBasis: "fraction",
        isActive: true,
      },
      {
        id: otherRestaurantId,
        name: "Other Kitchen",
        slug: "other-kitchen",
        currency: "USD",
        country: "US",
        timezone: "America/New_York",
        taxRate: "0.0875",
        taxRateBasis: "fraction",
        isActive: true,
      },
    ]);

    isoDb.seedTable(schema.users, [
      {
        id: mgrId,
        email: "mgr@waste.test",
        password: "hash",
        firstName: "Maya",
        lastName: "Manager",
        isActive: true,
      },
    ]);

    isoDb.seedTable(schema.restaurantFeatureAllowlist, [
      { restaurantId, featureKey: "pos", isEnabled: true },
      { restaurantId, featureKey: "inventory_management", isEnabled: opts?.inventoryEnabled ?? true },
      { restaurantId: otherRestaurantId, featureKey: "inventory_management", isEnabled: true },
    ]);

    isoDb.seedTable(schema.inventoryItems, [
      {
        id: invFlourId,
        restaurantId,
        name: "Bread Flour",
        unit: "kg",
        currentStock: "5.00",
        minStockLevel: "3.00",
        costPerUnit: "3.33",
        isActive: true,
      },
      {
        id: invMilkId,
        restaurantId,
        name: "Whole Milk",
        unit: "litre",
        currentStock: "4.00",
        minStockLevel: "2.00",
        costPerUnit: "2.50",
        isActive: true,
      },
    ]);

    const { app, httpServer } = await createIsolatedTestApp();
    try {
      const mgrToken = generateAccessToken({
        userId: mgrId,
        email: "mgr@waste.test",
        isSuperAdmin: false,
        restaurantId,
        roleName: "manager",
        permissions: ["menu:*", "orders:*"],
      }).token;

      const serverToken = generateAccessToken({
        userId: srvId,
        email: "srv@waste.test",
        isSuperAdmin: false,
        restaurantId,
        roleName: "server",
        permissions: ["orders:read", "orders:create"],
      }).token;

      await fn({
        isoDb,
        app,
        restaurantId,
        otherRestaurantId,
        mgrToken,
        serverToken,
        invFlourId,
        invMilkId,
      });
    } finally {
      httpServer.close();
      clearFeatureCache();
      resetSchemaCapabilitiesCache();
      setDatabaseForTesting(null);
    }
  }

  await t.test("1. Record waste, exact cost impact, linked transaction, alerts, idempotency, negative-stock guard & concurrency", async () => {
    await withIsolatedWasteApp(async ({ isoDb, app, restaurantId, mgrToken, invFlourId, invMilkId }) => {
      // Invalid reason rejected
      const badReason = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/inventory-waste`,
        headers: { Authorization: `Bearer ${mgrToken}` },
        body: { inventoryItemId: invFlourId, quantity: "1.00", reason: "dropped_on_moon" },
      });
      assert.equal(badReason.status, 400);

      // Unit mismatch rejected
      const badUnit = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/inventory-waste`,
        headers: { Authorization: `Bearer ${mgrToken}` },
        body: { inventoryItemId: invFlourId, quantity: "1.00", unit: "litre", reason: "damaged" },
      });
      assert.equal(badUnit.status, 400);

      // Negative stock prevented (available 5.00, request 6.00)
      const overWaste = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/inventory-waste`,
        headers: { Authorization: `Bearer ${mgrToken}` },
        body: { inventoryItemId: invFlourId, quantity: "6.00", reason: "spoilage" },
      });
      assert.equal(overWaste.status, 400);
      assert.equal(isoDb.getTableRows(schema.inventoryItems).find((i: any) => i.id === invFlourId)?.currentStock, "5.00");

      // Valid waste: 2.50 kg Flour @ $3.33 = 8.325 -> $8.33; stock 5.00 -> 2.50 (<= min 3.00 -> low_stock alert!)
      const w1 = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/inventory-waste`,
        headers: { Authorization: `Bearer ${mgrToken}`, "Idempotency-Key": "waste-key-1" },
        body: {
          inventoryItemId: invFlourId,
          quantity: "2.50",
          unit: "kg",
          reason: "spoilage",
          notes: "Humidity leak",
          wastedAt: "2026-12-01T10:00:00.000Z",
        },
      });
      assert.equal(w1.status, 201, JSON.stringify(w1.body));
      assert.equal(w1.body.newStock, "2.50");
      assert.equal(w1.body.wasteLog.totalCostImpact, "8.33");
      assert.equal(w1.body.wasteLog.unitCost, "3.33");
      assert.equal(w1.body.transaction.type, "waste");
      assert.equal(w1.body.transaction.quantity, "-2.50");
      assert.equal(w1.body.transaction.costPerUnit, "3.33");

      // Purchase cost on inventory item preserved
      assert.equal(isoDb.getTableRows(schema.inventoryItems).find((i: any) => i.id === invFlourId)?.costPerUnit, "3.33");

      // Low-stock alert created
      const alerts = isoDb.getTableRows(schema.inventoryAlerts).filter((a: any) => a.inventoryItemId === invFlourId);
      assert.equal(alerts.some((a: any) => a.alertType === "low_stock" && !a.isResolved), true);

      // Duplicate Idempotency-Key returns 200 duplicate without second deduction
      const w1Dup = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/inventory-waste`,
        headers: { Authorization: `Bearer ${mgrToken}`, "Idempotency-Key": "waste-key-1" },
        body: { inventoryItemId: invFlourId, quantity: "2.50", reason: "spoilage" },
      });
      assert.equal(w1Dup.status, 200);
      assert.equal(w1Dup.body.duplicate, true);
      assert.equal(isoDb.getTableRows(schema.inventoryItems).find((i: any) => i.id === invFlourId)?.currentStock, "2.50");

      // Concurrent waste on Milk (4.00 available): two concurrent 3.00 requests -> one succeeds (1.00 left), one fails 400
      const [c1, c2] = await Promise.all([
        dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${restaurantId}/inventory-waste`,
          headers: { Authorization: `Bearer ${mgrToken}` },
          body: { inventoryItemId: invMilkId, quantity: "3.00", reason: "expired", wastedAt: "2026-12-01T11:00:00.000Z" },
        }),
        dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${restaurantId}/inventory-waste`,
          headers: { Authorization: `Bearer ${mgrToken}` },
          body: { inventoryItemId: invMilkId, quantity: "3.00", reason: "expired", wastedAt: "2026-12-01T11:00:00.000Z" },
        }),
      ]);
      assert.deepEqual([c1.status, c2.status].sort(), [201, 400]);
      assert.equal(isoDb.getTableRows(schema.inventoryItems).find((i: any) => i.id === invMilkId)?.currentStock, "1.00");

      // Summary & filters (all, by reason, by item, by date)
      const allSummary = await dispatchExpressRequest(app, {
        method: "GET",
        path: `/api/restaurants/${restaurantId}/inventory-waste/summary`,
        headers: { Authorization: `Bearer ${mgrToken}` },
      });
      assert.equal(allSummary.status, 200);
      assert.equal(allSummary.body.totalEvents, 2);
      assert.equal(allSummary.body.totalQuantity, "5.50");
      assert.equal(allSummary.body.totalCostImpact, "15.83"); // 8.33 + 7.50

      const expiredOnly = await dispatchExpressRequest(app, {
        method: "GET",
        path: `/api/restaurants/${restaurantId}/inventory-waste?reason=expired&inventoryItemId=${invMilkId}`,
        headers: { Authorization: `Bearer ${mgrToken}` },
      });
      assert.equal(expiredOnly.status, 200);
      assert.equal(expiredOnly.body.length, 1);
      assert.equal(expiredOnly.body[0].recordedByName, "Maya Manager");
    });
  });

  await t.test("2. Rollback, RBAC, isolation, inventory-disabled safety & pre-0007 compatibility", async () => {
    // Mid-transaction rollback
    await withIsolatedWasteApp(async ({ isoDb, app, restaurantId, otherRestaurantId, mgrToken, serverToken, invFlourId }) => {
      // RBAC: server cannot record waste (403) or view waste (403)
      assert.equal((await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/inventory-waste`,
        headers: { Authorization: `Bearer ${serverToken}` },
        body: { inventoryItemId: invFlourId, quantity: "1.00", reason: "damaged" },
      })).status, 403);

      // Cross-restaurant isolation (403)
      assert.equal((await dispatchExpressRequest(app, {
        method: "GET",
        path: `/api/restaurants/${otherRestaurantId}/inventory-waste`,
        headers: { Authorization: `Bearer ${mgrToken}` },
      })).status, 403);

      // Mid-tx rollback
      isoDb._injectErrorOnce("inventory_transactions", "insert", new Error("Simulated waste tx failure"));
      const failRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/inventory-waste`,
        headers: { Authorization: `Bearer ${mgrToken}` },
        body: { inventoryItemId: invFlourId, quantity: "1.00", reason: "damaged" },
      });
      assert.equal(failRes.status, 500);
      assert.equal(isoDb.getTableRows(schema.inventoryItems).find((i: any) => i.id === invFlourId)?.currentStock, "5.00");
      assert.equal(isoDb.getTableRows(schema.inventoryWasteLogs).length, 0);
    });

    // Inventory disabled: waste routes return 403, POS orders still succeed
    await withIsolatedWasteApp(
      async ({ isoDb, app, restaurantId, mgrToken, invFlourId }) => {
        assert.equal((await dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${restaurantId}/inventory-waste`,
          headers: { Authorization: `Bearer ${mgrToken}` },
          body: { inventoryItemId: invFlourId, quantity: "1.00", reason: "expired" },
        })).status, 403);

        isoDb.seedTable(schema.menuItems, [
          { id: "mi-waste-test", restaurantId, name: "Toast", price: "10.00", isAvailable: true },
        ]);
        const posRes = await dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${restaurantId}/orders`,
          headers: { Authorization: `Bearer ${mgrToken}` },
          body: { orderType: "dine_in", items: [{ menuItemId: "mi-waste-test", quantity: 1 }] },
        });
        assert.equal(posRes.status, 201);
      },
      { inventoryEnabled: false }
    );

    // Pre-0007 compatibility: reads return empty cleanly, writes return 503
    await withIsolatedWasteApp(
      async ({ app, restaurantId, mgrToken, invFlourId }) => {
        const listRes = await dispatchExpressRequest(app, {
          method: "GET",
          path: `/api/restaurants/${restaurantId}/inventory-waste`,
          headers: { Authorization: `Bearer ${mgrToken}` },
        });
        assert.equal(listRes.status, 200);
        assert.deepEqual(listRes.body, []);

        const sumRes = await dispatchExpressRequest(app, {
          method: "GET",
          path: `/api/restaurants/${restaurantId}/inventory-waste/summary`,
          headers: { Authorization: `Bearer ${mgrToken}` },
        });
        assert.equal(sumRes.status, 200);
        assert.equal(sumRes.body.totalEvents, 0);

        const postRes = await dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${restaurantId}/inventory-waste`,
          headers: { Authorization: `Bearer ${mgrToken}` },
          body: { inventoryItemId: invFlourId, quantity: "1.00", reason: "expired" },
        });
        assert.equal(postRes.status, 503);
      },
      { hasWasteTables: false }
    );
  });
});
