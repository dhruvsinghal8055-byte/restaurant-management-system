import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const BASE_URL = "http://localhost:5005";
const RESTAURANT_ID = "c83e373f-c04c-49ec-b3f7-bb96466bbe5a"; // The Flying Fork
const OTHER_RESTAURANT_ID = "11111111-2222-3333-4444-555555555555";
const QR_TOKEN_ID = "79651b58-5b2f-4a00-b90a-3fbecb62b9aa";
const TABLE_ID = "5d390444-b3c0-47f0-9d6e-dff2c0292d5e"; // Table 1
const MENU_ITEM_ID = "4dd3902a-dcb1-4720-9967-4d7a360d6c21"; // Crispy Calamari, $14.99

function makeRequest(
  urlPath: string,
  method = "GET",
  data?: any,
  token?: string,
  cookie?: string
): Promise<{ status: number; data: any; headers: http.IncomingHttpHeaders; rawText: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, BASE_URL);
    const headers: Record<string, string> = {
      "x-test-client": "true",
    };
    if (data) headers["Content-Type"] = "application/json";
    if (token) headers["Authorization"] = `Bearer ${token}`;
    if (cookie) headers["Cookie"] = cookie;

    const req = http.request(
      url,
      { method, headers },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => {
          let parsed: any = body;
          try {
            parsed = JSON.parse(body);
          } catch {}
          resolve({ status: res.statusCode || 0, data: parsed, headers: res.headers, rawText: body });
        });
      }
    );
    req.on("error", reject);
    if (data) req.write(JSON.stringify(data));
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

async function placeCashQrOrder(customerName = "Cash Customer", tableId = TABLE_ID) {
  const res = await makeRequest("/api/order", "POST", {
    qrTokenId: QR_TOKEN_ID,
    tableId,
    paymentMethod: "cash",
    customerName,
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
  return res;
}

// Global tokens and state across tests
let managerToken = "";
let cashierToken = "";
let managerUserId = "";
let cashierUserId = "";

test("Setup: Authenticate Manager and Cashier", async () => {
  const mgr = await loginUser("john@flyingfork.com");
  managerToken = mgr.token;
  managerUserId = mgr.user.id;

  const csh = await loginUser("alice@flyingfork.com");
  cashierToken = csh.token;
  cashierUserId = csh.user.id;

  assert.ok(managerToken, "Manager token acquired");
  assert.ok(cashierToken, "Cashier token acquired");
});

// ============================================================================
// 1. Customer QR Cash Checkout
// ============================================================================
let qrOrder1Id = "";
let qrOrder1Total = 0;

test("1. Customer QR cash checkout creates pending order and pending payment", async () => {
  const res = await placeCashQrOrder("QR Cash Guest 1");
  assert.equal(res.status, 201, "Cash QR order placement returns 201 Created");
  assert.ok(res.data.orderId, "Response contains orderId");
  assert.ok(res.data.orderNumber, "Response contains orderNumber");
  qrOrder1Id = res.data.orderId;

  // Verify order status and pending payment
  const statusRes = await makeRequest(`/api/order/${qrOrder1Id}/status`);
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.data.order.status, "pending", "Order status is pending");
  assert.equal(statusRes.data.order.paidAmount, "0.00", "Paid amount is zero");
  assert.equal(statusRes.data.order.paymentStatus, "pending", "Payment status is pending");
  assert.equal(statusRes.data.order.paymentMethod, "cash", "Selected method is cash");
  qrOrder1Total = parseFloat(statusRes.data.order.total);
  assert.ok(qrOrder1Total > 0, "Total must be greater than zero");

  // Verify exactly 1 pending payment record exists in DB
  const payRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${qrOrder1Id}/payments`,
    "GET",
    null,
    managerToken
  );
  assert.equal(payRes.status, 200);
  assert.equal(payRes.data.payments.length, 1, "Exactly 1 pending payment record exists");
  assert.equal(payRes.data.payments[0].status, "pending");
  assert.equal(payRes.data.payments[0].method, "cash");
});

// ============================================================================
// 2. Cash Payment Before Food Preparation (Auto-confirm vs fulfillment)
// ============================================================================
let prepayOrderId = "";
test("2. Cash payment before food preparation transitions pending to confirmed (never completed)", async () => {
  const orderRes = await placeCashQrOrder("Prepay Guest");
  assert.equal(orderRes.status, 201);
  prepayOrderId = orderRes.data.orderId;

  const statusBefore = await makeRequest(`/api/order/${prepayOrderId}/status`);
  const total = parseFloat(statusBefore.data.order.total);

  // Collect full cash payment before kitchen starts, with autoConfirm
  const payRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${prepayOrderId}/payments`,
    "POST",
    {
      amount: total,
      method: "cash",
      autoConfirm: true,
      notes: "Customer prepaid in cash before prep",
    },
    cashierToken
  );

  assert.equal(payRes.status, 201, "Payment returns 201");
  assert.equal(payRes.data.isFullyPaid, true, "Order is fully paid");
  // Order must transition from pending -> confirmed (ready for kitchen), NOT completed!
  assert.equal(payRes.data.order.status, "confirmed", "Pre-paid order moves to confirmed, NOT completed");

  const statusAfter = await makeRequest(`/api/order/${prepayOrderId}/status`);
  assert.equal(statusAfter.data.order.status, "confirmed", "Status remains confirmed in database");
  assert.equal(statusAfter.data.order.paidAmount, total.toFixed(2), "Paid amount is recorded");
});

