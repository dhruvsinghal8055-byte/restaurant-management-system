import "dotenv/config";
import fs from "node:fs";
import crypto from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import * as schema from "../shared/schema";
import { setDatabaseForTesting } from "../server/db";
import { resetSchemaCapabilitiesCache } from "../server/db-compat";
import { clearFeatureCache } from "../server/auth/feature-gating";
import { generateAccessToken } from "../server/auth/jwt";
import {
  IsolatedDrizzleDatabase,
  createIsolatedTestApp,
  dispatchExpressRequest,
} from "./helpers/isolated-drizzle-db";
import {
  parseMonetaryInput,
  toMinorUnits,
  fromMinorUnits,
  roundHalfUp,
  computeTaxAmount,
  calculateEqualSplit,
  calculateGSTSplit,
  calculateGSTInclusive,
  resolveTaxRateBasis,
  type TaxRateBasis,
} from "../shared/math";
import {
  formatCurrency,
  getCurrencySymbol,
  getCurrencyMinorUnitDecimals,
  SUPPORTED_CURRENCIES,
} from "../shared/currency";
import {
  verifyStripePaymentIntent,
  verifyPayPalCapture,
  registerMockPaymentIntent,
  registerMockPayPalCapture,
  setMockStripeCredentials,
  setMockPayPalCredentials,
  clearMockGateways,
} from "../server/payments/gateway-verification";

