import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { hasPermission, hasAnyPermission } from "../client/src/components/protected-route";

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
  return {
    token: res.data.accessToken as string,
    user: res.data.user,
    headers: res.headers,
  };
}

// ============================================================================
// SECTION 1: Manager Full Operational & Reporting Access
// ============================================================================

test("1.1 Manager Login & Effective Role Permissions (Includes payments:*)", async () => {
  const { user, headers } = await loginUser("john@flyingfork.com");
  assert.equal(user.email, "john@flyingfork.com");
  assert.equal(user.roleName, "manager");

  const permissions: string[] = user.permissions;
  assert.ok(permissions.includes("orders:*"), "Manager must have orders:*");
  assert.ok(permissions.includes("menu:*"), "Manager must have menu:*");
  assert.ok(permissions.includes("tables:*"), "Manager must have tables:*");
  assert.ok(permissions.includes("payments:*"), "Manager must have payments:*");
  assert.ok(permissions.includes("staff:read"), "Manager must have staff:read");
  assert.ok(permissions.includes("reports:read"), "Manager must have reports:read");

  // Check Set-Cookie headers for both refreshToken and has_session
  const cookies = headers["set-cookie"] || [];
  assert.ok(cookies.some((c) => c.includes("refreshToken=")), "Must set refreshToken cookie");
  assert.ok(cookies.some((c) => c.includes("has_session=1")), "Must set has_session indicator cookie");
});

test("1.2 Manager Frontend Route Guards (Dashboard, POS, Orders, Payments, Reports)", async () => {
  const managerPerms = [
    "orders:*",
    "menu:*",
    "tables:*",
    "payments:*",
    "staff:read",
    "reports:read",
  ];

  // /dashboard -> requires staff:read
  assert.equal(hasPermission(managerPerms, "staff:read"), true, "Manager opens /dashboard");
  // /pos -> requires orders:read
  assert.equal(hasPermission(managerPerms, "orders:read"), true, "Manager opens /pos");
  // /pos/orders -> requires orders:read
  assert.equal(hasPermission(managerPerms, "orders:read"), true, "Manager opens /pos/orders");
  // /pos/payments -> requires payments:read (satisfied by payments:*)
  assert.equal(hasPermission(managerPerms, "payments:read"), true, "Manager opens /pos/payments");
  // /dashboard/reports -> requires reports:read
  assert.equal(hasPermission(managerPerms, "reports:read"), true, "Manager opens /dashboard/reports");
  // /dashboard/menu -> requires menu:read
  assert.equal(hasPermission(managerPerms, "menu:read"), true, "Manager opens /dashboard/menu");
  // /dashboard/tables -> requires tables:read
  assert.equal(hasPermission(managerPerms, "tables:read"), true, "Manager opens /dashboard/tables");
});

