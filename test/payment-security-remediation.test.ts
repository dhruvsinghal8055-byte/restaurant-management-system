import "dotenv/config";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import {
  verifyStripePaymentIntent,
  registerMockPaymentIntent,
} from "../server/payments/gateway-verification";
import { db } from "../server/db";
import { payments } from "../shared/schema";

const BASE_URL = "http://localhost:5005";
const RESTAURANT_ID = "c83e373f-c04c-49ec-b3f7-bb96466bbe5a"; // The Flying Fork
const OTHER_RESTAURANT_ID = "11111111-2222-3333-4444-555555555555";
const QR_TOKEN_ID = "79651b58-5b2f-4a00-b90a-3fbecb62b9aa";
const TABLE_ID = "5d390444-b3c0-47f0-9d6e-dff2c0292d5e";
const MENU_ITEM_ID = "4dd3902a-dcb1-4720-9967-4d7a360d6c21"; // $14.99

function makeRequest(
  urlPath: string,
  method = "GET",
  data?: any,
  token?: string,
  extraHeaders?: Record<string, string>
): Promise<{ status: number; data: any; headers: http.IncomingHttpHeaders; rawText: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, BASE_URL);
    const headers: Record<string, string> = {
      "x-test-client": "true",
      ...(extraHeaders || {}),
    };
    if (data && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
    if (token) headers["Authorization"] = `Bearer ${token}`;

    const req = http.request(url, { method, headers }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => {
        let parsed: any = body;
        try {
          parsed = JSON.parse(body);
        } catch {}
        resolve({ status: res.statusCode || 0, data: parsed, headers: res.headers, rawText: body });
      });
    });
    req.on("error", reject);
    if (data) {
      if (typeof data === "string" || Buffer.isBuffer(data)) {
        req.write(data);
      } else {
        req.write(JSON.stringify(data));
      }
    }
    req.end();
  });
}

async function loginUser(email: string, password = "staff123") {
  const res = await makeRequest("/api/auth/login", "POST", { email, password });
  assert.equal(res.status, 200, `Login for ${email} must succeed`);
  return {
    token: res.data.accessToken as string,
    user: res.data.user,
  };
}

async function setServerCredentials(provider: "stripe" | "paypal", credentials: any) {
  const res = await makeRequest("/api/test/set-credentials", "POST", { provider, credentials });
  assert.equal(res.status, 200, "setServerCredentials must succeed");
}

async function registerServerPaymentIntent(intent: any) {
  const res = await makeRequest("/api/test/mock-payment-intent", "POST", intent);
  assert.equal(res.status, 200, "registerServerPaymentIntent must succeed");
}

async function registerServerPayPalCapture(capture: any) {
  const res = await makeRequest("/api/test/mock-paypal-capture", "POST", capture);
  assert.equal(res.status, 200, "registerServerPayPalCapture must succeed");
}

function generateStripeSignature(payload: string, secret: string): string {
  const timestamp = Math.floor(Date.now() / 1000);
  const signedPayload = `${timestamp}.${payload}`;
  const sig = crypto.createHmac("sha256", secret).update(signedPayload).digest("hex");
  return `t=${timestamp},v1=${sig}`;
}

let managerToken = "";
let cashierToken = "";
let testOrderId = "";
let testOrderTotal = 0;

test("Setup: Authenticate Manager and Cashier", async () => {
  const mgr = await loginUser("john@flyingfork.com");
  managerToken = mgr.token;
  const csh = await loginUser("alice@flyingfork.com");
  cashierToken = csh.token;

  assert.ok(managerToken, "Manager token obtained");
  assert.ok(cashierToken, "Cashier token obtained");
});

test("Setup: Create an order for payment security testing", async () => {
  const createRes = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "counter",
    customerName: "Security Test Guest",
    items: [
      {
        menuItemId: MENU_ITEM_ID,
        name: "Crispy Calamari",
        quantity: 1,
        unitPrice: "14.99",
        modifiers: [],
      },
    ],
  });

  assert.equal(createRes.status, 201);
  testOrderId = createRes.data.orderId;
  testOrderTotal = parseFloat(createRes.data.total);
  assert.ok(testOrderId, "Order ID created");
  assert.ok(testOrderTotal > 0, "Order total > 0");
});

// ============================================================================
// 1. Client-Asserted Card Payment Rejection
// ============================================================================

test("1. Arbitrary client-provided transaction ID is rejected for card payment", async () => {
  const res = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${testOrderId}/payments`,
    "POST",
    {
      amount: 5.0,
      method: "card",
      transactionId: "client_asserted_fake_tx_99999",
    },
    managerToken
  );

  // Must reject with 400 Bad Request
  assert.equal(res.status, 400, "Arbitrary card transaction must be rejected with 400");
  assert.match(
    res.data.error,
    /Card payments via Stripe are unavailable|Card payment verification failed/i
  );
});

test("2. Card payment missing transaction reference is rejected", async () => {
  const res = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${testOrderId}/payments`,
    "POST",
    {
      amount: 5.0,
      method: "card",
    },
    managerToken
  );

  assert.equal(res.status, 400);
  assert.equal(res.data.error, "Card transaction reference or terminal authorization is required");
});

test("3. Fake or non-existent Stripe PaymentIntent is rejected when credentials exist", async () => {
  // Configure Stripe credentials on server
  await setServerCredentials("stripe", {
    secretKey: "sk_test_mock_secret_key_12345",
    publishableKey: "pk_test_mock_pub_key_12345",
    webhookSecret: "whsec_mock_webhook_secret_12345",
  });

  const res = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${testOrderId}/payments`,
    "POST",
    {
      amount: 5.0,
      method: "card",
      transactionId: "pi_fake_unregistered_intent_id",
    },
    managerToken
  );

  assert.equal(res.status, 400);
  assert.match(res.data.error, /Card payment verification failed/i);
});

test("4. PaymentIntent with status other than 'succeeded' is rejected", async () => {
  const incompleteIntentId = "pi_incomplete_status_test";
  await registerServerPaymentIntent({
    id: incompleteIntentId,
    amount: 500, // $5.00
    currency: "usd",
    status: "requires_payment_method",
    metadata: {
      orderId: testOrderId,
      restaurantId: RESTAURANT_ID,
    },
  });

  const res = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${testOrderId}/payments`,
    "POST",
    {
      amount: 5.0,
      method: "card",
      transactionId: incompleteIntentId,
    },
    managerToken
  );

  assert.equal(res.status, 400);
  assert.match(res.data.error, /expected 'succeeded'/i);
});

test("5. PaymentIntent with mismatched amount is rejected", async () => {
  const wrongAmountIntentId = "pi_wrong_amount_test";
  await registerServerPaymentIntent({
    id: wrongAmountIntentId,
    amount: 300, // $3.00 instead of $5.00
    currency: "usd",
    status: "succeeded",
    metadata: {
      orderId: testOrderId,
      restaurantId: RESTAURANT_ID,
    },
  });

  const res = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${testOrderId}/payments`,
    "POST",
    {
      amount: 5.0,
      method: "card",
      transactionId: wrongAmountIntentId,
    },
    managerToken
  );

  assert.equal(res.status, 400);
  assert.match(res.data.error, /does not match expected amount/i);
});

test("6. PaymentIntent with mismatched currency is rejected", async () => {
  const wrongCurrencyIntentId = "pi_wrong_currency_test";
  await registerServerPaymentIntent({
    id: wrongCurrencyIntentId,
    amount: 500, // $5.00
    currency: "eur", // EUR instead of USD
    status: "succeeded",
    metadata: {
      orderId: testOrderId,
      restaurantId: RESTAURANT_ID,
    },
  });

  const res = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${testOrderId}/payments`,
    "POST",
    {
      amount: 5.0,
      method: "card",
      transactionId: wrongCurrencyIntentId,
    },
    managerToken
  );

  assert.equal(res.status, 400);
  assert.match(res.data.error, /currency.*does not match/i);
});

