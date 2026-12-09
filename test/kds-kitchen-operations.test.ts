import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import express from "express";

import {
  computeKdsPerformanceMetrics,
  computeTicketPrepMetrics,
  filterKdsTicketsByStation,
  getKitchenStationLabel,
  getNextOrderPriority,
  getStationTicketSummary,
  inferItemCourse,
  normalizeCourse,
  normalizeKitchenStation,
  normalizeOrderPriority,
  sortKdsTickets,
} from "../shared/kds";
import { resolveEffectivePermissions } from "../server/auth/roles";
import { requirePermission, requireRestaurantAccess } from "../server/auth/middleware";
import { canJoinKitchenRoom } from "../server/auth/socket-auth";
import { getOrderColumns, type SchemaCapabilities } from "../server/db-compat";
import { userHasFullOrderUpdatePermission } from "../server/kds-routes";

test("KDS station normalization and filtering", () => {
  assert.equal(normalizeKitchenStation(null), "main");
  assert.equal(normalizeKitchenStation("  Grill "), "grill");
  assert.equal(getKitchenStationLabel("salad"), "Salad & Cold");
  assert.equal(getKitchenStationLabel("wood_oven"), "Wood Oven");

  const orders = [
    { id: "o1", items: [{ kitchenStation: "grill" }, { kitchenStation: "fry" }] },
    { id: "o2", items: [{ kitchenStation: "bar" }] },
    { id: "o3", items: [{ kitchenStation: null }] },
  ];

  assert.equal(filterKdsTicketsByStation(orders, "all").length, 3);
  assert.deepEqual(
    filterKdsTicketsByStation(orders, "grill").map((o) => o.id),
    ["o1"]
  );
  assert.deepEqual(
    filterKdsTicketsByStation(orders, "main").map((o) => o.id),
    ["o3"]
  );
});

test("KDS priority sorting and delayed ticket metrics", () => {
  const now = new Date("2026-12-10T12:00:00Z");

  assert.equal(normalizeOrderPriority("RUSH"), "rush");
  assert.equal(normalizeOrderPriority("invalid"), "normal");

  const sorted = sortKdsTickets([
    { id: "n2", priority: "normal", createdAt: "2026-12-10T11:40:00Z" },
    { id: "r1", priority: "rush", createdAt: "2026-12-10T11:55:00Z" },
    { id: "h1", priority: "high", createdAt: "2026-12-10T11:50:00Z" },
    { id: "n1", priority: "normal", createdAt: "2026-12-10T11:30:00Z" },
  ]);
  assert.deepEqual(
    sorted.map((o) => o.id),
    ["r1", "h1", "n1", "n2"]
  );

  // 25m old active order with default 15m prep -> delayed (threshold max(20, 15) = 20)
  const delayed = computeTicketPrepMetrics(
    {
      createdAt: "2026-12-10T11:35:00Z",
      priority: "rush",
      status: "preparing",
      items: [{ preparationTime: 12 }],
    },
    now
  );
  assert.equal(delayed.ageMinutes, 25);
  assert.equal(delayed.isDelayed, true);
  assert.equal(delayed.isWarning, false);
  assert.equal(delayed.overdueMinutes, 5);

  // Ready order is never flagged delayed
  const readyTicket = computeTicketPrepMetrics(
    {
      createdAt: "2026-12-10T11:00:00Z",
      priority: "normal",
      status: "ready",
      items: [{ preparationTime: 10 }],
    },
    now
  );
  assert.equal(readyTicket.isDelayed, false);
  assert.equal(readyTicket.isWarning, false);
});

