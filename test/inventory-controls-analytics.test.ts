import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { computeInvoiceVariance } from "../server/inventory/controls-and-analytics";

test("Inventory M4 - invoice-vs-receipt variance uses exact BigInt arithmetic", () => {
  const result = computeInvoiceVariance(
    [
      {
        id: "poi_1",
        inventoryItemId: "inv_1",
        itemName: "00 Flour",
        quantityReceived: "10.00",
        unitCost: "50.00",
      },
      {
        id: "poi_2",
        inventoryItemId: "inv_2",
        itemName: "Olive Oil",
        quantityReceived: "4.00",
        unitCost: "200.00",
      },
    ],
    [
      {
        purchaseOrderItemId: "poi_1",
        billedQuantity: "11.00", // +1.00 qty variance
        billedUnitCost: "52.00", // billed 572.00 vs received 500.00 = +72.00
      },
      {
        purchaseOrderItemId: "poi_2",
        billedQuantity: "4.00", // 0.00 qty variance
        billedUnitCost: "195.00", // billed 780.00 vs received 800.00 = -20.00
      },
    ]
  );

  assert.equal(result.billedSubtotal, "1352.00");
  assert.equal(result.receivedValue, "1300.00");
  assert.equal(result.quantityVariance, "1.00");
  assert.equal(result.priceVariance, "52.00");
});

test("Inventory M4 - migration 0016, journal, routes, and UI wiring", () => {
  const journal = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), "migrations/meta/_journal.json"), "utf8")
  );
  assert.equal(
    journal.entries.some(
      (e: { idx: number; tag: string }) =>
        e.idx === 13 && e.tag === "0016_inventory_controls_and_procurement_analytics"
    ),
    true
  );

  const migSql = fs.readFileSync(
    path.resolve(process.cwd(), "migrations/0016_inventory_controls_and_procurement_analytics.sql"),
    "utf8"
  );
  assert.match(migSql, /ADD COLUMN IF NOT EXISTS "auto_disabled_by_stock"/);
  assert.match(migSql, /CREATE TABLE IF NOT EXISTS "inventory_control_settings"/);
  assert.match(migSql, /CREATE TABLE IF NOT EXISTS "purchase_order_invoices"/);
  assert.match(migSql, /CREATE TABLE IF NOT EXISTS "purchase_order_dispatches"/);
  assert.match(migSql, /purchase_order_invoices_po_tenant_fk/);
  assert.match(migSql, /purchase_order_dispatches_po_tenant_fk/);

  const routeSrc = fs.readFileSync(
    path.resolve(process.cwd(), "server/inventory/m4-routes.ts"),
    "utf8"
  );
  assert.match(routeSrc, /requireRestaurantAccess/);
  assert.match(routeSrc, /requirePermission\(/);
  assert.match(routeSrc, /isInventoryEnabled/);

  const controlsSrc = fs.readFileSync(
    path.resolve(process.cwd(), "server/inventory/controls-and-analytics.ts"),
    "utf8"
  );
  assert.doesNotMatch(controlsSrc, /\bfetch\s*\(|node:http|node:https|axios|nodemailer|twilio/);

  const invPageSrc = fs.readFileSync(
    path.resolve(process.cwd(), "client/src/pages/dashboard/inventory.tsx"),
    "utf8"
  );
  assert.match(invPageSrc, /ProcurementAnalyticsTab/);
});
