import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  computeReservationAnalytics,
  findBestWaitlistMatch,
  hasReservationConflict,
} from "../server/reservation-routes";
import { requirePermission, requireRestaurantAccess } from "../server/auth/middleware";
import { resolveEffectivePermissions } from "../server/auth/roles";

test("Reservation conflict detection catches overlaps and ignores inactive or self-edited slots", () => {
  const existing = [
    {
      id: "res-1",
      tableId: "tbl-1",
      reservedFor: "2026-12-10T19:00:00Z",
      durationMinutes: 90,
      status: "confirmed",
    },
    {
      id: "res-2",
      tableId: "tbl-1",
      reservedFor: "2026-12-10T17:00:00Z",
      durationMinutes: 90,
      status: "cancelled",
    },
  ];

  // 19:30–21:00 overlaps 19:00–20:30 on tbl-1
  const overlap = hasReservationConflict({
    candidateStart: new Date("2026-12-10T19:30:00Z"),
    candidateDurationMinutes: 90,
    existingReservations: existing,
    targetTableId: "tbl-1",
  });
  assert.equal(overlap.conflict, true);
  assert.equal(overlap.conflictingReservationId, "res-1");

  // Editing res-1 itself should exclude res-1
  const selfEdit = hasReservationConflict({
    candidateStart: new Date("2026-12-10T19:30:00Z"),
    candidateDurationMinutes: 90,
    existingReservations: existing,
    targetTableId: "tbl-1",
    excludeReservationId: "res-1",
  });
  assert.equal(selfEdit.conflict, false);

  // 20:30–22:00 starts right when res-1 ends -> no conflict
  const adjacent = hasReservationConflict({
    candidateStart: new Date("2026-12-10T20:30:00Z"),
    candidateDurationMinutes: 90,
    existingReservations: existing,
    targetTableId: "tbl-1",
  });
  assert.equal(adjacent.conflict, false);

  // Cancelled slot at 17:00 does not block 17:15
  const cancelledSlot = hasReservationConflict({
    candidateStart: new Date("2026-12-10T17:15:00Z"),
    candidateDurationMinutes: 60,
    existingReservations: existing,
    targetTableId: "tbl-1",
  });
  assert.equal(cancelledSlot.conflict, false);
});

test("Waitlist promotion picks earliest eligible party within table capacity", () => {
  const entries = [
    { id: "w1", partySize: 6, status: "waiting", createdAt: "2026-12-10T18:00:00Z" },
    { id: "w2", partySize: 4, status: "seated", createdAt: "2026-12-10T18:02:00Z" },
    { id: "w3", partySize: 4, status: "waiting", createdAt: "2026-12-10T18:05:00Z" },
    { id: "w4", partySize: 2, status: "waiting", createdAt: "2026-12-10T18:06:00Z" },
  ];

  // Table for 4 skips party of 6 (w1) and seated party (w2), picks w3
  const match4 = findBestWaitlistMatch(entries, 4);
  assert.equal(match4?.id, "w3");

  // Table for 2 picks w4
  const match2 = findBestWaitlistMatch(entries, 2);
  assert.equal(match2?.id, "w4");

  // Table for 1 finds none
  const match1 = findBestWaitlistMatch(entries, 1);
  assert.equal(match1, null);
});

test("Reservations & waitlist enforce RBAC, tenant isolation, migration 0018, and db-compat", async () => {
  const kitchenPerms = resolveEffectivePermissions("kitchen", []);
  const serverPerms = resolveEffectivePermissions("server", []);

  const runGuard = (
    mw: any,
    perms: string[],
    restaurantIdParam: string
  ): Promise<{ statusCode: number; calledNext: boolean }> =>
    new Promise((resolve) => {
      const req: any = {
        params: { restaurantId: restaurantIdParam },
        user: {
          userId: "u1",
          restaurantId: "rest-a",
          roleId: "r1",
          roleName: "staff",
          permissions: perms,
          isSuperAdmin: false,
        },
      };
      let statusCode = 200;
      const res: any = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json() {
          resolve({ statusCode, calledNext: false });
          return this;
        },
      };
      mw(req, res, () => resolve({ statusCode, calledNext: true }));
    });

  const kitchenCreateDenied = await runGuard(
    requirePermission("tables:update", "orders:create"),
    kitchenPerms,
    "rest-a"
  );
  assert.equal(kitchenCreateDenied.calledNext, false);
  assert.equal(kitchenCreateDenied.statusCode, 403);

  const serverCreateOk = await runGuard(
    requirePermission("tables:update", "orders:create"),
    serverPerms,
    "rest-a"
  );
  assert.equal(serverCreateOk.calledNext, true);

  const crossTenantDenied = await runGuard(
    requireRestaurantAccess,
    serverPerms,
    "rest-b"
  );
  assert.equal(crossTenantDenied.calledNext, false);
  assert.equal(crossTenantDenied.statusCode, 403);

  const migSql = fs.readFileSync(
    path.resolve("migrations/0018_table_reservations_and_waitlist.sql"),
    "utf8"
  );
  assert.match(migSql, /CREATE TABLE IF NOT EXISTS table_reservations/i);
  assert.match(migSql, /CREATE TABLE IF NOT EXISTS waitlist_entries/i);
  assert.match(migSql, /party_size integer NOT NULL CHECK \(party_size > 0\)/i);

  const dbCompatSrc = fs.readFileSync(path.resolve("server/db-compat.ts"), "utf8");
  assert.match(dbCompatSrc, /hasReservationTables/);

  const routesSrc = fs.readFileSync(path.resolve("server/routes.ts"), "utf8");
  assert.match(routesSrc, /registerReservationRoutes\(app/);
});

