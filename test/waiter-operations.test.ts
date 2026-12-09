import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import {
  canManageTableAssignments,
  emitTenantEvent,
  isValidServiceRequestSource,
  isValidServiceRequestType,
  validateServiceRequestTransition,
} from "../server/waiter-routes";
import { getTenantRoom } from "../server/auth/socket-auth";

test("Waiter Operations - Table assignment permissions enforce manager/admin control", () => {
  assert.equal(canManageTableAssignments(undefined), false);
  assert.equal(
    canManageTableAssignments({
      userId: "u1",
      roleName: "server",
      permissions: ["orders:read", "orders:create", "orders:update", "tables:read", "tables:update"],
    } as any),
    false,
    "Waiter/server role must not control table assignments"
  );
  assert.equal(
    canManageTableAssignments({
      userId: "u2",
      roleName: "kitchen",
      permissions: ["orders:read", "orders:update"],
    } as any),
    false,
    "Kitchen role must not control table assignments"
  );
  assert.equal(
    canManageTableAssignments({
      userId: "u3",
      roleName: "cashier",
      permissions: ["orders:read", "payments:create", "tables:read"],
    } as any),
    false,
    "Cashier role must not control table assignments"
  );

  assert.equal(
    canManageTableAssignments({
      userId: "m1",
      roleName: "manager",
      permissions: ["tables:update", "staff:update"],
    } as any),
    true,
    "Manager role can control table assignments"
  );
  assert.equal(
    canManageTableAssignments({
      userId: "a1",
      roleName: "admin",
      permissions: ["*"],
    } as any),
    true,
    "Admin role can control table assignments"
  );
  assert.equal(
    canManageTableAssignments({
      userId: "sa1",
      isSuperAdmin: true,
      permissions: [],
    } as any),
    true,
    "SuperAdmin can control table assignments"
  );
  assert.equal(
    canManageTableAssignments({
      userId: "lead1",
      roleName: "floor_lead",
      permissions: ["tables:assign"],
    } as any),
    true,
    "Explicit tables:assign permission grants assignment control"
  );
});

test("Waiter Operations - Service request type, source, and status transition validation", () => {
  assert.equal(isValidServiceRequestType("waiter_call"), true);
  assert.equal(isValidServiceRequestType("bill_request"), true);
  assert.equal(isValidServiceRequestType("water_cutlery"), true);
  assert.equal(isValidServiceRequestType("assistance"), true);
  assert.equal(isValidServiceRequestType("invalid_type"), false);

  assert.equal(isValidServiceRequestSource("qr"), true);
  assert.equal(isValidServiceRequestSource("pos"), true);
  assert.equal(isValidServiceRequestSource("kiosk"), false);

  // Valid transitions
  assert.deepEqual(validateServiceRequestTransition("open", "acknowledged"), { valid: true });
  assert.deepEqual(validateServiceRequestTransition("open", "resolved"), { valid: true });
  assert.deepEqual(validateServiceRequestTransition("open", "cancelled"), { valid: true });
  assert.deepEqual(validateServiceRequestTransition("acknowledged", "resolved"), { valid: true });
  assert.deepEqual(validateServiceRequestTransition("acknowledged", "cancelled"), { valid: true });

  // Invalid transitions
  assert.equal(validateServiceRequestTransition("acknowledged", "acknowledged").valid, false);
  assert.equal(validateServiceRequestTransition("resolved", "acknowledged").valid, false);
  assert.equal(validateServiceRequestTransition("resolved", "cancelled").valid, false);
  assert.equal(validateServiceRequestTransition("cancelled", "acknowledged").valid, false);
  assert.equal(validateServiceRequestTransition("cancelled", "resolved").valid, false);
  assert.equal(validateServiceRequestTransition("unknown", "resolved").valid, false);
});

test("Waiter Operations - Socket.IO events are strictly scoped to the target restaurant room", () => {
  const emitted: Array<{ room: string; event: string; payload: unknown }> = [];
  const fakeIo = {
    to(room: string) {
      return {
        emit(event: string, payload: unknown) {
          emitted.push({ room, event, payload });
        },
      };
    },
  };

  const app = express();
  app.set("io", fakeIo);

  emitTenantEvent(app, "rest-alpha", "table:assigned", { tableId: "t1", assignedServerId: "u1" });
  emitTenantEvent(app, "rest-beta", "service-request:created", { id: "sr1" });

  assert.equal(emitted.length, 2);
  assert.equal(emitted[0].room, getTenantRoom("rest-alpha"));
  assert.equal(emitted[0].event, "table:assigned");
  assert.equal(emitted[1].room, getTenantRoom("rest-beta"));
  assert.equal(emitted[1].event, "service-request:created");
  assert.notEqual(emitted[0].room, emitted[1].room);
});

test("Waiter Operations - Route definitions enforce tenant isolation, transaction retry, and cleanup", () => {
  const waiterRoutesSrc = fs.readFileSync(
    path.resolve(process.cwd(), "server/waiter-routes.ts"),
    "utf8"
  );
  const mainRoutesSrc = fs.readFileSync(
    path.resolve(process.cwd(), "server/routes.ts"),
    "utf8"
  );

  // Tenant isolation & permission middleware on all authenticated waiter endpoints
  assert.match(waiterRoutesSrc, /requireRestaurantAccess/);
  assert.match(waiterRoutesSrc, /requireActiveRestaurant/);
  assert.match(waiterRoutesSrc, /requirePermission\(/);
  assert.match(waiterRoutesSrc, /withTransactionRetry\(/);
  assert.match(waiterRoutesSrc, /validateRestaurantStaffMember\(/);

  // Real-time event emissions
  assert.match(waiterRoutesSrc, /emitTenantEvent\(app,\s*restaurantId,\s*"table:assigned"/);
  assert.match(waiterRoutesSrc, /emitTenantEvent\(app,\s*restaurantId,\s*"service-request:created"/);
  assert.match(waiterRoutesSrc, /emitTenantEvent\(app,\s*restaurantId,\s*"service-request:updated"/);

  // Main routes registration and table PATCH assignment protection
  assert.match(mainRoutesSrc, /registerWaiterRoutes\(app\)/);
  assert.match(mainRoutesSrc, /canManageTableAssignments\(req\.user\)/);
});
