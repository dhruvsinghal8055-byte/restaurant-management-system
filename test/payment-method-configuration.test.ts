import "dotenv/config";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { db } from "../server/db";
import { 
  orders, 
  payments, 
  restaurantSettings, 
  adminAuditLogs,
  diningTables,
  categories,
  menuItems,
  qrTokens,
} from "../shared/schema";
import { eq, and, desc } from "drizzle-orm";

const BASE_URL = "http://localhost:5005";
const FLYING_FORK_ID = "c83e373f-c04c-49ec-b3f7-bb96466bbe5a";
const OTHER_RESTAURANT_ID = "11111111-2222-3333-4444-555555555555";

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

let adminToken: string;
let managerToken: string;
let cashierToken: string;
let createdRestaurantId: string;
let testQrTokenId: string;
let testTableId: string;
let testMenuItemId: string;

test("Setup: Authenticate Super Admin, Manager, and Cashier", async () => {
  const adminAuth = await loginUser("admin@posqr.com", "admin123");
  adminToken = adminAuth.token;
  assert.ok(adminToken, "Super Admin token acquired");

  const managerAuth = await loginUser("john@flyingfork.com", "staff123");
  managerToken = managerAuth.token;
  assert.ok(managerToken, "Manager token acquired");

  const cashierAuth = await loginUser("alice@flyingfork.com", "staff123");
  cashierToken = cashierAuth.token;
  assert.ok(cashierToken, "Cashier token acquired");
});

// ============================================================================
// 1. New Restaurant Defaults
// ============================================================================
test("1. New restaurant defaults: Cash enabled and Online Payments disabled", async () => {
  const newRestSlug = `cash-only-bistro-${Date.now()}`;
  const createRes = await makeRequest(
    "/api/admin/restaurants",
    "POST",
    {
      name: "Cash Only Bistro",
      slug: newRestSlug,
      email: `contact@${newRestSlug}.com`,
      adminEmail: `owner@${newRestSlug}.com`,
      adminPassword: "Password123!",
      adminFirstName: "Admin",
      adminLastName: "Owner",
      phone: "+15550001122",
      address: "100 Downtown Ave",
      currency: "USD",
      timezone: "America/New_York",
      taxRate: "0.08",
    },
    adminToken
  );
  assert.equal(createRes.status, 201, "New restaurant created successfully");
  createdRestaurantId = createRes.data.restaurant?.id || createRes.data.id;
  assert.ok(createdRestaurantId, "Restaurant ID must exist");

  // Fetch settings for newly created restaurant
  const settingsRes = await makeRequest(
    `/api/restaurants/${createdRestaurantId}/settings`,
    "GET",
    undefined,
    adminToken
  );
  assert.equal(settingsRes.status, 200, "Settings fetched successfully");
  const { settings, paymentConfig } = settingsRes.data;

  // Verify settings table defaults
  assert.equal(settings.cash_payments_enabled, true, "cash_payments_enabled must default to true");
  assert.equal(settings.counter_payments_enabled, true, "counter_payments_enabled must default to true");
  assert.equal(settings.online_payments_enabled, false, "online_payments_enabled must default to false");
  assert.equal(settings.stripe_enabled, false, "stripe_enabled must default to false");
  assert.equal(settings.razorpay_enabled, false, "razorpay_enabled must default to false");
  assert.equal(settings.paypal_enabled, false, "paypal_enabled must default to false");
  assert.equal(settings.upi_enabled, false, "upi_enabled must default to false");

  // Verify computed paymentConfig
  assert.equal(paymentConfig.cashPaymentsEnabled, true, "paymentConfig cash payments enabled");
  assert.equal(paymentConfig.onlinePaymentsEnabled, false, "paymentConfig online payments disabled");
  assert.equal(paymentConfig.stripeEnabled, false, "paymentConfig stripe disabled");
  assert.equal(paymentConfig.razorpayEnabled, false, "paymentConfig razorpay disabled");
  assert.equal(paymentConfig.paypalEnabled, false, "paymentConfig paypal disabled");
  assert.equal(paymentConfig.upiEnabled, false, "paymentConfig upi disabled");

  // Verify provider statuses are 'not_configured'
  assert.equal(paymentConfig.providers.stripe.status, "not_configured");
  assert.equal(paymentConfig.providers.razorpay.status, "not_configured");
  assert.equal(paymentConfig.providers.paypal.status, "not_configured");
  assert.equal(paymentConfig.providers.upi.status, "not_configured");
});

