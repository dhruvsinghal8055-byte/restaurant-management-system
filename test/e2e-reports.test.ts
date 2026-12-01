import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const BASE_URL = "http://localhost:5005";
const RESTAURANT_ID = "c83e373f-c04c-49ec-b3f7-bb96466bbe5a";
const OTHER_RESTAURANT_ID = "11111111-2222-3333-4444-555555555555";

function makeRequest(
  urlPath: string,
  method = "GET",
  data?: any,
  token?: string,
  cookie?: string
): Promise<{ status: number; data: any; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, BASE_URL);
    const headers: Record<string, string> = {};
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
          resolve({ status: res.statusCode || 0, data: parsed, headers: res.headers });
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
  assert.equal(res.status, 200, `Login for ${email} must return 200`);
  return res.data.accessToken as string;
}

test("1. Manager Access with reports:read -> 200 OK with Comprehensive Schema", async () => {
  const managerToken = await loginUser("john@flyingfork.com");
  const res = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/reports/revenue?period=today`,
    "GET",
    undefined,
    managerToken
  );

  assert.equal(res.status, 200, "Manager with reports:read must receive 200 OK");
  const report = res.data;

  // Restaurant schema
  assert.ok(report.restaurant, "Report must include restaurant details");
  assert.equal(report.restaurant.id, RESTAURANT_ID);
  assert.equal(report.restaurant.name, "The Flying Fork");
  assert.equal(report.restaurant.currency, "USD");
  assert.ok(report.restaurant.timezone);

  // Period schema
  assert.ok(report.period, "Report must include period details");
  assert.equal(report.period.key, "today");
  assert.ok(report.period.startDate);
  assert.ok(report.period.endDate);

  // Summary schema
  assert.ok(report.summary, "Report must include summary metrics");
  assert.match(report.summary.revenueToday, /^\d+\.\d{2}$/, "revenueToday must be a 2-decimal string");
  assert.match(report.summary.revenueThisWeek, /^\d+\.\d{2}$/, "revenueThisWeek must be a 2-decimal string");
  assert.match(report.summary.revenueThisMonth, /^\d+\.\d{2}$/, "revenueThisMonth must be a 2-decimal string");
  assert.match(report.summary.periodCollectedRevenue, /^\d+\.\d{2}$/, "periodCollectedRevenue must be a 2-decimal string");
  assert.match(report.summary.periodGrossOrderValue, /^\d+\.\d{2}$/, "periodGrossOrderValue must be a 2-decimal string");
  assert.match(report.summary.periodCompletedOrderValue, /^\d+\.\d{2}$/, "periodCompletedOrderValue must be a 2-decimal string");
  assert.match(report.summary.periodAverageOrderValue, /^\d+\.\d{2}$/, "periodAverageOrderValue must be a 2-decimal string");
  assert.match(report.summary.periodUnpaidAmount, /^\d+\.\d{2}$/, "periodUnpaidAmount must be a 2-decimal string");
  assert.match(report.summary.periodRefundedAmount, /^\d+\.\d{2}$/, "periodRefundedAmount must be a 2-decimal string");

  assert.equal(typeof report.summary.periodTotalOrders, "number");
  assert.equal(typeof report.summary.periodCompletedOrders, "number");
  assert.equal(typeof report.summary.periodPendingOrders, "number");
  assert.equal(typeof report.summary.periodCancelledOrders, "number");

  // Payment Methods
  assert.ok(Array.isArray(report.paymentMethods), "paymentMethods must be an array");

  // Trend
  assert.ok(Array.isArray(report.trend), "trend must be an array");
  assert.ok(report.trend.length >= 1, "trend must contain at least 1 bucket for today");
});

test("2. RBAC Enforcement: Cashier (has payments:* but lacks reports:read) -> 403 Forbidden", async () => {
  const cashierToken = await loginUser("alice@flyingfork.com");
  const res = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/reports/revenue`,
    "GET",
    undefined,
    cashierToken
  );

  assert.equal(res.status, 403, "Cashier lacking reports:read must receive 403 Forbidden");
  assert.equal(res.data.error, "Forbidden");
});