// ============================================================================
// 3. Full Payment While an Order is Preparing
// ============================================================================
let preparingOrderId = "";
test("3. Full payment while order is preparing preserves preparing status", async () => {
  const orderRes = await placeCashQrOrder("Mid-meal Guest 1");
  assert.equal(orderRes.status, 201);
  preparingOrderId = orderRes.data.orderId;

  // Staff moves order: pending -> preparing
  const updateStatusRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${preparingOrderId}/status`,
    "PATCH",
    { status: "preparing" },
    managerToken
  );
  assert.equal(updateStatusRes.status, 200);
  assert.equal(updateStatusRes.data.order.status, "preparing");

  const statusBefore = await makeRequest(`/api/order/${preparingOrderId}/status`);
  const total = parseFloat(statusBefore.data.order.total);

  // Collect full payment while food is in kitchen
  const payRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${preparingOrderId}/payments`,
    "POST",
    {
      amount: total,
      method: "cash",
      notes: "Full payment while cooking",
    },
    cashierToken
  );

  assert.equal(payRes.status, 201);
  assert.equal(payRes.data.isFullyPaid, true);
  // Fulfilment status MUST remain preparing!
  assert.equal(payRes.data.order.status, "preparing", "Status MUST remain preparing when paid");

  const statusAfter = await makeRequest(`/api/order/${preparingOrderId}/status`);
  assert.equal(statusAfter.data.order.status, "preparing", "Database status remains preparing");
});