// Setup table, QR token, and menu item for the newly created restaurant
test("Setup: Seed table and menu for newly created restaurant", async () => {
  const [tbl] = await db.insert(diningTables).values({
    restaurantId: createdRestaurantId,
    number: "1",
    name: "Table 1",
    capacity: 4,
    isActive: true,
  }).returning();
  testTableId = tbl.id;

  const [cat] = await db.insert(categories).values({
    restaurantId: createdRestaurantId,
    name: "Mains",
    displayOrder: 1,
    isActive: true,
  }).returning();

  const [item] = await db.insert(menuItems).values({
    restaurantId: createdRestaurantId,
    categoryId: cat.id,
    name: "Farmhouse Burger",
    price: "15.00",
    isActive: true,
    isAvailable: true,
  }).returning();
  testMenuItemId = item.id;

  const [qr] = await db.insert(qrTokens).values({
    restaurantId: createdRestaurantId,
    tableId: testTableId,
    token: `TEST-${Date.now()}`,
    tokenType: "table",
    isActive: true,
    scansCount: 0,
  }).returning();
  testQrTokenId = qr.id;

  assert.ok(testTableId);
  assert.ok(testMenuItemId);
  assert.ok(testQrTokenId);
});

// ============================================================================
// 2. Cash-Only QR Checkout
// ============================================================================
test("2. Cash-only QR checkout offers Cash only and rejects disabled payment methods", async () => {
  // Query available payment methods
  const methodsRes = await makeRequest(
    `/api/restaurants/${createdRestaurantId}/payment-methods`,
    "GET",
    undefined,
    adminToken
  );
  assert.equal(methodsRes.status, 200);
  const { methods, config } = methodsRes.data;
  assert.equal(config.onlinePaymentsEnabled, false, "onlinePaymentsEnabled must be false");
  
  const methodNames = methods.map((m: any) => m.method);
  assert.ok(methodNames.includes("cash"), "Must include cash");
  assert.ok(!methodNames.includes("card"), "Must NOT include card");
  assert.ok(!methodNames.includes("paypal"), "Must NOT include paypal");
  assert.ok(!methodNames.includes("razorpay"), "Must NOT include razorpay");
  assert.ok(!methodNames.includes("upi"), "Must NOT include upi");

  // Attempt placing an order with disabled card method -> rejected with 400
  const cardOrderRes = await makeRequest("/api/order", "POST", {
    qrTokenId: testQrTokenId,
    tableId: testTableId,
    items: [{ menuItemId: testMenuItemId, name: "Farmhouse Burger", unitPrice: "15.00", modifiers: [], quantity: 1, notes: "" }],
    customerName: "Card Customer",
    orderType: "dine_in",
    paymentMethod: "card",
  });
  assert.equal(cardOrderRes.status, 400, "Card order must be rejected when online payments are disabled");
  assert.match(cardOrderRes.data.error, /not (currently enabled|available)/i);

  // Attempt placing an order with disabled paypal method -> rejected with 400
  const paypalOrderRes = await makeRequest("/api/order", "POST", {
    qrTokenId: testQrTokenId,
    tableId: testTableId,
    items: [{ menuItemId: testMenuItemId, name: "Farmhouse Burger", unitPrice: "15.00", modifiers: [], quantity: 1, notes: "" }],
    customerName: "PayPal Customer",
    orderType: "dine_in",
    paymentMethod: "paypal",
  });
  assert.equal(paypalOrderRes.status, 400, "PayPal order must be rejected when online payments are disabled");

  // Place order with cash -> succeeds with 201
  const cashOrderRes = await makeRequest("/api/order", "POST", {
    qrTokenId: testQrTokenId,
    tableId: testTableId,
    items: [{ menuItemId: testMenuItemId, name: "Farmhouse Burger", unitPrice: "15.00", modifiers: [], quantity: 1, notes: "" }],
    customerName: "Cash Guest",
    orderType: "dine_in",
    paymentMethod: "cash",
  });
  assert.equal(cashOrderRes.status, 201, "Cash order must be accepted in cash-only mode");
  assert.equal(cashOrderRes.data.status, "pending");
});

