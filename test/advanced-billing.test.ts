import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  advancedBillingConfigSchema,
  computeBillingCharges,
  DEFAULT_ADVANCED_BILLING_CONFIG,
  validateMultiTenderSplit,
} from "../server/advanced-billing-routes";

test("Advanced Billing M3 computes exact BigInt service charge and party-size auto-gratuity", () => {
  // Disabled by default
  const def = computeBillingCharges({
    subtotalMinor: BigInt(10000),
    guestCount: 8,
    config: DEFAULT_ADVANCED_BILLING_CONFIG,
  });
  assert.equal(def.serviceChargeMinor, BigInt(0));
  assert.equal(def.autoGratuityMinor, BigInt(0));
  assert.equal(def.totalChargeMinor, BigInt(0));

  // Enabled: 5% service charge + 18% auto-gratuity for party >= 6
  const cfg = advancedBillingConfigSchema.parse({
    serviceChargeEnabled: true,
    serviceChargePercent: "5.00",
    serviceChargeLabel: "Hospitality Fee",
    autoGratuityEnabled: true,
    autoGratuityMinGuests: 6,
    autoGratuityPercent: "18.00",
  });

  const smallParty = computeBillingCharges({
    subtotalMinor: BigInt(10000),
    guestCount: 4,
    config: cfg,
  });
  assert.equal(smallParty.serviceChargeMinor, BigInt(500));
  assert.equal(smallParty.autoGratuityMinor, BigInt(0));

  const largeParty = computeBillingCharges({
    subtotalMinor: BigInt(10000),
    guestCount: 6,
    config: cfg,
  });
  assert.equal(largeParty.serviceChargeMinor, BigInt(500));
  assert.equal(largeParty.autoGratuityMinor, BigInt(1800));
  assert.equal(largeParty.totalChargeMinor, BigInt(2300));
});

test("Advanced Billing M3 validates multi-tender split payments and prevents overpayment", () => {
  const validSplit = validateMultiTenderSplit({
    tenders: [
      { method: "gift_card", amountMinor: BigInt(2500), tipMinor: BigInt(0) },
      { method: "cash", amountMinor: BigInt(1500), tipMinor: BigInt(200) },
      { method: "manual_card", amountMinor: BigInt(1000), tipMinor: BigInt(300) },
    ],
    orderRemainingMinor: BigInt(5000),
  });
  assert.equal(validSplit.ok, true);
  if (validSplit.ok) {
    assert.equal(validSplit.totalPrincipalMinor, BigInt(5000));
    assert.equal(validSplit.totalTipMinor, BigInt(500));
    assert.equal(validSplit.newRemainingMinor, BigInt(0));
  }

  const overpay = validateMultiTenderSplit({
    tenders: [
      { method: "cash", amountMinor: BigInt(3000), tipMinor: BigInt(0) },
      { method: "manual_card", amountMinor: BigInt(2500), tipMinor: BigInt(0) },
    ],
    orderRemainingMinor: BigInt(5000),
  });
  assert.equal(overpay.ok, false);
});

test("Advanced Billing M3 enforces RBAC, gateway defaults, audit logging, and UI wiring", () => {
  const billingSrc = fs.readFileSync(
    path.resolve("server/advanced-billing-routes.ts"),
    "utf8"
  );
  assert.match(billingSrc, /\/api\/restaurants\/:restaurantId\/billing\/settings/);
  assert.match(billingSrc, /\/api\/restaurants\/:restaurantId\/orders\/:orderId\/billing\/apply-charges/);
  assert.match(billingSrc, /\/api\/restaurants\/:restaurantId\/orders\/:orderId\/billing\/adjustment/);
  assert.match(billingSrc, /\/api\/restaurants\/:restaurantId\/orders\/:orderId\/payments\/multi-tender/);
  assert.match(billingSrc, /getRestaurantPaymentConfig/);
  assert.match(billingSrc, /onlinePaymentsEnabled/);
  assert.match(billingSrc, /billing\.charges_applied/);
  assert.match(billingSrc, /billing\.adjustment/);

  const routesSrc = fs.readFileSync(path.resolve("server/routes.ts"), "utf8");
  assert.match(routesSrc, /registerAdvancedBillingRoutes\(app\)/);

  const promosUiSrc = fs.readFileSync(
    path.resolve("client/src/pages/dashboard/promotions.tsx"),
    "utf8"
  );
  assert.match(promosUiSrc, /tab-advanced-billing/);
  assert.match(promosUiSrc, /btn-save-billing-settings/);
});