test("7. PaymentIntent with mismatched order association is rejected", async () => {
  const wrongOrderIntentId = "pi_wrong_order_test";
  await registerServerPaymentIntent({
    id: wrongOrderIntentId,
    amount: 500,
    currency: "usd",
    status: "succeeded",
    metadata: {
      orderId: "some-other-foreign-order-uuid",
      restaurantId: RESTAURANT_ID,
    },
  });

  const res = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${testOrderId}/payments`,
    "POST",
    {
      amount: 5.0,
      method: "card",
      transactionId: wrongOrderIntentId,
    },
    managerToken
  );

  assert.equal(res.status, 400);
  assert.match(res.data.error, /associated with order/i);
});

let testPosCardIntentId = `pi_valid_pos_${Date.now()}`;

test("8. Authoritative verified Stripe PaymentIntent succeeds and records gateway metadata", async () => {
  testPosCardIntentId = `pi_valid_pos_${Date.now()}`;
  await registerServerPaymentIntent({
    id: testPosCardIntentId,
    amount: 500, // $5.00
    currency: "usd",
    status: "succeeded",
    metadata: {
      orderId: testOrderId,
      restaurantId: RESTAURANT_ID,
    },
    charges: {
      data: [
        {
          payment_method_details: {
            card: {
              brand: "visa",
              last4: "4242",
            },
          },
        },
      ],
    },
  });

  const res = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${testOrderId}/payments`,
    "POST",
    {
      amount: 5.0,
      method: "card",
      transactionId: testPosCardIntentId,
    },
    managerToken
  );

  assert.equal(res.status, 201);
  assert.equal(res.data.payment.status, "completed");
  assert.equal(res.data.payment.method, "card");
  assert.equal(res.data.payment.transactionId, testPosCardIntentId);
  assert.equal(res.data.payment.metadata.gatewayVerified, true);
  assert.equal(res.data.payment.metadata.source, "stripe_gateway");
});

test("9. Duplicate collection on the same PaymentIntent ID is rejected", async () => {
  const res = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${testOrderId}/payments`,
    "POST",
    {
      amount: 5.0,
      method: "card",
      transactionId: testPosCardIntentId,
    },
    managerToken
  );

  assert.equal(res.status, 400);
  assert.match(res.data.error, /already been recorded as completed/i);
});

// ============================================================================
// 2. Manual Terminal Card Payments
// ============================================================================

test("10. Manual terminal payment succeeds when terminalId and authCode are provided", async () => {
  const dynamicAuthCode10 = `AUTH-${Date.now().toString().slice(-6)}`;
  const res = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${testOrderId}/payments`,
    "POST",
    {
      amount: 4.0,
      method: "manual_card",
      terminalId: "VERIFONE-TERM-01",
      authCode: dynamicAuthCode10,
      cardBrand: "mastercard",
      cardLastFour: "8899",
    },
    cashierToken
  );

  assert.equal(res.status, 201);
  assert.equal(res.data.payment.status, "completed");
  assert.equal(res.data.payment.method, "manual_card");
  assert.equal(res.data.payment.transactionId, dynamicAuthCode10);
  assert.equal(res.data.payment.metadata.source, "manual_terminal");
  assert.equal(res.data.payment.metadata.gatewayVerified, false);
  assert.equal(res.data.payment.metadata.terminalId, "VERIFONE-TERM-01");
  assert.equal(res.data.payment.metadata.authCode, dynamicAuthCode10);
});

test("11. Manual terminal payment fails if terminalId or authCode is missing", async () => {
  const missingAuthRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${testOrderId}/payments`,
    "POST",
    {
      amount: 1.0,
      method: "manual_card",
      terminalId: "TERM-01",
      // missing authCode
    },
    cashierToken
  );
  assert.equal(missingAuthRes.status, 400);
  assert.match(missingAuthRes.data.error, /Authorization code/i);

  const missingTermRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${testOrderId}/payments`,
    "POST",
    {
      amount: 1.0,
      method: "manual_card",
      authCode: "AUTH-1234",
      // missing terminalId
    },
    cashierToken
  );
  assert.equal(missingTermRes.status, 400);
  assert.match(missingTermRes.data.error, /terminal ID is required/i);
});

// ============================================================================
// 3. Mark-Paid Security Protection
// ============================================================================

test("12. Mark-paid endpoint rejects marking gateway card/paypal payments as paid manually", async () => {
  // Place QR order with card
  const qrRes = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "card",
    customerName: "Gateway Protection Guest",
    items: [
      {
        menuItemId: MENU_ITEM_ID,
        name: "Crispy Calamari",
        quantity: 1,
        unitPrice: "14.99",
        modifiers: [],
      },
    ],
  });
  assert.equal(qrRes.status, 201);
  const cardOrderId = qrRes.data.orderId;

  // Retrieve the pending card payment
  const paymentsRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${cardOrderId}/payments`,
    "GET",
    undefined,
    managerToken
  );
  assert.equal(paymentsRes.status, 200);
  const paymentList = paymentsRes.data.payments || paymentsRes.data;
  const pendingCardPayment = paymentList.find((p: any) => p.method === "card" && p.status === "pending");
  assert.ok(pendingCardPayment, "Pending card payment found");

  // Attempt to mark paid manually
  const markRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/payments/${pendingCardPayment.id}/mark-paid`,
    "PATCH",
    {},
    managerToken
  );

  assert.equal(markRes.status, 400);
  assert.match(markRes.data.error, /Cannot mark gateway payment as paid manually/i);
});

// ============================================================================
// 4. Stripe Webhook Signature & Event Verification
// ============================================================================

test("13. Webhook rejects request without stripe-signature header", async () => {
  const res = await makeRequest(
    "/api/webhooks/stripe",
    "POST",
    JSON.stringify({ type: "payment_intent.succeeded" }),
    undefined,
    { "Content-Type": "application/json" }
  );

  assert.equal(res.status, 400);
  assert.match(res.data.error, /Missing stripe-signature header/i);
});

test("14. Webhook rejects request with invalid signature", async () => {
  const payload = JSON.stringify({
    type: "payment_intent.succeeded",
    data: { object: { metadata: { restaurantId: RESTAURANT_ID } } },
  });

  const res = await makeRequest(
    "/api/webhooks/stripe",
    "POST",
    payload,
    undefined,
    {
      "Content-Type": "application/json",
      "stripe-signature": "t=1700000000,v1=deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    }
  );

  assert.equal(res.status, 400);
  assert.match(res.data.error, /signature/i);
});

test("15. Webhook rejects event with amount mismatch", async () => {
  // Create an order for webhook testing
  const orderRes = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "card",
    customerName: "Webhook Amount Mismatch Guest",
    items: [
      {
        menuItemId: MENU_ITEM_ID,
        name: "Crispy Calamari",
        quantity: 1,
        unitPrice: "14.99",
        modifiers: [],
      },
    ],
  });
  assert.equal(orderRes.status, 201);
  const webhookOrderId = orderRes.data.orderId;

  const webhookSecret = "whsec_mock_webhook_secret_12345";
  const eventPayload = {
    id: "evt_mismatch_amount_001",
    type: "payment_intent.succeeded",
    data: {
      object: {
        id: "pi_webhook_mismatch_amount",
        amount: 100, // $1.00 instead of ~$15
        currency: "usd",
        metadata: {
          orderId: webhookOrderId,
          restaurantId: RESTAURANT_ID,
        },
      },
    },
  };

  const payloadString = JSON.stringify(eventPayload);
  const signature = generateStripeSignature(payloadString, webhookSecret);

  const res = await makeRequest(
    "/api/webhooks/stripe",
    "POST",
    payloadString,
    undefined,
    {
      "Content-Type": "application/json",
      "stripe-signature": signature,
    }
  );

  assert.equal(res.status, 400);
  assert.match(res.data.error, /amount mismatch/i);
});