test("1.3 Manager API Access: Categories, Menu Items, Tables, Orders, Reports", async () => {
  const { token } = await loginUser("john@flyingfork.com");

  // Categories
  const catRes = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/categories`, "GET", undefined, token);
  assert.equal(catRes.status, 200, "Manager reads categories without 403");
  assert.ok(Array.isArray(catRes.data), "Categories must be array");

  // Menu items
  const menuRes = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/menu-items`, "GET", undefined, token);
  assert.equal(menuRes.status, 200, "Manager reads menu items without 403");
  assert.ok(Array.isArray(menuRes.data), "Menu items must be array");

  // Tables
  const tableRes = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/tables`, "GET", undefined, token);
  assert.equal(tableRes.status, 200, "Manager reads tables without 403");
  assert.ok(Array.isArray(tableRes.data), "Tables must be array");

  // Live orders
  const ordersRes = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/orders/live`, "GET", undefined, token);
  assert.equal(ordersRes.status, 200, "Manager reads live orders without 403");

  // Revenue report
  const reportRes = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/reports/revenue`, "GET", undefined, token);
  assert.equal(reportRes.status, 200, "Manager reads revenue reports without 403");
});

test("1.4 Manager Multi-Tenant Isolation (Cannot access other restaurant)", async () => {
  const { token } = await loginUser("john@flyingfork.com");
  const res = await makeRequest(`/api/restaurants/${OTHER_RESTAURANT_ID}/tables`, "GET", undefined, token);
  assert.equal(res.status, 403, "Cross-tenant access must be rejected with 403");
  assert.equal(res.data.error, "Forbidden");
  assert.equal(res.data.message, "Access denied to this restaurant");
});

// ============================================================================
// SECTION 2: Cashier Operational POS Access & Scope Isolation
// ============================================================================

test("2.1 Cashier Login & Effective Permissions (Gains menu:read and tables:read)", async () => {
  const { user } = await loginUser("alice@flyingfork.com");
  assert.equal(user.email, "alice@flyingfork.com");
  assert.equal(user.roleName, "cashier");

  const permissions: string[] = user.permissions;
  assert.ok(permissions.includes("orders:read"), "Cashier must have orders:read");
  assert.ok(permissions.includes("payments:*"), "Cashier must have payments:*");
  assert.ok(permissions.includes("menu:read"), "Cashier must have menu:read");
  assert.ok(permissions.includes("tables:read"), "Cashier must have tables:read");

  // Ensure Cashier DOES NOT have manager-only permissions
  assert.equal(permissions.includes("orders:*"), false, "Cashier must not have orders:*");
  assert.equal(permissions.includes("menu:*"), false, "Cashier must not have menu:*");
  assert.equal(permissions.includes("tables:*"), false, "Cashier must not have tables:*");
  assert.equal(permissions.includes("staff:read"), false, "Cashier must not have staff:read");
  assert.equal(permissions.includes("reports:read"), false, "Cashier must not have reports:read");
});

test("2.2 Cashier Resolved 403 Fix: Categories, Menu Items, Tables, Orders, Payments", async () => {
  const { token } = await loginUser("alice@flyingfork.com");

  // GET categories (previously 403) -> now 200 OK
  const catRes = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/categories`, "GET", undefined, token);
  assert.equal(catRes.status, 200, "Cashier reads categories (FIX 403)");
  assert.ok(Array.isArray(catRes.data));

  // GET menu-items (previously 403) -> now 200 OK
  const menuRes = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/menu-items`, "GET", undefined, token);
  assert.equal(menuRes.status, 200, "Cashier reads menu items (FIX 403)");
  assert.ok(Array.isArray(menuRes.data));

  // GET tables (previously 403) -> now 200 OK
  const tableRes = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/tables`, "GET", undefined, token);
  assert.equal(tableRes.status, 200, "Cashier reads tables (FIX 403)");
  assert.ok(Array.isArray(tableRes.data));

  // GET live orders -> 200 OK
  const ordersRes = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/orders/live`, "GET", undefined, token);
  assert.equal(ordersRes.status, 200, "Cashier reads live orders");
});

test("2.3 Cashier Isolation: Restricted from Manager Functions (Staff, Reports, Menu Edit)", async () => {
  const { token } = await loginUser("alice@flyingfork.com");

  // Cashier cannot read staff
  const staffRes = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/staff`, "GET", undefined, token);
  assert.equal(staffRes.status, 403, "Cashier cannot access staff list");

  // Cashier cannot read manager revenue reports
  const reportRes = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/reports/revenue`, "GET", undefined, token);
  assert.equal(reportRes.status, 403, "Cashier cannot access revenue report");

  // Cashier cannot create categories
  const createCatRes = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/categories`, "POST", { name: "Test" }, token);
  assert.equal(createCatRes.status, 403, "Cashier cannot create categories");

  // Cashier cannot create menu items
  const createItemRes = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/menu-items`, "POST", { name: "Test" }, token);
  assert.equal(createItemRes.status, 403, "Cashier cannot create menu items");
});

// ============================================================================
// SECTION 3: Authentication, Session Rotation & Refresh Cases (A, B, C, D)
// ============================================================================

test("3.1 Case A: Clean Initial Load Without Session Cookie (No Unnecessary Refresh Call)", async () => {
  // If no refresh token or cookie is supplied to /api/auth/refresh -> graceful 401
  const res = await makeRequest("/api/auth/refresh", "POST");
  assert.equal(res.status, 401, "No refresh token returns 401");
  assert.equal(res.data.error, "Unauthorized");

  // Verify cookies are cleared
  const cookies = res.headers["set-cookie"] || [];
  assert.ok(cookies.some((c) => c.includes("refreshToken=;")), "Clears refreshToken cookie");
  assert.ok(cookies.some((c) => c.includes("has_session=;")), "Clears has_session cookie");
});

test("3.2 Case B: Valid Refresh with Token Rotation", async () => {
  const loginRes = await makeRequest("/api/auth/login", "POST", {
    email: "john@flyingfork.com",
    password: "staff123",
  });
  const cookieHeaders = loginRes.headers["set-cookie"] || [];
  const refreshCookie = cookieHeaders.find((c) => c.startsWith("refreshToken="));
  assert.ok(refreshCookie, "Must extract refreshToken cookie from login");

  // Execute refresh request
  const refreshRes = await makeRequest("/api/auth/refresh", "POST", undefined, undefined, refreshCookie);
  assert.equal(refreshRes.status, 200, "Valid refresh returns 200 OK");
  assert.ok(refreshRes.data.accessToken, "Returns new accessToken");

  // Verify token was rotated: a new refreshToken cookie is set in the response
  const rotatedCookies = refreshRes.headers["set-cookie"] || [];
  const newRefreshCookie = rotatedCookies.find((c) => c.startsWith("refreshToken="));
  assert.ok(newRefreshCookie, "Response must include newly rotated refreshToken cookie");
  assert.notEqual(refreshCookie, newRefreshCookie, "Rotated refreshToken must differ from original");
});

test("3.3 Case C: Expired or Invalid Refresh Token Cleanses State", async () => {
  const invalidCookie = "refreshToken=fake.expired.token; has_session=1";
  const res = await makeRequest("/api/auth/refresh", "POST", undefined, undefined, invalidCookie);
  assert.equal(res.status, 401, "Invalid refresh token returns 401");

  const cookies = res.headers["set-cookie"] || [];
  assert.ok(cookies.some((c) => c.includes("refreshToken=;")), "Clears invalid refreshToken cookie");
  assert.ok(cookies.some((c) => c.includes("has_session=;")), "Clears has_session cookie");
});

test("3.4 Case D: Concurrent Refresh Requests Handled Gracefully (Grace Period)", async () => {
  const loginRes = await makeRequest("/api/auth/login", "POST", {
    email: "john@flyingfork.com",
    password: "staff123",
  });
  const cookieHeaders = loginRes.headers["set-cookie"] || [];
  const refreshCookie = cookieHeaders.find((c) => c.startsWith("refreshToken="));
  assert.ok(refreshCookie);

  // Send two simultaneous refresh requests with the same cookie
  const [res1, res2] = await Promise.all([
    makeRequest("/api/auth/refresh", "POST", undefined, undefined, refreshCookie),
    makeRequest("/api/auth/refresh", "POST", undefined, undefined, refreshCookie),
  ]);

  assert.equal(res1.status, 200, "First concurrent refresh must return 200 OK");
  assert.equal(res2.status, 200, "Second concurrent refresh must succeed via grace period (200 OK)");
  assert.ok(res1.data.accessToken);
  assert.ok(res2.data.accessToken);
});

test("3.5 Logout Revokes Refresh Token & Clears Session Cookies", async () => {
  const loginRes = await makeRequest("/api/auth/login", "POST", {
    email: "john@flyingfork.com",
    password: "staff123",
  });
  const cookieHeaders = loginRes.headers["set-cookie"] || [];
  const refreshCookie = cookieHeaders.find((c) => c.startsWith("refreshToken="));

  const logoutRes = await makeRequest("/api/auth/logout", "POST", undefined, undefined, refreshCookie);
  assert.equal(logoutRes.status, 200, "Logout returns 200 OK");

  // Attempting to use the old refresh token must now fail
  const postLogoutRefresh = await makeRequest("/api/auth/refresh", "POST", undefined, undefined, refreshCookie);
  assert.equal(postLogoutRefresh.status, 401, "Revoked token after logout must return 401");
});

// ============================================================================
// SECTION 4: Payment Security, Duplicate Rejection & Refund Integrity
// ============================================================================

test("4.1 Payment Security: Duplicate Payment on Fully Paid Order Rejected", async () => {
  const { token } = await loginUser("john@flyingfork.com");

  // Find a completed order that is already fully paid
  const ordersRes = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/orders/completed`, "GET", undefined, token);
  if (ordersRes.data?.orders?.length > 0) {
    const completedOrder = ordersRes.data.orders[0];

    const duplicatePaymentRes = await makeRequest(
      `/api/restaurants/${RESTAURANT_ID}/orders/${completedOrder.id}/payments`,
      "POST",
      {
        amount: 10.0,
        method: "cash",
      },
      token
    );

    assert.equal(duplicatePaymentRes.status, 400, "Payment on already fully paid order must return 400 Bad Request");
    assert.equal(duplicatePaymentRes.data.error, "Order is already fully paid");
  }
});