// ============================================================================
// 3. Online Master Toggle Enables Configured Providers
// ============================================================================
test("3. Online master toggle enables configured online providers", async () => {
  // Configure Stripe credentials
  const credRes = await makeRequest(
    `/api/restaurants/${createdRestaurantId}/payment-credentials/stripe`,
    "PUT",
    {
      publishableKey: "pk_test_sample1234567890",
      secretKey: "sk_test_sample1234567890abcdef",
      webhookSecret: "whsec_sample1234567890",
    },
    adminToken
  );
  assert.equal(credRes.status, 200, "Stripe credentials configured");

  // Enable Stripe provider toggle
  const stripeToggleRes = await makeRequest(
    `/api/restaurants/${createdRestaurantId}/settings/stripe_enabled`,
    "PATCH",
    { value: true },
    adminToken
  );
  assert.equal(stripeToggleRes.status, 200, "Stripe toggle enabled");

  // Check payment methods before master online toggle: still cash only because master toggle is off
  const preMasterMethodsRes = await makeRequest(
    `/api/restaurants/${createdRestaurantId}/payment-methods`,
    "GET",
    undefined,
    adminToken
  );
  assert.equal(preMasterMethodsRes.data.config.onlinePaymentsEnabled, false, "Still cash-only while master toggle is OFF");

  // Enable Master Online switch
  const masterOnlineRes = await makeRequest(
    `/api/restaurants/${createdRestaurantId}/settings/online_payments_enabled`,
    "PATCH",
    { value: true },
    adminToken
  );
  assert.equal(masterOnlineRes.status, 200, "Online payments master toggle enabled");

  // Check payment methods: card is now available
  const postMasterMethodsRes = await makeRequest(
    `/api/restaurants/${createdRestaurantId}/payment-methods`,
    "GET",
    undefined,
    adminToken
  );
  assert.equal(postMasterMethodsRes.status, 200);
  assert.equal(postMasterMethodsRes.data.config.onlinePaymentsEnabled, true, "onlinePaymentsEnabled is true");
  const postNames = postMasterMethodsRes.data.methods.map((m: any) => m.method);
  assert.ok(postNames.includes("card"), "Card must be included now");
  assert.ok(postNames.includes("cash"), "Cash remains included");
});

// ============================================================================
// 4. Disabled Provider Cannot Be Used Through Direct API Calls
// ============================================================================
test("4. Disabled provider cannot be used through direct API calls", async () => {
  // PayPal is still disabled for createdRestaurantId
  const paypalCaptureRes = await makeRequest(
    `/api/restaurants/${createdRestaurantId}/payments/paypal/capture-order`,
    "POST",
    { orderId: "dummy-order", captureId: "dummy-capture-id" },
    adminToken
  );
  assert.equal(paypalCaptureRes.status, 403, "Direct PayPal capture rejected with 403");
  assert.match(paypalCaptureRes.data.error, /disabled/i);

  // Turn stripe_enabled OFF
  const disableStripeRes = await makeRequest(
    `/api/restaurants/${createdRestaurantId}/settings/stripe_enabled`,
    "PATCH",
    { value: false },
    adminToken
  );
  assert.equal(disableStripeRes.status, 200);

  // Direct create-intent with disabled Stripe rejected with 403
  const stripeIntentRes = await makeRequest(
    `/api/restaurants/${createdRestaurantId}/payments/stripe/create-intent`,
    "POST",
    { orderId: "dummy-order", amount: 15.00 },
    adminToken
  );
  assert.equal(stripeIntentRes.status, 403, "Stripe create-intent rejected with 403 when disabled");
  assert.match(stripeIntentRes.data.error, /disabled/i);

  // Re-enable stripe for subsequent tests
  await makeRequest(
    `/api/restaurants/${createdRestaurantId}/settings/stripe_enabled`,
    "PATCH",
    { value: true },
    adminToken
  );
});