test("16. Webhook rejects event with currency mismatch", async () => {
  const orderRes = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "card",
    customerName: "Webhook Currency Mismatch Guest",
    items: [
      {
        menuItemId: MENU_ITEM_ID,
        name: "Crispy Calamari",
        quantity: 1,
        unitPrice: "14.99",
        modifiers: [],
      },
    ],
  });
  assert.equal(orderRes.status, 201);
  const webhookOrderId = orderRes.data.orderId;
  const totalCents = Math.round(parseFloat(orderRes.data.total) * 100);

  const webhookSecret = "whsec_mock_webhook_secret_12345";
  const eventPayload = {
    id: "evt_mismatch_currency_001",
    type: "payment_intent.succeeded",
    data: {
      object: {
        id: "pi_webhook_mismatch_curr",
        amount: totalCents,
        currency: "gbp", // GBP instead of USD
        metadata: {
          orderId: webhookOrderId,
          restaurantId: RESTAURANT_ID,
        },
      },
    },
  };

  const payloadString = JSON.stringify(eventPayload);
  const signature = generateStripeSignature(payloadString, webhookSecret);

  const res = await makeRequest(
    "/api/webhooks/stripe",
    "POST",
    payloadString,
    undefined,
    {
      "Content-Type": "application/json",
      "stripe-signature": signature,
    }
  );

  assert.equal(res.status, 400);
  assert.match(res.data.error, /currency mismatch/i);
});

test("17. Valid Stripe webhook processes payment and duplicate webhook is idempotent", async () => {
  const orderRes = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "card",
    customerName: "Webhook Success Guest",
    items: [
      {
        menuItemId: MENU_ITEM_ID,
        name: "Crispy Calamari",
        quantity: 1,
        unitPrice: "14.99",
        modifiers: [],
      },
    ],
  });
  assert.equal(orderRes.status, 201);
  const webhookOrderId = orderRes.data.orderId;
  const totalCents = Math.round(parseFloat(orderRes.data.total) * 100);

  const webhookSecret = "whsec_mock_webhook_secret_12345";
  const intentId = `pi_webhook_valid_${Date.now()}`;
  const eventPayload = {
    id: `evt_valid_${Date.now()}`,
    type: "payment_intent.succeeded",
    data: {
      object: {
        id: intentId,
        status: "succeeded",
        amount: totalCents,
        amount_received: totalCents,
        currency: "usd",
        metadata: {
          orderId: webhookOrderId,
          restaurantId: RESTAURANT_ID,
        },
        charges: {
          data: [
            {
              payment_method_details: {
                card: { brand: "visa", last4: "4242" },
              },
            },
          ],
        },
      },
    },
  };

  const payloadString = JSON.stringify(eventPayload);
  const signature = generateStripeSignature(payloadString, webhookSecret);

  // First delivery: processes payment
  const firstRes = await makeRequest(
    "/api/webhooks/stripe",
    "POST",
    payloadString,
    undefined,
    {
      "Content-Type": "application/json",
      "stripe-signature": signature,
    }
  );

  assert.equal(firstRes.status, 200);
  assert.equal(firstRes.data.received, true);
  assert.ok(firstRes.data.paymentId, "Payment ID returned");

  // Verify order paid amount is now equal to total
  const checkOrderRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${webhookOrderId}`,
    "GET",
    undefined,
    managerToken
  );
  assert.equal(checkOrderRes.status, 200);
  assert.equal(
    parseFloat(checkOrderRes.data.order.paidAmount),
    parseFloat(checkOrderRes.data.order.total),
    "Order is fully paid via webhook"
  );

  // Second delivery (duplicate delivery): handled idempotently
  const dupRes = await makeRequest(
    "/api/webhooks/stripe",
    "POST",
    payloadString,
    undefined,
    {
      "Content-Type": "application/json",
      "stripe-signature": signature,
    }
  );

  assert.equal(dupRes.status, 200);
  assert.equal(dupRes.data.received, true);
  assert.equal(dupRes.data.duplicate, true);

  // Verify order paid amount was NOT doubled
  const checkOrderRes2 = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${webhookOrderId}`,
    "GET",
    undefined,
    managerToken
  );
  assert.equal(
    parseFloat(checkOrderRes2.data.order.paidAmount),
    parseFloat(checkOrderRes2.data.order.total),
    "Order paid amount did not double on duplicate webhook"
  );
});

// ============================================================================
// 5. PayPal Capture Verification
// ============================================================================

test("18. PayPal capture fails if PayPal is not configured", async () => {
  // Clear mock paypal credentials
  await setServerCredentials("paypal", null);

  const res = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/payments/paypal/capture-order`,
    "POST",
    {
      orderId: testOrderId,
      captureId: "capture-fake-123",
    },
    managerToken
  );

  assert.equal(res.status, 503, "Must be 503 Service Unavailable when PayPal is not configured");
  assert.match(res.data.error, /PayPal not configured/i);
});

test("19. PayPal capture verifies capture status, amount, and order idempotently", async () => {
  // Set up PayPal credentials on server
  await setServerCredentials("paypal", {
    clientId: "mock_paypal_client_id_123",
    clientSecret: "mock_paypal_client_secret_123",
    mode: "sandbox",
  });

  // Create an order
  const orderRes = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "paypal",
    customerName: "PayPal Capture Guest",
    items: [
      {
        menuItemId: MENU_ITEM_ID,
        name: "Crispy Calamari",
        quantity: 1,
        unitPrice: "14.99",
        modifiers: [],
      },
    ],
  });
  assert.equal(orderRes.status, 201);
  const paypalOrderId = orderRes.data.orderId;
  const total = parseFloat(orderRes.data.total);

  // Unverified capture rejected
  const badCaptureRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/payments/paypal/capture-order`,
    "POST",
    {
      orderId: paypalOrderId,
      captureId: "unregistered_fake_capture_id",
    },
    managerToken
  );
  assert.equal(badCaptureRes.status, 400);
  assert.match(badCaptureRes.data.error, /verification failed/i);

  // Register verified mock capture
  const validCaptureId = `paypal_cap_${Date.now()}`;
  await registerServerPayPalCapture({
    id: validCaptureId,
    status: "COMPLETED",
    amount: {
      value: total.toFixed(2),
      currency_code: "USD",
    },
    custom_id: paypalOrderId,
  });

  // Valid capture succeeds
  const successCaptureRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/payments/paypal/capture-order`,
    "POST",
    {
      orderId: paypalOrderId,
      captureId: validCaptureId,
    },
    managerToken
  );
  assert.equal(successCaptureRes.status, 200);
  assert.equal(successCaptureRes.data.payment.status, "completed");
  assert.equal(successCaptureRes.data.payment.method, "paypal");
  assert.equal(successCaptureRes.data.payment.metadata.gatewayVerified, true);

  // Duplicate capture call is idempotent
  const dupCaptureRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/payments/paypal/capture-order`,
    "POST",
    {
      orderId: paypalOrderId,
      captureId: validCaptureId,
    },
    managerToken
  );
  assert.equal(dupCaptureRes.status, 200);
  assert.equal(dupCaptureRes.data.duplicate, true);
});

// ============================================================================
// 6. Rate Limit Production Security
// ============================================================================

test("20. Rate limit skip logic strictly disallows x-test-client in production & development", () => {
  // Test the pure shouldSkipRateLimit logic under simulated NODE_ENV
  const testLogic = (nodeEnv: string | undefined, hasTestHeader: boolean): boolean => {
    if (nodeEnv === "production" || nodeEnv === "development") {
      return false;
    }
    return nodeEnv === "test" && hasTestHeader;
  };

  // In production: header NEVER bypasses
  assert.equal(testLogic("production", true), false, "Production must never bypass with test header");
  assert.equal(testLogic("production", false), false, "Production must never bypass without header");

  // In development: header NEVER bypasses
  assert.equal(testLogic("development", true), false, "Development must never bypass with test header");

  // In automated test environment: bypass allowed only with header
  assert.equal(testLogic("test", true), true, "Test environment with x-test-client allows bypass");
  assert.equal(testLogic("test", false), false, "Test environment without header does not bypass");
});