test("Reservations M2 dry-run reminders, guest endpoints, Socket.IO, and UI routes", () => {
  const resRoutesSrc = fs.readFileSync(
    path.resolve("server/reservation-routes.ts"),
    "utf8"
  );
  assert.match(resRoutesSrc, /\/reservations\/:reservationId\/remind/);
  assert.match(resRoutesSrc, /dryRun:\s*true/);
  assert.match(resRoutesSrc, /\/waitlist\/:entryId\/notify/);
  assert.match(resRoutesSrc, /\/api\/public\/reservations\/:tenantSlug\/book/);
  assert.match(resRoutesSrc, /\/api\/public\/reservations\/:reservationId\/status/);
  assert.match(resRoutesSrc, /\/api\/public\/reservations\/:reservationId\/cancel/);
  assert.match(resRoutesSrc, /\/api\/public\/waitlist\/:entryId\/respond/);

  const socketSrc = fs.readFileSync(path.resolve("client/src/lib/socket.tsx"), "utf8");
  assert.match(socketSrc, /socket\.on\("reservation:updated"/);
  assert.match(socketSrc, /socket\.on\("waitlist:updated"/);

  const appSrc = fs.readFileSync(path.resolve("client/src/App.tsx"), "utf8");
  assert.match(appSrc, /path="\/dashboard\/reservations"/);
  assert.match(appSrc, /path="\/pos\/reservations"/);
  assert.match(appSrc, /path="\/reserve\/:tenantSlug"/);
  assert.match(appSrc, /path="\/reserve\/status\/:reservationId"/);
});

test("Reservations M3 analytics, table utilization, peak hours, waitlist performance, and CSV export", () => {
  const analytics = computeReservationAnalytics({
    reservationsRows: [
      { id: "r1", tableId: "t1", partySize: 4, reservedFor: "2026-12-10T19:00:00Z", status: "seated" },
      { id: "r2", tableId: "t1", partySize: 2, reservedFor: "2026-12-10T19:30:00Z", status: "confirmed" },
      { id: "r3", tableId: "t2", partySize: 2, reservedFor: "2026-12-10T20:00:00Z", status: "cancelled" },
      { id: "r4", tableId: null, partySize: 3, reservedFor: "2026-12-10T20:00:00Z", status: "no_show" },
    ],
    waitlistRows: [
      {
        partySize: 2,
        estimatedWaitMinutes: 15,
        status: "seated",
        notifiedAt: "2026-12-10T18:10:00Z",
        seatedAt: "2026-12-10T18:12:00Z",
        createdAt: "2026-12-10T18:00:00Z",
      },
      {
        partySize: 4,
        estimatedWaitMinutes: 25,
        status: "cancelled",
        notifiedAt: null,
        seatedAt: null,
        createdAt: "2026-12-10T18:30:00Z",
      },
    ],
    tablesRows: [
      { id: "t1", capacity: 4, isActive: true },
      { id: "t2", capacity: 2, isActive: true },
      { id: "t3", capacity: 6, isActive: false },
    ],
  });

  assert.equal(analytics.summary.totalReservations, 4);
  assert.equal(analytics.summary.seatedOrCompletedCount, 1);
  assert.equal(analytics.summary.cancelledCount, 1);
  assert.equal(analytics.summary.noShowCount, 1);
  assert.equal(analytics.summary.totalCovers, 6);
  assert.equal(analytics.summary.seatingConversionRate, "25.00");
  assert.equal(analytics.summary.cancellationRate, "25.00");
  assert.equal(analytics.summary.noShowRate, "25.00");

  assert.equal(analytics.tableUtilization.activeTablesCount, 2);
  assert.equal(analytics.tableUtilization.utilizedTablesCount, 1);
  assert.equal(analytics.tableUtilization.utilizationRate, "50.00");

  assert.equal(analytics.peakHours[0].hour, 19);
  assert.equal(analytics.peakHours[0].reservationsCount, 2);
  assert.equal(analytics.peakHours[0].coversCount, 6);

  assert.equal(analytics.waitlistPerformance.totalWaitlist, 2);
  assert.equal(analytics.waitlistPerformance.waitlistSeatedCount, 1);
  assert.equal(analytics.waitlistPerformance.waitlistConversionRate, "50.00");
  assert.equal(analytics.waitlistPerformance.avgQuotedWaitMinutes, 20);
  assert.equal(analytics.waitlistPerformance.avgActualWaitMinutes, 12);

  const resRoutesSrc = fs.readFileSync(
    path.resolve("server/reservation-routes.ts"),
    "utf8"
  );
  assert.match(resRoutesSrc, /\/reservations\/analytics/);
  assert.match(resRoutesSrc, /\/reservations\/export\.csv/);

  const resUiSrc = fs.readFileSync(
    path.resolve("client/src/pages/dashboard/reservations.tsx"),
    "utf8"
  );
  assert.match(resUiSrc, /card-reservation-analytics/);
  assert.match(resUiSrc, /button-export-reservations-csv/);
});