// ============================================================================
// 4. Full Payment While an Order is Ready
// ============================================================================
let readyOrderId = "";
test("4. Full payment while order is ready preserves ready status", async () => {
  const orderRes = await placeCashQrOrder("Ready Order Guest");
  assert.equal(orderRes.status, 201);
  readyOrderId = orderRes.data.orderId;

  // Move to ready
  await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${readyOrderId}/status`,
    "PATCH",
    { status: "preparing" },
    managerToken
  );
  await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${readyOrderId}/status`,
    "PATCH",
    { status: "ready" },
    managerToken
  );

  const statusBefore = await makeRequest(`/api/order/${readyOrderId}/status`);
  const total = parseFloat(statusBefore.data.order.total);

  // Pay full balance while food is ready
  const payRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${readyOrderId}/payments`,
    "POST",
    {
      amount: total,
      method: "cash",
      notes: "Customer paid at counter while food ready",
    },
    managerToken
  );

  assert.equal(payRes.status, 201);
  assert.equal(payRes.data.isFullyPaid, true);
  // Status MUST remain ready!
  assert.equal(payRes.data.order.status, "ready", "Status MUST remain ready after full payment");
});

// ============================================================================
// 5. Partial Payment and Subsequent Remaining-Balance Collection
// ============================================================================
let partialOrderId = "";
test("5. Partial payment and subsequent remaining collection prevents duplicate pending placeholders", async () => {
  const orderRes = await placeCashQrOrder("Partial Payment Guest");
  assert.equal(orderRes.status, 201);
  partialOrderId = orderRes.data.orderId;

  const statusBefore = await makeRequest(`/api/order/${partialOrderId}/status`);
  const total = parseFloat(statusBefore.data.order.total);
  assert.ok(total > 10, "Total must be greater than $10 for partial test");

  // Partial payment of $10.00
  const partialRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${partialOrderId}/payments`,
    "POST",
    {
      amount: 10.0,
      method: "cash",
      notes: "Partial cash deposit of $10",
    },
    managerToken
  );
  assert.equal(partialRes.status, 201);
  assert.equal(partialRes.data.isFullyPaid, false);
  assert.equal(partialRes.data.order.paidAmount, "10.00");
  const expectedRemaining = (total - 10.0).toFixed(2);
  assert.equal(partialRes.data.order.remainingBalance, expectedRemaining);

  // Check payment records in DB: 1 completed ($10), 1 pending ($expectedRemaining)
  const midPaymentsRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${partialOrderId}/payments`,
    "GET",
    null,
    managerToken
  );
  const midPayments = midPaymentsRes.data.payments;
  const completedMid = midPayments.filter((p: any) => p.status === "completed");
  const pendingMid = midPayments.filter((p: any) => p.status === "pending");
  assert.equal(completedMid.length, 1, "One completed payment record");
  assert.equal(completedMid[0].amount, "10.00");
  assert.equal(pendingMid.length, 1, "Pending placeholder reduced to remaining");
  assert.equal(parseFloat(pendingMid[0].amount).toFixed(2), expectedRemaining);

  // Final payment: Collect the exact remaining balance
  const finalRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${partialOrderId}/payments`,
    "POST",
    {
      amount: parseFloat(expectedRemaining),
      method: "cash",
      notes: "Cashier collected remaining balance",
    },
    cashierToken
  );
  assert.equal(finalRes.status, 201);
  assert.equal(finalRes.data.isFullyPaid, true);
  assert.equal(finalRes.data.order.remainingBalance, "0.00");

  // Check final payment records in DB: Zero pending records remain!
  const finalPaymentsRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${partialOrderId}/payments`,
    "GET",
    null,
    managerToken
  );
  const finalPayments = finalPaymentsRes.data.payments;
  const pendingFinal = finalPayments.filter((p: any) => p.status === "pending");
  assert.equal(pendingFinal.length, 0, "No pending cash placeholder remains after full settlement");
  const completedFinal = finalPayments.filter((p: any) => p.status === "completed");
  assert.equal(completedFinal.length, 2, "Exactly 2 completed payment records exist");
  const sumCompleted = completedFinal.reduce((sum: number, p: any) => sum + parseFloat(p.amount), 0);
  assert.equal(sumCompleted.toFixed(2), total.toFixed(2), "Sum of completed payments equals total");
});

// ============================================================================
// 6. Duplicate Collection Rejection
// ============================================================================
test("6. Duplicate collection on fully paid order is rejected with 400", async () => {
  const dupRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${partialOrderId}/payments`,
    "POST",
    {
      amount: 5.0,
      method: "cash",
    },
    cashierToken
  );
  assert.equal(dupRes.status, 400, "Duplicate payment on fully paid order rejected with 400");
  assert.match(dupRes.data.error, /already fully paid/i);
});

// ============================================================================
// 7. Concurrent Collection Protection
// ============================================================================
let concurrentOrderId = "";
test("7. Concurrent payment attempts serialize and prevent double collection", async () => {
  const orderRes = await placeCashQrOrder("Concurrent Race Guest");
  assert.equal(orderRes.status, 201);
  concurrentOrderId = orderRes.data.orderId;

  const statusRes = await makeRequest(`/api/order/${concurrentOrderId}/status`);
  const total = parseFloat(statusRes.data.order.total);

  // 5 concurrent requests attempting to pay the FULL balance simultaneously
  const requests = Array.from({ length: 5 }, () =>
    makeRequest(
      `/api/restaurants/${RESTAURANT_ID}/orders/${concurrentOrderId}/payments`,
      "POST",
      {
        amount: total,
        method: "cash",
        notes: "Concurrent race test",
      },
      managerToken
    )
  );

  const results = await Promise.all(requests);
  const successCount = results.filter((r) => r.status === 201).length;
  const rejectedCount = results.filter((r) => r.status === 400).length;

  assert.equal(successCount, 1, "Exactly one concurrent payment succeeds");
  assert.equal(rejectedCount, 4, "Remaining 4 concurrent attempts rejected");

  const finalStatus = await makeRequest(`/api/order/${concurrentOrderId}/status`);
  const finalPaid = parseFloat(finalStatus.data.order.paidAmount);
  assert.equal(finalPaid.toFixed(2), total.toFixed(2), "Final paid amount exactly equals total");
});