test("4.2 Payment Security: Invalid / Negative Payment Amount Rejected", async () => {
  const { token } = await loginUser("john@flyingfork.com");
  const ordersRes = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/orders/live`, "GET", undefined, token);

  if (ordersRes.data?.orders?.length > 0) {
    const liveOrder = ordersRes.data.orders[0];

    const invalidAmountRes = await makeRequest(
      `/api/restaurants/${RESTAURANT_ID}/orders/${liveOrder.id}/payments`,
      "POST",
      {
        amount: -50.0,
        method: "cash",
      },
      token
    );

    assert.equal(invalidAmountRes.status, 400, "Negative payment amount must return 400 Bad Request");
  }
});

test("4.3 Payment Security: Unverified Card Payment Without Transaction Reference Rejected", async () => {
  const { token } = await loginUser("john@flyingfork.com");
  const ordersRes = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/orders/live`, "GET", undefined, token);

  if (ordersRes.data?.orders?.length > 0) {
    const liveOrder = ordersRes.data.orders[0];

    const unverifiedCardRes = await makeRequest(
      `/api/restaurants/${RESTAURANT_ID}/orders/${liveOrder.id}/payments`,
      "POST",
      {
        amount: 10.0,
        method: "card",
        // Omitting transactionId
      },
      token
    );

    assert.equal(unverifiedCardRes.status, 400, "Card payment without transaction reference must return 400 Bad Request");
    assert.equal(unverifiedCardRes.data.error, "Card transaction reference or terminal authorization is required");
  }
});

test("4.4 Payment Security: Refund Endpoint Enforces Limit (Cannot Exceed Captured Amount)", async () => {
  const { token } = await loginUser("john@flyingfork.com");

  // Get orders to find existing payment
  const completedRes = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/orders/completed`, "GET", undefined, token);
  if (completedRes.data?.orders?.length > 0) {
    const order = completedRes.data.orders[0];
    const paymentsRes = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/orders/${order.id}/payments`, "GET", undefined, token);

    if (paymentsRes.data?.length > 0) {
      const payment = paymentsRes.data[0];

      // Attempt refund of $999999.00 (exceeds captured amount)
      const excessiveRefundRes = await makeRequest(
        `/api/restaurants/${RESTAURANT_ID}/orders/${order.id}/payments/${payment.id}/refund`,
        "POST",
        {
          amount: 999999.0,
          reason: "Test excessive refund",
        },
        token
      );

      assert.equal(excessiveRefundRes.status, 400, "Refund exceeding captured amount must return 400 Bad Request");
      assert.ok(
        excessiveRefundRes.data.error.includes("exceeds remaining captured amount") ||
        excessiveRefundRes.data.error.includes("fully refunded")
      );
    }
  }
});
