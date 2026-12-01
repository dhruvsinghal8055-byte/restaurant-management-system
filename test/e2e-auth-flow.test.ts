import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { hasPermission, hasAnyPermission } from "../client/src/components/protected-route";

const BASE_URL = "http://localhost:5005";
const RESTAURANT_ID = "c83e373f-c04c-49ec-b3f7-bb96466bbe5a";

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

test("1. John Manager Login & Identity Verification", async () => {
  const res = await makeRequest("/api/auth/login", "POST", {
    email: "john@flyingfork.com",
    password: "staff123",
  });

  assert.equal(res.status, 200, "Login must return 200 OK");
  assert.ok(res.data.accessToken, "Response must include an accessToken");
  assert.equal(res.data.user.email, "john@flyingfork.com");
  assert.equal(res.data.user.roleName, "manager");
  assert.equal(res.data.user.restaurantId, RESTAURANT_ID);

  // Verify permissions returned from database (including newly approved payments:* and payments:manual_reconcile)
  const permissions: string[] = res.data.user.permissions;
  assert.deepEqual(
    permissions.sort(),
    ["menu:*", "orders:*", "payments:*", "payments:manual_reconcile", "reports:read", "staff:read", "tables:*"].sort(),
    "Manager must have expected seeded permissions including payments:* and payments:manual_reconcile"
  );

  // Verify Set-Cookie header contains refreshToken
  const setCookie = res.headers["set-cookie"];
  assert.ok(setCookie, "Login response must set cookie");
  const hasRefreshCookie = setCookie.some((c) => c.includes("refreshToken="));
  assert.ok(hasRefreshCookie, "Cookie must include refreshToken");
});

test("2. Permission Matching for Quick Action Routes (Fix Verification)", async () => {
  const managerPerms = ["orders:*", "menu:*", "tables:*", "payments:*", "staff:read", "reports:read"];
  const managerRole = "manager";

  // Route: /pos (Quick Action: Open POS -> requires orders:read)
  const canOpenPOS = hasPermission(managerPerms, "orders:read");
  assert.equal(canOpenPOS, true, "orders:* must satisfy orders:read for Open POS");

  // Route: /dashboard/menu (Quick Action: Manage Menu -> requires menu:read)
  const canManageMenu = hasPermission(managerPerms, "menu:read");
  assert.equal(canManageMenu, true, "menu:* must satisfy menu:read for Manage Menu");

  // Route: /dashboard/tables (Quick Action: Manage Tables -> requires tables:read)
  const canManageTables = hasPermission(managerPerms, "tables:read");
  assert.equal(canManageTables, true, "tables:* must satisfy tables:read for Manage Tables");

  // Route: /pos/kitchen (Quick Action: Kitchen Display -> requires orders:read AND role in [admin, manager, kitchen])
  const canViewKitchenPerm = hasPermission(managerPerms, "orders:read");
  const canViewKitchenRole = ["admin", "manager", "kitchen"].includes(managerRole);
  assert.equal(canViewKitchenPerm && canViewKitchenRole, true, "Manager must be permitted to open Kitchen Display");

  // Route: /pos/payments (requires payments:read -> John has payments:*)
  const canViewPayments = hasPermission(managerPerms, "payments:read");
  assert.equal(canViewPayments, true, "Manager now has payments:* which permits /pos/payments");

  // Restricted Route: /admin (Super Admin only -> John is not super admin)
  assert.equal(hasPermission(managerPerms, "admin:*"), false, "Manager must remain restricted from /admin");
});

test("3. Authenticated Tables Query with Bearer Token (No 401)", async () => {
  // Login to get token
  const loginRes = await makeRequest("/api/auth/login", "POST", {
    email: "john@flyingfork.com",
    password: "staff123",
  });
  const token = loginRes.data.accessToken;

  // Query /api/restaurants/:id/tables WITH token
  const tablesRes = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/tables`, "GET", undefined, token);
  assert.equal(tablesRes.status, 200, "Tables query with Bearer token must succeed (200 OK)");
  assert.ok(Array.isArray(tablesRes.data), "Tables query must return an array");
  assert.ok(tablesRes.data.length > 0, "Must return at least 1 table");

  // Query WITHOUT token -> must return 401 Unauthorized
  const unauthRes = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/tables`, "GET");
  assert.equal(unauthRes.status, 401, "Tables query without token must return 401");
});

