import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  computeGiftCardRedemption,
  computeGiftCardRefund,
  generateGiftCardCode,
} from "../server/gift-cards-service";

test("Gift Cards M2 computes exact BigInt partial and full depletion redemptions", () => {
  // Partial redemption: $50.00 card on $30.00 order -> redeems $30.00, $20.00 left, stays active
  const partial = computeGiftCardRedemption({
    currentBalanceMinor: BigInt(5000),
    orderRemainingMinor: BigInt(3000),
    status: "active",
  });
  assert.equal(partial.ok, true);
  if (partial.ok) {
    assert.equal(partial.redeemedMinor, BigInt(3000));
    assert.equal(partial.newBalanceMinor, BigInt(2000));
    assert.equal(partial.newStatus, "active");
  }

  // Full depletion: $20.00 card on $35.00 order -> redeems $20.00, $0.00 left, becomes depleted
  const full = computeGiftCardRedemption({
    currentBalanceMinor: BigInt(2000),
    orderRemainingMinor: BigInt(3500),
    status: "active",
  });
  assert.equal(full.ok, true);
  if (full.ok) {
    assert.equal(full.redeemedMinor, BigInt(2000));
    assert.equal(full.newBalanceMinor, BigInt(0));
    assert.equal(full.newStatus, "depleted");
  }
});

test("Gift Cards M2 prevents overspending, unactivated, expired, and over-refunding", () => {
  const unactivated = computeGiftCardRedemption({
    currentBalanceMinor: BigInt(5000),
    orderRemainingMinor: BigInt(2000),
    status: "issued",
  });
  assert.equal(unactivated.ok, false);

  const overspend = computeGiftCardRedemption({
    currentBalanceMinor: BigInt(1500),
    orderRemainingMinor: BigInt(5000),
    requestedAmountMinor: BigInt(2000),
    status: "active",
  });
  assert.equal(overspend.ok, false);

  const expired = computeGiftCardRedemption({
    currentBalanceMinor: BigInt(5000),
    orderRemainingMinor: BigInt(2000),
    status: "active",
    expiresAt: new Date("2020-01-01T00:00:00Z"),
    now: new Date("2026-12-10T12:00:00Z"),
  });
  assert.equal(expired.ok, false);

  // Refund within initial balance reactivates depleted card
  const validRefund = computeGiftCardRefund({
    currentBalanceMinor: BigInt(0),
    initialBalanceMinor: BigInt(5000),
    refundMinor: BigInt(1500),
    status: "depleted",
  });
  assert.equal(validRefund.ok, true);
  if (validRefund.ok) {
    assert.equal(validRefund.newBalanceMinor, BigInt(1500));
    assert.equal(validRefund.newStatus, "active");
  }

  // Refund exceeding initial balance is blocked
  const overRefund = computeGiftCardRefund({
    currentBalanceMinor: BigInt(4000),
    initialBalanceMinor: BigInt(5000),
    refundMinor: BigInt(2000),
    status: "active",
  });
  assert.equal(overRefund.ok, false);

  assert.match(generateGiftCardCode(), /^GC-[A-F0-9]{4}-[A-F0-9]{4}$/);
});

test("Gift Cards M2 verifies migration 0022 immutability trigger, checkout integration, and UI", () => {
  const migSql = fs.readFileSync(
    path.resolve("migrations/0022_gift_cards_and_ledger.sql"),
    "utf8"
  );
  assert.match(migSql, /CREATE TABLE IF NOT EXISTS gift_cards/i);
  assert.match(migSql, /CREATE TABLE IF NOT EXISTS gift_card_transactions/i);
  assert.match(migSql, /prevent_gift_card_ledger_mutation/i);
  assert.match(migSql, /gift_cards_current_balance_check/i);
  assert.match(migSql, /gift_card_transactions_idempotency_idx/i);

  const dbCompatSrc = fs.readFileSync(path.resolve("server/db-compat.ts"), "utf8");
  assert.match(dbCompatSrc, /hasGiftCardTables/);

  const routesSrc = fs.readFileSync(path.resolve("server/routes.ts"), "utf8");
  assert.match(routesSrc, /registerGiftCardRoutes\(app\)/);
  assert.match(routesSrc, /redeemGiftCardInTx/);

  const onlineSrc = fs.readFileSync(path.resolve("server/online-ordering-routes.ts"), "utf8");
  assert.match(onlineSrc, /redeemGiftCardInTx/);

  const promosUiSrc = fs.readFileSync(
    path.resolve("client/src/pages/dashboard/promotions.tsx"),
    "utf8"
  );
  assert.match(promosUiSrc, /tab-gift-cards/);

  const storeUiSrc = fs.readFileSync(
    path.resolve("client/src/pages/store/online-storefront.tsx"),
    "utf8"
  );
  assert.match(storeUiSrc, /input-store-gift-card-code/);
});