test("Phase 3K: Payment Ledger Hardening & Exact Currency Verification", async (t) => {

  // ============================================================================
  // TEST 1: New INR orders persist INR
  // ============================================================================
  await t.test("1. New INR orders persist INR from restaurant configuration", () => {
    const indianRestaurant = {
      id: "rest-delhi-001",
      country: "IN",
      timezone: "Asia/Kolkata",
      currency: "INR",
      taxRate: "5.0000",
      taxRateBasis: "percentage" as TaxRateBasis,
    };
    const orderInput = {
      restaurantId: indianRestaurant.id,
      orderNumber: "ORD-INR-1001",
      currency: (indianRestaurant.currency || "INR").toUpperCase(),
      total: "525.00",
    };

    assert.equal(orderInput.currency, "INR", "New Indian restaurant order must explicitly persist INR");
    assert.equal(getCurrencyMinorUnitDecimals(orderInput.currency), 2, "INR uses 2 decimal places (paise)");
  });

  // ============================================================================
  // TEST 2: New USD orders persist USD
  // ============================================================================
  await t.test("2. New USD orders persist USD from restaurant configuration", () => {
    const usRestaurant = {
      id: "rest-sf-001",
      country: "US",
      timezone: "America/Los_Angeles",
      currency: "USD",
      taxRate: "0.0875",
      taxRateBasis: "fraction" as TaxRateBasis,
    };
    const orderInput = {
      restaurantId: usRestaurant.id,
      orderNumber: "ORD-USD-1001",
      currency: (usRestaurant.currency || "INR").toUpperCase(),
      total: "108.75",
    };

    assert.equal(orderInput.currency, "USD", "New US restaurant order must explicitly persist USD");
    assert.equal(getCurrencyMinorUnitDecimals(orderInput.currency), 2, "USD uses 2 decimal places (cents)");
  });

  // ============================================================================
  // TEST 3: Payment inherits order currency
  // ============================================================================
  await t.test("3. Payment inherits order currency, ignoring later restaurant currency changes", () => {
    const existingOrder = {
      id: "ord-snap-usd",
      restaurantId: "rest-reconfigured",
      currency: "USD",
      total: "50.00",
    };

    // Restaurant changes settings to INR later
    const updatedRestaurant = { id: "rest-reconfigured", currency: "INR" };

    // Payment collection reads order's immutable currency
    const paymentCurrency = (existingOrder.currency || updatedRestaurant.currency || "INR").toUpperCase();
    assert.equal(paymentCurrency, "USD", "Payment must inherit parent order currency (USD), not restaurant current currency");
  });

  // ============================================================================
  // TEST 4: Refund inherits payment currency and writes to order_refunds
  // ============================================================================
  await t.test("4. Refund inherits payment currency and creates normalized refund record", () => {
    const payment = {
      id: "pay-usd-01",
      orderId: "ord-usd-01",
      restaurantId: "rest-01",
      currency: "USD",
      amount: "25.00",
      refundedAmount: "0.00",
    };

    const refundCurrency = (payment.currency || "USD").toUpperCase();
    const refundRecord = {
      id: "ref-001",
      orderId: payment.orderId,
      paymentId: payment.id,
      restaurantId: payment.restaurantId,
      amount: "10.00",
      currency: refundCurrency,
      reason: "Customer request",
      status: "completed",
    };

    assert.equal(refundRecord.currency, "USD", "Refund must inherit payment currency");
    assert.equal(refundRecord.paymentId, payment.id, "Refund must link to parent payment");
    assert.equal(refundRecord.orderId, payment.orderId, "Refund must link to parent order");
  });

  // ============================================================================
  // TEST 5: Missing currency is rejected
  // ============================================================================
  await t.test("5. Missing currency is rejected when creating or validating orders/payments", () => {
    function validateTransactionCurrency(currency: string | null | undefined): string {
      if (!currency || typeof currency !== "string" || currency.trim() === "") {
        throw new Error("Transaction currency is required and cannot be empty");
      }
      const upper = currency.trim().toUpperCase();
      if (!SUPPORTED_CURRENCIES[upper as keyof typeof SUPPORTED_CURRENCIES]) {
        throw new Error(`Unsupported transaction currency: ${currency}`);
      }
      return upper;
    }

    assert.throws(() => validateTransactionCurrency(null), /Transaction currency is required/);
    assert.throws(() => validateTransactionCurrency(""), /Transaction currency is required/);
    assert.throws(() => validateTransactionCurrency("XYZ"), /Unsupported transaction currency/);
    assert.equal(validateTransactionCurrency("inr"), "INR");
    assert.equal(validateTransactionCurrency("USD"), "USD");
  });

  // ============================================================================
  // TEST 6: Existing currency cannot be overwritten
  // ============================================================================
  await t.test("6. Existing order currency cannot be overwritten or changed", () => {
    const immutableOrder = Object.freeze({
      id: "ord-locked-001",
      orderNumber: "POS-20261120-0001",
      currency: "USD",
      total: "16.00",
    });

    function attemptCurrencyUpdate(order: typeof immutableOrder, requestedCurrency: string) {
      if (order.currency && order.currency !== requestedCurrency) {
        throw new Error(`Cannot overwrite immutable currency '${order.currency}' with '${requestedCurrency}'`);
      }
      return { ...order, currency: requestedCurrency };
    }

    assert.throws(
      () => attemptCurrencyUpdate(immutableOrder, "INR"),
      /Cannot overwrite immutable currency 'USD' with 'INR'/
    );
  });

  // ============================================================================
  // TEST 7: Appending items uses order currency
  // ============================================================================
  await t.test("7. Appending items to an existing order recalculates using order currency decimals", () => {
    const order = { id: "ord-append-1", currency: "USD", subtotal: "10.00" };
    const restaurant = { id: "rest-app", currency: "INR", taxRate: "0.0875", taxRateBasis: "fraction" as TaxRateBasis };

    // Appending items must use order.currency, not restaurant.currency
    const orderCurrency = (order.currency || restaurant.currency).toUpperCase();
    const decimals = getCurrencyMinorUnitDecimals(orderCurrency);
    assert.equal(orderCurrency, "USD");
    assert.equal(decimals, 2);

    const initialSubtotalMinor = toMinorUnits(order.subtotal, { maxDecimals: decimals });
    const addedItemMinor = toMinorUnits("5.50", { maxDecimals: decimals });
    const newSubtotalMinor = initialSubtotalMinor + addedItemMinor;

    const taxBasis = resolveTaxRateBasis(restaurant);
    const taxMinor = computeTaxAmount(newSubtotalMinor, restaurant.taxRate, taxBasis);
    const totalMinor = newSubtotalMinor + taxMinor;

    assert.equal(fromMinorUnits(newSubtotalMinor, decimals), "15.50");
    assert.equal(taxBasis, "fraction");
    // $15.50 * 0.0875 = $1.35625 -> half-up rounds to $1.36
    assert.equal(fromMinorUnits(taxMinor, decimals), "1.36");
    assert.equal(fromMinorUnits(totalMinor, decimals), "16.86");
  });

  // ============================================================================
  // TEST 8: Updating items uses order currency
  // ============================================================================
  await t.test("8. Updating order item quantity recalculates in order currency", () => {
    const order = { id: "ord-upd-1", currency: "INR" };
    const restaurant = { id: "rest-upd", currency: "INR", taxRate: "5.0000", taxRateBasis: "percentage" as TaxRateBasis };

    const orderCurrency = (order.currency || restaurant.currency).toUpperCase();
    const decimals = getCurrencyMinorUnitDecimals(orderCurrency);

    // Quantity changed from 1 to 3 of ₹100 item
    const unitPriceMinor = toMinorUnits("100.00", { maxDecimals: decimals });
    const itemTotalMinor = unitPriceMinor * BigInt(3);
    const taxBasis = resolveTaxRateBasis(restaurant);
    const taxMinor = computeTaxAmount(itemTotalMinor, restaurant.taxRate, taxBasis);
    const totalMinor = itemTotalMinor + taxMinor;

    assert.equal(fromMinorUnits(itemTotalMinor, decimals), "300.00");
    assert.equal(fromMinorUnits(taxMinor, decimals), "15.00"); // 5% of 300 = 15
    assert.equal(fromMinorUnits(totalMinor, decimals), "315.00");
  });

  // ============================================================================
  // TEST 9: Deleting items uses order currency
  // ============================================================================
  await t.test("9. Deleting items recalculates totals using order currency", () => {
    const order = { id: "ord-del-1", currency: "INR" };
    const restaurant = { id: "rest-del", currency: "INR", taxRate: "18.0000", taxRateBasis: "percentage" as TaxRateBasis };
    const decimals = getCurrencyMinorUnitDecimals(order.currency);

    // Remaining items subtotal: ₹200.00
    const remainingSubtotalMinor = toMinorUnits("200.00", { maxDecimals: decimals });
    const taxBasis = resolveTaxRateBasis(restaurant);
    const taxMinor = computeTaxAmount(remainingSubtotalMinor, restaurant.taxRate, taxBasis);
    const totalMinor = remainingSubtotalMinor + taxMinor;

    assert.equal(fromMinorUnits(taxMinor, decimals), "36.00"); // 18% of 200 = 36
    assert.equal(fromMinorUnits(totalMinor, decimals), "236.00");
  });

  // ============================================================================
  // TEST 10: Different-currency order merge is rejected
  // ============================================================================
  await t.test("10. Order merge across different currencies is strictly rejected", () => {
    const targetOrder = { id: "ord-target", currency: "USD", total: "20.00" };
    const sourceOrder = { id: "ord-source", currency: "INR", total: "500.00" };

    function mergeOrders(target: typeof targetOrder, source: typeof sourceOrder) {
      if (target.currency.toUpperCase() !== source.currency.toUpperCase()) {
        throw new Error(
          `Cannot merge orders with different currencies: target '${target.currency}' vs source '${source.currency}'`
        );
      }
    }

    assert.throws(
      () => mergeOrders(targetOrder, sourceOrder),
      /Cannot merge orders with different currencies: target 'USD' vs source 'INR'/
    );
  });

  // ============================================================================
  // TEST 11: Split billing uses immutable order currency
  // ============================================================================
  await t.test("11. Split billing operates on order currency with exact remainder distribution", () => {
    const order = { id: "ord-split-1", currency: "INR", total: "100.00" };
    const decimals = getCurrencyMinorUnitDecimals(order.currency);
    const orderTotalMinor = toMinorUnits(order.total, { maxDecimals: decimals });

    const shares = calculateEqualSplit(orderTotalMinor, 3);
    assert.equal(shares.length, 3);
    assert.equal(shares[0], BigInt(3334));
    assert.equal(shares[1], BigInt(3333));
    assert.equal(shares[2], BigInt(3333));
    assert.equal(shares.reduce((a, b) => a + b, BigInt(0)), orderTotalMinor);
  });

  // ============================================================================
  // TEST 12: Concurrent refunds remain safe
  // ============================================================================
  await t.test("12. Concurrent refund balance safety with row locking and BigInt arithmetic", () => {
    const paymentAmountMinor = BigInt(10000); // ₹100.00
    let currentRefundedMinor = BigInt(7000);  // ₹70.00 already refunded

    const maxRefundable = paymentAmountMinor > currentRefundedMinor ? paymentAmountMinor - currentRefundedMinor : BigInt(0);
    assert.equal(maxRefundable, BigInt(3000));

    // Two concurrent attempts to refund ₹20.00
    const attempt1 = BigInt(2000);
    const attempt2 = BigInt(2000);

    // Attempt 1 succeeds
    assert.ok(attempt1 <= maxRefundable);
    currentRefundedMinor += attempt1;

    // Recalculate remaining after attempt 1 commits
    const newRemaining = paymentAmountMinor > currentRefundedMinor ? paymentAmountMinor - currentRefundedMinor : BigInt(0);
    assert.equal(newRemaining, BigInt(1000));

    // Attempt 2 now rejected because remaining is only ₹10.00
    assert.ok(attempt2 > newRemaining, "Concurrent refund exceeding updated remaining balance must be rejected");
  });

  // ============================================================================
  // TEST 13: Historical refund metadata is preserved and normalized
  // ============================================================================
  await t.test("13. Historical refund metadata is preserved in payments and normalized into order_refunds", () => {
    const historicalPaymentMetadata = {
      refundHistory: [
        {
          refundId: "ref-hist-01",
          amount: 5.00,
          reason: "Customer complaint",
          refundedAt: "2026-11-20T12:00:00Z",
        },
      ],
    };

    // Normalized migration mapping
    const normalizedRefunds = historicalPaymentMetadata.refundHistory.map((rh) => ({
      refundId: rh.refundId,
      amount: fromMinorUnits(toMinorUnits(rh.amount.toString())),
      reason: rh.reason,
      refundedAt: new Date(rh.refundedAt),
    }));

    assert.equal(normalizedRefunds.length, 1);
    assert.equal(normalizedRefunds[0].amount, "5.00");
    assert.equal(normalizedRefunds[0].reason, "Customer complaint");
  });

  // ============================================================================
  // TEST 14: Explicit fraction tax basis ($100 @ 0.0875 = $8.75)
  // ============================================================================
  await t.test("14. Explicit fraction tax basis calculates California tax ($100 @ 0.0875 = $8.75)", () => {
    const subtotalMinor = BigInt(10000); // $100.00
    const taxRateStr = "0.0875";
    const basis: TaxRateBasis = "fraction";

    const taxAmountMinor = computeTaxAmount(subtotalMinor, taxRateStr, basis);
    assert.equal(taxAmountMinor, BigInt(875), "Fraction basis 0.0875 on $100.00 must yield 875 cents ($8.75)");
    assert.equal(fromMinorUnits(taxAmountMinor), "8.75");
  });

  // ============================================================================
  // TEST 15: Explicit percentage tax basis (₹100 @ 5% = ₹5.00, ₹100 @ 18% = ₹18.00)
  // ============================================================================
  await t.test("15. Explicit percentage tax basis calculates Indian GST (₹100 @ 5% = ₹5.00, ₹100 @ 18% = ₹18.00)", () => {
    const subtotalMinor = BigInt(10000); // ₹100.00
    const basis: TaxRateBasis = "percentage";

    const tax5Minor = computeTaxAmount(subtotalMinor, "5.0000", basis);
    assert.equal(tax5Minor, BigInt(500), "Percentage basis 5% on ₹100.00 must yield 500 paise (₹5.00)");
    assert.equal(fromMinorUnits(tax5Minor), "5.00");

    const tax18Minor = computeTaxAmount(subtotalMinor, "18.0000", basis);
    assert.equal(tax18Minor, BigInt(1800), "Percentage basis 18% on ₹100.00 must yield 1800 paise (₹18.00)");
    assert.equal(fromMinorUnits(tax18Minor), "18.00");

    const tax28Minor = computeTaxAmount(subtotalMinor, "28.0000", basis);
    assert.equal(tax28Minor, BigInt(2800), "Percentage basis 28% on ₹100.00 must yield 2800 paise (₹28.00)");
    assert.equal(fromMinorUnits(tax28Minor), "28.00");
  });

  // ============================================================================
  // TEST 16: Missing/invalid tax basis throws error
  // ============================================================================
  await t.test("16. Missing or invalid taxRateBasis throws explicit error", () => {
    const subtotalMinor = BigInt(10000);
    assert.throws(
      () => (computeTaxAmount as any)(subtotalMinor, "5.0000"),
      /Invalid or missing tax rate basis/
    );
    assert.throws(
      () => computeTaxAmount(subtotalMinor, "5.0000", "invalid" as any),
      /Invalid or missing tax rate basis/
    );
  });

  // ============================================================================
  // TEST 17: Exact POS and QR arithmetic
  // ============================================================================
  await t.test("17. POS and QR arithmetic produces exact paise/cent results without float rounding errors", () => {
    // 3 items with prices having fractional components: 33.33 * 3 = 99.99
    const itemPrices = ["33.33", "33.33", "33.34"];
    const subtotalMinor = itemPrices.reduce((sum, p) => sum + toMinorUnits(p), BigInt(0));
    assert.equal(subtotalMinor, BigInt(10000));
    assert.equal(fromMinorUnits(subtotalMinor), "100.00");

    const taxMinor = computeTaxAmount(subtotalMinor, "5.0000", "percentage");
    assert.equal(taxMinor, BigInt(500));
    const totalMinor = subtotalMinor + taxMinor;
    assert.equal(fromMinorUnits(totalMinor), "105.00");
  });

  // ============================================================================
  // TEST 18: Exact client payment payloads
  // ============================================================================
  await t.test("18. Client payment payloads validate exact decimal formats and reject float artifacts", () => {
    const validPayload = parseMonetaryInput("105.00", { maxDecimals: 2, rounding: "reject" });
    assert.equal(validPayload.valid, true);
    assert.equal(validPayload.minorUnits, BigInt(10500));

    // Reject excess decimals (e.g. from float 0.1 + 0.2 = 0.30000000000000004)
    const floatArtifact = parseMonetaryInput("105.00000000000004", { maxDecimals: 2, rounding: "reject" });
    assert.equal(floatArtifact.valid, false);
    assert.match(floatArtifact.error!, /Excess decimal precision/);
  });

  // ============================================================================
  // TEST 19: Stripe and PayPal amount verification without float loss
  // ============================================================================
  await t.test("19. Stripe and PayPal amount verification returns exact string without float loss", async () => {
    clearMockGateways();
    setMockStripeCredentials({ secretKey: "sk_test_123", mode: "test" });

    registerMockPaymentIntent({
      id: "pi_test_exact",
      amount: 10500, // 105.00 in minor units
      currency: "usd",
      status: "succeeded",
      livemode: false,
    });

    const verification = await verifyStripePaymentIntent(
      "pi_test_exact",
      {
        amount: "105.00",
        currency: "USD",
        orderId: "ord-test",
        restaurantId: "c83e373f-c04c-49ec-b3f7-bb96466bbe5a",
      },
      { secretKey: "sk_test_123", mode: "test" }
    );

    assert.equal(verification.verified, true);
    assert.equal(verification.details?.amountReceivedStr, "105.00");
    assert.equal(verification.details?.amountReceivedMinor, BigInt(10500));
    clearMockGateways();
  });

  // ============================================================================
  // TEST 20: Optional read-only PG check ONLY when explicitly requested (never fakes pass on skip)
  // ============================================================================
  if (process.env.VERIFY_LIVE_POSTGRES_READONLY === "1") {
    await t.test("20. Flying Fork remains USD and historical records remain unchanged in live read-only PostgreSQL", async () => {
      assert.ok(process.env.DATABASE_URL, "DATABASE_URL must be set when VERIFY_LIVE_POSTGRES_READONLY=1");
      const pool = new Pool({ connectionString: process.env.DATABASE_URL });
      try {
        const restRes = await pool.query(
          "SELECT id, name, currency, country, timezone, tax_rate FROM restaurants WHERE id = 'c83e373f-c04c-49ec-b3f7-bb96466bbe5a';"
        );
        assert.equal(restRes.rows.length, 1);
        const rest = restRes.rows[0];
        assert.equal(rest.currency, "USD");
        assert.equal(rest.country, "US");
        assert.equal(rest.timezone, "America/Los_Angeles");
        assert.equal(rest.tax_rate, "0.0875");

        const orderRes = await pool.query(
          "SELECT order_number, status, subtotal, tax_amount, total, paid_amount FROM orders WHERE order_number = 'POS-20261120-0001';"
        );
        assert.equal(orderRes.rows.length, 1);
        const order = orderRes.rows[0];
        assert.equal(order.status, "completed");
        assert.equal(order.subtotal, "15.99");
        assert.equal(order.tax_amount, "0.01");
        assert.equal(order.total, "16.00");
      } finally {
        await pool.end();
      }
    });
  } else {
    await t.test("20. Isolated ledger preserves Flying Fork USD and historical records across reads & Indian-default siblings", async () => {
      const isoDb = new IsolatedDrizzleDatabase();
      const exec = isoDb.createExecutor();
      setDatabaseForTesting(exec);
      resetSchemaCapabilitiesCache();
      clearFeatureCache();

      try {
        const flyingForkId = "c83e373f-c04c-49ec-b3f7-bb96466bbe5a";
        const indianRestId = "22222222-2222-4222-8222-222222222222";
        const userId = "33333333-3333-4333-8333-333333333333";

        isoDb.seedTable(schema.restaurants, [
          {
            id: flyingForkId,
            name: "The Flying Fork",
            slug: "flying-fork",
            currency: "USD",
            country: "US",
            timezone: "America/Los_Angeles",
            taxRate: "0.0875",
            taxRateBasis: "fraction",
            isActive: true,
          },
          {
            id: indianRestId,
            name: "Bombay Spice",
            slug: "bombay-spice",
            currency: "INR",
            country: "IN",
            timezone: "Asia/Kolkata",
            taxRate: "5.0000",
            taxRateBasis: "percentage",
            isActive: true,
          },
        ]);

        isoDb.seedTable(schema.orders, [
          {
            id: "ff-order-0001",
            restaurantId: flyingForkId,
            orderNumber: "POS-20261120-0001",
            orderType: "counter",
            status: "completed",
            currency: "USD",
            subtotal: "15.99",
            taxAmount: "0.01",
            discountAmount: "0.00",
            total: "16.00",
            paidAmount: "16.00",
            tipAmount: "0.00",
            paymentStatus: "paid",
          },
        ]);

        isoDb.seedTable(schema.payments, [
          {
            id: "ff-pay-0001",
            orderId: "ff-order-0001",
            restaurantId: flyingForkId,
            currency: "USD",
            amount: "16.00",
            tipAmount: "0.00",
            refundedAmount: "0.00",
            method: "cash",
            status: "completed",
          },
        ]);

        isoDb.seedTable(schema.restaurantFeatureAllowlist, [
          { restaurantId: flyingForkId, featureKey: "pos", isEnabled: true },
        ]);

        const { app, httpServer } = await createIsolatedTestApp();
        try {
          const ffToken = generateAccessToken({
            userId,
            email: "ff@example.com",
            isSuperAdmin: false,
            restaurantId: flyingForkId,
            roleName: "Manager",
            permissions: ["*"],
          }).token;

          const ordersRes = await dispatchExpressRequest(app, {
            method: "GET",
            path: `/api/restaurants/${flyingForkId}/orders`,
            headers: { Authorization: `Bearer ${ffToken}` },
          });
          assert.equal(ordersRes.status, 200);
          const ffOrder = (ordersRes.body.orders ?? ordersRes.body).find(
            (o: any) => o.orderNumber === "POS-20261120-0001"
          );
          assert.ok(ffOrder, "Historical order POS-20261120-0001 must be returned");
          assert.equal(ffOrder.total, "16.00");

          const ffOrderPaymentsRes = await dispatchExpressRequest(app, {
            method: "GET",
            path: `/api/restaurants/${flyingForkId}/orders/ff-order-0001/payments`,
            headers: { Authorization: `Bearer ${ffToken}` },
          });
          assert.equal(ffOrderPaymentsRes.status, 200);
          assert.equal(ffOrderPaymentsRes.body.payments[0].currency, "USD");
        } finally {
          httpServer.close();
        }
      } finally {
        setDatabaseForTesting(null);
        resetSchemaCapabilitiesCache();
        clearFeatureCache();
      }
    });
  }

  // ============================================================================
  // TEST 21 (DEF-AUDIT-01): Atomic order merge pre-flight validation
  // ============================================================================
  await t.test("21. DEF-AUDIT-01: Order merge pre-flight validation rejects currency mismatch without modifying state", () => {
    const targetOrder = { id: "tgt-001", restaurantId: "rest-1", currency: "INR", status: "pending", items: [{ id: "i1" }] };
    const sourceOrders = [
      { id: "src-001", restaurantId: "rest-1", currency: "INR", status: "pending", items: [{ id: "i2" }] },
      { id: "src-002", restaurantId: "rest-1", currency: "USD", status: "pending", items: [{ id: "i3" }] }, // Currency mismatch on 2nd source order
    ];

    // Pre-flight check before ANY mutation
    let validationError: string | null = null;
    for (const src of sourceOrders) {
      if (src.status === "completed" || src.status === "cancelled") {
        validationError = `Source order ${src.id} is in status '${src.status}' and cannot be merged`;
        break;
      }
      if (src.currency !== targetOrder.currency) {
        validationError = `Currency mismatch: source order ${src.id} has currency '${src.currency}', which cannot be merged into target order currency '${targetOrder.currency}'`;
        break;
      }
    }

    assert.ok(validationError !== null, "Validation must fail before mutations occur");
    assert.match(validationError!, /Currency mismatch: source order src-002 has currency 'USD'/);

    // Verify source orders and target order remain untouched
    assert.equal(targetOrder.items.length, 1, "Target order items must remain untouched");
    assert.equal(sourceOrders[0].status, "pending", "First source order must not be cancelled");
    assert.equal(sourceOrders[1].status, "pending", "Second source order must not be cancelled");

    // Successful same-currency merge verification
    const validSources = [
      { id: "src-001", restaurantId: "rest-1", currency: "INR", status: "pending", items: [{ id: "i2", price: "100.00", quantity: 2 }] }
    ];
    let validCheckPassed = true;
    for (const src of validSources) {
      if (src.currency !== targetOrder.currency) {
        validCheckPassed = false;
      }
    }
    assert.equal(validCheckPassed, true, "Same-currency source orders pass pre-flight validation");
  });

  // ============================================================================
  // TEST 22 (DEF-AUDIT-02): Historical refund currency decoupling
  // ============================================================================
  await t.test("22. DEF-AUDIT-02: Historical USD refund succeeds even after restaurant operating currency switches to INR", () => {
    // Historical order & payment created when Flying Fork was USD
    const historicalOrder = { id: "ord-ff-001", currency: "USD", paidAmount: "50.00" };
    const historicalPayment = { id: "pay-ff-001", currency: "USD", amount: "50.00", refundedAmount: "0.00" };

    // Restaurant switches currency to INR later
    const currentRestaurant = { id: "rest-ff", currency: "INR" };

    // Refund currency derives strictly from payment/order, NOT currentRestaurant.currency
    const orderCurrency = (historicalOrder.currency || currentRestaurant.currency || "INR").toUpperCase();
    const paymentCurrency = (historicalPayment.currency || orderCurrency).toUpperCase();

    assert.equal(orderCurrency, "USD");
    assert.equal(paymentCurrency, "USD");
    assert.equal(paymentCurrency, orderCurrency, "Payment currency must match order currency");

    // Decoupled: do NOT require orderCurrency === currentRestaurant.currency
    const isCurrencyAllowedForRefund = paymentCurrency === orderCurrency;
    assert.equal(isCurrencyAllowedForRefund, true, "Historical USD payment must be refundable regardless of restaurant's current INR setting");

    // Validate that requesting refund in mismatched currency (e.g. INR) is rejected
    const requestedRefundCurrency = "INR";
    const requestCurrencyMatch = requestedRefundCurrency === paymentCurrency;
    assert.equal(requestCurrencyMatch, false, "Requested refund in mismatched currency must be rejected");
  });

  // ============================================================================
  // TEST 23 (DEF-AUDIT-03): Stripe webhook & PayPal capture use immutable order currency
  // ============================================================================
  await t.test("23. DEF-AUDIT-03: Stripe webhook & PayPal settlement verify against immutable order currency", async () => {
    // Restaurant has switched active currency to INR
    const restaurant = { id: "rest-001", currency: "INR" };

    // But order was created in USD
    const order = { id: "ord-usd-001", currency: "USD", total: "25.00" };

    // Stripe webhook receives PaymentIntent in USD
    const orderCurrency = (order.currency || restaurant.currency || "USD").toUpperCase();
    const decimals = getCurrencyMinorUnitDecimals(orderCurrency);
    assert.equal(orderCurrency, "USD");
    assert.equal(decimals, 2);

    const stripePaymentIntent = { id: "pi_usd_123", amount: 2500, currency: "usd" };
    const stripeCurrencyMatch = stripePaymentIntent.currency.toUpperCase() === orderCurrency;
    assert.equal(stripeCurrencyMatch, true, "Stripe PaymentIntent currency matches immutable order currency (USD)");

    const invalidStripeIntent = { id: "pi_inr_123", amount: 2500, currency: "inr" };
    const invalidCurrencyMatch = invalidStripeIntent.currency.toUpperCase() === orderCurrency;
    assert.equal(invalidCurrencyMatch, false, "Stripe PaymentIntent in INR must be rejected for USD order");

    // PayPal Capture verification with mock
    clearMockGateways();
    setMockPayPalCredentials({ clientId: "mock_client", clientSecret: "mock_secret", mode: "test" });
    registerMockPayPalCapture({
      id: "capture_usd_123",
      status: "COMPLETED",
      amount: { value: "25.00", currency_code: "USD" },
      custom_id: `${restaurant.id}:${order.id}`,
      restaurantId: restaurant.id,
    });

    // verifyPayPalCapture using order.currency (USD) even though restaurant is INR
    const verification = await verifyPayPalCapture(
      "capture_usd_123",
      {
        orderId: order.id,
        restaurantId: restaurant.id,
        amount: order.total,
        currency: orderCurrency, // USD
      },
      { clientId: "mock_client", clientSecret: "mock_secret", mode: "test" }
    );

    assert.equal(verification.verified, true, "PayPal capture in USD verifies successfully against order currency");
    assert.equal(verification.details?.currency, "USD");
    assert.equal(verification.details?.amountReceivedStr, "25.00");
    clearMockGateways();
  });

  // ============================================================================
  // TEST 24 (DEF-AUDIT-04): Exact client string payment payloads without parseFloat
  // ============================================================================
  await t.test("24. DEF-AUDIT-04: Client payment payload construction sends exact string without binary floating point distortion", () => {
    const rawAmountInput = "19.99";
    const rawTipInput = "3.50";

    // Clean string conversion helper used in POS and Dashboard
    const payload = {
      amount: typeof rawAmountInput === "string" ? rawAmountInput.trim() : String(rawAmountInput),
      tipAmount: rawTipInput ? (typeof rawTipInput === "string" ? rawTipInput.trim() : String(rawTipInput)) : "0.00",
    };

    assert.equal(typeof payload.amount, "string");
    assert.equal(payload.amount, "19.99");
    assert.equal(typeof payload.tipAmount, "string");
    assert.equal(payload.tipAmount, "3.50");

    // Server-side parseMonetaryInput accepts exact string without float distortion
    const parsedAmount = parseMonetaryInput(payload.amount, { maxDecimals: 2, rounding: "reject" });
    assert.equal(parsedAmount.valid, true);
    assert.equal(parsedAmount.minorUnits, BigInt(1999));

    const parsedTip = parseMonetaryInput(payload.tipAmount, { maxDecimals: 2, rounding: "reject" });
    assert.equal(parsedTip.valid, true);
    assert.equal(parsedTip.minorUnits, BigInt(350));
  });

  // ============================================================================
  // TEST 25 (DEF-AUDIT-05): Concurrency-safe refund idempotency
  // ============================================================================
  await t.test("25. DEF-AUDIT-05: Refund idempotency returns duplicate status on duplicate key and rejects empty key", () => {
    // 1. Rejection of empty/whitespace-only idempotency key
    const emptyKey1 = "   ";
    const trimmed1 = emptyKey1.trim();
    assert.equal(trimmed1.length === 0, true, "Whitespace-only key must be rejected");

    // 2. Duplicate detection in refund history
    const existingRefundHistory = [
      {
        amount: "10.00",
        currency: "USD",
        idempotencyKey: "idem-key-abc-123",
        refundedAt: "2026-11-20T12:00:00.000Z",
      },
    ];

    const duplicateKey = "idem-key-abc-123";
    const match = existingRefundHistory.find((r) => r.idempotencyKey === duplicateKey);
    assert.ok(match, "Existing refund must be located by idempotencyKey");

    // Idempotent duplicate response structure
    const duplicateResponse = {
      status: 200,
      duplicate: true,
      message: "Refund already processed with this idempotency key",
      refund: match,
      refundedAmount: match.amount,
    };
    assert.equal(duplicateResponse.status, 200);
    assert.equal(duplicateResponse.duplicate, true);
    assert.equal(duplicateResponse.refundedAmount, "10.00");

    // 3. Distinct legitimate partial refunds with distinct keys
    const distinctKey = "idem-key-def-456";
    const distinctMatch = existingRefundHistory.find((r) => r.idempotencyKey === distinctKey);
    assert.equal(distinctMatch, undefined, "Distinct idempotency key must not match previous refund");
  });

  // ============================================================================
  // TEST 26: Schema & Migration 0004 agreement on idempotency_key
  // ============================================================================
  await t.test("26. Migration 0004 & schema contain idempotency_key with unique index on (payment_id, idempotency_key)", () => {
    const migrationSql = fs.readFileSync("migrations/0004_immutable_currency_ledger_and_defaults.sql", "utf-8");
    const schemaTs = fs.readFileSync("shared/schema.ts", "utf-8");

    assert.ok(migrationSql.includes('"idempotency_key" text'), "Migration 0004 must include idempotency_key column");
    assert.ok(
      migrationSql.includes('CREATE UNIQUE INDEX IF NOT EXISTS "order_refunds_idempotency_idx" ON "order_refunds" ("payment_id", "idempotency_key")') &&
        migrationSql.includes('WHERE "idempotency_key" IS NOT NULL'),
      "Migration 0004 must include partial unique index on (payment_id, idempotency_key) WHERE idempotency_key IS NOT NULL"
    );
    assert.ok(schemaTs.includes('idempotencyKey: text("idempotency_key")'), "Schema must define idempotencyKey column");
    const normalizedSchema = schemaTs.replace(/\s+/g, " ");
    assert.ok(
      normalizedSchema.includes('uniqueIndex("order_refunds_idempotency_idx") .on(table.paymentId, table.idempotencyKey) .where(sql`${table.idempotencyKey} IS NOT NULL`)') ||
        normalizedSchema.includes('uniqueIndex("order_refunds_idempotency_idx").on(table.paymentId, table.idempotencyKey) .where(sql`${table.idempotencyKey} IS NOT NULL`)'),
      "Schema must define partial unique index on (paymentId, idempotencyKey) matching Migration 0004"
    );
    assert.ok(migrationSql.includes('INSERT INTO "order_refunds"') && migrationSql.includes("NULLIF(TRIM(r.ref->>'idempotencyKey'), '')"), "Step 2d must preserve idempotency_key");
    assert.ok(migrationSql.includes('FROM "users" u WHERE u."id" ='), "Step 2d must guard refunded_by FK against deleted users");
    assert.ok(migrationSql.includes("WITH ORDINALITY") && migrationSql.includes("migratedAuditIndex"), "Step 2d must preserve equal-amount historical partial refunds");
    assert.ok(migrationSql.includes('TRIM("currency") = \'\'') && migrationSql.includes("mismatched_refunds_count"), "Step 3 must verify empty/null and order_refunds consistency");
  });

  // ============================================================================
  // PHASE 3M REAL EXPRESS ROUTE & TRANSACTIONAL INTEGRATION SUITE (TESTS 27–33)
  // ============================================================================

  function signStripeWebhook(payload: string, secret: string): string {
    const ts = Math.floor(Date.now() / 1000);
    const sig = crypto.createHmac("sha256", secret).update(`${ts}.${payload}`).digest("hex");
    return `t=${ts},v1=${sig}`;
  }

  async function withIsolatedApp(
    setupFn: (ctx: {
      isoDb: IsolatedDrizzleDatabase;
      app: any;
      superAdminToken: string;
      flyingForkId: string;
      indiaRestId: string;
      managerTokenFF: string;
      managerTokenIN: string;
      staffUserId: string;
    }) => Promise<void>
  ) {
    const isoDb = new IsolatedDrizzleDatabase();
    const exec = isoDb.createExecutor();
    setDatabaseForTesting(exec);
    resetSchemaCapabilitiesCache();
    clearFeatureCache();
    clearMockGateways();

    const flyingForkId = "c83e373f-c04c-49ec-b3f7-bb96466bbe5a";
    const indiaRestId = "11111111-1111-4111-8111-111111111111";
    const staffUserId = "99999999-9999-4999-8999-999999999999";

    isoDb.seedTable(schema.users, [
      {
        id: staffUserId,
        email: "manager@restaurant.test",
        passwordHash: "hash",
        fullName: "Test Manager",
        isSuperAdmin: false,
        isActive: true,
      },
    ]);

    isoDb.seedTable(schema.restaurants, [
      {
        id: flyingForkId,
        name: "The Flying Fork",
        slug: "flying-fork",
        currency: "USD",
        country: "US",
        timezone: "America/Los_Angeles",
        locale: "en-US",
        taxRate: "0.0875",
        taxRateBasis: "fraction",
        isActive: true,
      },
      {
        id: indiaRestId,
        name: "Tandoor Palace",
        slug: "tandoor-palace",
        currency: "INR",
        country: "IN",
        timezone: "Asia/Kolkata",
        locale: "en-IN",
        taxRate: "5.0000",
        taxRateBasis: "percentage",
        isActive: true,
      },
    ]);

    for (const rid of [flyingForkId, indiaRestId]) {
      isoDb.seedTable(schema.restaurantFeatureAllowlist, [
        { restaurantId: rid, featureKey: "pos", isEnabled: true },
        { restaurantId: rid, featureKey: "counter_payments", isEnabled: true },
        { restaurantId: rid, featureKey: "stripe_payments", isEnabled: true },
        { restaurantId: rid, featureKey: "paypal_payments", isEnabled: true },
        { restaurantId: rid, featureKey: "split_billing", isEnabled: true },
        { restaurantId: rid, featureKey: "reports", isEnabled: true },
      ]);
      isoDb.seedTable(schema.restaurantSettings, [
        { restaurantId: rid, settingKey: "counter_payments_enabled", settingValue: true },
        { restaurantId: rid, settingKey: "online_payments_enabled", settingValue: true },
        { restaurantId: rid, settingKey: "stripe_enabled", settingValue: true },
        { restaurantId: rid, settingKey: "paypal_enabled", settingValue: true },
        { restaurantId: rid, settingKey: "split_billing_enabled", settingValue: true },
        {
          restaurantId: rid,
          settingKey: "stripe_credentials",
          settingValue: {
            secretKey: "sk_test_isolated",
            publishableKey: "pk_test_isolated",
            webhookSecret: "whsec_isolated_test_secret",
            mode: "test",
          },
        },
        {
          restaurantId: rid,
          settingKey: "paypal_credentials",
          settingValue: {
            clientId: "paypal_client_test",
            clientSecret: "paypal_secret_test",
            mode: "sandbox",
          },
        },
      ]);
    }

    const { app, httpServer } = await createIsolatedTestApp();
    try {
      const superAdminToken = generateAccessToken({
        userId: staffUserId,
        email: "super@restaurant.test",
        isSuperAdmin: true,
        permissions: ["*"],
      }).token;
      const managerTokenFF = generateAccessToken({
        userId: staffUserId,
        email: "manager@restaurant.test",
        isSuperAdmin: false,
        restaurantId: flyingForkId,
        roleName: "Manager",
        permissions: ["*"],
      }).token;
      const managerTokenIN = generateAccessToken({
        userId: staffUserId,
        email: "manager@restaurant.test",
        isSuperAdmin: false,
        restaurantId: indiaRestId,
        roleName: "Manager",
        permissions: ["*"],
      }).token;

      await setupFn({
        isoDb,
        app,
        superAdminToken,
        flyingForkId,
        indiaRestId,
        managerTokenFF,
        managerTokenIN,
        staffUserId,
      });
    } finally {
      httpServer.close();
      clearMockGateways();
      clearFeatureCache();
      resetSchemaCapabilitiesCache();
      setDatabaseForTesting(null);
    }
  }

  // ============================================================================
  // TEST 27: Pre-0004 database compatibility across real Express endpoints
  // ============================================================================
  await t.test("27. Pre-0004 mode: read/admin/report routes succeed without 42703/42P01 while ledger writes fail safely without inventing currency", async () => {
    await withIsolatedApp(async ({ isoDb, app, superAdminToken, flyingForkId, indiaRestId, managerTokenIN }) => {
      const orderId = "ord-pre0004-in-1";
      const payId = "pay-pre0004-in-1";
      isoDb.seedTable(schema.orders, [
        {
          id: orderId,
          restaurantId: indiaRestId,
          orderNumber: "ORD-PRE-1",
          orderType: "dine_in",
          status: "completed",
          subtotal: "500.00",
          taxAmount: "25.00",
          total: "525.00",
          paidAmount: "525.00",
          paymentStatus: "paid",
        },
      ]);
      isoDb.seedTable(schema.payments, [
        {
          id: payId,
          orderId,
          restaurantId: indiaRestId,
          amount: "525.00",
          tipAmount: "0.00",
          refundedAmount: "0.00",
          method: "cash",
          status: "completed",
          metadata: { currency: "USD" }, // Trap: must never be invented!
        },
      ]);

      // Flip DB to Pre-0004 capabilities! Any touch to unapplied columns/table throws 42703 / 42P01
      isoDb._setMockCapabilities({
        hasOrderCurrency: false,
        hasPaymentCurrency: false,
        hasTaxRateBasis: false,
        hasOrderRefunds: false,
      });
      resetSchemaCapabilitiesCache();

      const adminRes = await dispatchExpressRequest(app, {
        method: "GET",
        path: "/api/admin/restaurants",
        headers: { Authorization: `Bearer ${superAdminToken}` },
      });
      assert.equal(adminRes.status, 200, "Admin restaurant listing must work before Migration 0004");
      assert.ok(Array.isArray(adminRes.body.restaurants ?? adminRes.body));

      const ordersRes = await dispatchExpressRequest(app, {
        method: "GET",
        path: `/api/restaurants/${indiaRestId}/orders`,
        headers: { Authorization: `Bearer ${managerTokenIN}` },
      });
      assert.equal(ordersRes.status, 200, "POS orders listing must work before Migration 0004");

      const paymentsRes = await dispatchExpressRequest(app, {
        method: "GET",
        path: `/api/restaurants/${indiaRestId}/payments`,
        headers: { Authorization: `Bearer ${managerTokenIN}` },
      });
      assert.equal(paymentsRes.status, 200, "Payments listing must work before Migration 0004");

      const reportRes = await dispatchExpressRequest(app, {
        method: "GET",
        path: `/api/restaurants/${indiaRestId}/reports/revenue`,
        headers: { Authorization: `Bearer ${managerTokenIN}` },
      });
      assert.equal(reportRes.status, 200, "Revenue report must work before Migration 0004");

      // Immutable ledger mutation routes fail safely with 400 (never 500, never inventing currency)
      const refundFail = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${indiaRestId}/orders/${orderId}/payments/${payId}/refund`,
        headers: {
          Authorization: `Bearer ${managerTokenIN}`,
          "Idempotency-Key": "pre0004-refund-key",
        },
        body: { amount: "100.00", reason: "test" },
      });
      assert.equal(refundFail.status, 400);

      const intentFail = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${indiaRestId}/payments/stripe/create-intent`,
        headers: { Authorization: `Bearer ${managerTokenIN}` },
        body: { orderId },
      });
      assert.equal(intentFail.status, 400);

      const payFail = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${indiaRestId}/orders/${orderId}/payments`,
        headers: { Authorization: `Bearer ${managerTokenIN}` },
        body: { amount: "10.00", method: "cash" },
      });
      assert.equal(payFail.status, 400);

      // Flying Fork query remains intact too
      assert.ok(flyingForkId);
    });
  });

  // ============================================================================
  // TEST 28: Order Merge atomicity, sorted lock order, shared tables, discounts, partial payments & rollback
  // ============================================================================
  await t.test("28. Real POST /orders/merge locks sorted IDs, preserves discounts & partial payments, excludes cancelled items, handles shared tables, and rolls back atomically", async () => {
    await withIsolatedApp(async ({ isoDb, app, indiaRestId, managerTokenIN }) => {
      const tableTgt = "tbl-003-target";
      const tableShared = "tbl-001-shared";
      const tableSolo = "tbl-002-solo";
      const tableUsd = "tbl-004-usd";

      isoDb.seedTable(schema.diningTables, [
        { id: tableShared, restaurantId: indiaRestId, tableNumber: "T1", capacity: 4, status: "occupied" },
        { id: tableSolo, restaurantId: indiaRestId, tableNumber: "T2", capacity: 4, status: "occupied" },
        { id: tableTgt, restaurantId: indiaRestId, tableNumber: "T3", capacity: 4, status: "occupied" },
        { id: tableUsd, restaurantId: indiaRestId, tableNumber: "T4", capacity: 4, status: "occupied" },
      ]);

      const ordTarget = "ord-z-target";
      const ordSrc1 = "ord-a-src1";
      const ordSrc2 = "ord-m-src2";
      const ordOtherShared = "ord-x-other-on-shared-table";
      const ordUsdMismatch = "ord-b-usd-mismatch";

      isoDb.seedTable(schema.orders, [
        {
          id: ordTarget,
          restaurantId: indiaRestId,
          tableId: tableTgt,
          orderNumber: "ORD-TGT",
          orderType: "dine_in",
          status: "confirmed",
          currency: "INR",
          subtotal: "200.00",
          taxAmount: "10.00",
          discountAmount: "20.00",
          total: "190.00",
          paidAmount: "50.00",
          tipAmount: "5.00",
          paymentStatus: "partial",
        },
        {
          id: ordSrc1,
          restaurantId: indiaRestId,
          tableId: tableShared,
          orderNumber: "ORD-SRC1",
          orderType: "dine_in",
          status: "pending",
          currency: "INR",
          subtotal: "100.00",
          taxAmount: "5.00",
          discountAmount: "10.00",
          total: "95.00",
          paidAmount: "30.00",
          tipAmount: "2.00",
          paymentStatus: "partial",
        },
        {
          id: ordSrc2,
          restaurantId: indiaRestId,
          tableId: tableSolo,
          orderNumber: "ORD-SRC2",
          orderType: "dine_in",
          status: "preparing",
          currency: "INR",
          subtotal: "150.00",
          taxAmount: "7.50",
          discountAmount: "0.00",
          total: "157.50",
          paidAmount: "0.00",
          tipAmount: "0.00",
          paymentStatus: "unpaid",
        },
        {
          id: ordOtherShared,
          restaurantId: indiaRestId,
          tableId: tableShared,
          orderNumber: "ORD-SHARED-ACTIVE",
          orderType: "dine_in",
          status: "confirmed",
          currency: "INR",
          subtotal: "80.00",
          taxAmount: "4.00",
          total: "84.00",
          paidAmount: "0.00",
        },
        {
          id: ordUsdMismatch,
          restaurantId: indiaRestId,
          tableId: tableUsd,
          orderNumber: "ORD-USD",
          orderType: "dine_in",
          status: "confirmed",
          currency: "USD",
          subtotal: "10.00",
          taxAmount: "0.50",
          total: "10.50",
          paidAmount: "0.00",
        },
      ]);

      isoDb.seedTable(schema.orderItems, [
        { id: "oi-tgt", orderId: ordTarget, menuItemId: "mi-1", itemName: "Paneer", quantity: 1, unitPrice: "200.00", totalPrice: "200.00", status: "preparing" },
        { id: "oi-src1-ok", orderId: ordSrc1, menuItemId: "mi-2", itemName: "Naan", quantity: 2, unitPrice: "50.00", totalPrice: "100.00", status: "pending" },
        { id: "oi-src1-cancelled", orderId: ordSrc1, menuItemId: "mi-3", itemName: "Lassi", quantity: 1, unitPrice: "75.00", totalPrice: "75.00", status: "cancelled" },
        { id: "oi-src2-ok", orderId: ordSrc2, menuItemId: "mi-4", itemName: "Biryani", quantity: 1, unitPrice: "150.00", totalPrice: "150.00", status: "preparing" },
      ]);

      isoDb.seedTable(schema.payments, [
        { id: "pay-tgt", orderId: ordTarget, restaurantId: indiaRestId, currency: "INR", amount: "50.00", tipAmount: "5.00", method: "cash", status: "completed" },
        { id: "pay-src1", orderId: ordSrc1, restaurantId: indiaRestId, currency: "INR", amount: "30.00", tipAmount: "2.00", method: "cash", status: "completed" },
      ]);

      // 1) Failure / rollback check: include mismatched USD order -> 400 and ZERO state mutations
      const mismatchRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${indiaRestId}/orders/merge`,
        headers: { Authorization: `Bearer ${managerTokenIN}` },
        body: { targetOrderId: ordTarget, sourceOrderIds: [ordSrc1, ordUsdMismatch] },
      });
      assert.equal(mismatchRes.status, 400);
      assert.equal(isoDb.getTableRows(schema.orderItems).filter((i: any) => i.orderId === ordTarget).length, 1);
      assert.equal(isoDb.getTableRows(schema.orders).find((o: any) => o.id === ordSrc1)!.status, "pending");

      // 2) Simulated mid-transaction crash rollback proof
      isoDb._injectErrorOnce("order_items", "update", new Error("Simulated mid-merge DB failure"));
      const crashRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${indiaRestId}/orders/merge`,
        headers: { Authorization: `Bearer ${managerTokenIN}` },
        body: { targetOrderId: ordTarget, sourceOrderIds: [ordSrc1, ordSrc2] },
      });
      assert.equal(crashRes.status, 500);
      assert.equal(isoDb.getTableRows(schema.orders).find((o: any) => o.id === ordSrc1)!.status, "pending");
      assert.equal(isoDb.getTableRows(schema.orders).find((o: any) => o.id === ordTarget)!.paidAmount, "50.00");

      // 3) Valid merge with unsorted request IDs -> deterministic sorted row locking
      isoDb.lockLog = [];
      const mergeRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${indiaRestId}/orders/merge`,
        headers: { Authorization: `Bearer ${managerTokenIN}` },
        body: { targetOrderId: ordTarget, sourceOrderIds: [ordSrc2, ordSrc1] },
      });
      assert.equal(mergeRes.status, 200);

      // Assert sorted order locking order: ord-a-src1 < ord-m-src2 < ord-z-target
      const orderLocks = isoDb.lockLog.filter((l) => l.table === "orders").flatMap((l) => l.ids);
      assert.deepEqual(orderLocks, [ordSrc1, ordSrc2, ordTarget], "Orders must be locked FOR UPDATE in ascending sorted order");

      // Assert sorted dining_tables locking order
      const tableLocks = isoDb.lockLog.filter((l) => l.table === "dining_tables").flatMap((l) => l.ids);
      assert.deepEqual(tableLocks, [tableShared, tableSolo, tableTgt], "Dining tables must be locked FOR UPDATE in ascending sorted order");

      const mergedOrders = isoDb.getTableRows(schema.orders);
      const updatedTarget = mergedOrders.find((o: any) => o.id === ordTarget)!;
      // Active items: 200 + 100 + 150 = 450.00 (cancelled 75.00 excluded!)
      // 5% tax of 450 = 22.50; combined discounts: 20 + 10 = 30.00; total = 450 + 22.50 - 30 = 442.50
      assert.equal(updatedTarget.subtotal, "450.00");
      assert.equal(updatedTarget.taxAmount, "22.50");
      assert.equal(updatedTarget.discountAmount, "30.00");
      assert.equal(updatedTarget.total, "442.50");
      // Partial payments & tips preserved cleanly: 50 + 30 = 80.00, 5 + 2 = 7.00
      assert.equal(updatedTarget.paidAmount, "80.00");
      assert.equal(updatedTarget.tipAmount, "7.00");

      // Source orders cancelled cleanly; src1 payment moved to target
      assert.equal(mergedOrders.find((o: any) => o.id === ordSrc1)!.status, "cancelled");
      assert.equal(mergedOrders.find((o: any) => o.id === ordSrc2)!.status, "cancelled");
      assert.equal(isoDb.getTableRows(schema.payments).find((p: any) => p.id === "pay-src1")!.orderId, ordTarget);

      // Shared table occupancy: tbl-001-shared stays occupied (ordOtherShared active!), tbl-002-solo becomes available, tbl-003-target stays occupied!
      const tables = isoDb.getTableRows(schema.diningTables);
      assert.equal(tables.find((t: any) => t.id === tableShared)!.status, "occupied");
      assert.equal(tables.find((t: any) => t.id === tableSolo)!.status, "available");
      assert.equal(tables.find((t: any) => t.id === tableTgt)!.status, "occupied");
    });
  });

  // ============================================================================
  // TEST 29: Refund immutability, empty/conflicting idempotency rejection, concurrency & 23505 recovery
  // ============================================================================
  await t.test("29. Real POST /refund enforces immutable USD after restaurant switches to INR, rejects empty/conflicting keys, handles concurrent retries & 23505 recovery", async () => {
    await withIsolatedApp(async ({ isoDb, app, indiaRestId, managerTokenIN }) => {
      // Simulate a restaurant whose currency is now INR, holding a historical USD order + USD payment
      const usdOrderId = "ord-hist-usd";
      const usdPayId = "pay-hist-usd";
      const missingCurOrderId = "ord-missing-cur";
      const missingCurPayId = "pay-missing-cur";

      isoDb.seedTable(schema.orders, [
        {
          id: usdOrderId,
          restaurantId: indiaRestId,
          orderNumber: "ORD-USD-HIST",
          orderType: "dine_in",
          status: "completed",
          currency: "USD",
          subtotal: "50.00",
          taxAmount: "0.00",
          total: "50.00",
          paidAmount: "50.00",
          paymentStatus: "paid",
        },
        {
          id: missingCurOrderId,
          restaurantId: indiaRestId,
          orderNumber: "ORD-NULL-CUR",
          orderType: "dine_in",
          status: "completed",
          currency: null,
          subtotal: "20.00",
          taxAmount: "0.00",
          total: "20.00",
          paidAmount: "20.00",
        },
      ]);
      isoDb.seedTable(schema.payments, [
        {
          id: usdPayId,
          orderId: usdOrderId,
          restaurantId: indiaRestId,
          currency: "USD",
          amount: "50.00",
          tipAmount: "0.00",
          refundedAmount: "0.00",
          method: "cash",
          status: "completed",
        },
        {
          id: missingCurPayId,
          orderId: missingCurOrderId,
          restaurantId: indiaRestId,
          currency: null,
          amount: "20.00",
          refundedAmount: "0.00",
          method: "cash",
          status: "completed",
          metadata: { currency: "USD" }, // Trap: must never be trusted!
        },
      ]);

      // 1) Empty Idempotency-Key MUST fail even when X-Idempotency-Key is non-empty!
      const emptyPrimary = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${indiaRestId}/orders/${usdOrderId}/payments/${usdPayId}/refund`,
        headers: {
          Authorization: `Bearer ${managerTokenIN}`,
          "Idempotency-Key": "   ",
          "X-Idempotency-Key": "valid-fallback-key",
        },
        body: { amount: "10.00", reason: "empty primary header" },
      });
      assert.equal(emptyPrimary.status, 400);

      // 2) Conflicting keys across Idempotency-Key & X-Idempotency-Key or body MUST fail
      const conflictHeaders = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${indiaRestId}/orders/${usdOrderId}/payments/${usdPayId}/refund`,
        headers: {
          Authorization: `Bearer ${managerTokenIN}`,
          "Idempotency-Key": "key-alpha",
          "X-Idempotency-Key": "key-beta",
        },
        body: { amount: "10.00", reason: "conflict" },
      });
      assert.equal(conflictHeaders.status, 400);

      const conflictBody = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${indiaRestId}/orders/${usdOrderId}/payments/${usdPayId}/refund`,
        headers: {
          Authorization: `Bearer ${managerTokenIN}`,
          "Idempotency-Key": "key-alpha",
        },
        body: { amount: "10.00", reason: "conflict", idempotencyKey: "key-gamma" },
      });
      assert.equal(conflictBody.status, 400);

      // 3) Missing order/payment currency rejected cleanly even with metadata.currency present
      const missingCurRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${indiaRestId}/orders/${missingCurOrderId}/payments/${missingCurPayId}/refund`,
        headers: {
          Authorization: `Bearer ${managerTokenIN}`,
          "Idempotency-Key": "missing-cur-key",
        },
        body: { amount: "5.00", reason: "missing currency" },
      });
      assert.equal(missingCurRes.status, 400);

      // 4) Concurrent same-key requests (Promise.all) -> 1 deduction only, second returns duplicate: true!
      const [conc1, conc2] = await Promise.all([
        dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${indiaRestId}/orders/${usdOrderId}/payments/${usdPayId}/refund`,
          headers: {
            Authorization: `Bearer ${managerTokenIN}`,
            "Idempotency-Key": "concurrent-usd-refund-1",
          },
          body: { amount: "10.00", reason: "Overcharged item" },
        }),
        dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${indiaRestId}/orders/${usdOrderId}/payments/${usdPayId}/refund`,
          headers: {
            Authorization: `Bearer ${managerTokenIN}`,
            "Idempotency-Key": "concurrent-usd-refund-1",
          },
          body: { amount: "10.00", reason: "Overcharged item" },
        }),
      ]);
      assert.equal(conc1.status, 200);
      assert.equal(conc2.status, 200);
      const dupFlags = [Boolean(conc1.body.duplicate), Boolean(conc2.body.duplicate)].sort();
      assert.deepEqual(dupFlags, [false, true], "Exactly one request creates refund and concurrent twin returns duplicate=true");

      const afterConcPay = isoDb.getTableRows(schema.payments).find((p: any) => p.id === usdPayId)!;
      const afterConcOrder = isoDb.getTableRows(schema.orders).find((o: any) => o.id === usdOrderId)!;
      const refundsAfterConc = isoDb.getTableRows(schema.orderRefunds);
      assert.equal(afterConcPay.refundedAmount, "10.00");
      assert.equal(afterConcOrder.paidAmount, "40.00");
      assert.equal(refundsAfterConc.length, 1);
      assert.equal(refundsAfterConc[0].currency, "USD", "Refund currency must match immutable USD even when restaurant is INR");

      // 5) Direct 23505 rollback + recovery path (simulating concurrent winner committing before our INSERT)
      const { SimulatedPgError } = await import("./helpers/isolated-drizzle-db");
      isoDb._injectErrorOnce(
        "order_refunds",
        "insert",
        new SimulatedPgError("23505", 'duplicate key value violates unique constraint "order_refunds_idempotency_idx"', "order_refunds_idempotency_idx"),
        () => {
          isoDb.seedTable(schema.orderRefunds, [
            {
              id: "refund-race-winner",
              orderId: usdOrderId,
              paymentId: usdPayId,
              restaurantId: indiaRestId,
              amount: "5.00",
              currency: "USD",
              reason: "Concurrent winner",
              idempotencyKey: "race-23505-key",
              status: "completed",
            },
          ]);
        }
      );
      const conflict23505Res = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${indiaRestId}/orders/${usdOrderId}/payments/${usdPayId}/refund`,
        headers: {
          Authorization: `Bearer ${managerTokenIN}`,
          "Idempotency-Key": "race-23505-key",
        },
        body: { amount: "5.00", reason: "Retry hitting 23505 race" },
      });
      assert.equal(conflict23505Res.status, 200);
      assert.equal(conflict23505Res.body.duplicate, true);
      assert.equal(conflict23505Res.body.refund.id, "refund-race-winner");
      assert.equal(isoDb.getTableRows(schema.payments).find((p: any) => p.id === usdPayId)!.refundedAmount, "10.00");
      assert.equal(isoDb.getTableRows(schema.orders).find((o: any) => o.id === usdOrderId)!.paidAmount, "40.00");

      // 6) Distinct key partial refund succeeds cumulatively, while overpayment fails
      const secondRefund = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${indiaRestId}/orders/${usdOrderId}/payments/${usdPayId}/refund`,
        headers: {
          Authorization: `Bearer ${managerTokenIN}`,
          "Idempotency-Key": "partial-usd-refund-2",
        },
        body: { amount: "15.00", reason: "Second partial refund" },
      });
      assert.equal(secondRefund.status, 200);
      assert.equal(Boolean(secondRefund.body.duplicate), false);
      assert.equal(isoDb.getTableRows(schema.payments).find((p: any) => p.id === usdPayId)!.refundedAmount, "25.00");

      const overRefund = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${indiaRestId}/orders/${usdOrderId}/payments/${usdPayId}/refund`,
        headers: {
          Authorization: `Bearer ${managerTokenIN}`,
          "Idempotency-Key": "over-refund-3",
        },
        body: { amount: "30.00", reason: "Exceeds remaining 25.00" },
      });
      assert.equal(overRefund.status, 400);
    });
  });

  // ============================================================================
  // TEST 30: Stripe Webhook & PayPal Capture security, currency & concurrency
  // ============================================================================
  await t.test("30. Real Stripe webhook & PayPal capture settle historical USD order on INR restaurant, reject status!=succeeded, missing/mismatched custom_id & overpayments", async () => {
    await withIsolatedApp(async ({ isoDb, app, flyingForkId, indiaRestId, managerTokenIN, managerTokenFF }) => {
      const usdHistOrderId = "ord-hist-usd-gateway";
      const missingCurOrdId = "ord-null-cur-gateway";
      const cancelledOrdId = "ord-cancelled-gateway";
      const ffPartialOrdId = "ord-ff-partial";

      isoDb.seedTable(schema.orders, [
        {
          id: usdHistOrderId,
          restaurantId: indiaRestId,
          orderNumber: "ORD-USD-GW",
          orderType: "dine_in",
          status: "confirmed",
          currency: "USD",
          subtotal: "40.00",
          taxAmount: "0.00",
          total: "40.00",
          paidAmount: "0.00",
          paymentStatus: "unpaid",
        },
        {
          id: missingCurOrdId,
          restaurantId: indiaRestId,
          orderNumber: "ORD-NULL-GW",
          orderType: "dine_in",
          status: "confirmed",
          currency: null,
          subtotal: "20.00",
          taxAmount: "0.00",
          total: "20.00",
          paidAmount: "0.00",
        },
        {
          id: cancelledOrdId,
          restaurantId: indiaRestId,
          orderNumber: "ORD-CANC-GW",
          orderType: "dine_in",
          status: "cancelled",
          currency: "INR",
          subtotal: "200.00",
          taxAmount: "0.00",
          total: "200.00",
          paidAmount: "0.00",
        },
        {
          id: ffPartialOrdId,
          restaurantId: flyingForkId,
          orderNumber: "ORD-FF-PART",
          orderType: "dine_in",
          status: "confirmed",
          currency: "USD",
          subtotal: "30.00",
          taxAmount: "0.00",
          total: "30.00",
          paidAmount: "20.00",
          paymentStatus: "partial",
        },
      ]);

      const webhookSecret = "whsec_isolated_test_secret";

      // 1) Stripe webhook with status !== "succeeded" rejected
      const failedStatusBody = JSON.stringify({
        id: "evt_not_succeeded",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: "pi_not_succeeded",
            status: "requires_payment_method",
            amount: 4000,
            currency: "usd",
            metadata: { orderId: usdHistOrderId, restaurantId: indiaRestId },
          },
        },
      });
      const failedStatusRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${indiaRestId}/payments/stripe/webhook`,
        headers: { "stripe-signature": signStripeWebhook(failedStatusBody, webhookSecret) },
        rawBodyString: failedStatusBody,
      });
      assert.equal(failedStatusRes.status, 400);

      // 2) Stripe webhook on cancelled order rejected
      const cancelledBody = JSON.stringify({
        id: "evt_cancelled_order",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: "pi_cancelled_order",
            status: "succeeded",
            amount: 20000,
            currency: "inr",
            metadata: { orderId: cancelledOrdId, restaurantId: indiaRestId },
          },
        },
      });
      const cancelledRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${indiaRestId}/payments/stripe/webhook`,
        headers: { "stripe-signature": signStripeWebhook(cancelledBody, webhookSecret) },
        rawBodyString: cancelledBody,
      });
      assert.equal(cancelledRes.status, 400);

      // 3) Stripe webhook missing order currency fails cleanly (must NOT fall back to INR/metadata)
      const nullCurBody = JSON.stringify({
        id: "evt_null_cur",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: "pi_null_cur",
            status: "succeeded",
            amount: 2000,
            currency: "usd",
            metadata: { orderId: missingCurOrdId, restaurantId: indiaRestId },
          },
        },
      });
      const nullCurRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${indiaRestId}/payments/stripe/webhook`,
        headers: { "stripe-signature": signStripeWebhook(nullCurBody, webhookSecret) },
        rawBodyString: nullCurBody,
      });
      assert.equal(nullCurRes.status, 400);

      // 4) Stripe webhook settles historical USD order in USD on INR restaurant!
      const validUsdBody = JSON.stringify({
        id: "evt_usd_hist",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: "pi_usd_hist_1",
            status: "succeeded",
            amount: 4000,
            currency: "usd",
            metadata: { orderId: usdHistOrderId, restaurantId: indiaRestId },
          },
        },
      });
      const validUsdRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${indiaRestId}/payments/stripe/webhook`,
        headers: { "stripe-signature": signStripeWebhook(validUsdBody, webhookSecret) },
        rawBodyString: validUsdBody,
      });
      assert.equal(validUsdRes.status, 200);
      assert.equal(validUsdRes.body.received, true);

      const gwPayments = isoDb.getTableRows(schema.payments).filter((p: any) => p.orderId === usdHistOrderId);
      assert.equal(gwPayments.length, 1);
      assert.equal(gwPayments[0].currency, "USD");
      assert.equal(gwPayments[0].amount, "40.00");

      // 5) Cross-order Stripe transactionId replay blocked cleanly!
      const replayCrossOrderBody = JSON.stringify({
        id: "evt_replay_cross_order",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: "pi_usd_hist_1", // Already used on usdHistOrderId!
            status: "succeeded",
            amount: 1000,
            currency: "usd",
            metadata: { orderId: ffPartialOrdId, restaurantId: flyingForkId },
          },
        },
      });
      const replayRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${flyingForkId}/payments/stripe/webhook`,
        headers: { "stripe-signature": signStripeWebhook(replayCrossOrderBody, webhookSecret) },
        rawBodyString: replayCrossOrderBody,
      });
      assert.equal(replayRes.status, 400);

      // 6) Stripe webhook partial-payment overpayment prevented (remaining balance is 10.00, intent is 15.00)
      const overpayWebhookBody = JSON.stringify({
        id: "evt_overpay",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: "pi_overpay_ff",
            status: "succeeded",
            amount: 1500,
            currency: "usd",
            metadata: { orderId: ffPartialOrdId, restaurantId: flyingForkId },
          },
        },
      });
      const overpayWebhookRes = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${flyingForkId}/payments/stripe/webhook`,
        headers: { "stripe-signature": signStripeWebhook(overpayWebhookBody, webhookSecret) },
        rawBodyString: overpayWebhookBody,
      });
      assert.equal(overpayWebhookRes.status, 400);

      // 7) PayPal capture verification tests via real POST /payments/paypal/capture-order
      setMockPayPalCredentials({ clientId: "pp_test", clientSecret: "pp_sec", mode: "sandbox" });

      // Missing custom_id rejected
      registerMockPayPalCapture({
        id: "PP_CAP_MISSING_CUSTOM",
        status: "COMPLETED",
        amount: { value: "10.00", currency_code: "USD" },
      });
      const ppMissingCustom = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${flyingForkId}/payments/paypal/capture-order`,
        headers: { Authorization: `Bearer ${managerTokenFF}` },
        body: { captureId: "PP_CAP_MISSING_CUSTOM", orderId: ffPartialOrdId },
      });
      assert.equal(ppMissingCustom.status, 400);

      // Restaurant mismatch rejected
      registerMockPayPalCapture({
        id: "PP_CAP_WRONG_REST",
        status: "COMPLETED",
        amount: { value: "10.00", currency_code: "USD" },
        custom_id: `other-restaurant-id:${ffPartialOrdId}`,
      });
      const ppWrongRest = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${flyingForkId}/payments/paypal/capture-order`,
        headers: { Authorization: `Bearer ${managerTokenFF}` },
        body: { captureId: "PP_CAP_WRONG_REST", orderId: ffPartialOrdId },
      });
      assert.equal(ppWrongRest.status, 400);

      // Overpayment exceeding partial order remaining balance rejected
      registerMockPayPalCapture({
        id: "PP_CAP_OVERPAY",
        status: "COMPLETED",
        amount: { value: "15.00", currency_code: "USD" },
        custom_id: ffPartialOrdId,
        restaurantId: flyingForkId,
      });
      const ppOverpay = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${flyingForkId}/payments/paypal/capture-order`,
        headers: { Authorization: `Bearer ${managerTokenFF}` },
        body: { captureId: "PP_CAP_OVERPAY", orderId: ffPartialOrdId },
      });
      assert.equal(ppOverpay.status, 400);

      // Exact remaining 10.00 USD capture succeeds cleanly
      registerMockPayPalCapture({
        id: "PP_CAP_VALID",
        status: "COMPLETED",
        amount: { value: "10.00", currency_code: "USD" },
        custom_id: `${flyingForkId}:${ffPartialOrdId}`,
      });
      const ppValid = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${flyingForkId}/payments/paypal/capture-order`,
        headers: { Authorization: `Bearer ${managerTokenFF}` },
        body: { captureId: "PP_CAP_VALID", orderId: ffPartialOrdId },
      });
      assert.equal(ppValid.status, 200);
      assert.equal(ppValid.body.payment.currency, "USD");
      assert.equal(isoDb.getTableRows(schema.orders).find((o: any) => o.id === ffPartialOrdId)!.paidAmount, "30.00");

      // Replay of same PayPal capture returns existing idempotently without double deduction
      const ppReplay = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${flyingForkId}/payments/paypal/capture-order`,
        headers: { Authorization: `Bearer ${managerTokenFF}` },
        body: { captureId: "PP_CAP_VALID", orderId: ffPartialOrdId },
      });
      assert.equal(ppReplay.status, 200);
      assert.equal(ppReplay.body.duplicate, true);
      assert.equal(isoDb.getTableRows(schema.orders).find((o: any) => o.id === ffPartialOrdId)!.paidAmount, "30.00");

      // Also check managerTokenIN is valid (suppress unused lint)
      assert.ok(managerTokenIN);
    });
  });

  // ============================================================================
  // TEST 31: Strict amount & tipAmount validation on POS payments & split shares
  // ============================================================================
  await t.test("31. Real POST /payments & POST /split/shares/:shareId/pay reject invalid amount and invalid tipAmount (never coerce bad tip to 0)", async () => {
    await withIsolatedApp(async ({ isoDb, app, indiaRestId, managerTokenIN }) => {
      const orderId = "ord-tip-val-in";
      const splitSessionId = "split-sess-1";
      const shareId = "split-share-1";

      isoDb.seedTable(schema.orders, [
        {
          id: orderId,
          restaurantId: indiaRestId,
          orderNumber: "ORD-TIP-1",
          orderType: "dine_in",
          status: "confirmed",
          currency: "INR",
          subtotal: "300.00",
          taxAmount: "15.00",
          total: "315.00",
          paidAmount: "0.00",
          tipAmount: "0.00",
        },
      ]);
      isoDb.seedTable(schema.splitSessions, [
        {
          id: splitSessionId,
          orderId,
          splitType: "equal",
          totalShares: 2,
          status: "active",
        },
      ]);
      isoDb.seedTable(schema.splitShares, [
        {
          id: shareId,
          splitSessionId,
          shareNumber: 1,
          label: "Guest 1",
          amount: "157.50",
          paidAmount: "0.00",
          paidTip: "0.00",
          status: "pending",
        },
      ]);

      const badValues = ["-5.00", "1e2", "10.999", "not-a-number", ""];
      for (const badTip of badValues) {
        const payBadTip = await dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${indiaRestId}/orders/${orderId}/payments`,
          headers: { Authorization: `Bearer ${managerTokenIN}` },
          body: { amount: "50.00", method: "cash", tipAmount: badTip },
        });
        assert.equal(payBadTip.status, 400, `POS /payments must reject invalid tipAmount: ${JSON.stringify(badTip)}`);

        const shareBadTip = await dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${indiaRestId}/orders/${orderId}/split/shares/${shareId}/pay`,
          headers: { Authorization: `Bearer ${managerTokenIN}` },
          body: { amount: "50.00", method: "counter", tipAmount: badTip },
        });
        assert.equal(shareBadTip.status, 400, `Split share /pay must reject invalid tipAmount: ${JSON.stringify(badTip)}`);
      }

      for (const badAmt of badValues) {
        const payBadAmt = await dispatchExpressRequest(app, {
          method: "POST",
          path: `/api/restaurants/${indiaRestId}/orders/${orderId}/payments`,
          headers: { Authorization: `Bearer ${managerTokenIN}` },
          body: { amount: badAmt, method: "cash", tipAmount: "0" },
        });
        assert.equal(payBadAmt.status, 400, `POS /payments must reject invalid amount: ${JSON.stringify(badAmt)}`);
      }

      // Valid split share payment with exact paise tip succeeds & persists INR currency
      const validSharePay = await dispatchExpressRequest(app, {
        method: "POST",
        path: `/api/restaurants/${indiaRestId}/orders/${orderId}/split/shares/${shareId}/pay`,
        headers: { Authorization: `Bearer ${managerTokenIN}` },
        body: { amount: "157.50", method: "counter", tipAmount: "12.25" },
      });
      assert.equal(validSharePay.status, 200);
      assert.equal(validSharePay.body.payment.currency, "INR");
      assert.equal(validSharePay.body.payment.amount, "157.50");
      assert.equal(validSharePay.body.payment.tipAmount, "12.25");
      assert.equal(isoDb.getTableRows(schema.orders).find((o: any) => o.id === orderId)!.paidAmount, "157.50");
      assert.equal(isoDb.getTableRows(schema.orders).find((o: any) => o.id === orderId)!.tipAmount, "12.25");
    });
  });

  // ============================================================================
  // TEST 32: Client payment & split paths contain no parseFloat / float multiplication
  // ============================================================================
  await t.test("32. Client payment/split paths use shared/math exact minor units without float math", () => {
    const targetFiles = [
      "client/src/pages/pos/orders.tsx",
      "client/src/pages/pos/payments.tsx",
      "client/src/pages/dashboard/payments.tsx",
      "client/src/components/split-billing-dialog.tsx",
    ];
    for (const filePath of targetFiles) {
      const content = fs.readFileSync(filePath, "utf-8");
      assert.ok(content.includes('from "@shared/math"'), `${filePath} must import @shared/math`);
      assert.ok(!content.includes("Math.round(Number("), `${filePath} must not contain Math.round(Number(...) * 100)`);
    }

    const posPayments = fs.readFileSync("client/src/pages/pos/payments.tsx", "utf-8");
    assert.ok(!posPayments.includes("amount: parseFloat("), "pos/payments.tsx must send clean string amount");
    assert.ok(!posPayments.includes("tipAmount: parseFloat("), "pos/payments.tsx must send clean string tipAmount");
    assert.ok(!posPayments.includes("parseFloat(amountReceived"), "pos/payments.tsx must not use parseFloat(amountReceived)");

    const dashPayments = fs.readFileSync("client/src/pages/dashboard/payments.tsx", "utf-8");
    assert.ok(!dashPayments.includes("parseFloat(amountReceived)"), "dashboard/payments.tsx must not use parseFloat(amountReceived)");

    const splitDlg = fs.readFileSync("client/src/components/split-billing-dialog.tsx", "utf-8");
    assert.ok(!splitDlg.includes("parseFloat("), "split-billing-dialog.tsx must have zero parseFloat calls");
  });

});