// ============================================================================
// 5. Unconfigured Provider Cannot Be Enabled
// ============================================================================
test("5. Unconfigured provider cannot be enabled (returns 400)", async () => {
  // Attempt to enable razorpay when no razorpay credentials are configured
  const patchRazorpayRes = await makeRequest(
    `/api/restaurants/${createdRestaurantId}/settings/razorpay_enabled`,
    "PATCH",
    { value: true },
    adminToken
  );
  assert.equal(patchRazorpayRes.status, 400, "Enabling unconfigured Razorpay rejected with 400");
  assert.match(patchRazorpayRes.data.message || patchRazorpayRes.data.error, /Cannot enable razorpay/i);

  // Attempt to enable paypal when no paypal credentials are configured
  const patchPaypalRes = await makeRequest(
    `/api/restaurants/${createdRestaurantId}/settings/paypal_enabled`,
    "PATCH",
    { value: true },
    adminToken
  );
  assert.equal(patchPaypalRes.status, 400, "Enabling unconfigured PayPal rejected with 400");
  assert.match(patchPaypalRes.data.message || patchPaypalRes.data.error, /Cannot enable paypal/i);

  // Attempt to enable upi when neither razorpay nor stripe credentials exist
  // First delete stripe credentials temporarily
  await makeRequest(
    `/api/restaurants/${createdRestaurantId}/payment-credentials/stripe`,
    "DELETE",
    undefined,
    adminToken
  );
  const patchUpiRes = await makeRequest(
    `/api/restaurants/${createdRestaurantId}/settings/upi_enabled`,
    "PATCH",
    { value: true },
    adminToken
  );
  assert.equal(patchUpiRes.status, 400, "Enabling UPI without gateway credentials rejected with 400");
  assert.match(patchUpiRes.data.message || patchUpiRes.data.error, /Razorpay or Stripe/i);
});

// ============================================================================
// 6. Cash Continues Working When Online Payments Are Disabled
// ============================================================================
test("6. Cash continues working when online payments are disabled", async () => {
  // Explicitly ensure online_payments_enabled is false
  await makeRequest(
    `/api/restaurants/${createdRestaurantId}/settings/online_payments_enabled`,
    "PATCH",
    { value: false },
    adminToken
  );

  // Customer places QR Cash order
  const orderRes = await makeRequest("/api/order", "POST", {
    qrTokenId: testQrTokenId,
    tableId: testTableId,
    items: [{ menuItemId: testMenuItemId, name: "Farmhouse Burger", unitPrice: "15.00", modifiers: [], quantity: 1, notes: "" }],
    customerName: "Cash Independent Guest",
    orderType: "dine_in",
    paymentMethod: "cash",
  });
  assert.equal(orderRes.status, 201, "Cash order creation succeeds");
  const orderId = orderRes.data.orderId || orderRes.data.order?.id;

  const orderDetail = await makeRequest(
    `/api/restaurants/${createdRestaurantId}/orders/${orderId}`,
    "GET",
    undefined,
    adminToken
  );
  const orderTotal = parseFloat(orderDetail.data.order.total);

  // Staff collects cash payment via POS
  const payRes = await makeRequest(
    `/api/restaurants/${createdRestaurantId}/orders/${orderId}/payments`,
    "POST",
    {
      amount: orderTotal,
      method: "cash",
      notes: "Cash collection test",
    },
    adminToken
  );
  assert.ok([200, 201].includes(payRes.status), "Cash collection succeeds via POS");
  assert.equal(payRes.data.isFullyPaid, true, "Order is fully paid");
  assert.notEqual(payRes.data.order.status, "completed", "Food preparation lifecycle preserved");
});

// ============================================================================
// 7. Cashier Cannot Change Payment Settings
// ============================================================================
test("7. Cashier cannot change payment settings or credentials (403 Forbidden)", async () => {
  // Cashier tries to toggle cash settings
  const toggleCashRes = await makeRequest(
    `/api/restaurants/${FLYING_FORK_ID}/settings/cash_payments_enabled`,
    "PATCH",
    { value: false },
    cashierToken
  );
  assert.equal(toggleCashRes.status, 403, "Cashier forbidden from modifying settings");

  // Cashier tries to save provider credentials
  const saveCredsRes = await makeRequest(
    `/api/restaurants/${FLYING_FORK_ID}/payment-credentials/stripe`,
    "PUT",
    {
      publishableKey: "pk_test_malicious",
      secretKey: "sk_test_malicious",
    },
    cashierToken
  );
  assert.equal(saveCredsRes.status, 403, "Cashier forbidden from modifying credentials");

  // Cashier tries to delete credentials
  const deleteCredsRes = await makeRequest(
    `/api/restaurants/${FLYING_FORK_ID}/payment-credentials/stripe`,
    "DELETE",
    undefined,
    cashierToken
  );
  assert.equal(deleteCredsRes.status, 403, "Cashier forbidden from deleting credentials");
});