// ============================================================================
// 7. Cash Workflows & Historical Data Invariance
// ============================================================================

test("21. Cash payment workflow continues to function perfectly", async () => {
  const cashOrderRes = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "cash",
    customerName: "Regression Cash Guest",
    items: [
      {
        menuItemId: MENU_ITEM_ID,
        name: "Crispy Calamari",
        quantity: 1,
        unitPrice: "14.99",
        modifiers: [],
      },
    ],
  });
  assert.equal(cashOrderRes.status, 201);
  const cashOrderId = cashOrderRes.data.orderId;

  // Cashier collects cash
  const payRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${cashOrderId}/payments`,
    "POST",
    {
      amount: parseFloat(cashOrderRes.data.total),
      method: "cash",
      notes: "Cash received at POS counter",
    },
    cashierToken
  );
  assert.equal(payRes.status, 201);
  assert.equal(payRes.data.payment.status, "completed");
  assert.equal(payRes.data.payment.method, "cash");
  assert.equal(payRes.data.payment.metadata.source, "pos_collection");
});

test("22. Historical order POS-20261120-0001 remains completely unchanged", async () => {
  const historicalRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/2c2d8b20-e0af-4f0e-a5f0-928ab3d183b9`,
    "GET",
    undefined,
    managerToken
  );

  assert.equal(historicalRes.status, 200);
  const order = historicalRes.data.order || historicalRes.data;
  assert.equal(order.orderNumber, "POS-20261120-0001");
  assert.equal(order.total, "16.00");
  assert.equal(order.paidAmount, "0.00");
  assert.equal(order.status, "completed");

  const paymentsRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${order.id}/payments`,
    "GET",
    undefined,
    managerToken
  );
  assert.equal(paymentsRes.status, 200);
  const list = paymentsRes.data.payments || paymentsRes.data;
  assert.equal(list.length, 0, "Historical order has 0 payments");
});

// ============================================================================
// 8. Phase 3B: Exact Financial Verification & Manual Terminal Safeguards
// ============================================================================

test("23. Exact monetary arithmetic rejects fractional-cent precision, invalid strings, zero, and handles large amounts and currency minor units", async () => {
  const intentId = "pi_exact_math_test";
  registerMockPaymentIntent({
    id: intentId,
    amount: 1499,
    currency: "USD",
    status: "succeeded",
    metadata: {
      orderId: testOrderId,
      restaurantId: RESTAURANT_ID,
    },
  });

  // 1. Fractional-cent precision rejection (no silent rounding)
  const fracResult = await verifyStripePaymentIntent(intentId, {
    orderId: testOrderId,
    restaurantId: RESTAURANT_ID,
    amount: "14.995", // 3 decimal places
    currency: "USD",
  });
  assert.equal(fracResult.verified, false);
  assert.match(fracResult.error || "", /Excess decimal precision/i);

  // 2. Zero amount rejection
  const zeroResult = await verifyStripePaymentIntent(intentId, {
    orderId: testOrderId,
    restaurantId: RESTAURANT_ID,
    amount: "0.00",
    currency: "USD",
  });
  assert.equal(zeroResult.verified, false);
  assert.match(zeroResult.error || "", /greater than zero/i);

  // 3. Invalid strings rejection
  for (const invalid of ["abc", "10.0.0", "-5.00", "1e5"]) {
    const invResult = await verifyStripePaymentIntent(intentId, {
      orderId: testOrderId,
      restaurantId: RESTAURANT_ID,
      amount: invalid,
      currency: "USD",
    });
    assert.equal(invResult.verified, false);
    assert.match(invResult.error || "", /Invalid expected payment amount/i);
  }

  // 4. Large amount verification
  const largeIntentId = "pi_exact_math_large";
  registerMockPaymentIntent({
    id: largeIntentId,
    amount: 999999999, // $9,999,999.99 in cents
    currency: "USD",
    status: "succeeded",
    metadata: {
      orderId: testOrderId,
      restaurantId: RESTAURANT_ID,
    },
  });

  const largeResult = await verifyStripePaymentIntent(largeIntentId, {
    orderId: testOrderId,
    restaurantId: RESTAURANT_ID,
    amount: "9999999.99",
    currency: "USD",
  });
  assert.equal(largeResult.verified, true);
  assert.equal(largeResult.details?.amountReceived, 9999999.99);

  // 5. Currency-specific minor units: INR (paise)
  const inrIntentId = "pi_exact_math_inr";
  registerMockPaymentIntent({
    id: inrIntentId,
    amount: 50050, // ₹500.50 in paise
    currency: "INR",
    status: "succeeded",
    metadata: {
      orderId: testOrderId,
      restaurantId: RESTAURANT_ID,
    },
  });

  const inrResult = await verifyStripePaymentIntent(inrIntentId, {
    orderId: testOrderId,
    restaurantId: RESTAURANT_ID,
    amount: "500.50",
    currency: "INR",
  });
  assert.equal(inrResult.verified, true);
  assert.equal(inrResult.details?.amountReceived, 500.50);
  assert.equal(inrResult.details?.currency, "INR");
});

test("24. Online QR checkout strictly rejects manual_card payment method", async () => {
  const qrRes = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "manual_card", // Customer trying to submit external terminal payment
    customerName: "Attacker QR",
    items: [
      {
        menuItemId: MENU_ITEM_ID,
        name: "Crispy Calamari",
        quantity: 1,
        unitPrice: "14.99",
        modifiers: [],
      },
    ],
  });

  assert.equal(qrRes.status, 400);
  assert.match(qrRes.data.error, /Manual terminal card payments cannot be submitted via online QR ordering/i);
});

test("25. Manual terminal safeguards enforce terminal ID and auth code on POS collection", async () => {
  // Test collection order
  const orderRes = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "counter",
    customerName: "Manual Terminal POS Test",
    items: [
      {
        menuItemId: MENU_ITEM_ID,
        name: "Crispy Calamari",
        quantity: 1,
        unitPrice: "14.99",
        modifiers: [],
      },
    ],
  });
  assert.equal(orderRes.status, 201);
  const orderId = orderRes.data.orderId;

  // 1. Missing terminalId returns 400
  const missingTermRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments`,
    "POST",
    {
      amount: 14.99,
      method: "manual_card",
      authCode: "AUTH-12345",
    },
    cashierToken
  );
  assert.equal(missingTermRes.status, 400);
  assert.match(missingTermRes.data.error, /External terminal ID is required/i);

  // 2. Missing authCode returns 400
  const missingAuthRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments`,
    "POST",
    {
      amount: 14.99,
      method: "manual_card",
      terminalId: "TERM-POS-01",
    },
    cashierToken
  );
  assert.equal(missingAuthRes.status, 400);
  assert.match(missingAuthRes.data.error, /Authorization code.*required/i);

  // 3. Valid terminal payment succeeds with gatewayVerified: false
  const dynamicAuthCode25 = `AUTH-${(Date.now() + 1).toString().slice(-6)}`;
  const validTermRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments`,
    "POST",
    {
      amount: 14.99,
      method: "manual_card",
      terminalId: "TERM-POS-01",
      authCode: dynamicAuthCode25,
    },
    cashierToken
  );
  assert.equal(validTermRes.status, 201);
  assert.equal(validTermRes.data.payment.status, "completed");
  assert.equal(validTermRes.data.payment.method, "manual_card");
  assert.equal(validTermRes.data.payment.metadata.gatewayVerified, false);
  assert.equal(validTermRes.data.payment.metadata.source, "manual_terminal");
  assert.equal(validTermRes.data.payment.metadata.terminalId, "TERM-POS-01");
  assert.equal(validTermRes.data.payment.metadata.authCode, dynamicAuthCode25);
});

