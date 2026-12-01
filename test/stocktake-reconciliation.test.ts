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

test("Milestone B: Stocktake & Reconciliation", async (t) => {
  async function withIsolatedStocktakeApp(
    fn: (ctx: {
      isoDb: IsolatedDrizzleDatabase;
      app: any;
      restaurantId: string;
      otherRestaurantId: string;
      mgrToken: string;
      clerkToken: string;
      serverToken: string;
      invFlourId: string;
      invSugarId: string;
    }) => Promise<void>,
    opts?: { inventoryEnabled?: boolean; hasStocktakeTables?: boolean }
  ) {
    const isoDb = new IsolatedDrizzleDatabase();
    if (opts?.hasStocktakeTables !== undefined) {
      isoDb._setMockCapabilities({ hasStocktakeTables: opts.hasStocktakeTables });
    }
    setDatabaseForTesting(isoDb.createExecutor());
    resetSchemaCapabilitiesCache();
    clearFeatureCache();

    const restaurantId = "11111111-1111-4111-8111-111111111111";
    const otherRestaurantId = "99999999-9999-4999-8999-999999999999";
    const mgrId = "22222222-2222-4222-8222-222222222222";
    const clerkId = "33333333-3333-4333-8333-333333333333";
    const srvId = "44444444-4444-4444-8444-444444444444";
    const invFlourId = "inv-st-flour";
    const invSugarId = "inv-st-sugar";

    isoDb.seedTable(schema.restaurants, [
      {
        id: restaurantId,
        name: "Stocktake Kitchen",
        slug: "stocktake-kitchen",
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

    isoDb.seedTable(schema.restaurantFeatureAllowlist, [
      { restaurantId, featureKey: "pos", isEnabled: true },
      { restaurantId, featureKey: "inventory_management", isEnabled: opts?.inventoryEnabled ?? true },
      { restaurantId: otherRestaurantId, featureKey: "inventory_management", isEnabled: true },
    ]);

    isoDb.seedTable(schema.inventoryItems, [
      {
        id: invFlourId,
        restaurantId,
        name: "Pastry Flour",
        unit: "kg",
        currentStock: "10.00",
        minStockLevel: "8.00",
        costPerUnit: "4.00",
        isActive: true,
      },
      {
        id: invSugarId,
        restaurantId,
        name: "Cane Sugar",
        unit: "kg",
        currentStock: "5.00",
        minStockLevel: "6.00",
        costPerUnit: "2.50",
        isActive: true,
      },
    ]);

    isoDb.seedTable(schema.inventoryAlerts, [
      {
        id: "alert-st-sugar",
        restaurantId,
        inventoryItemId: invSugarId,
        alertType: "low_stock",
        message: "Cane Sugar low stock",
        isResolved: false,
      },
    ]);

    const { app, httpServer } = await createIsolatedTestApp();
    try {
      const mgrToken = generateAccessToken({
        userId: mgrId,
        email: "mgr@st.test",
        isSuperAdmin: false,
        restaurantId,
        roleName: "manager",
        permissions: ["menu:*", "orders:*"],
      }).token;

      // Staff who can count (menu:update) but does NOT have manager/admin/approve authority
      const clerkToken = generateAccessToken({
        userId: clerkId,
        email: "clerk@st.test",
        isSuperAdmin: false,
        restaurantId,
        roleName: "clerk",
        permissions: ["menu:read", "menu:update"],
      }).token;

      const serverToken = generateAccessToken({
        userId: srvId,
        email: "srv@st.test",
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
        clerkToken,
        serverToken,
        invFlourId,
        invSugarId,
      });
    } finally {
      httpServer.close();
      clearFeatureCache();
      resetSchemaCapabilitiesCache();
      setDatabaseForTesting(null);
    }
  }

  await t.test("1. Session lifecycle, batch counts, variance calculation, authorized approval, transactions, alerts & concurrency", async () => {
    await withIsolatedStocktakeApp(async ({ isoDb, app, restaurantId, mgrToken, clerkToken, invFlourId, invSugarId }) => {
      // Create draft session
      const createRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/stocktakes`,
        headers: { Authorization: `Bearer ${clerkToken}` },
        body: { title: "Weekly Reconciliation", notes: "End of week count" },
      });
      assert.equal(createRes.status, 201, JSON.stringify(createRes.body));
      const sessionId = createRes.body.id;
      assert.equal(createRes.body.status, "draft");

      // Cannot submit empty session
      assert.equal((await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/stocktakes/${sessionId}/submit`,
        headers: { Authorization: `Bearer ${clerkToken}` },
      })).status, 400);

      // Batch count: Flour 10.00 -> 7.50 (-2.50 * $4.00 = -$10.00, triggers low_stock);
      // Sugar 5.00 -> 7.00 (+2.00 * $2.50 = +$5.00, resolves low_stock!)
      // Net variance cost = -5.00
      const countRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/stocktakes/${sessionId}/counts`,
        headers: { Authorization: `Bearer ${clerkToken}` },
        body: {
          items: [
            { inventoryItemId: invFlourId, countedQuantity: "7.50", notes: "2.5 kg missing" },
            { inventoryItemId: invSugarId, countedQuantity: "7.00", notes: "Found extra bag" },
          ],
        },
      });
      assert.equal(countRes.status, 200, JSON.stringify(countRes.body));
      assert.equal(countRes.body.status, "in_progress");
      assert.equal(countRes.body.totalItemsCounted, 2);
      assert.equal(countRes.body.totalVarianceCost, "-5.00");

      // Stock must NOT be modified before approval!
      assert.equal(isoDb.getTableRows(schema.inventoryItems).find((i: any) => i.id === invFlourId)?.currentStock, "10.00");

      // Cannot approve before submit
      assert.equal((await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/stocktakes/${sessionId}/approve`,
        headers: { Authorization: `Bearer ${mgrToken}` },
      })).status, 400);

      // Submit session
      const subRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/stocktakes/${sessionId}/submit`,
        headers: { Authorization: `Bearer ${clerkToken}` },
      });
      assert.equal(subRes.status, 200);
      assert.equal(subRes.body.status, "submitted");

      // Clerk without approval authority cannot approve (403)
      assert.equal((await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/stocktakes/${sessionId}/approve`,
        headers: { Authorization: `Bearer ${clerkToken}` },
      })).status, 403);

      // Concurrent approvals: only one applies, second sees 'approved' (400)
      const [app1, app2] = await Promise.all([
        dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${restaurantId}/stocktakes/${sessionId}/approve`,
          headers: { Authorization: `Bearer ${mgrToken}`, "Idempotency-Key": "st-app-1" },
        }),
        dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${restaurantId}/stocktakes/${sessionId}/approve`,
          headers: { Authorization: `Bearer ${mgrToken}`, "Idempotency-Key": "st-app-2" },
        }),
      ]);
      assert.deepEqual([app1.status, app2.status].sort(), [200, 400]);

      // Idempotent retry with winning key returns duplicate: true
      const winningKey = app1.status === 200 ? "st-app-1" : "st-app-2";
      const dupApp = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/stocktakes/${sessionId}/approve`,
        headers: { Authorization: `Bearer ${mgrToken}`, "Idempotency-Key": winningKey },
      });
      assert.equal(dupApp.status, 200);
      assert.equal(dupApp.body.duplicate, true);

      // Verify stock updated & transactions linked & alerts synced
      const invAfter = isoDb.getTableRows(schema.inventoryItems);
      assert.equal(invAfter.find((i: any) => i.id === invFlourId)?.currentStock, "7.50");
      assert.equal(invAfter.find((i: any) => i.id === invSugarId)?.currentStock, "7.00");

      const txs = isoDb.getTableRows(schema.inventoryTransactions);
      assert.equal(txs.length, 2);
      assert.equal(txs.find((x: any) => x.inventoryItemId === invFlourId)?.quantity, "-2.50");
      assert.equal(txs.find((x: any) => x.inventoryItemId === invSugarId)?.quantity, "2.00");

      const flourAlerts = isoDb.getTableRows(schema.inventoryAlerts).filter((a: any) => a.inventoryItemId === invFlourId);
      assert.equal(flourAlerts.some((a: any) => a.alertType === "low_stock" && !a.isResolved), true);
      const sugarAlerts = isoDb.getTableRows(schema.inventoryAlerts).filter((a: any) => a.inventoryItemId === invSugarId);
      assert.equal(sugarAlerts.every((a: any) => a.isResolved === true), true);

      // Cannot cancel already approved session
      assert.equal((await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/stocktakes/${sessionId}/cancel`,
        headers: { Authorization: `Bearer ${mgrToken}` },
      })).status, 400);
    });
  });

  await t.test("2. Rollback, RBAC, isolation, inventory-disabled safety & pre-0008 compatibility", async () => {
    await withIsolatedStocktakeApp(async ({ isoDb, app, restaurantId, otherRestaurantId, mgrToken, serverToken, invFlourId }) => {
      // Server denied (403) & cross-restaurant denied (403)
      assert.equal((await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/stocktakes`,
        headers: { Authorization: `Bearer ${serverToken}` },
        body: { title: "Denied" },
      })).status, 403);
      assert.equal((await dispatchExpressRequest(app, {
        method: "GET",
        path: `/api/restaurants/${otherRestaurantId}/stocktakes`,
        headers: { Authorization: `Bearer ${mgrToken}` },
      })).status, 403);

      // Mid-approval transaction failure rolls back stock & status
      const sRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/stocktakes`,
        headers: { Authorization: `Bearer ${mgrToken}` },
        body: { title: "Rollback Test", items: [{ inventoryItemId: invFlourId, countedQuantity: "8.00" }] },
      });
      const sid = sRes.body.id;
      await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/stocktakes/${sid}/submit`,
        headers: { Authorization: `Bearer ${mgrToken}` },
      });

      isoDb._injectErrorOnce("inventory_transactions", "insert", new Error("Simulated stocktake tx failure"));
      const failApp = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/stocktakes/${sid}/approve`,
        headers: { Authorization: `Bearer ${mgrToken}` },
      });
      assert.equal(failApp.status, 500);
      assert.equal(isoDb.getTableRows(schema.inventoryItems).find((i: any) => i.id === invFlourId)?.currentStock, "10.00");
      assert.equal(isoDb.getTableRows(schema.stocktakeSessions).find((s: any) => s.id === sid)?.status, "submitted");
    });

    // Inventory disabled: stocktake blocked (403), POS works
    await withIsolatedStocktakeApp(
      async ({ isoDb, app, restaurantId, mgrToken }) => {
        assert.equal((await dispatchExpressRequest(app, {
          method: "GET",
          path: `/api/restaurants/${restaurantId}/stocktakes`,
          headers: { Authorization: `Bearer ${mgrToken}` },
        })).status, 403);

        isoDb.seedTable(schema.menuItems, [
          { id: "mi-st-pos", restaurantId, name: "Coffee", price: "5.00", isAvailable: true },
        ]);
        assert.equal((await dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${restaurantId}/orders`,
          headers: { Authorization: `Bearer ${mgrToken}` },
          body: { orderType: "dine_in", items: [{ menuItemId: "mi-st-pos", quantity: 1 }] },
        })).status, 201);
      },
      { inventoryEnabled: false }
    );

    // Pre-0008 compatibility
    await withIsolatedStocktakeApp(
      async ({ app, restaurantId, mgrToken }) => {
        const listRes = await dispatchExpressRequest(app, {
          method: "GET",
          path: `/api/restaurants/${restaurantId}/stocktakes`,
          headers: { Authorization: `Bearer ${mgrToken}` },
        });
        assert.equal(listRes.status, 200);
        assert.deepEqual(listRes.body, []);

        assert.equal((await dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${restaurantId}/stocktakes`,
          headers: { Authorization: `Bearer ${mgrToken}` },
          body: { title: "Blocked Pre-0008" },
        })).status, 503);
      },
      { hasStocktakeTables: false }
    );
  });
});