test("Kitchen RBAC allows status updates but restricts quantity/notes mutations, and enforces tenant isolation", async () => {
  const kitchenPerms = resolveEffectivePermissions("kitchen", []);
  assert.ok(kitchenPerms.includes("orders:read"));
  assert.ok(kitchenPerms.includes("orders:update:status"));
  assert.equal(kitchenPerms.includes("orders:update"), false);

  assert.equal(
    userHasFullOrderUpdatePermission({
      userId: "u-kitchen",
      restaurantId: "r1",
      roleId: "role-k",
      roleName: "kitchen",
      permissions: kitchenPerms,
      isSuperAdmin: false,
    }),
    false
  );
  assert.equal(
    userHasFullOrderUpdatePermission({
      userId: "u-mgr",
      restaurantId: "r1",
      roleId: "role-m",
      roleName: "manager",
      permissions: ["orders:update"],
      isSuperAdmin: false,
    }),
    true
  );

  const runGuard = (
    middleware: express.RequestHandler,
    restaurantIdParam: string
  ): Promise<{ statusCode: number; body: any; calledNext: boolean }> =>
    new Promise((resolve) => {
      const req: any = {
        params: { restaurantId: restaurantIdParam },
        user: {
          userId: "u-kitchen",
          restaurantId: "rest-a",
          roleId: "role-k",
          roleName: "kitchen",
          permissions: kitchenPerms,
          isSuperAdmin: false,
        },
      };
      let statusCode = 200;
      const res: any = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(payload: any) {
          resolve({ statusCode, body: payload, calledNext: false });
          return this;
        },
      };
      middleware(req, res, () => resolve({ statusCode, body: null, calledNext: true }));
    });

  const tenantOk = await runGuard(requireRestaurantAccess, "rest-a");
  assert.equal(tenantOk.calledNext, true);

  const permOk = await runGuard(
    requirePermission("orders:update", "orders:update:status"),
    "rest-a"
  );
  assert.equal(permOk.calledNext, true);

  const crossTenantRes = await runGuard(requireRestaurantAccess, "rest-b");
  assert.equal(crossTenantRes.calledNext, false);
  assert.equal(crossTenantRes.statusCode, 403);

  assert.equal(
    canJoinKitchenRoom(
      {
        type: "staff",
        userId: "u-kitchen",
        restaurantId: "rest-a",
        roleName: "kitchen",
        permissions: kitchenPerms,
        isSuperAdmin: false,
      },
      "rest-a"
    ),
    true
  );
  assert.equal(
    canJoinKitchenRoom(
      {
        type: "staff",
        userId: "u-kitchen",
        restaurantId: "rest-a",
        roleName: "kitchen",
        permissions: kitchenPerms,
        isSuperAdmin: false,
      },
      "rest-b"
    ),
    false
  );
});

test("db-compat getOrderColumns gates priority before migration 0017 and includes it after", () => {
  const baseCaps: SchemaCapabilities = {
    hasOrderCurrency: true,
    hasPaymentCurrency: true,
    hasTaxRateBasis: true,
    hasOrderRefunds: true,
    hasOrderPriority: false,
  };
  const preCols = getOrderColumns(baseCaps);
  assert.equal("priority" in preCols, false);

  const postCols = getOrderColumns({ ...baseCaps, hasOrderPriority: true });
  assert.equal("priority" in postCols, true);
});

