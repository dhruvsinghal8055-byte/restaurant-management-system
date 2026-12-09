import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  computeOnlineOrderingAnalytics,
  DEFAULT_ONLINE_ORDERING_CONFIG,
  isStorefrontOpenAt,
  resolveOnlineEstimatedReadyAt,
  validateDeliveryAndComputeFee,
} from "../server/online-ordering-routes";

test("Online ordering pickup computes zero delivery fee and exact total", () => {
  const res = validateDeliveryAndComputeFee({
    orderType: "pickup",
    subtotalMinor: BigInt(2500),
    taxAmountMinor: BigInt(250),
    decimals: 2,
    config: { ...DEFAULT_ONLINE_ORDERING_CONFIG, deliveryFee: "4.50" },
    deliveryAddress: null,
  });

  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.deliveryFeeMinor, BigInt(0));
    assert.equal(res.deliveryFee, "0.00");
    assert.equal(res.totalMinor, BigInt(2750));
    assert.equal(res.formattedAddress, null);
  }
});

test("Online ordering delivery validates required address, minimum order, and fee arithmetic", () => {
  const missingAddr = validateDeliveryAndComputeFee({
    orderType: "delivery",
    subtotalMinor: BigInt(2500),
    taxAmountMinor: BigInt(250),
    decimals: 2,
    config: { ...DEFAULT_ONLINE_ORDERING_CONFIG, deliveryFee: "4.50" },
    deliveryAddress: { street: "123 Main St", city: "", postalCode: "10001" },
  });
  assert.equal(missingAddr.ok, false);
  if (!missingAddr.ok) {
    assert.equal(missingAddr.status, 400);
  }

  const belowMin = validateDeliveryAndComputeFee({
    orderType: "delivery",
    subtotalMinor: BigInt(1000),
    taxAmountMinor: BigInt(100),
    decimals: 2,
    config: { ...DEFAULT_ONLINE_ORDERING_CONFIG, deliveryFee: "4.50", minDeliveryOrder: "15.00" },
    deliveryAddress: { street: "123 Main St", city: "New York", postalCode: "10001" },
  });
  assert.equal(belowMin.ok, false);
  if (!belowMin.ok) {
    assert.equal(belowMin.status, 400);
  }

  const valid = validateDeliveryAndComputeFee({
    orderType: "delivery",
    subtotalMinor: BigInt(2500),
    taxAmountMinor: BigInt(250),
    decimals: 2,
    config: { ...DEFAULT_ONLINE_ORDERING_CONFIG, deliveryFee: "4.50", minDeliveryOrder: "15.00" },
    deliveryAddress: {
      street: "123 Main St",
      apartment: "Apt 4B",
      city: "New York",
      postalCode: "10001",
    },
  });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.deliveryFeeMinor, BigInt(450));
    assert.equal(valid.deliveryFee, "4.50");
    assert.equal(valid.totalMinor, BigInt(3200));
    assert.equal(valid.formattedAddress, "123 Main St, Apt 4B, New York 10001");
  }
});

