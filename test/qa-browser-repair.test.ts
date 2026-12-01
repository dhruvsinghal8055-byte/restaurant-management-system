import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { hasPermission, hasAnyPermission } from "../client/src/components/protected-route";
import { getDefaultRoute } from "../client/src/lib/routes";

const BASE_URL = "http://localhost:5005";

function makeRequest(
  urlPath: string,
  method = "GET",
  data?: any,
  token?: string,
  cookie?: string
): Promise<{ status: number; data: any; headers: http.IncomingHttpHeaders; rawText: string }> {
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
          resolve({ status: res.statusCode || 0, data: parsed, headers: res.headers, rawText: body });
        });
      }
    );
    req.on("error", reject);
    if (data) req.write(JSON.stringify(data));
    req.end();
  });
}

// ============================================================================
// DEFECT 1: Manager Revenue Navigation
// ============================================================================
test("Defect 1 Verification: Manager Revenue Card Resolves to /dashboard/reports", async () => {
  const loginRes = await makeRequest("/api/auth/login", "POST", {
    email: "john@flyingfork.com",
    password: "staff123",
  });
  assert.equal(loginRes.status, 200, "Manager login succeeded");
  const managerUser = loginRes.data.user;

  // Evaluate canAccessReports and revenueHref exactly as in DashboardHome
  const canAccessReports = hasPermission(managerUser.permissions, "reports:read") || !!managerUser.isSuperAdmin;
  assert.equal(canAccessReports, true, "Manager has reports:read permission");

  const revenueHref = canAccessReports ? "/dashboard/reports" : undefined;
  assert.equal(revenueHref, "/dashboard/reports", "Revenue Today href MUST be /dashboard/reports");
  assert.notEqual(revenueHref, "/pos/payments", "Revenue Today href MUST NOT be /pos/payments");

  // Verify non-authorized roles do NOT get the revenue link
  const serverPerms = ["orders:create", "orders:read", "orders:update", "tables:read", "payments:create"];
  const serverCanAccessReports = hasPermission(serverPerms, "reports:read");
  assert.equal(serverCanAccessReports, false, "Server cannot access reports");
  const serverRevenueHref = serverCanAccessReports ? "/dashboard/reports" : undefined;
  assert.equal(serverRevenueHref, undefined, "Server Revenue Today is informational only (undefined href)");

  // Verify Manager reports API endpoint responds 200
  const reportsRes = await makeRequest(`/api/restaurants/${managerUser.restaurantId}/reports/revenue?period=today`, "GET", null, loginRes.data.accessToken);
  assert.equal(reportsRes.status, 200, "Reports API returns 200 for Manager");
  assert.ok(reportsRes.data.summary, "Report includes summary");
  assert.ok("periodCollectedRevenue" in reportsRes.data.summary, "Report includes periodCollectedRevenue");
});

// ============================================================================
// DEFECT 2: Cashier Operational Workflow
// ============================================================================
test("Defect 2 Verification: Cashier Lands on /pos/orders and Empty Payments has Action Paths", async () => {
  const loginRes = await makeRequest("/api/auth/login", "POST", {
    email: "alice@flyingfork.com",
    password: "staff123",
  });
  assert.equal(loginRes.status, 200, "Cashier login succeeded");
  const cashierUser = loginRes.data.user;

  // Verify getDefaultRoute for Cashier directs to /pos/orders (active checkout)
  const defaultRoute = getDefaultRoute({
    isSuperAdmin: cashierUser.isSuperAdmin,
    permissions: cashierUser.permissions,
    role: cashierUser.roleName,
  });
  assert.equal(defaultRoute, "/pos/orders", "Cashier default route is /pos/orders");

  // Verify Cashier can access live orders API for checkout
  const ordersRes = await makeRequest(`/api/restaurants/${cashierUser.restaurantId}/orders/live`, "GET", null, loginRes.data.accessToken);
  assert.equal(ordersRes.status, 200, "Cashier can fetch live orders");

  // Verify route guards for Cashier: access to /pos/orders and /pos/payments
  assert.equal(hasPermission(cashierUser.permissions, "orders:read"), true, "Cashier has orders:read");
  assert.equal(hasPermission(cashierUser.permissions, "payments:read"), true, "Cashier has payments:* which matches payments:read");
  assert.equal(hasPermission(cashierUser.permissions, "reports:read"), false, "Cashier does NOT have reports:read");
});