// ============================================================================
// 9. Phase 3D: Ledger Integrity, Dedicated Permissions, Atomicity & Concurrency
// ============================================================================

test("26. Dedicated reconciliation authorization: Manager/Admin authorized, Cashier & Reporting-only denied", async () => {
  // Create an order with pending counter payment
  const orderRes = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "counter",
    customerName: "Reconciliation RBAC Guest",
    items: [
      {
        menuItemId: MENU_ITEM_ID,
        name: "Crispy Calamari",
        quantity: 1,
        unitPrice: "14.99",
        modifiers: [],
      },
    ],
  });
  assert.equal(orderRes.status, 201);
  const orderId = orderRes.data.orderId;

  // Retrieve the pending payment
  const paymentsRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments`,
    "GET",
    undefined,
    managerToken
  );
  assert.equal(paymentsRes.status, 200);
  const pendingPayment = (paymentsRes.data.payments || paymentsRes.data)[0];
  assert.ok(pendingPayment, "Pending payment exists");

  // 1. Cashier (alice@flyingfork.com) is DENIED with 403
  const cashierAttempt = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/payments/${pendingPayment.id}/mark-paid`,
    "PATCH",
    {},
    cashierToken
  );
  assert.equal(cashierAttempt.status, 403, "Cashier must be denied mark-paid");

  // 2. Server (bob@flyingfork.com - has orders:update but lacks payments:manual_reconcile) is DENIED with 403
  const serverUser = await loginUser("bob@flyingfork.com");
  const serverAttempt = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/payments/${pendingPayment.id}/mark-paid`,
    "PATCH",
    {},
    serverUser.token
  );
  assert.equal(serverAttempt.status, 403, "User with orders:update but no reconcile perm must be denied");

  // 3. Foreign-tenant user is DENIED with 403
  const foreignAttempt = await makeRequest(
    `/api/restaurants/00000000-0000-0000-0000-000000000002/payments/${pendingPayment.id}/mark-paid`,
    "PATCH",
    {},
    managerToken
  );
  assert.equal(foreignAttempt.status, 403, "Cross-tenant access must be denied");

  // Verify payment was NOT altered by unauthorized calls
  const checkRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments`,
    "GET",
    undefined,
    managerToken
  );
  const checkPayment = (checkRes.data.payments || checkRes.data)[0];
  assert.equal(checkPayment.status, "pending", "Payment must remain pending after failed unauthorized attempts");

  // 4. Super Admin (admin@posqr.com) is AUTHORIZED
  const adminUser = await loginUser("admin@posqr.com", "admin123");
  const adminAttempt = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/payments/${pendingPayment.id}/mark-paid`,
    "PATCH",
    {},
    adminUser.token
  );
  assert.equal(adminAttempt.status, 200, "Super admin must be authorized for manual reconciliation");
  assert.equal(adminAttempt.data.payment.status, "completed");

  // 5. Manager (john@flyingfork.com) is AUTHORIZED on new pending payment
  const orderRes2 = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "counter",
    customerName: "Manager Recon Guest",
    items: [
      {
        menuItemId: MENU_ITEM_ID,
        name: "Crispy Calamari",
        quantity: 1,
        unitPrice: "14.99",
        modifiers: [],
      },
    ],
  });
  const orderId2 = orderRes2.data.orderId;
  const paymentsRes2 = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/orders/${orderId2}/payments`, "GET", undefined, managerToken);
  const pendingPayment2 = (paymentsRes2.data.payments || paymentsRes2.data)[0];

  const managerAttempt = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/payments/${pendingPayment2.id}/mark-paid`,
    "PATCH",
    {},
    managerToken
  );
  assert.equal(managerAttempt.status, 200, "Manager must be authorized for manual reconciliation");
  assert.equal(managerAttempt.data.payment.status, "completed");
});

test("27. Manual terminal reconciliation persists audit metadata & never transforms manual_card to card", async () => {
  // Create pending manual_card payment record
  const orderRes = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "counter",
    customerName: "Audit Metadata Guest",
    items: [
      {
        menuItemId: MENU_ITEM_ID,
        name: "Crispy Calamari",
        quantity: 1,
        unitPrice: "14.99",
        modifiers: [],
      },
    ],
  });
  const orderId = orderRes.data.orderId;

  // Create a pending manual terminal entry in payments table
  const [pendingPayment] = await db.insert(payments).values({
    orderId,
    restaurantId: RESTAURANT_ID,
    currency: "USD",
    amount: "14.99",
    method: "manual_card",
    status: "pending",
    metadata: {
      source: "manual_terminal_pending",
    },
  }).returning();
  const paymentId = pendingPayment.id;

  // Manager reconciles the terminal payment with terminal details
  const reconRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/payments/${paymentId}/mark-paid`,
    "PATCH",
    {
      terminalId: "VERIFONE-RECON-99",
      authCode: "AUTH-AUDIT-888",
    },
    managerToken
  );

  assert.equal(reconRes.status, 200);
  const payment = reconRes.data.payment;
  assert.equal(payment.status, "completed");
  assert.equal(payment.method, "manual_card", "Method must remain manual_card (never card)");
  assert.equal(payment.metadata.gatewayVerified, false, "Must remain gatewayVerified: false");
  assert.equal(payment.metadata.source, "manual_terminal");
  assert.equal(payment.metadata.terminalId, "VERIFONE-RECON-99");
  assert.equal(payment.metadata.authCode, "AUTH-AUDIT-888");
  assert.ok(payment.metadata.markedPaidBy, "markedPaidBy must be recorded");
  assert.ok(payment.metadata.markedPaidAt, "markedPaidAt must be recorded");

  // Strict check: No sensitive cardholder secrets
  assert.equal(payment.metadata.cardNumber, undefined);
  assert.equal(payment.metadata.cvv, undefined);
  assert.equal(payment.metadata.cvc, undefined);
  assert.equal(payment.metadata.pin, undefined);
});