test("Online ordering routes enforce tenant slug resolution, CRM linking, stock guards, KDS emit, and cash safety", () => {
  const routesSrc = fs.readFileSync(
    path.resolve("server/online-ordering-routes.ts"),
    "utf8"
  );
  assert.match(routesSrc, /resolveTenantBySlug/);
  assert.match(routesSrc, /resolveOrderCustomerLink/);
  assert.match(routesSrc, /validateOrderStockInTx/);
  assert.match(routesSrc, /source:\s*"online"/);
  assert.match(routesSrc, /manual_card/);
  assert.match(routesSrc, /emit\("order:new"/);

  const appSrc = fs.readFileSync(path.resolve("client/src/App.tsx"), "utf8");
  assert.match(appSrc, /path="\/store\/:tenantSlug"/);
});

test("Online ordering M2 settings, public tracking, and dispatch RBAC/UI wiring", () => {
  const onlineRoutesSrc = fs.readFileSync(
    path.resolve("server/online-ordering-routes.ts"),
    "utf8"
  );
  assert.match(onlineRoutesSrc, /\/api\/restaurants\/:restaurantId\/online-ordering\/settings/);
  assert.match(onlineRoutesSrc, /requirePermission\("settings:update"\)/);
  assert.match(onlineRoutesSrc, /\/api\/restaurants\/:restaurantId\/orders\/:orderId\/dispatch/);
  assert.match(onlineRoutesSrc, /requirePermission\("orders:update", "orders:update:status"\)/);

  const routesSrc = fs.readFileSync(path.resolve("server/routes.ts"), "utf8");
  assert.match(routesSrc, /\["qr", "online"\]\.includes\(order\.source \|\| ""\)/);
  assert.match(routesSrc, /deliveryFee:\s*\(latestPayment\?\.metadata as any\)\?\.deliveryFee/);

  const settingsSrc = fs.readFileSync(
    path.resolve("client/src/pages/dashboard/settings.tsx"),
    "utf8"
  );
  assert.match(settingsSrc, /OnlineOrderingSettingsCard/);
  assert.match(settingsSrc, /online-ordering\/settings/);

  const statusSrc = fs.readFileSync(
    path.resolve("client/src/pages/qr/status/[orderId].tsx"),
    "utf8"
  );
  assert.match(statusSrc, /badge-online-order-type/);
  assert.match(statusSrc, /card-online-delivery-details/);

  const ordersSrc = fs.readFileSync(
    path.resolve("client/src/pages/pos/orders.tsx"),
    "utf8"
  );
  assert.match(ordersSrc, /dispatchOnlineOrderMutation/);
  assert.match(ordersSrc, /button-dispatch-order-/);
});

test("Online ordering M3 operating hours, cutoffs, scheduling, and channel analytics", () => {
  const hoursConfig = {
    ...DEFAULT_ONLINE_ORDERING_CONFIG,
    operatingHoursEnabled: true,
    openTime: "09:00",
    closeTime: "22:00",
    cutoffMinutesBeforeClose: 15,
    estimatedPrepMinutes: 20,
    schedulingEnabled: true,
  };

  // 18:00 UTC = 13:00 America/New_York (EST, UTC-5) -> open
  const openUtc = new Date("2026-12-10T18:00:00Z");
  assert.equal(isStorefrontOpenAt(hoursConfig, openUtc, "America/New_York").open, true);

  // 02:50 UTC = 21:50 America/New_York -> after 21:45 cutoff -> closed
  const pastCutoffUtc = new Date("2026-12-10T02:50:00Z");
  assert.equal(isStorefrontOpenAt(hoursConfig, pastCutoffUtc, "America/New_York").open, false);

  // Immediate ASAP preserves immediate ordering when open
  const asapRes = resolveOnlineEstimatedReadyAt({
    scheduledFor: undefined,
    config: hoursConfig,
    timezone: "America/New_York",
    now: openUtc,
  });
  assert.equal(asapRes.ok, true);
  if (asapRes.ok) {
    assert.equal(asapRes.isScheduled, false);
    assert.equal(asapRes.estimatedReadyAt.getTime(), openUtc.getTime() + 20 * 60 * 1000);
  }

  // Scheduled slot within prep window is rejected
  const tooSoon = resolveOnlineEstimatedReadyAt({
    scheduledFor: new Date(openUtc.getTime() + 5 * 60 * 1000).toISOString(),
    config: hoursConfig,
    timezone: "America/New_York",
    now: openUtc,
  });
  assert.equal(tooSoon.ok, false);

  // Valid scheduled slot 2 hours ahead succeeds
  const validSlot = new Date(openUtc.getTime() + 2 * 60 * 60 * 1000);
  const schedRes = resolveOnlineEstimatedReadyAt({
    scheduledFor: validSlot.toISOString(),
    config: hoursConfig,
    timezone: "America/New_York",
    now: openUtc,
  });
  assert.equal(schedRes.ok, true);
  if (schedRes.ok) {
    assert.equal(schedRes.isScheduled, true);
    assert.equal(schedRes.estimatedReadyAt.getTime(), validSlot.getTime());
  }

  // Pickup vs delivery analytics
  const analytics = computeOnlineOrderingAnalytics(
    [
      { orderType: "pickup", status: "completed", total: "15.50", notes: "Online Pickup" },
      { orderType: "delivery", status: "served", total: "32.00", notes: "Scheduled: 2026-12-10T20:00:00Z" },
      { orderType: "delivery", status: "cancelled", total: "99.00", notes: null },
    ],
    2
  );
  assert.equal(analytics.totalOrders, 2);
  assert.equal(analytics.pickupOrders, 1);
  assert.equal(analytics.deliveryOrders, 1);
  assert.equal(analytics.cancelledOrders, 1);
  assert.equal(analytics.scheduledOrders, 1);
  assert.equal(analytics.pickupRevenue, "15.50");
  assert.equal(analytics.deliveryRevenue, "32.00");
  assert.equal(analytics.totalRevenue, "47.50");

  const onlineRoutesSrc = fs.readFileSync(
    path.resolve("server/online-ordering-routes.ts"),
    "utf8"
  );
  assert.match(onlineRoutesSrc, /\/api\/restaurants\/:restaurantId\/online-ordering\/analytics/);

  const settingsSrc = fs.readFileSync(
    path.resolve("client/src/pages/dashboard/settings.tsx"),
    "utf8"
  );
  assert.match(settingsSrc, /card-online-analytics/);

  const storeSrc = fs.readFileSync(
    path.resolve("client/src/pages/store/online-storefront.tsx"),
    "utf8"
  );
  assert.match(storeSrc, /button-store-timing-scheduled/);
});
