import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  evaluatePromotionForOrder,
  isHappyHourScheduleActive,
  type PromotionRuleInput,
} from "../server/promotions-service";
import { computePromotionDiscountAttribution } from "../server/reporting-routes";

function makePromo(overrides: Partial<PromotionRuleInput> = {}): PromotionRuleInput {
  return {
    id: "promo-1",
    restaurantId: "rest-1",
    name: "Test Promo",
    promoType: "coupon",
    code: "SAVE15",
    discountType: "percentage",
    discountValue: "15.00",
    maxDiscountAmount: null,
    minOrderAmount: "0.00",
    scope: "order",
    eligibleItemIds: [],
    eligibleCategoryIds: [],
    eligibleChannels: ["pos", "qr", "online"],
    daysOfWeek: [],
    happyHourStart: null,
    happyHourEnd: null,
    startsAt: null,
    endsAt: null,
    maxUses: null,
    usedCount: 0,
    isActive: true,
    ...overrides,
  };
}

test("Promotions M1 computes exact BigInt percentage and fixed discounts with caps and anti-over-discounting", () => {
  // 15% of $100.00 = $15.00 (1500 minor)
  const pct = evaluatePromotionForOrder({
    promo: makePromo({ discountType: "percentage", discountValue: "15.00", maxDiscountAmount: "12.00" }),
    channel: "pos",
    items: [{ menuItemId: "item-1", categoryId: "cat-1", subtotalMinor: BigInt(10000) }],
    orderSubtotalMinor: BigInt(10000),
    decimals: 2,
  });
  assert.equal(pct.eligible, true);
  if (pct.eligible) {
    assert.equal(pct.discountMinor, BigInt(1200)); // capped at $12.00
  }

  // Fixed $50.00 on $30.00 order with $10.00 existing loyalty discount -> capped at $20.00 remaining
  const fixed = evaluatePromotionForOrder({
    promo: makePromo({ discountType: "fixed", discountValue: "50.00" }),
    channel: "online",
    items: [{ menuItemId: "item-1", categoryId: "cat-1", subtotalMinor: BigInt(3000) }],
    orderSubtotalMinor: BigInt(3000),
    existingDiscountMinor: BigInt(1000),
    maxOrderRedeemableMinor: BigInt(3000),
    decimals: 2,
  });
  assert.equal(fixed.eligible, true);
  if (fixed.eligible) {
    assert.equal(fixed.discountMinor, BigInt(2000));
  }
});

test("Promotions M1 enforces item, category, channel, min order, usage limits, and expiry", () => {
  // Channel restriction
  const wrongChannel = evaluatePromotionForOrder({
    promo: makePromo({ eligibleChannels: ["online"] }),
    channel: "qr",
    items: [{ menuItemId: "item-1", categoryId: "cat-1", subtotalMinor: BigInt(5000) }],
    orderSubtotalMinor: BigInt(5000),
    decimals: 2,
  });
  assert.equal(wrongChannel.eligible, false);

  // Item scope applies only to eligible item subtotal
  const itemScoped = evaluatePromotionForOrder({
    promo: makePromo({
      scope: "item",
      eligibleItemIds: ["item-2"],
      discountType: "percentage",
      discountValue: "20.00",
    }),
    channel: "qr",
    items: [
      { menuItemId: "item-1", categoryId: "cat-1", subtotalMinor: BigInt(4000) },
      { menuItemId: "item-2", categoryId: "cat-2", subtotalMinor: BigInt(2000) },
    ],
    orderSubtotalMinor: BigInt(6000),
    decimals: 2,
  });
  assert.equal(itemScoped.eligible, true);
  if (itemScoped.eligible) {
    assert.equal(itemScoped.discountMinor, BigInt(400)); // 20% of 2000
  }

  // Usage limit & expiry
  const exhausted = evaluatePromotionForOrder({
    promo: makePromo({ maxUses: 5, usedCount: 5 }),
    channel: "pos",
    items: [{ menuItemId: "item-1", subtotalMinor: BigInt(5000) }],
    orderSubtotalMinor: BigInt(5000),
    decimals: 2,
  });
  assert.equal(exhausted.eligible, false);

  const expired = evaluatePromotionForOrder({
    promo: makePromo({ endsAt: new Date("2020-01-01T00:00:00Z") }),
    channel: "pos",
    items: [{ menuItemId: "item-1", subtotalMinor: BigInt(5000) }],
    orderSubtotalMinor: BigInt(5000),
    now: new Date("2026-12-10T12:00:00Z"),
    decimals: 2,
  });
  assert.equal(expired.eligible, false);
});

test("Promotions M1 evaluates timezone-aware happy-hour schedules", () => {
  // 2026-12-10T20:30:00Z is Thursday 15:30 in America/New_York (UTC-5)
  const inside = isHappyHourScheduleActive({
    daysOfWeek: [4], // Thursday
    happyHourStart: "15:00",
    happyHourEnd: "18:00",
    now: new Date("2026-12-10T20:30:00Z"),
    timezone: "America/New_York",
  });
  assert.equal(inside, true);

  const outside = isHappyHourScheduleActive({
    daysOfWeek: [4],
    happyHourStart: "15:00",
    happyHourEnd: "18:00",
    now: new Date("2026-12-10T20:30:00Z"),
    timezone: "Asia/Kolkata", // 2026-12-11 02:00 IST (Friday)
  });
  assert.equal(outside, false);
});

test("Promotions M1 computes discount attribution and verifies migration 0021, routes, and UI", () => {
  const attribution = computePromotionDiscountAttribution({
    redemptions: [
      {
        promotionId: "p1",
        promotionName: "Happy Hour",
        promoType: "happy_hour",
        code: null,
        channel: "pos",
        discountAmount: "12.50",
      },
      {
        promotionId: "p1",
        promotionName: "Happy Hour",
        promoType: "happy_hour",
        code: null,
        channel: "qr",
        discountAmount: "7.50",
      },
    ],
    decimals: 2,
  });

  assert.equal(attribution.totalRedemptions, 2);
  assert.equal(attribution.totalPromoDiscount, "20.00");
  assert.equal(attribution.byPromotion[0].redemptionsCount, 2);
  assert.deepEqual(attribution.byPromotion[0].channels, ["pos", "qr"]);

  const migSql = fs.readFileSync(path.resolve("migrations/0021_promotions_and_coupons.sql"), "utf8");
  assert.match(migSql, /CREATE TABLE IF NOT EXISTS promotions/i);
  assert.match(migSql, /CREATE TABLE IF NOT EXISTS promotion_redemptions/i);
  assert.match(migSql, /promotion_redemptions_order_unique_idx/i);

  const dbCompatSrc = fs.readFileSync(path.resolve("server/db-compat.ts"), "utf8");
  assert.match(dbCompatSrc, /hasPromotionTables/);

  const routesSrc = fs.readFileSync(path.resolve("server/routes.ts"), "utf8");
  assert.match(routesSrc, /registerPromotionsRoutes\(app\)/);
  assert.match(routesSrc, /applyOrderPromotionInTx/);

  const onlineSrc = fs.readFileSync(path.resolve("server/online-ordering-routes.ts"), "utf8");
  assert.match(onlineSrc, /applyOrderPromotionInTx/);

  const appSrc = fs.readFileSync(path.resolve("client/src/App.tsx"), "utf8");
  assert.match(appSrc, /path="\/dashboard\/promotions"/);
});
