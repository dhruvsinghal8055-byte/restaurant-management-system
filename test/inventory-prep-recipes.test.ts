import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  computeScaledQtyMinor2,
  computeUnitCostFromTotalMinor2,
  computeYieldVariance,
} from "../server/inventory/prep-recipes";

test("Inventory M3 - scaled production, cost roll-up, and yield variance use exact BigInt arithmetic", () => {
  // 0.50 partial batch of 3.50 kg ingredient -> 1.75 kg
  const scaled = computeScaledQtyMinor2(BigInt(350), BigInt(50));
  assert.equal(scaled, BigInt(175));

  // Total ingredient cost ₹250.00 (25000n) / actual yield 4.00 litre (400n) -> ₹62.50/litre (6250n)
  const unitCost = computeUnitCostFromTotalMinor2(BigInt(25000), BigInt(400));
  assert.equal(unitCost, BigInt(6250));

  // Loss scenario: expected 5.00, actual 4.25 -> variance -0.75, loss 0.75
  const loss = computeYieldVariance(BigInt(500), BigInt(425));
  assert.deepEqual(loss, {
    expectedYield: "5.00",
    actualYield: "4.25",
    yieldVariance: "-0.75",
    productionLossQty: "0.75",
  });

  // Gain scenario: expected 5.00, actual 5.50 -> variance 0.50, loss 0.00
  const gain = computeYieldVariance(BigInt(500), BigInt(550));
  assert.deepEqual(gain, {
    expectedYield: "5.00",
    actualYield: "5.50",
    yieldVariance: "0.50",
    productionLossQty: "0.00",
  });
});

test("Inventory M3 - migration 0015, journal, routes, and UI wiring", () => {
  const journal = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), "migrations/meta/_journal.json"), "utf8")
  );
  assert.equal(
    journal.entries.some(
      (e: { idx: number; tag: string }) => e.idx === 12 && e.tag === "0015_prep_recipes_and_production"
    ),
    true
  );

  const migSql = fs.readFileSync(
    path.resolve(process.cwd(), "migrations/0015_prep_recipes_and_production.sql"),
    "utf8"
  );
  assert.match(migSql, /CREATE TABLE IF NOT EXISTS "prep_recipes"/);
  assert.match(migSql, /CREATE TABLE IF NOT EXISTS "prep_recipe_ingredients"/);
  assert.match(migSql, /CREATE TABLE IF NOT EXISTS "prep_production_logs"/);
  assert.match(migSql, /CREATE TABLE IF NOT EXISTS "prep_production_ingredients"/);
  assert.match(migSql, /prep_recipes_target_item_tenant_fk/);
  assert.match(migSql, /prep_production_logs_idempotency_idx/);

  const routeSrc = fs.readFileSync(
    path.resolve(process.cwd(), "server/inventory/prep-routes.ts"),
    "utf8"
  );
  assert.match(routeSrc, /requireRestaurantAccess/);
  assert.match(routeSrc, /requirePermission\(/);
  assert.match(routeSrc, /isInventoryEnabled/);

  const mainRoutesSrc = fs.readFileSync(path.resolve(process.cwd(), "server/routes.ts"), "utf8");
  assert.match(mainRoutesSrc, /registerPrepRoutes\(app\)/);

  const uiSrc = fs.readFileSync(
    path.resolve(process.cwd(), "client/src/pages/dashboard/recipe-costing.tsx"),
    "utf8"
  );
  assert.match(uiSrc, /PrepRecipesTab/);
});