// ============================================================================
// 8. Unpaid Order Completion Rejection
// ============================================================================
let unpaidOrderId = "";
test("8. Unpaid order cannot be marked completed via status endpoint", async () => {
  const orderRes = await placeCashQrOrder("Unpaid Order Guest");
  assert.equal(orderRes.status, 201);
  unpaidOrderId = orderRes.data.orderId;

  // Move: pending -> preparing -> ready -> served
  await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${unpaidOrderId}/status`,
    "PATCH",
    { status: "preparing" },
    managerToken
  );
  await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${unpaidOrderId}/status`,
    "PATCH",
    { status: "ready" },
    managerToken
  );
  await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${unpaidOrderId}/status`,
    "PATCH",
    { status: "served" },
    managerToken
  );

  // Attempt to mark completed while paidAmount is 0.00
  const completeRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${unpaidOrderId}/status`,
    "PATCH",
    { status: "completed" },
    managerToken
  );

  assert.equal(completeRes.status, 400, "Unpaid order completion rejected with 400");
  assert.match(completeRes.data.error, /not fully paid/i);
  assert.ok("remainingBalance" in completeRes.data);

  // Verify status in DB remains served
  const statusAfter = await makeRequest(`/api/order/${unpaidOrderId}/status`);
  assert.equal(statusAfter.data.order.status, "served", "Order status remains served");
});

// ============================================================================
// 9. Paid but Undelivered Order Remains Active
// ============================================================================
test("9. Paid but undelivered order remains active in live orders and stats", async () => {
  // readyOrderId was fully paid in Test 4, but fulfillment is still 'ready'
  const liveRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/live`,
    "GET",
    null,
    managerToken
  );
  assert.equal(liveRes.status, 200);
  const found = liveRes.data.orders.some((o: any) => o.id === readyOrderId);
  assert.ok(found, "Paid but ready order is still present in live orders");

  // Now deliver and serve it, then complete it once paid
  const serveRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${readyOrderId}/status`,
    "PATCH",
    { status: "served" },
    managerToken
  );
  assert.equal(serveRes.status, 200);

  // Now that it's paid AND served, staff can mark it completed
  const completeRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${readyOrderId}/status`,
    "PATCH",
    { status: "completed" },
    managerToken
  );
  assert.equal(completeRes.status, 200, "Paid and served order successfully completed");
  assert.equal(completeRes.data.order.status, "completed");
});

// ============================================================================
// 10. Table Remains Occupied After Payment
// ============================================================================
test("10. Dining table remains occupied after payment collection", async () => {
  // Place an order at Table 1
  const orderRes = await placeCashQrOrder("Table Occupied Guest");
  assert.equal(orderRes.status, 201);
  const orderId = orderRes.data.orderId;

  const statusRes = await makeRequest(`/api/order/${orderId}/status`);
  const total = parseFloat(statusRes.data.order.total);

  // Verify table is occupied
  const tablesBefore = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/tables`,
    "GET",
    null,
    managerToken
  );
  const table1Before = tablesBefore.data.find((t: any) => t.id === TABLE_ID);
  assert.equal(table1Before.status, "occupied", "Table 1 is occupied");

  // Collect full cash payment
  const payRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments`,
    "POST",
    {
      amount: total,
      method: "cash",
    },
    cashierToken
  );
  assert.equal(payRes.status, 201);

  // Verify table is STILL occupied after payment!
  const tablesAfter = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/tables`,
    "GET",
    null,
    managerToken
  );
  const table1After = tablesAfter.data.find((t: any) => t.id === TABLE_ID);
  assert.equal(table1After.status, "occupied", "Payment collection NEVER releases dining table");
});

// ============================================================================
// 11. Table Cannot be Released While Another Active Order Exists
// ============================================================================
test("11. Table cannot be released while active orders remain on that table", async () => {
  // Attempt to release Table 1 while active orders (from tests above) are on it
  const releaseRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/tables/${TABLE_ID}/release`,
    "POST",
    null,
    managerToken
  );

  assert.equal(releaseRes.status, 400, "Release rejected when active orders exist");
  assert.match(releaseRes.data.error, /active order\(s\) still exist/i);
  assert.ok(releaseRes.data.activeOrdersCount > 0);

  // Attempt via generic table PATCH endpoint
  const patchRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/tables/${TABLE_ID}`,
    "PATCH",
    { status: "available" },
    managerToken
  );
  assert.equal(patchRes.status, 400, "Generic PATCH available rejected when active orders exist");
});