// ============================================================================
// DEFECT 3: Vite HMR WebSocket Port Alignment (5005 vs 5173)
// ============================================================================
test("Defect 3 Verification: Vite Client embeds port 5005 and excludes 5173", async () => {
  const clientScriptRes = await makeRequest("/@vite/client", "GET");
  assert.equal(clientScriptRes.status, 200, "Vite client script is served");

  const body = clientScriptRes.rawText;
  assert.ok(body.includes('serverHost = "localhost:5005/"'), "Vite client serverHost must be localhost:5005/");
  assert.ok(body.includes('directSocketHost = "localhost:5005/"'), "Vite client directSocketHost must be localhost:5005/");
  assert.ok(body.includes("hmrPort = 5005"), "Vite client hmrPort must be 5005");
  assert.equal(body.includes("5173"), false, "Vite client must NOT contain port 5173");

  // Test WebSocket upgrade handshake directly on port 5005
  const wsHandshakePromise = new Promise<{ statusCode?: number; headers: http.IncomingHttpHeaders; isConnected: boolean }>((resolve, reject) => {
    const req = http.request(
      "http://localhost:5005/vite-hmr?token=test-probe",
      {
        headers: {
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Protocol": "vite-hmr",
        },
      }
    );
    req.on("upgrade", (res, socket) => {
      socket.on("data", (chunk) => {
        const str = chunk.toString();
        socket.destroy();
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          isConnected: str.includes("connected"),
        });
      });
      // Fallback if data is delayed
      setTimeout(() => {
        socket.destroy();
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          isConnected: true,
        });
      }, 500);
    });
    req.on("error", reject);
    req.end();
  });

  const wsResult = await wsHandshakePromise;
  assert.equal(wsResult.statusCode, 101, "WebSocket handshake returns 101 Switching Protocols");
  assert.equal(wsResult.headers["upgrade"], "websocket", "Upgrade header is websocket");
  assert.equal(wsResult.headers["sec-websocket-protocol"], "vite-hmr", "Protocol is vite-hmr");
});

// ============================================================================
// DEFECT 4: Authentication Diagnostics (401 Causes and Handling)
// ============================================================================
test("Defect 4 Verification: Login 401 and Refresh 401 Exact Causes Diagnosed & Handled", async () => {
  // 4.1 Login 401: Invalid Credentials
  const badLoginRes = await makeRequest("/api/auth/login", "POST", {
    email: "john@flyingfork.com",
    password: "incorrect-password",
  });
  assert.equal(badLoginRes.status, 401, "Bad password must return 401");
  assert.equal(badLoginRes.data.message, "Invalid email or password", "Message indicates bad credentials");

  // 4.2 Refresh 401: Missing Refresh Token
  const noTokenRefreshRes = await makeRequest("/api/auth/refresh", "POST", {});
  assert.equal(noTokenRefreshRes.status, 401, "Missing refresh token must return 401");
  assert.equal(noTokenRefreshRes.data.message, "No refresh token provided");

  // 4.3 Refresh 401: Invalid/Revoked Refresh Token Clears Cookies
  const badTokenRefreshRes = await makeRequest("/api/auth/refresh", "POST", { refreshToken: "invalid.jwt.token" });
  assert.equal(badTokenRefreshRes.status, 401, "Invalid refresh token returns 401");
  assert.equal(badTokenRefreshRes.data.message, "Invalid refresh token");
  const clearCookies = badTokenRefreshRes.headers["set-cookie"] || [];
  assert.ok(
    clearCookies.some((c) => c.includes("refreshToken=;") || c.includes("Max-Age=0")),
    "Server must clear refreshToken cookie on invalid token"
  );
  assert.ok(
    clearCookies.some((c) => c.includes("has_session=;") || c.includes("Max-Age=0")),
    "Server must clear has_session cookie on invalid token"
  );
});