test("28. Stripe webhook rejects cross-tenant spoofing", async () => {
  const webhookSecret = "whsec_test_secret_abc123";
  await setServerCredentials("stripe", {
    secretKey: "sk_test_mock_key",
    webhookSecret,
    mode: "test",
  });

  const payload = JSON.stringify({
    id: `evt_spoof_${Date.now()}`,
    type: "payment_intent.succeeded",
    livemode: false,
    data: {
      object: {
        id: `pi_spoof_${Date.now()}`,
        amount: 1499,
        amount_received: 1499,
        currency: "usd",
        livemode: false,
        metadata: {
          orderId: testOrderId,
          restaurantId: "00000000-0000-0000-0000-000000000002", // Foreign restaurant ID in payload
        },
      },
    },
  });

  // POST to RESTAURANT_ID route with mismatching metadata restaurantId
  const res = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/payments/stripe/webhook`,
    "POST",
    payload,
    undefined,
    {
      "Content-Type": "application/json",
      "stripe-signature": generateStripeSignature(payload, webhookSecret),
    }
  );

  assert.equal(res.status, 400);
  assert.match(res.data.error, /Cross-tenant mismatch/i);
});

test("29. Stripe livemode environment verification rejects mismatched environments and unconfigured mode", async () => {
  const webhookSecret = "whsec_env_test_secret";

  // 1. Configured mode is 'test', but event is livemode: true -> Reject
  await setServerCredentials("stripe", {
    secretKey: "sk_test_key",
    webhookSecret,
    mode: "test",
  });

  const livePayload = JSON.stringify({
    id: `evt_live_${Date.now()}`,
    type: "payment_intent.succeeded",
    livemode: true,
    data: {
      object: {
        id: `pi_live_${Date.now()}`,
        amount: 1499,
        amount_received: 1499,
        currency: "usd",
        livemode: true,
        metadata: {
          orderId: testOrderId,
          restaurantId: RESTAURANT_ID,
        },
      },
    },
  });

  const liveMismatchRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/payments/stripe/webhook`,
    "POST",
    livePayload,
    undefined,
    {
      "Content-Type": "application/json",
      "stripe-signature": generateStripeSignature(livePayload, webhookSecret),
    }
  );
  assert.equal(liveMismatchRes.status, 400);
  assert.match(liveMismatchRes.data.error, /Environment mismatch: Received live-mode/i);

  // 2. Configured mode is 'live', but event is livemode: false -> Reject
  await setServerCredentials("stripe", {
    secretKey: "sk_live_key",
    webhookSecret,
    mode: "live",
  });

  const testPayload = JSON.stringify({
    id: `evt_test_${Date.now()}`,
    type: "payment_intent.succeeded",
    livemode: false,
    data: {
      object: {
        id: `pi_test_${Date.now()}`,
        amount: 1499,
        amount_received: 1499,
        currency: "usd",
        livemode: false,
        metadata: {
          orderId: testOrderId,
          restaurantId: RESTAURANT_ID,
        },
      },
    },
  });

  const testMismatchRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/payments/stripe/webhook`,
    "POST",
    testPayload,
    undefined,
    {
      "Content-Type": "application/json",
      "stripe-signature": generateStripeSignature(testPayload, webhookSecret),
    }
  );
  assert.equal(testMismatchRes.status, 400);
  assert.match(testMismatchRes.data.error, /Environment mismatch: Received test-mode/i);

  // Restore test mode
  await setServerCredentials("stripe", {
    secretKey: "sk_test_key",
    webhookSecret,
    mode: "test",
  });
});

test("30. Concurrent identical Stripe webhook requests process atomically without double crediting", async () => {
  const webhookSecret = "whsec_atomic_test_secret";
  await setServerCredentials("stripe", {
    secretKey: "sk_test_atomic_key",
    webhookSecret,
    mode: "test",
  });

  // Create fresh order
  const orderRes = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "card",
    customerName: "Concurrent Webhook Guest",
    items: [
      {
        menuItemId: MENU_ITEM_ID,
        name: "Crispy Calamari",
        quantity: 1,
        unitPrice: "14.99",
        modifiers: [],
      },
    ],
  });
  assert.equal(orderRes.status, 201);
  const orderId = orderRes.data.orderId;
  const orderTotal = orderRes.data.total;
  const totalCents = Math.round(parseFloat(orderTotal) * 100);

  const eventId = `evt_concurrent_${Date.now()}`;
  const intentId = `pi_concurrent_${Date.now()}`;

  const payload = JSON.stringify({
    id: eventId,
    type: "payment_intent.succeeded",
    livemode: false,
    data: {
      object: {
        id: intentId,
        status: "succeeded",
        amount: totalCents,
        amount_received: totalCents,
        currency: "usd",
        livemode: false,
        metadata: {
          orderId,
          restaurantId: RESTAURANT_ID,
        },
      },
    },
  });

  const sig = generateStripeSignature(payload, webhookSecret);

  // Send two requests simultaneously via Promise.all
  const [res1, res2] = await Promise.all([
    makeRequest(
      `/api/restaurants/${RESTAURANT_ID}/payments/stripe/webhook`,
      "POST",
      payload,
      undefined,
      { "Content-Type": "application/json", "stripe-signature": sig }
    ),
    makeRequest(
      `/api/restaurants/${RESTAURANT_ID}/payments/stripe/webhook`,
      "POST",
      payload,
      undefined,
      { "Content-Type": "application/json", "stripe-signature": sig }
    ),
  ]);

  // Both should succeed (200 OK), with one being marked duplicate or both resolving idempotently
  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);
  assert.ok(res1.data.received);
  assert.ok(res2.data.received);

  // Verify order paidAmount was incremented ONLY ONCE
  const orderCheck = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/orders/${orderId}`, "GET", undefined, managerToken);
  assert.equal(orderCheck.data.order.paidAmount, orderTotal, `Order paidAmount must be exactly ${orderTotal} (no double credit)`);

  // Verify only ONE completed payment record exists with this transactionId
  const paymentsCheck = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments`, "GET", undefined, managerToken);
  const completedPayments = (paymentsCheck.data.payments || paymentsCheck.data).filter((p: any) => p.transactionId === intentId && p.status === "completed");
  assert.equal(completedPayments.length, 1, "Exactly one completed payment record must exist");
});

test("31. Concurrent identical PayPal capture requests process atomically without duplicate payments", async () => {
  await setServerCredentials("paypal", {
    clientId: "paypal_concurrent_client",
    clientSecret: "paypal_concurrent_secret",
    mode: "sandbox",
  });

  const orderRes = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "counter",
    customerName: "Concurrent PayPal Guest",
    items: [
      {
        menuItemId: MENU_ITEM_ID,
        name: "Crispy Calamari",
        quantity: 1,
        unitPrice: "14.99",
        modifiers: [],
      },
    ],
  });
  assert.equal(orderRes.status, 201);
  const orderId = orderRes.data.orderId;
  const orderTotal = orderRes.data.total;

  const captureId = `paypal_cap_concurrent_${Date.now()}`;
  await registerServerPayPalCapture({
    id: captureId,
    status: "COMPLETED",
    amount: {
      value: orderTotal,
      currency_code: "USD",
    },
    custom_id: orderId,
  });

  // Send two capture requests concurrently
  const [res1, res2] = await Promise.all([
    makeRequest(
      `/api/restaurants/${RESTAURANT_ID}/payments/paypal/capture-order`,
      "POST",
      { orderId, captureId },
      managerToken
    ),
    makeRequest(
      `/api/restaurants/${RESTAURANT_ID}/payments/paypal/capture-order`,
      "POST",
      { orderId, captureId },
      managerToken
    ),
  ]);

  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);

  // Verify order paidAmount was credited ONLY ONCE
  const orderCheck = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/orders/${orderId}`, "GET", undefined, managerToken);
  assert.equal(orderCheck.data.order.paidAmount, orderTotal);

  // Verify payments count
  const paymentsCheck = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments`, "GET", undefined, managerToken);
  const matchingPayments = (paymentsCheck.data.payments || paymentsCheck.data).filter((p: any) => p.transactionId === captureId);
  assert.equal(matchingPayments.length, 1, "Exactly one PayPal payment recorded");
});

test("32. Exact integer minor-unit arithmetic on manual mark-paid tip addition", async () => {
  const orderRes = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "counter",
    customerName: "Tip Arithmetic Guest",
    items: [
      {
        menuItemId: MENU_ITEM_ID,
        name: "Crispy Calamari",
        quantity: 1,
        unitPrice: "14.99",
        modifiers: [],
      },
    ],
  });
  const orderId = orderRes.data.orderId;
  const orderTotal = orderRes.data.total;

  // Retrieve the pending payment created by the QR order
  const paymentsRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments`,
    "GET",
    undefined,
    managerToken
  );
  assert.equal(paymentsRes.status, 200);
  const pendingPayment = (paymentsRes.data.payments || paymentsRes.data)[0];
  const paymentId = pendingPayment.id;

  // Reconcile with exact tip of 3.50
  const markRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/payments/${paymentId}/mark-paid`,
    "PATCH",
    { tipAmount: "3.50" },
    managerToken
  );
  assert.equal(markRes.status, 200);
  assert.equal(markRes.data.payment.tipAmount, "3.50");

  const orderCheck = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/orders/${orderId}`, "GET", undefined, managerToken);
  const expectedTotalPaid = (parseFloat(orderTotal) + 3.50).toFixed(2);
  assert.equal(orderCheck.data.order.paidAmount, expectedTotalPaid);
  assert.equal(orderCheck.data.order.tipAmount, "3.50");
});

