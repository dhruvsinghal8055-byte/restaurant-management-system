import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  calculateReorderSuggestion,
  selectBestSupplierForItem,
} from "../server/inventory/reordering";

test("Inventory M1 - par-level reorder calculation accounts for outstanding POs and MOQ with exact BigInt math", () => {
  // Case 1: Below minStockLevel with partial outstanding PO -> suggests max - current - outstanding
  const partial = calculateReorderSuggestion({
    currentStock: "2.50",
    minStockLevel: "5.00",
    maxStockLevel: "20.00",
    outstandingQty: "7.50",
    minOrderQty: "4.00",
    unitCost: "12.34",
  });
  assert.equal(partial.needsReorder, true);
  assert.equal(partial.shortfallQty, "10.00");
  assert.equal(partial.suggestedQty, "10.00");
  assert.equal(partial.moqApplied, false);
  assert.equal(partial.estimatedLineTotal, "123.40");

  // Case 2: Shortfall < MOQ -> rounds up to MOQ
  const moqApplied = calculateReorderSuggestion({
    currentStock: "4.00",
    minStockLevel: "5.00",
    maxStockLevel: "8.00",
    outstandingQty: "2.00",
    minOrderQty: "5.00",
    unitCost: "10.00",
  });
  assert.equal(moqApplied.needsReorder, true);
  assert.equal(moqApplied.shortfallQty, "2.00");
  assert.equal(moqApplied.suggestedQty, "5.00");
  assert.equal(moqApplied.moqApplied, true);
  assert.equal(moqApplied.estimatedLineTotal, "50.00");

  // Case 3: Outstanding PO already covers par level -> no reorder (prevents duplicate/over-ordering)
  const covered = calculateReorderSuggestion({
    currentStock: "1.00",
    minStockLevel: "5.00",
    maxStockLevel: "15.00",
    outstandingQty: "14.00",
    minOrderQty: "5.00",
    unitCost: "10.00",
  });
  assert.equal(covered.needsReorder, false);
  assert.equal(covered.suggestedQty, "0.00");
  assert.equal(covered.estimatedLineTotal, "0.00");

  // Case 4: No par level configured (maxStockLevel = 0) -> no reorder
  const noPar = calculateReorderSuggestion({
    currentStock: "0.00",
    minStockLevel: "5.00",
    maxStockLevel: "0.00",
    outstandingQty: "0.00",
    unitCost: "10.00",
  });
  assert.equal(noPar.needsReorder, false);
});

test("Inventory M1 - multi-supplier selection respects active suppliers, preferred flag, and lowest price", () => {
  const activeSuppliers = new Set(["sup_a", "sup_b"]);
  const entries = [
    {
      id: "cat_inactive_sup",
      supplierId: "sup_inactive",
      inventoryItemId: "item_1",
      vendorSku: "INACT-1",
      unitPrice: "5.00",
      minOrderQty: "1.00",
      leadTimeDays: 1,
      isPreferred: true,
      isActive: true,
    },
    {
      id: "cat_b",
      supplierId: "sup_b",
      inventoryItemId: "item_1",
      vendorSku: "B-100",
      unitPrice: "9.50",
      minOrderQty: "2.00",
      leadTimeDays: 2,
      isPreferred: false,
      isActive: true,
    },
    {
      id: "cat_a",
      supplierId: "sup_a",
      inventoryItemId: "item_1",
      vendorSku: "A-100",
      unitPrice: "11.00",
      minOrderQty: "5.00",
      leadTimeDays: 3,
      isPreferred: true,
      isActive: true,
    },
  ];

  // Preferred active supplier wins over cheaper non-preferred
  const preferredPick = selectBestSupplierForItem(
    { supplierId: null, costPerUnit: "15.00" },
    entries,
    activeSuppliers
  );
  assert.equal(preferredPick.supplierId, "sup_a");
  assert.equal(preferredPick.vendorSku, "A-100");
  assert.equal(preferredPick.unitPrice, "11.00");
  assert.equal(preferredPick.minOrderQty, "5.00");
  assert.equal(preferredPick.source, "preferred_catalog");

  // Without preferred flag, lowest price wins
  const nonPreferredEntries = entries.map((e) => ({ ...e, isPreferred: false }));
  const cheapestPick = selectBestSupplierForItem(
    { supplierId: null, costPerUnit: "15.00" },
    nonPreferredEntries,
    activeSuppliers
  );
  assert.equal(cheapestPick.supplierId, "sup_b");
  assert.equal(cheapestPick.unitPrice, "9.50");
  assert.equal(cheapestPick.source, "catalog_lowest_price");

  // Fallback to item's default supplier when no catalog entries exist
  const fallbackPick = selectBestSupplierForItem(
    { supplierId: "sup_a", costPerUnit: "14.25" },
    [],
    activeSuppliers
  );
  assert.equal(fallbackPick.supplierId, "sup_a");
  assert.equal(fallbackPick.unitPrice, "14.25");
  assert.equal(fallbackPick.source, "item_default");
});

test("Inventory M1 - migration 0013, journal, tenant isolation, routes, and UI wiring", () => {
  const journal = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), "migrations/meta/_journal.json"), "utf8")
  );
  assert.equal(
    journal.entries.some(
      (e: { idx: number; tag: string }) => e.idx === 10 && e.tag === "0013_supplier_catalog_and_reorder"
    ),
    true
  );

  const migSql = fs.readFileSync(
    path.resolve(process.cwd(), "migrations/0013_supplier_catalog_and_reorder.sql"),
    "utf8"
  );
  assert.match(migSql, /CREATE TABLE IF NOT EXISTS "supplier_items"/);
  assert.match(migSql, /supplier_items_supplier_tenant_fk/);
  assert.match(migSql, /supplier_items_inventory_tenant_fk/);
  assert.match(migSql, /supplier_items_unique_pair/);
  assert.match(migSql, /CHECK \("min_order_qty" > 0\)/);

  const routeSrc = fs.readFileSync(
    path.resolve(process.cwd(), "server/inventory/reordering-routes.ts"),
    "utf8"
  );
  assert.match(routeSrc, /requireRestaurantAccess/);
  assert.match(routeSrc, /requirePermission\(/);
  assert.match(routeSrc, /isInventoryEnabled/);

  const mainRoutesSrc = fs.readFileSync(path.resolve(process.cwd(), "server/routes.ts"), "utf8");
  assert.match(mainRoutesSrc, /registerReorderingRoutes\(app\)/);

  const purchasingUiSrc = fs.readFileSync(
    path.resolve(process.cwd(), "client/src/components/inventory/purchasing-tabs.tsx"),
    "utf8"
  );
  assert.match(purchasingUiSrc, /SmartReorderSuggestionsCard/);
  assert.match(purchasingUiSrc, /SupplierCatalogSection/);
  assert.match(purchasingUiSrc, /PrintablePoDialog/);
});