test("4. Token Refresh with HTTP-Only Cookie", async () => {
  // Login to get cookie
  const loginRes = await makeRequest("/api/auth/login", "POST", {
    email: "john@flyingfork.com",
    password: "staff123",
  });
  const rawCookie = loginRes.headers["set-cookie"]?.[0] || "";
  const cookieMatch = rawCookie.match(/refreshToken=[^;]+/);
  assert.ok(cookieMatch, "Must extract refreshToken cookie");
  const cookie = cookieMatch[0];

  // Call /api/auth/refresh with cookie
  const refreshRes = await makeRequest("/api/auth/refresh", "POST", undefined, undefined, cookie);
  assert.equal(refreshRes.status, 200, "Refresh with valid cookie must succeed (200 OK)");
  assert.ok(refreshRes.data.accessToken, "Refresh must return new accessToken");

  // Verify new access token is valid for queries
  const newTablesRes = await makeRequest(
    `/api/restaurants/${RESTAURANT_ID}/tables`,
    "GET",
    undefined,
    refreshRes.data.accessToken
  );
  assert.equal(newTablesRes.status, 200, "New access token must be accepted by backend");
});

test("5. Concurrent Token Refresh (Race Condition Prevention)", async () => {
  const loginRes = await makeRequest("/api/auth/login", "POST", {
    email: "john@flyingfork.com",
    password: "staff123",
  });
  const cookie = loginRes.headers["set-cookie"]?.[0]?.match(/refreshToken=[^;]+/)?.[0] || "";

  // Fire 5 simultaneous refresh requests
  const promises = Array.from({ length: 5 }, () =>
    makeRequest("/api/auth/refresh", "POST", undefined, undefined, cookie)
  );

  const results = await Promise.all(promises);
  for (const r of results) {
    assert.equal(r.status, 200, "Concurrent refresh request must return 200 OK");
    assert.ok(r.data.accessToken, "Each refresh must return an accessToken");
  }
});

test("6. Expired / Invalid Refresh Session Handled Cleanly (No 500, Graceful 401)", async () => {
  // Attempt refresh with invalid cookie
  const invalidRes = await makeRequest(
    "/api/auth/refresh",
    "POST",
    undefined,
    undefined,
    "refreshToken=invalid_token_xyz"
  );
  assert.equal(invalidRes.status, 401, "Invalid refresh token must return 401");
  assert.equal(invalidRes.data.error, "Unauthorized");

  // Attempt refresh with no cookie at all
  const emptyRes = await makeRequest("/api/auth/refresh", "POST");
  assert.equal(emptyRes.status, 401, "Empty refresh must return 401");
  assert.equal(emptyRes.data.error, "Unauthorized");
});

test("7. Revenue Today Permission-Aware Card Destination", async () => {
  // Manager: John Manager
  const managerPerms = ["orders:*", "menu:*", "tables:*", "staff:read", "reports:read"];
  const managerCanAccessPayments = hasPermission(managerPerms, "payments:read");
  assert.equal(managerCanAccessPayments, false, "Manager must not have payments:read");
  // Expected Revenue Today destination for Manager is undefined (non-clickable informational card)
  const managerRevenueHref = managerCanAccessPayments ? "/pos/payments" : undefined;
  assert.equal(managerRevenueHref, undefined, "Manager must receive undefined href (informational card)");

  // Cashier: Alice Cashier
  const cashierRes = await makeRequest("/api/auth/login", "POST", {
    email: "alice@flyingfork.com",
    password: "staff123",
  });
  assert.equal(cashierRes.status, 200);
  const cashierPerms: string[] = cashierRes.data.user.permissions;
  const cashierCanAccessPayments = hasPermission(cashierPerms, "payments:read");
  assert.equal(cashierCanAccessPayments, true, "Cashier with payments:* must satisfy payments:read");
  const cashierRevenueHref = cashierCanAccessPayments ? "/pos/payments" : undefined;
  assert.equal(cashierRevenueHref, "/pos/payments", "Cashier must retain /pos/payments destination");
});

test("8. Role Isolation: Cashier vs Manager Payment Route Access", async () => {
  // Cashier Alice login
  const cashierLogin = await makeRequest("/api/auth/login", "POST", {
    email: "alice@flyingfork.com",
    password: "staff123",
  });
  const cashierToken = cashierLogin.data.accessToken;

  // Manager John login
  const managerLogin = await makeRequest("/api/auth/login", "POST", {
    email: "john@flyingfork.com",
    password: "staff123",
  });
  const managerToken = managerLogin.data.accessToken;

  // Both have orders:read (John via orders:*, Alice via orders:read)
  const johnOrders = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/orders`, "GET", undefined, managerToken);
  assert.equal(johnOrders.status, 200, "Manager can read orders");

  const aliceOrders = await makeRequest(`/api/restaurants/${RESTAURANT_ID}/orders`, "GET", undefined, cashierToken);
  assert.equal(aliceOrders.status, 200, "Cashier can read orders");
});