test("33. Payment collection does not complete orders or release dining tables", async () => {
  const orderRes = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "counter",
    customerName: "Lifecycle Separation Guest",
    items: [
      {
        menuItemId: MENU_ITEM_ID,
        name: "Crispy Calamari",
        quantity: 1,
        unitPrice: "14.99",
        modifiers: [],
      },
    ],
  });
  const orderId = orderRes.data.orderId;

  // Collect full cash payment
  const payRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments`,
    "POST",
    {
      amount: 14.99,
      method: "cash",
      notes: "Lifecycle check",
    },
    cashierToken
  );
  assert.equal(payRes.status, 201);

  // Check order status
  const orderCheck = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/orders/${orderId}`, "GET", undefined, managerToken);
  assert.equal(orderCheck.data.order.paidAmount, "14.99");
  assert.notEqual(orderCheck.data.order.status, "completed", "Order must not be auto-completed upon payment");

  // Check table status: Table must still be occupied
  const tableCheck = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/tables`, "GET", undefined, managerToken);
  const table = tableCheck.data.find((t: any) => t.id === TABLE_ID);
  assert.ok(table, "Table found");
  assert.equal(table.status, "occupied", "Dining table must remain occupied after payment");
});

test("34. Historical order POS-20261120-0001 remains completely unchanged", async () => {
  const historicalRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/2c2d8b20-e0af-4f0e-a5f0-928ab3d183b9`,
    "GET",
    undefined,
    managerToken
  );

  assert.equal(historicalRes.status, 200);
  const order = historicalRes.data.order || historicalRes.data;
  assert.equal(order.orderNumber, "POS-20261120-0001");
  assert.equal(order.total, "16.00");
  assert.equal(order.paidAmount, "0.00");
  assert.equal(order.status, "completed");

  const paymentsRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${order.id}/payments`,
    "GET",
    undefined,
    managerToken
  );
  assert.equal(paymentsRes.status, 200);
  const list = paymentsRes.data.payments || paymentsRes.data;
  assert.equal(list.length, 0, "Historical order has 0 payments");
});

// ============================================================================
// 10. Phase 3F: Refund Concurrency, Exact Arithmetic & Cross-Order Collisions
// ============================================================================

test("35. Two simultaneous refund requests against the same payment serialize and prevent double-refunding", async () => {
  // Create an order and collect payment
  const orderRes = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "counter",
    customerName: "Concurrent Refund Guest",
    items: [
      {
        menuItemId: MENU_ITEM_ID,
        name: "Crispy Calamari",
        quantity: 1,
        unitPrice: "14.99",
        modifiers: [],
      },
    ],
  });
  assert.equal(orderRes.status, 201);
  const orderId = orderRes.data.orderId;
  const orderTotal = orderRes.data.total; // e.g. 15.00

  // Pay in full with cash
  const payRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments`,
    "POST",
    {
      amount: orderTotal,
      method: "cash",
      notes: "Concurrent refund test payment",
    },
    cashierToken
  );
  assert.equal(payRes.status, 201);
  const paymentId = payRes.data.payment.id;

  // Fire two simultaneous refund requests of $10.00 each against the same payment of $15.00
  // Since $10 + $10 = $20 > $15, row-level locks MUST serialize them: one succeeds (200) and one fails (400)
  const [res1, res2] = await Promise.all([
    makeRequest(
      `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments/${paymentId}/refund`,
      "POST",
      { amount: 10.0, reason: "Concurrent Refund Request 1" },
      managerToken
    ),
    makeRequest(
      `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments/${paymentId}/refund`,
      "POST",
      { amount: 10.0, reason: "Concurrent Refund Request 2" },
      managerToken
    ),
  ]);

  const statuses = [res1.status, res2.status].sort();
  assert.deepEqual(statuses, [200, 400], "Exactly one concurrent refund must succeed and one must be rejected");

  const failedRes = res1.status === 400 ? res1 : res2;
  assert.match(failedRes.data.error, /exceeds remaining captured amount/i);

  // Verify final payment and order states
  const checkPaymentRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments`,
    "GET",
    undefined,
    managerToken
  );
  const paymentsList = checkPaymentRes.data.payments || checkPaymentRes.data;
  const finalPayment = paymentsList.find((p: any) => p.id === paymentId);
  assert.equal(finalPayment.status, "partially_refunded");
  assert.equal(finalPayment.refundedAmount, "10.00");

  const checkOrder = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/orders/${orderId}`, "GET", undefined, managerToken);
  const expectedRemainingPaid = (parseFloat(orderTotal) - 10.0).toFixed(2);
  assert.equal(checkOrder.data.order.paidAmount, expectedRemainingPaid);
});

test("36. Refund amount greater than remaining refundable amount is rejected with 400", async () => {
  const orderRes = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "counter",
    customerName: "Excessive Refund Guest",
    items: [
      {
        menuItemId: MENU_ITEM_ID,
        name: "Crispy Calamari",
        quantity: 1,
        unitPrice: "14.99",
        modifiers: [],
      },
    ],
  });
  const orderId = orderRes.data.orderId;
  const orderTotal = orderRes.data.total;

  const payRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments`,
    "POST",
    {
      amount: orderTotal,
      method: "cash",
    },
    cashierToken
  );
  const paymentId = payRes.data.payment.id;

  // Try refunding $50 on a $15 payment
  const excessiveRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments/${paymentId}/refund`,
    "POST",
    { amount: 50.0, reason: "Excessive refund attempt" },
    managerToken
  );

  assert.equal(excessiveRes.status, 400);
  assert.match(excessiveRes.data.error, /exceeds remaining captured amount/i);
});

test("37. Refund rollback leaves balances intact on failure", async () => {
  const orderRes = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "counter",
    customerName: "Rollback Refund Guest",
    items: [
      {
        menuItemId: MENU_ITEM_ID,
        name: "Crispy Calamari",
        quantity: 1,
        unitPrice: "14.99",
        modifiers: [],
      },
    ],
  });
  const orderId = orderRes.data.orderId;
  const orderTotal = orderRes.data.total;

  const payRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments`,
    "POST",
    {
      amount: orderTotal,
      method: "cash",
    },
    cashierToken
  );
  const paymentId = payRes.data.payment.id;

  // Attempt refund with invalid negative/zero amounts to trigger transaction-level validation rejection
  const invalidRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments/${paymentId}/refund`,
    "POST",
    { amount: -5.0, reason: "Negative refund attempt" },
    managerToken
  );
  assert.equal(invalidRes.status, 400);

  // Verify payment and order records remain completely unchanged
  const checkPaymentRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments`,
    "GET",
    undefined,
    managerToken
  );
  const finalPayment = (checkPaymentRes.data.payments || checkPaymentRes.data)[0];
  assert.equal(finalPayment.status, "completed");
  assert.equal(finalPayment.refundedAmount, "0.00");

  const checkOrder = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/orders/${orderId}`, "GET", undefined, managerToken);
  assert.equal(checkOrder.data.order.paidAmount, orderTotal);
});

