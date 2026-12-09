import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { isBatchExpired, planFefoDeduction } from "../server/inventory/batches";

test("Inventory M2 - FEFO consumes earliest-expiring valid batches first and never consumes expired stock", () => {
  const nowMs = Date.parse("2026-12-09T12:00:00Z");

  const batches = [
    {
      id: "b_expired",
      batchNumber: "LOT-EXP",
      remainingQuantity: "10.00",
      receivedAt: "2026-12-01T00:00:00Z",
      expiryDate: "2026-12-08T00:00:00Z", // expired
    },
    {
      id: "b_later",
      batchNumber: "LOT-LATER",
      remainingQuantity: "5.00",
      receivedAt: "2026-12-03T00:00:00Z",
      expiryDate: "2026-12-20T00:00:00Z",
    },
    {
      id: "b_sooner",
      batchNumber: "LOT-SOONER",
      remainingQuantity: "4.00",
      receivedAt: "2026-12-04T00:00:00Z",
      expiryDate: "2026-12-12T00:00:00Z", // earliest valid expiry
    },
    {
      id: "b_no_exp",
      batchNumber: "LOT-NOEXP",
      remainingQuantity: "3.00",
      receivedAt: "2026-12-02T00:00:00Z",
      expiryDate: null,
    },
  ];

  // Deduct 7.00 -> 4.00 from LOT-SOONER, 3.00 from LOT-LATER; LOT-EXP untouched
  const plan = planFefoDeduction(batches, BigInt(700), nowMs);
  assert.equal(plan.allocatedMinor2, BigInt(700));
  assert.equal(plan.unbatchedMinor2, BigInt(0));
  assert.equal(plan.expiredSkippedMinor2, BigInt(1000));
  assert.deepEqual(
    plan.allocations.map((a) => ({
      batchId: a.batchId,
      deducted: a.deductedMinor2.toString(),
      newRem: a.newRemainingMinor2.toString(),
    })),
    [
      { batchId: "b_sooner", deducted: "400", newRem: "0" },
      { batchId: "b_later", deducted: "300", newRem: "200" },
    ]
  );

  // When ONLY expired stock remains, FEFO sale must NOT consume expired batch
  const onlyExpiredPlan = planFefoDeduction([batches[0]], BigInt(200), nowMs);
  assert.equal(onlyExpiredPlan.allocations.length, 0);
  assert.equal(onlyExpiredPlan.allocatedMinor2, BigInt(0));
  assert.equal(onlyExpiredPlan.unbatchedMinor2, BigInt(200));
  assert.equal(onlyExpiredPlan.expiredSkippedMinor2, BigInt(1000));

  // When waste disposal explicitly includes expired stock first, it consumes expired batch
  const wasteExpiredPlan = planFefoDeduction(batches, BigInt(600), nowMs, {
    includeExpiredFirst: true,
  });
  assert.equal(wasteExpiredPlan.allocations[0]?.batchId, "b_expired");
  assert.equal(wasteExpiredPlan.allocations[0]?.deductedMinor2, BigInt(600));
  assert.equal(isBatchExpired("2026-12-08T00:00:00Z", nowMs), true);
  assert.equal(isBatchExpired("2026-12-20T00:00:00Z", nowMs), false);
});

test("Inventory M2 - migration 0014, journal, routes, and UI wiring", () => {
  const journal = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), "migrations/meta/_journal.json"), "utf8")
  );
  assert.equal(
    journal.entries.some(
      (e: { idx: number; tag: string }) => e.idx === 11 && e.tag === "0014_inventory_batches_and_expiry"
    ),
    true
  );

  const migSql = fs.readFileSync(
    path.resolve(process.cwd(), "migrations/0014_inventory_batches_and_expiry.sql"),
    "utf8"
  );
  assert.match(migSql, /CREATE TABLE IF NOT EXISTS "inventory_batches"/);
  assert.match(migSql, /CREATE TABLE IF NOT EXISTS "inventory_batch_movements"/);
  assert.match(migSql, /inventory_batches_item_tenant_fk/);
  assert.match(migSql, /inventory_batch_movements_batch_tenant_fk/);
  assert.match(migSql, /ADD COLUMN IF NOT EXISTS "batch_id"/);

  const routeSrc = fs.readFileSync(
    path.resolve(process.cwd(), "server/inventory/batch-routes.ts"),
    "utf8"
  );
  assert.match(routeSrc, /requireRestaurantAccess/);
  assert.match(routeSrc, /requirePermission\(/);
  assert.match(routeSrc, /isInventoryEnabled/);

  const mainRoutesSrc = fs.readFileSync(path.resolve(process.cwd(), "server/routes.ts"), "utf8");
  assert.match(mainRoutesSrc, /registerBatchRoutes\(app\)/);

  const invPageSrc = fs.readFileSync(
    path.resolve(process.cwd(), "client/src/pages/dashboard/inventory.tsx"),
    "utf8"
  );
  assert.match(invPageSrc, /BatchesTab/);
});