test("3. RBAC Enforcement: Server (has orders:* but lacks reports:read) -> 403 Forbidden", async () => {
  const serverToken = await loginUser("jane@flyingfork.com");
  const res = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/reports/revenue`,
    "GET",
    undefined,
    serverToken
  );

  assert.equal(res.status, 403, "Server lacking reports:read must receive 403 Forbidden");
  assert.equal(res.data.error, "Forbidden");
});

test("4. Authentication Enforcement: Missing or Invalid Token -> 401 Unauthorized", async () => {
  // Missing token
  const unauthRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/reports/revenue`,
    "GET"
  );
  assert.equal(unauthRes.status, 401, "Unauthenticated request must return 401 Unauthorized");

  // Invalid token
  const invalidRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/reports/revenue`,
    "GET",
    undefined,
    "invalid.jwt.token"
  );
  assert.equal(invalidRes.status, 401, "Invalid token must return 401 Unauthorized");
});

test("5. Multi-Tenant Isolation: Cross-Tenant Access -> 403 Forbidden", async () => {
  const managerToken = await loginUser("john@flyingfork.com");
  const res = await makeRequest(
    `/api/restaurants/${OTHER_RESTAURANT_ID}/reports/revenue`,
    "GET",
    undefined,
    managerToken
  );

  assert.equal(res.status, 403, "Access to non-affiliated restaurant must return 403 Forbidden");
  assert.equal(res.data.error, "Forbidden");
  assert.equal(res.data.message, "Access denied to this restaurant");
});

test("6. Date Range Filtering: 7 Days & 30 Days Trend Buckets", async () => {
  const managerToken = await loginUser("john@flyingfork.com");

  // 7 Days
  const res7 = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/reports/revenue?period=7days`,
    "GET",
    undefined,
    managerToken
  );
  assert.equal(res7.status, 200, "7-day report must return 200 OK");
  assert.equal(res7.data.period.key, "7days");
  assert.equal(res7.data.trend.length, 7, "7-day report must return exactly 7 daily trend buckets");

  // 30 Days
  const res30 = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/reports/revenue?period=30days`,
    "GET",
    undefined,
    managerToken
  );
  assert.equal(res30.status, 200, "30-day report must return 200 OK");
  assert.equal(res30.data.period.key, "30days");
  assert.equal(res30.data.trend.length, 30, "30-day report must return exactly 30 daily trend buckets");
});

test("7. Custom Date Range Filtering", async () => {
  const managerToken = await loginUser("john@flyingfork.com");
  const resCustom = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/reports/revenue?period=custom&startDate=2026-01-01T00:00:00.000Z&endDate=2026-01-05T23:59:59.999Z`,
    "GET",
    undefined,
    managerToken
  );
  assert.equal(resCustom.status, 200, "Custom range report must return 200 OK");
  assert.equal(resCustom.data.period.key, "custom");
  assert.ok(resCustom.data.trend.length >= 5, "Custom 5-day range must have 5 trend points");
});

test("8. Financial Reconciliation Integrity", async () => {
  const managerToken = await loginUser("john@flyingfork.com");
  const res = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/reports/revenue?period=today`,
    "GET",
    undefined,
    managerToken
  );

  const { summary, paymentMethods } = res.data;

  // Order counts reconciliation: totalOrders = completedOrders + pendingOrders + cancelledOrders
  const calculatedTotal =
    summary.periodCompletedOrders +
    summary.periodPendingOrders +
    summary.periodCancelledOrders;
  assert.equal(
    summary.periodTotalOrders,
    calculatedTotal,
    "Total orders must equal sum of completed, pending, and cancelled orders"
  );

  // Payment methods sum must equal periodCollectedRevenue
  if (paymentMethods.length > 0) {
    const methodsSum = paymentMethods
      .reduce((acc: number, cur: any) => acc + parseFloat(cur.collectedAmount), 0)
      .toFixed(2);
    assert.equal(
      methodsSum,
      summary.periodCollectedRevenue,
      "Sum of payment methods collectedAmount must match periodCollectedRevenue"
    );
  }
});