test("Migration 0017 SQL and real-time Socket.IO KDS wiring are present", () => {
  const migrationSql = fs.readFileSync(
    path.resolve("migrations/0017_kds_stations_and_priority.sql"),
    "utf8"
  );
  assert.match(migrationSql, /ALTER TABLE menu_items[\s\S]*kitchen_station/i);
  assert.match(migrationSql, /ALTER TABLE orders[\s\S]*priority/i);
  assert.match(migrationSql, /orders_priority_check/i);

  const socketClient = fs.readFileSync(
    path.resolve("client/src/lib/socket.tsx"),
    "utf8"
  );
  assert.match(socketClient, /socket\.on\("order:new"/);
  assert.match(socketClient, /socket\.on\("order:item-updated"/);
  assert.match(socketClient, /socket\.on\("order:priority-changed"/);
  assert.match(socketClient, /socket\.on\("connect"[\s\S]*invalidateOrderQueries\(\)/);

  const routesCode = fs.readFileSync(path.resolve("server/routes.ts"), "utf8");
  assert.match(routesCode, /emit\("order:item-updated"/);
});

test("KDS M2 priority cycle, visual timer states, station summary, and station bump route", () => {
  assert.equal(getNextOrderPriority("normal"), "high");
  assert.equal(getNextOrderPriority("high"), "rush");
  assert.equal(getNextOrderPriority("rush"), "normal");

  const now = new Date("2026-12-10T12:00:00Z");
  const onTrack = computeTicketPrepMetrics(
    { createdAt: "2026-12-10T11:57:00Z", status: "confirmed", items: [{ preparationTime: 16 }] },
    now
  );
  assert.equal(onTrack.timerState, "on_track");
  assert.equal(onTrack.progressPercent, 15);

  const warning = computeTicketPrepMetrics(
    { createdAt: "2026-12-10T11:48:00Z", status: "preparing", items: [{ preparationTime: 16 }] },
    now
  );
  assert.equal(warning.timerState, "warning");
  assert.equal(warning.progressPercent, 60);

  const delayed = computeTicketPrepMetrics(
    { createdAt: "2026-12-10T11:30:00Z", status: "preparing", items: [{ preparationTime: 16 }] },
    now
  );
  assert.equal(delayed.timerState, "delayed");
  assert.equal(delayed.progressPercent, 100);
  assert.equal(delayed.overdueMinutes, 10);

  const summary = getStationTicketSummary(
    [
      { kitchenStation: "grill", status: "ready" },
      { kitchenStation: "grill", status: "pending" },
      { kitchenStation: "grill", status: "cancelled" },
      { kitchenStation: "fry", status: "pending" },
    ],
    "grill"
  );
  assert.equal(summary.totalStationItems, 2);
  assert.equal(summary.readyStationItems, 1);
  assert.equal(summary.pendingStationItems, 1);
  assert.equal(summary.allStationItemsReady, false);

  const kdsRoutesCode = fs.readFileSync(path.resolve("server/kds-routes.ts"), "utf8");
  assert.match(kdsRoutesCode, /\/orders\/:orderId\/stations\/:station\/ready/);
  assert.match(kdsRoutesCode, /requirePermission\("orders:update", "orders:update:status"\)/);
});

test("KDS M3 course inference, held-item handling, runner handoff, and performance metrics", () => {
  assert.equal(normalizeCourse("appetizers"), "starter");
  assert.equal(normalizeCourse("sweets"), "dessert");
  assert.equal(inferItemCourse({ categoryName: "Appetizers & Soups" }), "starter");
  assert.equal(inferItemCourse({ categoryName: "Steaks", tags: ["dessert"] }), "dessert");
  assert.equal(inferItemCourse({ categoryName: "Grill Mains" }), "main");

  // Held items are excluded from active station ready count until fired
  const heldSummary = getStationTicketSummary(
    [
      { kitchenStation: "grill", status: "ready" },
      { kitchenStation: "grill", status: "held" },
    ],
    "grill"
  );
  assert.equal(heldSummary.totalStationItems, 1);
  assert.equal(heldSummary.allStationItemsReady, true);

  const metrics = computeKdsPerformanceMetrics(
    [
      { status: "served", createdAt: "2026-12-10T10:00:00Z" },
      { status: "preparing", createdAt: "2026-12-10T10:30:00Z" },
    ],
    [
      {
        status: "served",
        quantity: 2,
        kitchenStation: "grill",
        createdAt: "2026-12-10T10:00:00Z",
        sentToKitchenAt: "2026-12-10T10:01:00Z",
        preparedAt: "2026-12-10T10:11:00Z",
        servedAt: "2026-12-10T10:14:00Z",
      },
      {
        status: "ready",
        quantity: 1,
        kitchenStation: "fry",
        createdAt: "2026-12-10T10:30:00Z",
        sentToKitchenAt: "2026-12-10T10:30:00Z",
        preparedAt: "2026-12-10T10:36:00Z",
      },
    ],
    10
  );

  assert.equal(metrics.avgPrepMinutes, 8);
  assert.equal(metrics.avgHandoffMinutes, 3);
  assert.equal(metrics.itemsPreparedCount, 3);
  assert.equal(metrics.itemsServedCount, 2);
  assert.equal(metrics.completedTicketsCount, 1);
  assert.equal(metrics.activeTicketsCount, 1);
  assert.equal(metrics.throughputPerHour, 0.3);
  assert.equal(metrics.stationBreakdown[0].station, "grill");

  const kdsRoutesCode = fs.readFileSync(path.resolve("server/kds-routes.ts"), "utf8");
  assert.match(kdsRoutesCode, /\/orders\/:orderId\/courses\/:course\/hold/);
  assert.match(kdsRoutesCode, /\/orders\/:orderId\/courses\/:course\/fire/);
  assert.match(kdsRoutesCode, /\/orders\/:orderId\/handoff/);
  assert.match(kdsRoutesCode, /\/kds\/metrics/);
});
