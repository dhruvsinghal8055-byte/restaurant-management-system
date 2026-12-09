import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  computeAttendanceOverview,
  computeLaborAnalytics,
  computeLaborCostSummary,
  computeWorkedAndLaborCost,
} from "../server/staff-scheduling-routes";
import { requirePermission, requireRestaurantAccess } from "../server/auth/middleware";
import { resolveEffectivePermissions } from "../server/auth/roles";

test("Staff time-clock computes exact BigInt worked minutes and labor cost after breaks", () => {
  // 2 hours elapsed, 30 min break -> 90 worked mins @ 15.00/hr = 22.50
  const calc1 = computeWorkedAndLaborCost({
    clockInAt: "2026-12-10T09:00:00Z",
    clockOutAt: "2026-12-10T11:00:00Z",
    breakMinutes: 30,
    hourlyRate: "15.00",
    decimals: 2,
  });
  assert.equal(calc1.workedMinutes, 90);
  assert.equal(calc1.laborCost, "22.50");

  // 40 mins @ 10.00/hr = 6.67 (666.66... rounded half-up -> 667 minor units)
  const calc2 = computeWorkedAndLaborCost({
    clockInAt: "2026-12-10T09:00:00Z",
    clockOutAt: "2026-12-10T09:40:00Z",
    breakMinutes: 0,
    hourlyRate: "10.00",
    decimals: 2,
  });
  assert.equal(calc2.workedMinutes, 40);
  assert.equal(calc2.laborCost, "6.67");
});

test("Labor cost summary computes workedHours, laborCost, and laborCostPercent vs net sales", () => {
  const summary = computeLaborCostSummary({
    clocks: [
      { workedMinutes: 90, breakMinutes: 30, laborCost: "22.50", status: "clocked_out" },
      { workedMinutes: 60, breakMinutes: 0, laborCost: "17.50", status: "clocked_out" },
      { workedMinutes: 0, breakMinutes: 0, laborCost: "0.00", status: "clocked_in" },
    ],
    netSales: "200.00",
    decimals: 2,
  });

  assert.equal(summary.completedClocksCount, 2);
  assert.equal(summary.activeClocksCount, 1);
  assert.equal(summary.totalWorkedMinutes, 150);
  assert.equal(summary.workedHours, "2.50");
  assert.equal(summary.totalBreakMinutes, 30);
  assert.equal(summary.laborCost, "40.00");
  assert.equal(summary.laborCostPercent, "20.00");
});

test("Staff scheduling enforces RBAC, tenant isolation, migration 0019, and db-compat", async () => {
  const cashierPerms = resolveEffectivePermissions("cashier", []);
  const managerPerms = resolveEffectivePermissions("manager", []);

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

  const cashierShiftDenied = await runGuard(
    requirePermission("staff:update", "settings:update"),
    cashierPerms,
    "rest-a"
  );
  assert.equal(cashierShiftDenied.calledNext, false);
  assert.equal(cashierShiftDenied.statusCode, 403);

  const managerReadOk = await runGuard(
    requirePermission("staff:read", "orders:read"),
    managerPerms,
    "rest-a"
  );
  assert.equal(managerReadOk.calledNext, true);

  const crossTenantDenied = await runGuard(
    requireRestaurantAccess,
    managerPerms,
    "rest-b"
  );
  assert.equal(crossTenantDenied.calledNext, false);
  assert.equal(crossTenantDenied.statusCode, 403);

  const migSql = fs.readFileSync(
    path.resolve("migrations/0019_staff_scheduling_and_time_clock.sql"),
    "utf8"
  );
  assert.match(migSql, /CREATE TABLE IF NOT EXISTS staff_shifts/i);
  assert.match(migSql, /CREATE TABLE IF NOT EXISTS staff_time_clocks/i);
  assert.match(migSql, /staff_time_clocks_one_active_per_user_idx/i);
  assert.match(migSql, /CHECK \(ends_at > starts_at\)/i);

  const dbCompatSrc = fs.readFileSync(path.resolve("server/db-compat.ts"), "utf8");
  assert.match(dbCompatSrc, /hasStaffSchedulingTables/);

  const routesSrc = fs.readFileSync(path.resolve("server/routes.ts"), "utf8");
  assert.match(routesSrc, /registerStaffSchedulingRoutes\(app\)/);
});

