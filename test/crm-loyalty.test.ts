import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  awardPointsForCompletedOrder,
  computePointsEarned,
  computeRedemptionPreview,
  DEFAULT_LOYALTY_SETTINGS,
  resolveCustomerTier,
  reversePointsForCancellation,
} from "../server/loyalty-service";

test("CRM Loyalty - disabled by default and points calculation rules", () => {
  assert.equal(DEFAULT_LOYALTY_SETTINGS.enabled, false);

  assert.equal(computePointsEarned(50, 1, 0), 50);
  assert.equal(computePointsEarned(49.99, 1, 50), 0, "Below minQualifyingSpend earns 0");
  assert.equal(computePointsEarned(105.75, 2, 10), 211, "Floors fractional points");
  assert.equal(computePointsEarned(0, 1, 0), 0);
});

test("CRM Loyalty - tier progression helper", () => {
  assert.deepEqual(resolveCustomerTier(0), {
    tier: "Bronze",
    nextTier: "Silver",
    pointsToNextTier: 500,
  });
  assert.deepEqual(resolveCustomerTier(500), {
    tier: "Silver",
    nextTier: "Gold",
    pointsToNextTier: 1000,
  });
  assert.deepEqual(resolveCustomerTier(2000), {
    tier: "Gold",
    nextTier: null,
    pointsToNextTier: 0,
  });
});

test("CRM Loyalty - redemption preview enforces enabled flag, balance, min points, and max % cap", () => {
  const disabled = computeRedemptionPreview({
    enabled: false,
    availableBalance: 200,
    requestedPoints: 50,
    orderTotalMinor: BigInt(10000),
    decimals: 2,
    redemptionValuePerPoint: 0.1,
    minRedeemPoints: 10,
    maxRedeemPercent: 50,
  });
  assert.equal(disabled.valid, false);

  const insufficient = computeRedemptionPreview({
    enabled: true,
    availableBalance: 20,
    requestedPoints: 50,
    orderTotalMinor: BigInt(10000),
    decimals: 2,
    redemptionValuePerPoint: 0.1,
    minRedeemPoints: 10,
    maxRedeemPercent: 50,
  });
  assert.equal(insufficient.valid, false);

  const capped = computeRedemptionPreview({
    enabled: true,
    availableBalance: 1000,
    requestedPoints: 800,
    orderTotalMinor: BigInt(10000), // 100.00, 50% max = 50.00 = 500 pts @ 0.10/pt
    decimals: 2,
    redemptionValuePerPoint: 0.1,
    minRedeemPoints: 10,
    maxRedeemPercent: 50,
  });
  assert.equal(capped.valid, true);
  if (capped.valid) {
    assert.equal(capped.pointsToRedeem, 500);
    assert.equal(capped.discountFormatted, "50.00");
    assert.equal(capped.finalTotalFormatted, "50.00");
  }
});

test("CRM Loyalty - migration 0011 constraints, journal, and route/UI wiring", () => {
  const journal = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), "migrations/meta/_journal.json"), "utf8")
  );
  assert.equal(
    journal.entries.some((e: { idx: number; tag: string }) => e.idx === 8 && e.tag === "0011_loyalty_points"),
    true
  );

  const migSql = fs.readFileSync(
    path.resolve(process.cwd(), "migrations/0011_loyalty_points.sql"),
    "utf8"
  );
  assert.match(migSql, /"enabled" boolean NOT NULL DEFAULT false/);
  assert.match(migSql, /customers_loyalty_balance_nonneg_chk/);
  assert.match(migSql, /loyalty_tx_restaurant_idempotency_uq/);
  assert.match(migSql, /loyalty_tx_customer_tenant_fk/);

  const routesSrc = fs.readFileSync(path.resolve(process.cwd(), "server/routes.ts"), "utf8");
  assert.match(routesSrc, /registerLoyaltyRoutes\(app\)/);
  assert.match(routesSrc, /redeemPointsForOrder\(/);
  assert.match(routesSrc, /awardPointsForCompletedOrder\(/);
  assert.match(routesSrc, /reversePointsForCancellation\(/);
  assert.match(routesSrc, /reversePointsForRefund\(/);

  const pickerSrc = fs.readFileSync(
    path.resolve(process.cwd(), "client/src/components/pos/pos-customer-picker.tsx"),
    "utf8"
  );
  assert.match(pickerSrc, /pos-loyalty-redemption-box/);
  assert.match(pickerSrc, /text-pos-loyalty-discount/);

  const custPageSrc = fs.readFileSync(
    path.resolve(process.cwd(), "client/src/pages/dashboard/customers.tsx"),
    "utf8"
  );
  assert.match(custPageSrc, /button-loyalty-settings/);
  assert.match(custPageSrc, /switch-loyalty-enabled/);

  const loyaltyRoutesSrc = fs.readFileSync(
    path.resolve(process.cwd(), "server/loyalty-routes.ts"),
    "utf8"
  );
  assert.doesNotMatch(loyaltyRoutesSrc, /resolveTenantFromToken/);
  assert.match(loyaltyRoutesSrc, /requirePermission\("settings:update"\)/);
  assert.doesNotMatch(loyaltyRoutesSrc, /app\.(patch|delete)\(.*loyalty_transactions/i);
  assert.match(migSql, /trg_loyalty_transactions_immutable/);
});

test("CRM Loyalty - unpaid orders earn 0 points and cancellation avoids double-reversal after refund", async () => {
  const unpaidRes = await awardPointsForCompletedOrder(
    {
      _getMockCapabilities: () => ({ hasLoyaltyTables: true, hasCustomerLoyaltyColumns: true }),
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [{ enabled: true, pointsPerUnit: "1.0000", minQualifyingSpend: "0.00" }],
          }),
        }),
      }),
    },
    {
      restaurantId: "r1",
      orderId: "o1",
      customerId: "c1",
      orderTotal: "50.00",
      paidAmount: "0.00",
      decimals: 2,
    }
  );
  assert.equal(unpaidRes.awarded, 0, "Unpaid orders must never earn loyalty points");

  // Simulate order that earned 100 pts, had 40 pts reversed via partial refund, then cancelled:
  // reversePointsForCancellation should only claw back 60 pts (100 - 40), not 100.
  const insertedDeltas: number[] = [];
  let updatedBalance: number | null = null;
  const mockTx = {
    _getMockCapabilities: () => ({ hasLoyaltyTables: true, hasCustomerLoyaltyColumns: true }),
    select() {
      return {
        from() {
          return {
            where: async () => [
              { id: "t1", type: "earned", pointsDelta: 100, idempotencyKey: "earn:o1" },
              { id: "t2", type: "reversed", pointsDelta: -40, idempotencyKey: "refund:rf1" },
            ],
          };
        },
      };
    },
    execute: async () => ({ rows: [{ loyalty_points_balance: 80 }] }),
    update() {
      return {
        set(vals: any) {
          updatedBalance = vals.loyaltyPointsBalance;
          return { where: async () => [] };
        },
      };
    },
    insert() {
      return {
        values: async (vals: any) => {
          insertedDeltas.push(vals.pointsDelta);
        },
      };
    },
  };

  await reversePointsForCancellation(mockTx, {
    restaurantId: "r1",
    orderId: "o1",
    customerId: "c1",
  });

  assert.deepEqual(insertedDeltas, [-60]);
  assert.equal(updatedBalance, 20);
});