// ============================================================================
// 12. Explicit Table Clearing
// ============================================================================
test("12. Explicit table clearing marks table available when no active orders remain", async () => {
  // Use Table 2 (Booth 1) which has no active orders
  const tablesRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/tables`,
    "GET",
    null,
    managerToken
  );
  const table2 = tablesRes.data.find((t: any) => t.number === "2");
  assert.ok(table2, "Table 2 exists");

  // Mark Table 2 occupied
  await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/tables/${table2.id}`,
    "PATCH",
    { status: "occupied" },
    managerToken
  );

  // Explicitly clear Table 2
  const releaseRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/tables/${table2.id}/release`,
    "POST",
    null,
    managerToken
  );

  assert.equal(releaseRes.status, 200, "Table release returns 200 OK");
  assert.equal(releaseRes.data.table.status, "available", "Table is now available");
  assert.match(releaseRes.data.message, /confirmed vacant and cleaned/i);
});

// ============================================================================
// 13. Refund and Revenue Reconciliation
// ============================================================================
test("13. Refund and revenue reconciliation excludes pending and subtracts refunds", async () => {
  // Create an order, collect payment, then refund
  const orderRes = await placeCashQrOrder("Refund Guest");
  assert.equal(orderRes.status, 201);
  const orderId = orderRes.data.orderId;

  const statusRes = await makeRequest(`/api/order/${orderId}/status`);
  const total = parseFloat(statusRes.data.order.total);

  // Collect payment
  const payRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments`,
    "POST",
    {
      amount: total,
      method: "cash",
      notes: "Initial payment for refund test",
    },
    managerToken
  );
  assert.equal(payRes.status, 201);
  const paymentId = payRes.data.payment.id;

  // Process refund of $5.00
  const refundRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/payments/${paymentId}/refund`,
    "POST",
    {
      amount: 5.0,
      reason: "Customer dissatisfaction with drink",
    },
    managerToken
  );
  assert.equal(refundRes.status, 200, "Refund processed successfully");
  assert.equal(refundRes.data.refundedAmount, "5.00");

  // Verify revenue report reflects the refund
  const reportRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/reports/revenue?period=today`,
    "GET",
    null,
    managerToken
  );
  assert.equal(reportRes.status, 200);
  assert.ok("summary" in reportRes.data);
  assert.ok(parseFloat(reportRes.data.summary.periodRefundedAmount) >= 5.0, "Total refunded is at least $5.00");

  // Verify that after refund, the order has an unpaid balance and cannot be completed
  const completeAttemptRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${orderId}/status`,
    "PATCH",
    { status: "completed" },
    managerToken
  );
  assert.equal(completeAttemptRes.status, 400, "Refunding payment lowers paid balance so order cannot be completed");
  assert.match(completeAttemptRes.data.error, /not fully paid/i);
});

// ============================================================================
// 14. Manager and Cashier Permissions
// ============================================================================
test("14. Cashier has operational access but cannot access manager administrative functions", async () => {
  // Cashier CAN read live orders
  const ordersRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/live`,
    "GET",
    null,
    cashierToken
  );
  assert.equal(ordersRes.status, 200, "Cashier reads live orders");

  // Cashier CAN read payments overview
  const paymentsRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/payments`,
    "GET",
    null,
    cashierToken
  );
  assert.equal(paymentsRes.status, 200, "Cashier reads payments");

  // Cashier CANNOT read staff list
  const staffRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/staff`,
    "GET",
    null,
    cashierToken
  );
  assert.equal(staffRes.status, 403, "Cashier restricted from staff list");

  // Cashier CANNOT access revenue analytics
  const revRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/reports/revenue`,
    "GET",
    null,
    cashierToken
  );
  assert.equal(revRes.status, 403, "Cashier restricted from revenue reports");
});

// ============================================================================
// 15. Existing Card and PayPal Security
// ============================================================================
test("15. Unverified card payment without transactionId is rejected", async () => {
  const badCardRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/${prepayOrderId}/payments`,
    "POST",
    {
      amount: 5.0,
      method: "card",
      // transactionId omitted
    },
    managerToken
  );
  assert.equal(badCardRes.status, 400, "Unverified card rejected with 400");
  assert.match(badCardRes.data.error, /Card transaction reference/i);
});

// ============================================================================
// 16. Historical Data Integrity
// ============================================================================
test("16. Historical order POS-20261120-0001 and historical payments remain unchanged", async () => {
  const historicalOrderRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/2c2d8b20-e0af-4f0e-a5f0-928ab3d183b9`,
    "GET",
    null,
    managerToken
  );

  assert.equal(historicalOrderRes.status, 200);
  const histOrder = historicalOrderRes.data.order || historicalOrderRes.data;
  assert.equal(histOrder.orderNumber, "POS-20261120-0001");
  assert.equal(histOrder.total, "16.00");
  assert.equal(histOrder.paidAmount, "0.00");
  assert.equal(histOrder.status, "completed");

  // Verify historical payments table has not been altered or created for this order
  const histPaymentsRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/orders/2c2d8b20-e0af-4f0e-a5f0-928ab3d183b9/payments`,
    "GET",
    null,
    managerToken
  );
  assert.equal(histPaymentsRes.status, 200);
  assert.equal(histPaymentsRes.data.payments.length, 0, "Historical order payments remain zero");
});