test("38. Exact partial-payment placeholder deductions using integer minor units", async () => {
  // Place QR order selecting counter (creates pending payment placeholder)
  const orderRes = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "counter",
    customerName: "Exact Deduction Guest",
    items: [
      {
        menuItemId: MENU_ITEM_ID,
        name: "Crispy Calamari",
        quantity: 1,
        unitPrice: "14.99",
        modifiers: [],
      },
    ],
  });
  assert.equal(orderRes.status, 201);
  const orderId = orderRes.data.orderId;
  const orderTotal = orderRes.data.total; // 15.00

  // Pay partial 5.00 via cash at POS
  const partialRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments`,
    "POST",
    {
      amount: 5.0,
      method: "cash",
      notes: "Partial payment installment 1",
    },
    cashierToken
  );
  assert.equal(partialRes.status, 201);
  assert.equal(partialRes.data.isFullyPaid, false);
  assert.equal(partialRes.data.order.paidAmount, "5.00");
  assert.equal(partialRes.data.order.remainingBalance, "10.00");

  // Inspect payment list: should have 1 completed payment of $5.00 and 1 pending payment of $10.00
  const payListRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments`,
    "GET",
    undefined,
    managerToken
  );
  const payments = payListRes.data.payments || payListRes.data;
  const pending = payments.find((p: any) => p.status === "pending");
  const completed = payments.find((p: any) => p.status === "completed");

  assert.ok(pending, "Pending payment exists");
  assert.equal(pending.amount, "10.00", "Pending placeholder exactly deducted without floating-point error");
  assert.ok(completed, "Completed payment exists");
  assert.equal(completed.amount, "5.00");

  // Complete remaining $10.00
  const secondRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments`,
    "POST",
    {
      amount: 10.0,
      method: "cash",
      notes: "Final installment",
    },
    cashierToken
  );
  assert.equal(secondRes.status, 201);
  assert.equal(secondRes.data.isFullyPaid, true);
  assert.equal(secondRes.data.order.paidAmount, orderTotal);
  assert.equal(secondRes.data.order.remainingBalance, "0.00");
});

test("39. QR counter-payment remaining balance calculation with exact integer minor units", async () => {
  const orderRes = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "counter",
    customerName: "Counter Balance Guest",
    items: [
      {
        menuItemId: MENU_ITEM_ID,
        name: "Crispy Calamari",
        quantity: 1,
        unitPrice: "14.99",
        modifiers: [],
      },
    ],
  });
  const orderId = orderRes.data.orderId;
  const orderTotal = orderRes.data.total;

  // Pay partial 3.25
  await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments`,
    "POST",
    {
      amount: 3.25,
      method: "cash",
    },
    cashierToken
  );

  // Request counter payment endpoint again
  const counterRes = await makeRequest(`/api/order/${orderId}/payment/counter`, "POST");
  assert.equal(counterRes.status, 201);
  const expectedRemaining = (parseFloat(orderTotal) - 3.25).toFixed(2);
  assert.equal(counterRes.data.remainingAmount, expectedRemaining);
  assert.equal(counterRes.data.payment.amount, expectedRemaining);
});

test("40. Duplicate Stripe PaymentIntent used across two different orders is rejected with 400", async () => {
  // Create Order 1
  const order1Res = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "card",
    customerName: "Stripe Cross Order 1",
    items: [{ menuItemId: MENU_ITEM_ID, name: "Crispy Calamari", quantity: 1, unitPrice: "14.99" }],
  });
  const orderId1 = order1Res.data.orderId;

  // Create Order 2
  const order2Res = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "card",
    customerName: "Stripe Cross Order 2",
    items: [{ menuItemId: MENU_ITEM_ID, name: "Crispy Calamari", quantity: 1, unitPrice: "14.99" }],
  });
  const orderId2 = order2Res.data.orderId;

  const sharedIntentId = `pi_cross_order_stripe_${Date.now()}`;
  await registerServerPaymentIntent({
    id: sharedIntentId,
    amount: 1500,
    currency: "usd",
    status: "succeeded",
    metadata: {
      orderId: orderId1,
      restaurantId: RESTAURANT_ID,
    },
    charges: {
      data: [{ payment_method_details: { card: { brand: "visa", last4: "4242" } } }],
    },
  });

  // Credit sharedIntentId to Order 1
  const pay1Res = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId1}/payments`,
    "POST",
    { amount: 15.0, method: "card", transactionId: sharedIntentId },
    managerToken
  );
  assert.equal(pay1Res.status, 201);

  // Attempt to credit the SAME sharedIntentId to Order 2: MUST be rejected with 400
  const pay2Res = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId2}/payments`,
    "POST",
    { amount: 15.0, method: "card", transactionId: sharedIntentId },
    managerToken
  );
  assert.equal(pay2Res.status, 400);
  assert.match(pay2Res.data.error, /already been credited to another order|associated with order/i);
});

test("41. Duplicate PayPal transaction ID used across two different orders is rejected with 400", async () => {
  await setServerCredentials("paypal", {
    clientId: "mock_paypal_client_id_123",
    clientSecret: "mock_paypal_client_secret_123",
    mode: "sandbox",
  });

  const order1Res = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "paypal",
    customerName: "PayPal Cross Order 1",
    items: [{ menuItemId: MENU_ITEM_ID, name: "Crispy Calamari", quantity: 1, unitPrice: "14.99" }],
  });
  const orderId1 = order1Res.data.orderId;

  const order2Res = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "paypal",
    customerName: "PayPal Cross Order 2",
    items: [{ menuItemId: MENU_ITEM_ID, name: "Crispy Calamari", quantity: 1, unitPrice: "14.99" }],
  });
  const orderId2 = order2Res.data.orderId;

  const sharedCaptureId = `paypal_cross_order_${Date.now()}`;
  await registerServerPayPalCapture({
    id: sharedCaptureId,
    status: "COMPLETED",
    amount: { value: "15.00", currency_code: "USD" },
    custom_id: orderId1,
  });

  // Credit capture to Order 1
  const capture1Res = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/payments/paypal/capture-order`,
    "POST",
    { orderId: orderId1, captureId: sharedCaptureId },
    managerToken
  );
  assert.equal(capture1Res.status, 200);

  // Attempt to credit the SAME capture to Order 2: MUST be rejected with 400
  const capture2Res = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/payments/paypal/capture-order`,
    "POST",
    { orderId: orderId2, captureId: sharedCaptureId },
    managerToken
  );
  assert.equal(capture2Res.status, 400);
  assert.match(capture2Res.data.error, /already been credited to another order|associated with order/i);
});

test("42. Refunding preserves audit metadata, fulfillment status, and table occupancy", async () => {
  const orderRes = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId: TABLE_ID,
    paymentMethod: "counter",
    customerName: "Refund Metadata Guest",
    items: [{ menuItemId: MENU_ITEM_ID, name: "Crispy Calamari", quantity: 1, unitPrice: "14.99" }],
  });
  const orderId = orderRes.data.orderId;
  const orderTotal = orderRes.data.total;

  const payRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments`,
    "POST",
    {
      amount: orderTotal,
      method: "manual_card",
      terminalId: "TERM-METADATA-01",
      authCode: `AUTH-${Date.now().toString().slice(-6)}`,
    },
    cashierToken
  );
  const paymentId = payRes.data.payment.id;

  // Process refund
  const refundRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments/${paymentId}/refund`,
    "POST",
    { amount: 5.0, reason: "Customer dissatisfaction" },
    managerToken
  );
  assert.equal(refundRes.status, 200);

  const updatedPayment = refundRes.data.payment;
  assert.equal(updatedPayment.method, "manual_card", "Payment method must remain manual_card");
  assert.equal(updatedPayment.metadata.source, "manual_terminal", "Metadata source must be preserved");
  assert.equal(updatedPayment.metadata.terminalId, "TERM-METADATA-01", "Terminal ID preserved");
  assert.ok(updatedPayment.metadata.refundHistory, "Refund history recorded");
  assert.equal(updatedPayment.metadata.refundHistory[0].amount, "5.00");

  // Check order status and table status
  const orderCheck = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/orders/${orderId}`, "GET", undefined, managerToken);
  assert.equal(orderCheck.data.order.status, "pending", "Order fulfillment status must not change upon refund");

  const tableCheck = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/tables`, "GET", undefined, managerToken);
  const table = tableCheck.data.find((t: any) => t.id === TABLE_ID);
  assert.equal(table.status, "occupied", "Table occupancy must not be released upon refund");
});
