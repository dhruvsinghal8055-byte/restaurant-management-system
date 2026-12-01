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

test("Milestone B: Suppliers & Purchasing Module", async (t) => {
  async function withIsolatedPurchasingApp(
    fn: (ctx: {
      isoDb: IsolatedDrizzleDatabase;
      app: any;
      restaurantId: string;
      otherRestaurantId: string;
      mgrToken: string;
      serverToken: string;
      invFlourId: string;
      invOilId: string;
    }) => Promise<void>,
    capsOverride?: Partial<{ hasInventorySupplierColumn: boolean; hasInventoryOrderColumns: boolean; hasPurchasingTables: boolean }>
  ) {
    const isoDb = new IsolatedDrizzleDatabase();
    if (capsOverride) isoDb._setMockCapabilities(capsOverride);
    setDatabaseForTesting(isoDb.createExecutor());
    resetSchemaCapabilitiesCache();
    clearFeatureCache();

    const restaurantId = "11111111-1111-4111-8111-111111111111";
    const otherRestaurantId = "99999999-9999-4999-8999-999999999999";
    const mgrId = "22222222-2222-4222-8222-222222222222";
    const srvId = "33333333-3333-4333-8333-333333333333";
    const invFlourId = "inv-po-flour";
    const invOilId = "inv-po-oil";

    isoDb.seedTable(schema.restaurants, [
      {
        id: restaurantId,
        name: "Purchasing Bistro",
        slug: "purchasing-bistro",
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
      { restaurantId, featureKey: "inventory_management", isEnabled: true },
      { restaurantId: otherRestaurantId, featureKey: "inventory_management", isEnabled: true },
    ]);

    isoDb.seedTable(schema.inventoryItems, [
      {
        id: invFlourId,
        restaurantId,
        name: "00 Flour",
        unit: "kg",
        currentStock: "2.00",
        minStockLevel: "5.00",
        costPerUnit: "3.00",
        isActive: true,
      },
      {
        id: invOilId,
        restaurantId,
        name: "Olive Oil",
        unit: "litre",
        currentStock: "1.00",
        minStockLevel: "2.00",
        costPerUnit: "10.00",
        isActive: true,
      },
    ]);

    isoDb.seedTable(schema.inventoryAlerts, [
      {
        id: "alert-low-flour",
        restaurantId,
        inventoryItemId: invFlourId,
        alertType: "low_stock",
        message: "00 Flour is below minimum stock level",
        isResolved: false,
      },
    ]);

    const { app, httpServer } = await createIsolatedTestApp();
    try {
      const mgrToken = generateAccessToken({
        userId: mgrId,
        email: "mgr@po.test",
        isSuperAdmin: false,
        restaurantId,
        roleName: "manager",
        permissions: ["menu:*"],
      }).token;

      const serverToken = generateAccessToken({
        userId: srvId,
        email: "srv@po.test",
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
        invOilId,
      });
    } finally {
      httpServer.close();
      clearFeatureCache();
      resetSchemaCapabilitiesCache();
      setDatabaseForTesting(null);
    }
  }

  await t.test("1. Supplier CRUD, item linkage, role permissions & restaurant isolation", async () => {
    await withIsolatedPurchasingApp(async ({ app, restaurantId, otherRestaurantId, mgrToken, serverToken, invFlourId }) => {
      // Server role lacks menu:* -> forbidden
      const denied = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/suppliers`,
        headers: { Authorization: `Bearer ${serverToken}` },
        body: { name: "Unauthorized Supplier" },
      });
      assert.equal(denied.status, 403);

      // Create supplier
      const createRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/suppliers`,
        headers: { Authorization: `Bearer ${mgrToken}` },
        body: {
          name: "Napoli Mills",
          contactName: "Marco",
          email: "marco@napolimills.test",
          phone: "+1-555-0199",
          address: "10 Grain Way",
          paymentTerms: "Net 30",
        },
      });
      assert.equal(createRes.status, 201, JSON.stringify(createRes.body));
      const supplierId = createRes.body.id;
      assert.equal(createRes.body.isActive, true);

      // Cross-restaurant access rejected
      const crossList = await dispatchExpressRequest(app, {
        method: "GET",
        path: `/api/restaurants/${otherRestaurantId}/suppliers`,
        headers: { Authorization: `Bearer ${mgrToken}` },
      });
      assert.equal(crossList.status, 403);

      // Link supplier to inventory item
      const linkRes = await dispatchExpressRequest(app, {
        method: "PATCH",
        path: `/api/restaurants/${restaurantId}/inventory/${invFlourId}`,
        headers: { Authorization: `Bearer ${mgrToken}` },
        body: { supplierId },
      });
      assert.equal(linkRes.status, 200, JSON.stringify(linkRes.body));
      assert.equal(linkRes.body.supplierId, supplierId);
      assert.equal(linkRes.body.supplier, "Napoli Mills");

      // Update & deactivate supplier
      const updRes = await dispatchExpressRequest(app, {
        method: "PATCH",
        path: `/api/restaurants/${restaurantId}/suppliers/${supplierId}`,
        headers: { Authorization: `Bearer ${mgrToken}` },
        body: { paymentTerms: "Net 15" },
      });
      assert.equal(updRes.status, 200);
      assert.equal(updRes.body.paymentTerms, "Net 15");

      const delRes = await dispatchExpressRequest(app, {
        method: "DELETE",
        path: `/api/restaurants/${restaurantId}/suppliers/${supplierId}`,
        headers: { Authorization: `Bearer ${mgrToken}` },
      });
      assert.equal(delRes.status, 200);
      assert.equal(delRes.body.supplier.isActive, false);

      // Cannot create PO for inactive supplier
      const inactivePo = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/purchase-orders`,
        headers: { Authorization: `Bearer ${mgrToken}` },
        body: {
          supplierId,
          items: [{ inventoryItemId: invFlourId, quantityOrdered: "5.00", unitCost: "3.00" }],
        },
      });
      assert.equal(inactivePo.status, 400);
    });
  });

  await t.test("2. PO lifecycle, exact decimals, partial/full receiving, cost history, alerts, idempotency & concurrency", async () => {
    await withIsolatedPurchasingApp(async ({ isoDb, app, restaurantId, mgrToken, invFlourId, invOilId }) => {
      const supRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/suppliers`,
        headers: { Authorization: `Bearer ${mgrToken}` },
        body: { name: "Mediterranean Imports" },
      });
      assert.equal(supRes.status, 201);
      const supplierId = supRes.body.id;

      // Create draft PO with exact decimal quantities & unit costs
      // Flour: 5.00 * 3.33 = 16.65; Oil: 2.50 * 12.11 = 30.275 -> 30.28; Subtotal = 46.93; Tax = 2.00; Total = 48.93
      const poRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/purchase-orders`,
        headers: { Authorization: `Bearer ${mgrToken}` },
        body: {
          supplierId,
          taxAmount: "2.00",
          items: [
            { inventoryItemId: invFlourId, quantityOrdered: "5.00", unitCost: "3.33" },
            { inventoryItemId: invOilId, quantityOrdered: "2.50", unitCost: "12.11" },
          ],
        },
      });
      assert.equal(poRes.status, 201, JSON.stringify(poRes.body));
      const poId = poRes.body.id;
      assert.equal(poRes.body.status, "draft");
      assert.equal(poRes.body.subtotal, "46.93");
      assert.equal(poRes.body.total, "48.93");

      const flourLineId = poRes.body.items.find((i: any) => i.inventoryItemId === invFlourId).id;
      const oilLineId = poRes.body.items.find((i: any) => i.inventoryItemId === invOilId).id;

      // Cannot receive draft PO
      const draftReceive = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/purchase-orders/${poId}/receive`,
        headers: { Authorization: `Bearer ${mgrToken}` },
        body: { receiveAll: true },
      });
      assert.equal(draftReceive.status, 400);

      // Submit PO: draft -> submitted
      const submitRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/purchase-orders/${poId}/submit`,
        headers: { Authorization: `Bearer ${mgrToken}` },
      });
      assert.equal(submitRes.status, 200);
      assert.equal(submitRes.body.status, "submitted");

      // Cannot edit submitted PO
      const editSubmitted = await dispatchExpressRequest(app, {
        method: "PATCH",
        path: `/api/restaurants/${restaurantId}/purchase-orders/${poId}`,
        headers: { Authorization: `Bearer ${mgrToken}` },
        body: { notes: "Should fail" },
      });
      assert.equal(editSubmitted.status, 400);

      // Partial receive: 4.00 Flour (2.00 -> 6.00, above min 5.00 -> resolves alert!) and 1.00 Oil (1.00 -> 2.00)
      const part1 = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/purchase-orders/${poId}/receive`,
        headers: {
          Authorization: `Bearer ${mgrToken}`,
          "Idempotency-Key": "recv-key-1",
        },
        body: {
          lines: [
            { purchaseOrderItemId: flourLineId, quantity: "4.00" },
            { purchaseOrderItemId: oilLineId, quantity: "1.00" },
          ],
          notes: "Truck 1",
        },
      });
      assert.equal(part1.status, 201, JSON.stringify(part1.body));
      assert.equal(part1.body.purchaseOrder.status, "partially_received");

      const invRows1 = isoDb.getTableRows(schema.inventoryItems);
      assert.equal(invRows1.find((i: any) => i.id === invFlourId)?.currentStock, "6.00");
      assert.equal(invRows1.find((i: any) => i.id === invFlourId)?.costPerUnit, "3.33");
      assert.equal(invRows1.find((i: any) => i.id === invOilId)?.currentStock, "2.00");
      assert.equal(invRows1.find((i: any) => i.id === invOilId)?.costPerUnit, "12.11");

      // Flour alert should now be resolved
      const flourAlerts = isoDb.getTableRows(schema.inventoryAlerts).filter((a: any) => a.inventoryItemId === invFlourId);
      assert.equal(flourAlerts.every((a: any) => a.isResolved === true), true);

      // Duplicate receiving with same Idempotency-Key returns 200 duplicate without changing stock
      const dupRecv = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/purchase-orders/${poId}/receive`,
        headers: {
          Authorization: `Bearer ${mgrToken}`,
          "Idempotency-Key": "recv-key-1",
        },
        body: {
          lines: [{ purchaseOrderItemId: flourLineId, quantity: "4.00" }],
        },
      });
      assert.equal(dupRecv.status, 200);
      assert.equal(dupRecv.body.duplicate, true);
      assert.equal(isoDb.getTableRows(schema.inventoryItems).find((i: any) => i.id === invFlourId)?.currentStock, "6.00");

      // Over-receiving rejected (only 1.00 Flour remaining)
      const overRecv = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/purchase-orders/${poId}/receive`,
        headers: { Authorization: `Bearer ${mgrToken}` },
        body: { lines: [{ purchaseOrderItemId: flourLineId, quantity: "1.50" }] },
      });
      assert.equal(overRecv.status, 400);

      // Concurrent receiveAll: only one succeeds, the other sees 'received' status (400)
      const [c1, c2] = await Promise.all([
        dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${restaurantId}/purchase-orders/${poId}/receive`,
          headers: { Authorization: `Bearer ${mgrToken}` },
          body: { receiveAll: true, notes: "Final delivery" },
        }),
        dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${restaurantId}/purchase-orders/${poId}/receive`,
          headers: { Authorization: `Bearer ${mgrToken}` },
          body: { receiveAll: true, notes: "Duplicate concurrent" },
        }),
      ]);
      const statuses = [c1.status, c2.status].sort();
      assert.deepEqual(statuses, [201, 400]);

      const invRows2 = isoDb.getTableRows(schema.inventoryItems);
      assert.equal(invRows2.find((i: any) => i.id === invFlourId)?.currentStock, "7.00");
      assert.equal(invRows2.find((i: any) => i.id === invOilId)?.currentStock, "3.50");

      // Cannot cancel already received PO
      const cancelReceived = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/purchase-orders/${poId}/cancel`,
        headers: { Authorization: `Bearer ${mgrToken}` },
      });
      assert.equal(cancelReceived.status, 400);

      // Create PO2 at a higher cost ($4.50 Flour) to verify historical cost preservation on PO1 & transactions
      const po2Res = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/purchase-orders`,
        headers: { Authorization: `Bearer ${mgrToken}` },
        body: {
          supplierId,
          items: [{ inventoryItemId: invFlourId, quantityOrdered: "2.00", unitCost: "4.50" }],
        },
      });
      assert.equal(po2Res.status, 201);
      const po2Id = po2Res.body.id;

      await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/purchase-orders/${po2Id}/submit`,
        headers: { Authorization: `Bearer ${mgrToken}` },
      });
      const recv2 = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/purchase-orders/${po2Id}/receive`,
        headers: { Authorization: `Bearer ${mgrToken}` },
        body: { receiveAll: true },
      });
      assert.equal(recv2.status, 201);

      // Item current costPerUnit updated to 4.50, while PO1 detail & PO1 inventory_transactions retain 3.33
      assert.equal(isoDb.getTableRows(schema.inventoryItems).find((i: any) => i.id === invFlourId)?.costPerUnit, "4.50");
      const po1Detail = await dispatchExpressRequest(app, {
        method: "GET",
        path: `/api/restaurants/${restaurantId}/purchase-orders/${poId}`,
        headers: { Authorization: `Bearer ${mgrToken}` },
      });
      assert.equal(po1Detail.status, 200);
      assert.equal(po1Detail.body.items.find((i: any) => i.inventoryItemId === invFlourId)?.unitCost, "3.33");
      const flourTxs = isoDb.getTableRows(schema.inventoryTransactions).filter((tx: any) => tx.inventoryItemId === invFlourId);
      assert.ok(flourTxs.some((tx: any) => tx.costPerUnit === "3.33"));
      assert.ok(flourTxs.some((tx: any) => tx.costPerUnit === "4.50"));
    });
  });

  await t.test("3. Mid-transaction failure rolls back receiving atomically & pre-0006 inventory endpoints still work", async () => {
    await withIsolatedPurchasingApp(async ({ isoDb, app, restaurantId, mgrToken, invFlourId }) => {
      const supRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/suppliers`,
        headers: { Authorization: `Bearer ${mgrToken}` },
        body: { name: "Rollback Supplier" },
      });
      const poRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/purchase-orders`,
        headers: { Authorization: `Bearer ${mgrToken}` },
        body: {
          supplierId: supRes.body.id,
          items: [{ inventoryItemId: invFlourId, quantityOrdered: "3.00", unitCost: "3.50" }],
        },
      });
      const poId = poRes.body.id;
      await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/purchase-orders/${poId}/submit`,
        headers: { Authorization: `Bearer ${mgrToken}` },
      });

      isoDb._injectErrorOnce("inventory_transactions", "insert", new Error("Simulated receive failure"));
      const failRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/purchase-orders/${poId}/receive`,
        headers: { Authorization: `Bearer ${mgrToken}` },
        body: { receiveAll: true },
      });
      assert.equal(failRes.status, 500);
      assert.equal(isoDb.getTableRows(schema.inventoryItems).find((i: any) => i.id === invFlourId)?.currentStock, "2.00");
      assert.equal(isoDb.getTableRows(schema.purchaseOrders).find((p: any) => p.id === poId)?.status, "submitted");
      assert.equal(isoDb.getTableRows(schema.purchaseOrderReceipts).length, 0);
    });

    // Verify pre-0006 mode (hasInventorySupplierColumn: false, hasPurchasingTables: false)
    await withIsolatedPurchasingApp(
      async ({ app, restaurantId, mgrToken }) => {
        const listRes = await dispatchExpressRequest(app, {
          method: "GET",
          path: `/api/restaurants/${restaurantId}/inventory`,
          headers: { Authorization: `Bearer ${mgrToken}` },
        });
        assert.equal(listRes.status, 200);
        assert.equal(listRes.body.length, 2);

        const supListRes = await dispatchExpressRequest(app, {
          method: "GET",
          path: `/api/restaurants/${restaurantId}/suppliers`,
          headers: { Authorization: `Bearer ${mgrToken}` },
        });
        assert.equal(supListRes.status, 200);
        assert.deepEqual(supListRes.body, []);

        const poListRes = await dispatchExpressRequest(app, {
          method: "GET",
          path: `/api/restaurants/${restaurantId}/purchase-orders`,
          headers: { Authorization: `Bearer ${mgrToken}` },
        });
        assert.equal(poListRes.status, 200);
        assert.deepEqual(poListRes.body, []);

        const supCreateBlocked = await dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${restaurantId}/suppliers`,
          headers: { Authorization: `Bearer ${mgrToken}` },
          body: { name: "Blocked Pre-0006" },
        });
        assert.equal(supCreateBlocked.status, 503);
      },
      { hasInventorySupplierColumn: false, hasPurchasingTables: false }
    );
  });
});
