import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

function readWorkspaceFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), "utf8");
}

test("Waiter Dashboard UI - integrates /waiter/dashboard, service requests, and Socket.IO", () => {
  const waiterSrc = readWorkspaceFile("client/src/pages/pos/waiter.tsx");

  assert.match(waiterSrc, /\/api\/restaurants\/\$\{restaurantId\}\/waiter\/dashboard/);
  assert.match(waiterSrc, /\/api\/restaurants\/\$\{restaurantId\}\/waiter\/staff/);
  assert.match(waiterSrc, /\/api\/restaurants\/\$\{restaurantId\}\/service-requests\/\$\{requestId\}\/\$\{action\}/);
  assert.match(waiterSrc, /\/api\/restaurants\/\$\{restaurantId\}\/service-requests\/\$\{requestId\}\/assign/);

  // Real-time Socket.IO subscriptions
  assert.match(waiterSrc, /useSocket\(\)/);
  assert.match(waiterSrc, /socket\.on\("service-request:created"/);
  assert.match(waiterSrc, /socket\.on\("service-request:updated"/);
  assert.match(waiterSrc, /socket\.on\("table:assigned"/);
  assert.match(waiterSrc, /socket\.on\("table:updated"/);

  // Preserved POS/order/table release & split-bill workflows
  assert.match(waiterSrc, /\/api\/restaurants\/\$\{restaurantId\}\/orders\/\$\{orderId\}\/status/);
  assert.match(waiterSrc, /\/api\/restaurants\/\$\{restaurantId\}\/tables\/\$\{tableId\}\/release/);
  assert.match(waiterSrc, /SplitBillingDialog/);
});

test("Manager Tables UI - loads /waiter/staff, enforces permissions, and assigns tables", () => {
  const tablesSrc = readWorkspaceFile("client/src/pages/dashboard/tables.tsx");

  assert.match(tablesSrc, /\/api\/restaurants\/\$\{restaurantId\}\/waiter\/staff/);
  assert.match(tablesSrc, /\/api\/restaurants\/\$\{restaurantId\}\/tables\/\$\{tableId\}\/assign/);
  assert.match(tablesSrc, /canManageAssignments/);
  assert.match(tablesSrc, /__unassigned__/);
  assert.match(tablesSrc, /select-table-server-\$\{table\.id\}/);
});

test("QR Guest Ordering & Status - exposes waiter_call, water_cutlery, and bill_request", () => {
  const qrBtnSrc = readWorkspaceFile("client/src/components/qr-service-request-button.tsx");
  const qrPageSrc = readWorkspaceFile("client/src/pages/qr/[token].tsx");
  const qrStatusSrc = readWorkspaceFile("client/src/pages/qr/status/[orderId].tsx");

  assert.match(qrBtnSrc, /\/api\/public\/qr\/\$\{encodeURIComponent\(token\)\}\/service-requests/);
  assert.match(qrBtnSrc, /waiter_call/);
  assert.match(qrBtnSrc, /water_cutlery/);
  assert.match(qrBtnSrc, /bill_request/);
  assert.match(qrBtnSrc, /qr-service-request-success/);
  assert.match(qrBtnSrc, /qr-service-request-error/);

  assert.match(qrPageSrc, /<QrServiceRequestButton/);
  assert.match(qrStatusSrc, /<QrServiceRequestButton/);
});

test("SocketProvider - invalidates waiter and service-request queries on real-time events", () => {
  const socketSrc = readWorkspaceFile("client/src/lib/socket.tsx");

  assert.match(socketSrc, /socket\.on\("table:assigned"/);
  assert.match(socketSrc, /socket\.on\("table:updated"/);
  assert.match(socketSrc, /socket\.on\("service-request:created"/);
  assert.match(socketSrc, /socket\.on\("service-request:updated"/);
  assert.match(socketSrc, /"waiter"/);
  assert.match(socketSrc, /"service-requests"/);
});