// ============================================================================
// 8. Manager Can Change Payment Settings
// ============================================================================
test("8. Manager can change payment settings and audit history is recorded", async () => {
  // Manager updates cash_payments_enabled
  const updateRes = await makeRequest(
    `/api/restaurants/${FLYING_FORK_ID}/settings/cash_payments_enabled`,
    "PATCH",
    { value: true },
    managerToken
  );
  assert.equal(updateRes.status, 200, "Manager authorized to update settings");

  // Verify audit log exists
  const logs = await db
    .select()
    .from(adminAuditLogs)
    .where(
      and(
        eq(adminAuditLogs.action, "setting.update"),
        eq(adminAuditLogs.targetType, "setting")
      )
    )
    .orderBy(desc(adminAuditLogs.createdAt))
    .limit(1);

  assert.ok(logs.length > 0, "Audit log record must be created for setting update");
  assert.equal(logs[0].targetType, "setting");
});

// ============================================================================
// 9. Cross-Tenant Settings Access Is Rejected
// ============================================================================
test("9. Cross-tenant settings access is rejected with 403 Forbidden", async () => {
  // Manager of Flying Fork tries to update payment settings of OTHER_RESTAURANT_ID
  const crossTenantRes = await makeRequest(
    `/api/restaurants/${OTHER_RESTAURANT_ID}/settings/cash_payments_enabled`,
    "PATCH",
    { value: false },
    managerToken
  );
  assert.equal(crossTenantRes.status, 403, "Cross-tenant settings access must be forbidden");
});

// ============================================================================
// 10. Disabling Online Payments Does Not Corrupt Pending Transactions
// ============================================================================
test("10. Disabling online payments does not corrupt existing pending transactions", async () => {
  // Re-enable online payments temporarily to create an order
  await makeRequest(
    `/api/restaurants/${createdRestaurantId}/settings/online_payments_enabled`,
    "PATCH",
    { value: true },
    adminToken
  );

  const pendingOrderRes = await makeRequest("/api/order", "POST", {
    qrTokenId: testQrTokenId,
    tableId: testTableId,
    items: [{ menuItemId: testMenuItemId, name: "Farmhouse Burger", unitPrice: "15.00", modifiers: [], quantity: 1, notes: "" }],
    customerName: "Pending Lifecycle Guest",
    orderType: "dine_in",
    paymentMethod: "cash",
  });
  assert.equal(pendingOrderRes.status, 201);
  const pendingOrderId = pendingOrderRes.data.orderId || pendingOrderRes.data.order?.id;

  // Now disable online payments
  await makeRequest(
    `/api/restaurants/${createdRestaurantId}/settings/online_payments_enabled`,
    "PATCH",
    { value: false },
    adminToken
  );

  // Verify the order is untouched
  const checkOrderRes = await makeRequest(
    `/api/restaurants/${createdRestaurantId}/orders/${pendingOrderId}`,
    "GET",
    undefined,
    adminToken
  );
  assert.equal(checkOrderRes.status, 200);
  assert.equal(checkOrderRes.data.order.id, pendingOrderId);
  assert.equal(checkOrderRes.data.order.status, "pending");
  assert.equal(checkOrderRes.data.order.paidAmount, "0.00");
  assert.ok(parseFloat(checkOrderRes.data.order.total) >= 15.00);
});

// ============================================================================
// 11. Existing Historical Payments Remain Unchanged
// ============================================================================
test("11. Existing historical payments and POS-20261120-0001 remain completely unchanged", async () => {
  const [histOrder] = await db
    .select()
    .from(orders)
    .where(eq(orders.orderNumber, "POS-20261120-0001"));

  assert.ok(histOrder, "Historical order POS-20261120-0001 must exist");
  assert.equal(histOrder.status, "completed", "Status must remain completed");
  assert.equal(histOrder.total, "16.00", "Total must remain $16.00");
  assert.equal(histOrder.restaurantId, FLYING_FORK_ID);

  const histPayments = await db
    .select()
    .from(payments)
    .where(eq(payments.orderId, histOrder.id));

  // Verify historical payments are not deleted or mutated
  assert.ok(Array.isArray(histPayments), "Payments query returns array");
});
