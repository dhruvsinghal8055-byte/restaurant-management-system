import test from "node:test";
import assert from "node:assert/strict";
import * as schema from "../shared/schema";
import { setDatabaseForTesting } from "../server/db";
import { resetSchemaCapabilitiesCache } from "../server/db-compat";
import { clearFeatureCache } from "../server/auth/feature-gating";
import { generateAccessToken } from "../server/auth/jwt";
import { formatCurrency } from "../shared/currency";
import {
  convertInventoryQuantityScale2,
  convertUnitCostScale2,
  InventoryUnitError,
} from "../shared/inventory-units";
import {
  IsolatedDrizzleDatabase,
  createIsolatedTestApp,
  dispatchExpressRequest,
} from "./helpers/isolated-drizzle-db";

test("Milestone B: Inventory Valuation & Reporting", async (t) => {
  async function withIsolatedReportApp(
    fn: (ctx: {
      isoDb: IsolatedDrizzleDatabase;
      app: any;
      restaurantId: string;
      otherRestaurantId: string;
      mgrToken: string;
      serverToken: string;
      supId: string;
      invFlourId: string;
      invSaltId: string;
    }) => Promise<void>,
    opts?: { inventoryEnabled?: boolean }
  ) {
    const isoDb = new IsolatedDrizzleDatabase();
    setDatabaseForTesting(isoDb.createExecutor());
    resetSchemaCapabilitiesCache();
    clearFeatureCache();

    const restaurantId = "11111111-1111-4111-8111-111111111111";
    const otherRestaurantId = "99999999-9999-4999-8999-999999999999";
    const mgrId = "22222222-2222-4222-8222-222222222222";
    const srvId = "33333333-3333-4333-8333-333333333333";
    const supId = "sup-rep-1";
    const invFlourId = "inv-rep-flour";
    const invSaltId = "inv-rep-salt";

    isoDb.seedTable(schema.restaurants, [
      {
        id: restaurantId,
        name: "Valuation Bistro",
        slug: "valuation-bistro",
        currency: "INR",
        country: "IN",
        timezone: "Asia/Kolkata",
        taxRate: "5.0000",
        taxRateBasis: "percentage",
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

    isoDb.seedTable(schema.suppliers, [
      {
        id: supId,
        restaurantId,
        name: "Heritage Mills",
        isActive: true,
      },
    ]);

    isoDb.seedTable(schema.inventoryItems, [
      {
        id: invFlourId,
        restaurantId,
        name: "Flour",
        unit: "kg",
        currentStock: "10.00",
        minStockLevel: "2.00",
        costPerUnit: "50.00",
        supplierId: supId,
        supplier: "Heritage Mills",
        isActive: true,
      },
      {
        id: invSaltId,
        restaurantId,
        name: "=Rock Salt", // Also tests CSV formula injection escaping
        unit: "kg",
        currentStock: "3.00",
        minStockLevel: "1.00",
        costPerUnit: null, // Missing cost data must NOT be invented!
        isActive: true,
      },
    ]);

    isoDb.seedTable(schema.purchaseOrders, [
      {
        id: "po-rep-1",
        restaurantId,
        supplierId: supId,
        poNumber: "PO-REP-001",
        status: "received",
        currency: "INR",
        subtotal: "200.00",
        taxAmount: "0.00",
        total: "200.00",
      },
    ]);
    isoDb.seedTable(schema.purchaseOrderItems, [
      {
        id: "poi-rep-1",
        purchaseOrderId: "po-rep-1",
        inventoryItemId: invFlourId,
        itemName: "Flour",
        unit: "kg",
        quantityOrdered: "4.00",
        quantityReceived: "4.00",
        unitCost: "50.00",
        totalCost: "200.00",
      },
    ]);

    isoDb.seedTable(schema.inventoryTransactions, [
      {
        id: "tx-rep-sale",
        restaurantId,
        inventoryItemId: invFlourId,
        type: "sale",
        quantity: "-3.00",
        previousStock: "13.00",
        newStock: "10.00",
        costPerUnit: "45.00", // Historical cost distinct from current 50.00!
        notes: "Order deduction",
      },
      {
        id: "tx-rep-return",
        restaurantId,
        inventoryItemId: invFlourId,
        type: "return",
        quantity: "1.00",
        previousStock: "9.00",
        newStock: "10.00",
        costPerUnit: "45.00",
        notes: "Item cancelled",
      },
      {
        id: "tx-rep-salt-missing",
        restaurantId,
        inventoryItemId: invSaltId,
        type: "sale",
        quantity: "-1.00",
        previousStock: "4.00",
        newStock: "3.00",
        costPerUnit: null,
        notes: "Salt without cost",
      },
    ]);

    const { app, httpServer } = await createIsolatedTestApp();
    try {
      const mgrToken = generateAccessToken({
        userId: mgrId,
        email: "mgr@rep.test",
        isSuperAdmin: false,
        restaurantId,
        roleName: "manager",
        permissions: ["menu:*", "orders:*"],
      }).token;

      const serverToken = generateAccessToken({
        userId: srvId,
        email: "srv@rep.test",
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
        supId,
        invFlourId,
        invSaltId,
      });
    } finally {
      httpServer.close();
      clearFeatureCache();
      resetSchemaCapabilitiesCache();
      setDatabaseForTesting(null);
    }
  }

  await t.test("1. Valuation, missing cost distinction, purchasing, consumption, filters & CSV export", async () => {
    await withIsolatedReportApp(async ({ app, restaurantId, mgrToken, supId, invFlourId, invSaltId }) => {
      const res = await dispatchExpressRequest(app, {
        method: "GET",
        path: `/api/restaurants/${restaurantId}/inventory-reports`,
        headers: { Authorization: `Bearer ${mgrToken}` },
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.currency, "INR");

      // Valuation: Flour 10.00 * 50.00 = 500.00; Salt has null cost -> unvalued!
      assert.equal(res.body.summary.totalStockValue, "500.00");
      assert.equal(res.body.summary.valuedItemCount, 1);
      assert.equal(res.body.summary.unvaluedItemCount, 1);

      const saltVal = res.body.valuationByItem.find((v: any) => v.inventoryItemId === invSaltId);
      assert.equal(saltVal.hasRecordedCost, false);
      assert.equal(saltVal.recordedUnitCost, null);
      assert.equal(saltVal.currentStockValue, null);

      // Purchasing spend & supplier summary
      assert.equal(res.body.summary.totalPurchasingSpend, "200.00");
      assert.equal(res.body.supplierSummary[0].supplierName, "Heritage Mills");
      assert.equal(res.body.supplierSummary[0].totalReceivedCost, "200.00");

      // Consumption uses historical 45.00 (3.00 deducted - 1.00 returned = 2.00 net -> 90.00)
      assert.equal(res.body.summary.totalNetConsumptionCost, "90.00");
      const saltCons = res.body.consumptionByItem.find((c: any) => c.inventoryItemId === invSaltId);
      assert.equal(saltCons.missingCostTransactionCount, 1);

      // Filter by supplierId -> only Flour
      const supFiltered = await dispatchExpressRequest(app, {
        method: "GET",
        path: `/api/restaurants/${restaurantId}/inventory-reports?supplierId=${supId}&transactionType=sale`,
        headers: { Authorization: `Bearer ${mgrToken}` },
      });
      assert.equal(supFiltered.status, 200);
      assert.equal(supFiltered.body.valuationByItem.length, 1);
      assert.equal(supFiltered.body.movements.length, 1);
      assert.equal(supFiltered.body.movements[0].historicalCostImpact, "-135.00");

      // CSV exports (valuation escapes '=Rock Salt' to ''=Rock Salt')
      for (const section of ["valuation", "purchasing", "consumption", "waste", "stocktake", "movements"]) {
        const csvRes = await dispatchExpressRequest(app, {
          method: "GET",
          path: `/api/restaurants/${restaurantId}/inventory-reports/export?section=${section}`,
          headers: { Authorization: `Bearer ${mgrToken}` },
        });
        assert.equal(csvRes.status, 200);
        if (section === "valuation") {
          assert.ok(csvRes.text.includes("'=Rock Salt"));
        }
      }

      // Invalid export section -> 400
      assert.equal((await dispatchExpressRequest(app, {
        method: "GET",
        path: `/api/restaurants/${restaurantId}/inventory-reports/export?section=invalid`,
        headers: { Authorization: `Bearer ${mgrToken}` },
      })).status, 400);
    });
  });

  await t.test("2. RBAC, restaurant isolation & inventory-disabled safety", async () => {
    await withIsolatedReportApp(async ({ app, restaurantId, otherRestaurantId, mgrToken, serverToken }) => {
      assert.equal((await dispatchExpressRequest(app, {
        method: "GET",
        path: `/api/restaurants/${restaurantId}/inventory-reports`,
        headers: { Authorization: `Bearer ${serverToken}` },
      })).status, 403);

      assert.equal((await dispatchExpressRequest(app, {
        method: "GET",
        path: `/api/restaurants/${otherRestaurantId}/inventory-reports`,
        headers: { Authorization: `Bearer ${mgrToken}` },
      })).status, 403);
    });

    await withIsolatedReportApp(
      async ({ isoDb, app, restaurantId, mgrToken }) => {
        assert.equal((await dispatchExpressRequest(app, {
          method: "GET",
          path: `/api/restaurants/${restaurantId}/inventory-reports`,
          headers: { Authorization: `Bearer ${mgrToken}` },
        })).status, 403);

        isoDb.seedTable(schema.menuItems, [
          { id: "mi-rep-pos", restaurantId, name: "Chai", price: "30.00", isAvailable: true },
        ]);
        assert.equal((await dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${restaurantId}/orders`,
          headers: { Authorization: `Bearer ${mgrToken}` },
          body: { orderType: "dine_in", items: [{ menuItemId: "mi-rep-pos", quantity: 1 }] },
        })).status, 201);
      },
      { inventoryEnabled: false }
    );
  });

  await t.test("3. India-first INR/en-IN defaults, Flying Fork USD preservation & Indian unit conversions", async () => {
    // Exact Indian unit conversions
    assert.equal(convertInventoryQuantityScale2(BigInt(50000), "g", "kg"), BigInt(50)); // 500.00 g -> 0.50 kg
    assert.equal(convertInventoryQuantityScale2(BigInt(25000), "ml", "litre"), BigInt(25)); // 250.00 ml -> 0.25 litre
    assert.equal(convertInventoryQuantityScale2(BigInt(150), "kg", "g"), BigInt(150000)); // 1.50 kg -> 1500.00 g
    assert.equal(convertInventoryQuantityScale2(BigInt(200), "L", "ml"), BigInt(200000)); // 2.00 L -> 2000.00 ml
    assert.equal(convertInventoryQuantityScale2(BigInt(1200), "pieces", "pcs"), BigInt(1200)); // 12.00 pieces -> 12.00 pcs
    assert.equal(convertInventoryQuantityScale2(BigInt(200), "dozen", "pieces"), BigInt(2400)); // 2.00 dozen -> 24.00 pieces
    assert.equal(convertUnitCostScale2(BigInt(50), "g", "kg"), BigInt(50000)); // ₹0.50/g -> ₹500.00/kg
    assert.throws(() => convertInventoryQuantityScale2(BigInt(100), "kg", "litre"), InventoryUnitError);
    assert.throws(() => convertInventoryQuantityScale2(BigInt(100), "pieces", "g"), InventoryUnitError);

    // en-IN vs en-US formatting
    assert.equal(formatCurrency("100000.00", { currency: "INR", useMinorUnits: false }), "₹1,00,000.00");
    assert.equal(formatCurrency("100000.00", { currency: "USD", useMinorUnits: false }), "$100,000.00");

    // End-to-end Indian INR restaurant vs Flying Fork USD restaurant
    await withIsolatedReportApp(async ({ isoDb, app, restaurantId, otherRestaurantId, mgrToken, invFlourId, supId }) => {
      // Seed a 1000.00 kg high-value Indian item (1000.00 * ₹100.00 = ₹1,00,000.00)
      isoDb.seedTable(schema.inventoryItems, [
        {
          id: "inv-ind-saffron",
          restaurantId,
          name: "Basmati Bulk",
          unit: "kg",
          currentStock: "1000.00",
          minStockLevel: "10.00",
          costPerUnit: "100.00",
          supplierId: supId,
          isActive: true,
        },
        {
          id: "inv-ind-ghee",
          restaurantId,
          name: "Desi Ghee",
          unit: "litre",
          currentStock: "10.00",
          minStockLevel: "2.00",
          costPerUnit: "600.00",
          supplierId: supId,
          isActive: true,
        },
        {
          id: "inv-ind-naan",
          restaurantId,
          name: "Kulcha Pack",
          unit: "pieces",
          currentStock: "50.00",
          minStockLevel: "10.00",
          costPerUnit: "15.00",
          supplierId: supId,
          isActive: true,
        },
      ]);

      // Purchase 500.00 g of Basmati Bulk at ₹0.10/g (= 0.50 kg at ₹100.00/kg = ₹50.00)
      const poCreate = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/purchase-orders`,
        headers: { Authorization: `Bearer ${mgrToken}` },
        body: {
          supplierId: supId,
          items: [{ inventoryItemId: "inv-ind-saffron", quantityOrdered: "500.00", unit: "g", unitCost: "0.10" }],
        },
      });
      assert.equal(poCreate.status, 201);
      assert.equal(poCreate.body.items[0].unit, "kg");
      assert.equal(poCreate.body.items[0].quantityOrdered, "0.50");
      assert.equal(poCreate.body.items[0].unitCost, "100.00");

      // Waste 250.00 ml of Desi Ghee (litre item -> 0.25 litre deducted, cost = ₹150.00)
      const wasteRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/inventory-waste`,
        headers: { Authorization: `Bearer ${mgrToken}` },
        body: {
          inventoryItemId: "inv-ind-ghee",
          quantity: "250.00",
          unit: "ml",
          reason: "spoilage",
        },
      });
      assert.equal(wasteRes.status, 201);
      assert.equal(wasteRes.body.newStock, "9.75");
      assert.equal(wasteRes.body.wasteLog.quantity, "0.25");
      assert.equal(wasteRes.body.wasteLog.unit, "litre");
      assert.equal(wasteRes.body.wasteLog.totalCostImpact, "150.00");

      // Stocktake count in pcs for pieces item (4.00 dozen = 48.00 pieces -> -2.00 pieces variance)
      const stCreate = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/stocktakes`,
        headers: { Authorization: `Bearer ${mgrToken}` },
        body: { title: "Unit Conversion Audit" },
      });
      assert.equal(stCreate.status, 201);
      const countRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${restaurantId}/stocktakes/${stCreate.body.id}/counts`,
        headers: { Authorization: `Bearer ${mgrToken}` },
        body: {
          items: [{ inventoryItemId: "inv-ind-naan", countedQuantity: "4.00", unit: "dozen" }],
        },
      });
      assert.equal(countRes.status, 200);
      assert.equal(countRes.body.items[0].countedQuantity, "48.00");
      assert.equal(countRes.body.items[0].varianceQuantity, "-2.00");

      // Indian restaurant report returns INR + en-IN
      const indRep = await dispatchExpressRequest(app, {
        method: "GET",
        path: `/api/restaurants/${restaurantId}/inventory-reports`,
        headers: { Authorization: `Bearer ${mgrToken}` },
      });
      assert.equal(indRep.status, 200);
      assert.equal(indRep.body.currency, "INR");
      assert.equal(indRep.body.locale, "en-IN");
      assert.equal(indRep.body.currencySymbol, "₹");

      // Flying Fork (USD) restaurant preserves USD + en-US and its own historical values
      isoDb.seedTable(schema.inventoryItems, [
        {
          id: "inv-ff-cheese",
          restaurantId: otherRestaurantId,
          name: "Mozzarella",
          unit: "lb",
          currentStock: "20.00",
          minStockLevel: "5.00",
          costPerUnit: "6.50",
          isActive: true,
        },
      ]);
      const ffMgrToken = generateAccessToken({
        userId: "u-ff-mgr",
        email: "ff@example.com",
        isSuperAdmin: false,
        restaurantId: otherRestaurantId,
        roleName: "manager",
        permissions: ["menu:*"],
      }).token;

      const ffRep = await dispatchExpressRequest(app, {
        method: "GET",
        path: `/api/restaurants/${otherRestaurantId}/inventory-reports`,
        headers: { Authorization: `Bearer ${ffMgrToken}` },
      });
      assert.equal(ffRep.status, 200);
      assert.equal(ffRep.body.currency, "USD");
      assert.equal(ffRep.body.locale, "en-US");
      assert.equal(ffRep.body.currencySymbol, "$");
      assert.equal(ffRep.body.summary.totalStockValue, "130.00");
    });
  });
});