test("Staff Scheduling M2 attendance overview, missed clock-outs, overtime alerts, and audited corrections", () => {
  const now = new Date("2026-12-10T22:00:00Z");
  const overview = computeAttendanceOverview({
    now,
    shifts: [{ id: "sh1", endsAt: "2026-12-10T18:00:00Z" }],
    clocks: [
      {
        id: "c1",
        userId: "u1",
        staffName: "Alice",
        shiftId: "sh1",
        clockInAt: "2026-12-10T09:00:00Z", // 13h open & > 2h past shift end
        clockOutAt: null,
        breakMinutes: 30,
        workedMinutes: 0,
        status: "clocked_in",
      },
      {
        id: "c2",
        userId: "u2",
        staffName: "Bob",
        shiftId: null,
        clockInAt: "2026-12-10T20:00:00Z",
        clockOutAt: null,
        breakMinutes: 0,
        workedMinutes: 0,
        status: "on_break",
      },
      {
        id: "c3",
        userId: "u3",
        staffName: "Charlie",
        shiftId: null,
        clockInAt: "2026-12-10T08:00:00Z",
        clockOutAt: "2026-12-10T17:30:00Z",
        breakMinutes: 30,
        workedMinutes: 540, // 9h -> 60m overtime
        status: "clocked_out",
      },
    ],
  });

  assert.equal(overview.activeCount, 1);
  assert.equal(overview.onBreakCount, 1);
  assert.equal(overview.missedClockOutCount, 1);
  assert.equal(overview.missedClockOuts[0].staffName, "Alice");
  assert.equal(overview.overtimeAlertCount, 2);
  assert.equal(overview.overtimeAlerts[1].overtimeMinutes, 60);

  const schedRoutesSrc = fs.readFileSync(
    path.resolve("server/staff-scheduling-routes.ts"),
    "utf8"
  );
  assert.match(schedRoutesSrc, /\/attendance\/overview/);
  assert.match(schedRoutesSrc, /\/shifts\/:shiftId\/assign/);
  assert.match(schedRoutesSrc, /\/time-clock\/:clockId/);
  assert.match(schedRoutesSrc, /action:\s*"time_clock\.corrected"/);

  const appSrc = fs.readFileSync(path.resolve("client/src/App.tsx"), "utf8");
  assert.match(appSrc, /path="\/dashboard\/scheduling"/);
  assert.match(appSrc, /path="\/pos\/time-clock"/);
});

test("Staff Scheduling M3 labor analytics, scheduled vs actual, overtime, and payroll CSV export", () => {
  const daily = computeLaborAnalytics({
    shifts: [
      {
        userId: "u1",
        staffName: "Alice",
        startsAt: "2026-12-10T09:00:00Z",
        endsAt: "2026-12-10T17:00:00Z", // 8h scheduled
        status: "completed",
      },
    ],
    clocks: [
      {
        userId: "u1",
        staffName: "Alice",
        clockInAt: "2026-12-10T09:00:00Z",
        workedMinutes: 540, // 9h actual -> 8h regular + 1h overtime
        breakMinutes: 30,
        laborCost: "135.00",
        status: "clocked_out",
      },
    ],
    ordersRows: [
      {
        status: "completed",
        subtotal: "500.00",
        taxAmount: "50.00",
        tipAmount: "0.00",
        discountAmount: "10.00", // net 540.00
        createdAt: "2026-12-10T14:00:00Z",
      },
    ],
    decimals: 2,
    groupBy: "day",
  });

  assert.equal(daily.summary.totalScheduledHours, "8.00");
  assert.equal(daily.summary.totalActualHours, "9.00");
  assert.equal(daily.summary.totalOvertimeHours, "1.00");
  assert.equal(daily.summary.totalLaborCost, "135.00");
  assert.equal(daily.summary.totalNetSales, "540.00");
  assert.equal(daily.summary.overallLaborCostPercent, "25.00");

  assert.equal(daily.staffBreakdown.length, 1);
  assert.equal(daily.staffBreakdown[0].regularHours, "8.00");
  assert.equal(daily.staffBreakdown[0].overtimeHours, "1.00");
  assert.equal(daily.staffBreakdown[0].varianceMinutes, 60);
  assert.equal(daily.periodBreakdown[0].periodKey, "2026-12-10");
  assert.equal(daily.periodBreakdown[0].laborCostPercent, "25.00");

  const schedRoutesSrc = fs.readFileSync(
    path.resolve("server/staff-scheduling-routes.ts"),
    "utf8"
  );
  assert.match(schedRoutesSrc, /\/reports\/labor-analytics/);
  assert.match(schedRoutesSrc, /\/reports\/payroll\.csv/);

  const schedUiSrc = fs.readFileSync(
    path.resolve("client/src/pages/dashboard/scheduling.tsx"),
    "utf8"
  );
  assert.match(schedUiSrc, /card-labor-analytics/);
  assert.match(schedUiSrc, /button-export-payroll-csv/);
});
