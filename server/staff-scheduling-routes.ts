import type { Express } from "express";
import { and, asc, desc, eq, gte, inArray, lte } from "drizzle-orm";
import { z } from "zod";
import {
  adminAuditLogs,
  orders,
  restaurants,
  restaurantUsers,
  staffShifts,
  staffTimeClocks,
  users,
} from "@shared/schema";
import { fromMinorUnits, parseMonetaryInput } from "@shared/math";
import { db } from "./db";
import { getSchemaCapabilities, validateImmutableTransactionCurrency } from "./db-compat";
import {
  authenticate,
  requireActiveRestaurant,
  requirePermission,
  requireRestaurantAccess,
} from "./auth/middleware";
import { buildCsvDocument, formatMarginPercent } from "./reporting-routes";

export const SHIFT_STATUSES = [
  "scheduled",
  "confirmed",
  "completed",
  "cancelled",
  "missed",
] as const;

export function computeWorkedAndLaborCost(params: {
  clockInAt: Date | string;
  clockOutAt: Date | string;
  breakMinutes: number;
  hourlyRate: string | number;
  decimals: number;
}): { workedMinutes: number; laborCostMinor: bigint; laborCost: string } {
  const startMs = new Date(params.clockInAt).getTime();
  const endMs = new Date(params.clockOutAt).getTime();
  const elapsedMinutes =
    Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
      ? Math.floor((endMs - startMs) / 60000)
      : 0;
  const safeBreak = Math.max(0, Math.floor(Number(params.breakMinutes) || 0));
  const workedMinutes = Math.max(0, elapsedMinutes - safeBreak);

  const parsedRate = parseMonetaryInput(String(params.hourlyRate ?? "0.00"), {
    maxDecimals: params.decimals,
    allowNegative: false,
  });
  const hourlyRateMinor =
    parsedRate.valid && parsedRate.minorUnits !== undefined ? parsedRate.minorUnits : BigInt(0);

  // Exact BigInt half-up rounding to minor unit: (hourlyRateMinor * workedMinutes + 30) / 60
  const laborCostMinor =
    workedMinutes > 0
      ? (hourlyRateMinor * BigInt(workedMinutes) + BigInt(30)) / BigInt(60)
      : BigInt(0);

  return {
    workedMinutes,
    laborCostMinor,
    laborCost: fromMinorUnits(laborCostMinor, params.decimals),
  };
}

export function computeLaborCostSummary(params: {
  clocks: Array<{
    workedMinutes: number;
    breakMinutes: number;
    laborCost: string | null;
    status: string;
  }>;
  netSales: string;
  decimals: number;
}) {
  let totalWorkedMinutes = 0;
  let totalBreakMinutes = 0;
  let completedClocksCount = 0;
  let activeClocksCount = 0;
  let totalLaborCostMinor = BigInt(0);

  for (const c of params.clocks) {
    if (c.status === "clocked_out") {
      completedClocksCount += 1;
      totalWorkedMinutes += Math.max(0, c.workedMinutes || 0);
      totalBreakMinutes += Math.max(0, c.breakMinutes || 0);
      const parsed = parseMonetaryInput(c.laborCost || "0.00", {
        maxDecimals: params.decimals,
        allowNegative: false,
      });
      if (parsed.valid && parsed.minorUnits !== undefined) {
        totalLaborCostMinor += parsed.minorUnits;
      }
    } else {
      activeClocksCount += 1;
    }
  }

  const parsedNetSales = parseMonetaryInput(params.netSales || "0.00", {
    maxDecimals: params.decimals,
    allowNegative: false,
  });
  const netSalesMinor =
    parsedNetSales.valid && parsedNetSales.minorUnits !== undefined
      ? parsedNetSales.minorUnits
      : BigInt(0);

  const workedHours = (totalWorkedMinutes / 60).toFixed(2);
  const laborCost = fromMinorUnits(totalLaborCostMinor, params.decimals);
  const laborCostPercent = formatMarginPercent(totalLaborCostMinor, netSalesMinor);

  return {
    completedClocksCount,
    activeClocksCount,
    totalWorkedMinutes,
    workedHours,
    totalBreakMinutes,
    laborCost,
    netSales: fromMinorUnits(netSalesMinor, params.decimals),
    laborCostPercent,
  };
}

export function computeAttendanceOverview(params: {
  clocks: Array<{
    id: string;
    userId: string;
    staffName: string;
    shiftId: string | null;
    clockInAt: Date | string;
    clockOutAt: Date | string | null;
    breakMinutes: number;
    workedMinutes: number;
    status: string;
  }>;
  shifts: Array<{
    id: string;
    endsAt: Date | string;
  }>;
  now?: Date;
  dailyOvertimeThresholdMinutes?: number;
  missedClockOutHours?: number;
}) {
  const nowMs = (params.now ?? new Date()).getTime();
  const dailyThreshold = params.dailyOvertimeThresholdMinutes ?? 480; // 8h
  const missedThresholdMs = (params.missedClockOutHours ?? 12) * 60 * 60 * 1000;
  const shiftMap = new Map(params.shifts.map((s) => [s.id, s]));

  const activeClockIns: typeof params.clocks = [];
  const onBreak: typeof params.clocks = [];
  const missedClockOuts: Array<{
    clockId: string;
    userId: string;
    staffName: string;
    clockInAt: string;
    openHours: number;
  }> = [];
  const overtimeAlerts: Array<{
    clockId: string;
    userId: string;
    staffName: string;
    workedMinutes: number;
    overtimeMinutes: number;
  }> = [];

  for (const c of params.clocks) {
    if (c.status === "clocked_in") activeClockIns.push(c);
    if (c.status === "on_break") onBreak.push(c);

    const clockInMs = new Date(c.clockInAt).getTime();
    if (c.status !== "clocked_out" && Number.isFinite(clockInMs)) {
      const elapsedMs = Math.max(0, nowMs - clockInMs);
      const linkedShift = c.shiftId ? shiftMap.get(c.shiftId) : undefined;
      const pastShiftGrace =
        linkedShift && nowMs > new Date(linkedShift.endsAt).getTime() + 2 * 60 * 60 * 1000;

      if (elapsedMs >= missedThresholdMs || pastShiftGrace) {
        missedClockOuts.push({
          clockId: c.id,
          userId: c.userId,
          staffName: c.staffName,
          clockInAt: new Date(c.clockInAt).toISOString(),
          openHours: Math.round((elapsedMs / 3600000) * 10) / 10,
        });
      }
    }

    const effectiveWorked =
      c.status === "clocked_out"
        ? c.workedMinutes
        : Math.max(0, Math.floor((nowMs - clockInMs) / 60000) - (c.breakMinutes || 0));

    if (effectiveWorked > dailyThreshold) {
      overtimeAlerts.push({
        clockId: c.id,
        userId: c.userId,
        staffName: c.staffName,
        workedMinutes: effectiveWorked,
        overtimeMinutes: effectiveWorked - dailyThreshold,
      });
    }
  }

  return {
    activeCount: activeClockIns.length,
    onBreakCount: onBreak.length,
    missedClockOutCount: missedClockOuts.length,
    overtimeAlertCount: overtimeAlerts.length,
    missedClockOuts,
    overtimeAlerts,
  };
}

function getDateBucketKey(dateInput: Date | string, groupBy: "day" | "week"): string {
  const d = new Date(dateInput);
  if (groupBy === "week") {
    const day = d.getUTCDay();
    const diffToMonday = day === 0 ? -6 : 1 - day;
    const monday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + diffToMonday));
    return monday.toISOString().slice(0, 10);
  }
  return d.toISOString().slice(0, 10);
}

export function computeLaborAnalytics(params: {
  shifts: Array<{
    userId: string;
    staffName: string;
    startsAt: Date | string;
    endsAt: Date | string;
    status: string;
  }>;
  clocks: Array<{
    userId: string;
    staffName: string;
    clockInAt: Date | string;
    workedMinutes: number;
    breakMinutes: number;
    laborCost: string | null;
    status: string;
  }>;
  ordersRows: Array<{
    status: string | null;
    subtotal: string | null;
    taxAmount: string | null;
    tipAmount: string | null;
    discountAmount: string | null;
    createdAt: Date | string;
  }>;
  decimals: number;
  groupBy?: "day" | "week";
  dailyOvertimeThresholdMinutes?: number;
}) {
  const groupBy = params.groupBy === "week" ? "week" : "day";
  const dailyThreshold = params.dailyOvertimeThresholdMinutes ?? 480;

  const staffMap = new Map<
    string,
    {
      userId: string;
      staffName: string;
      scheduledMinutes: number;
      actualWorkedMinutes: number;
      regularMinutes: number;
      overtimeMinutes: number;
      breakMinutes: number;
      laborCostMinor: bigint;
    }
  >();

  const periodMap = new Map<
    string,
    {
      periodKey: string;
      workedMinutes: number;
      overtimeMinutes: number;
      laborCostMinor: bigint;
      netSalesMinor: bigint;
    }
  >();

  let totalScheduledMinutes = 0;
  let totalActualMinutes = 0;
  let totalOvertimeMinutes = 0;
  let totalLaborCostMinor = BigInt(0);
  let totalNetSalesMinor = BigInt(0);

  for (const s of params.shifts) {
    if (s.status === "cancelled") continue;
    const mins = Math.max(
      0,
      Math.floor((new Date(s.endsAt).getTime() - new Date(s.startsAt).getTime()) / 60000)
    );
    totalScheduledMinutes += mins;
    const existing = staffMap.get(s.userId) || {
      userId: s.userId,
      staffName: s.staffName,
      scheduledMinutes: 0,
      actualWorkedMinutes: 0,
      regularMinutes: 0,
      overtimeMinutes: 0,
      breakMinutes: 0,
      laborCostMinor: BigInt(0),
    };
    existing.scheduledMinutes += mins;
    staffMap.set(s.userId, existing);
  }

  for (const c of params.clocks) {
    if (c.status !== "clocked_out") continue;
    const worked = Math.max(0, c.workedMinutes || 0);
    const brk = Math.max(0, c.breakMinutes || 0);
    const ot = Math.max(0, worked - dailyThreshold);
    const reg = worked - ot;
    const costParsed = parseMonetaryInput(c.laborCost || "0.00", {
      maxDecimals: params.decimals,
      allowNegative: false,
    });
    const costMinor =
      costParsed.valid && costParsed.minorUnits !== undefined ? costParsed.minorUnits : BigInt(0);

    totalActualMinutes += worked;
    totalOvertimeMinutes += ot;
    totalLaborCostMinor += costMinor;

    const st = staffMap.get(c.userId) || {
      userId: c.userId,
      staffName: c.staffName,
      scheduledMinutes: 0,
      actualWorkedMinutes: 0,
      regularMinutes: 0,
      overtimeMinutes: 0,
      breakMinutes: 0,
      laborCostMinor: BigInt(0),
    };
    st.actualWorkedMinutes += worked;
    st.regularMinutes += reg;
    st.overtimeMinutes += ot;
    st.breakMinutes += brk;
    st.laborCostMinor += costMinor;
    staffMap.set(c.userId, st);

    const pKey = getDateBucketKey(c.clockInAt, groupBy);
    const p = periodMap.get(pKey) || {
      periodKey: pKey,
      workedMinutes: 0,
      overtimeMinutes: 0,
      laborCostMinor: BigInt(0),
      netSalesMinor: BigInt(0),
    };
    p.workedMinutes += worked;
    p.overtimeMinutes += ot;
    p.laborCostMinor += costMinor;
    periodMap.set(pKey, p);
  }

  for (const o of params.ordersRows) {
    if (o.status === "cancelled") continue;
    const sub = parseMonetaryInput(o.subtotal || "0.00", { maxDecimals: params.decimals, allowNegative: false }).minorUnits ?? BigInt(0);
    const tax = parseMonetaryInput(o.taxAmount || "0.00", { maxDecimals: params.decimals, allowNegative: false }).minorUnits ?? BigInt(0);
    const tip = parseMonetaryInput(o.tipAmount || "0.00", { maxDecimals: params.decimals, allowNegative: false }).minorUnits ?? BigInt(0);
    const disc = parseMonetaryInput(o.discountAmount || "0.00", { maxDecimals: params.decimals, allowNegative: false }).minorUnits ?? BigInt(0);
    const netMinor = sub + tax + tip - disc;
    totalNetSalesMinor += netMinor;

    const pKey = getDateBucketKey(o.createdAt, groupBy);
    const p = periodMap.get(pKey) || {
      periodKey: pKey,
      workedMinutes: 0,
      overtimeMinutes: 0,
      laborCostMinor: BigInt(0),
      netSalesMinor: BigInt(0),
    };
    p.netSalesMinor += netMinor;
    periodMap.set(pKey, p);
  }

  return {
    summary: {
      totalScheduledHours: (totalScheduledMinutes / 60).toFixed(2),
      totalActualHours: (totalActualMinutes / 60).toFixed(2),
      totalOvertimeHours: (totalOvertimeMinutes / 60).toFixed(2),
      totalLaborCost: fromMinorUnits(totalLaborCostMinor, params.decimals),
      totalNetSales: fromMinorUnits(totalNetSalesMinor, params.decimals),
      overallLaborCostPercent: formatMarginPercent(totalLaborCostMinor, totalNetSalesMinor),
    },
    staffBreakdown: Array.from(staffMap.values())
      .map((s) => ({
        userId: s.userId,
        staffName: s.staffName,
        scheduledMinutes: s.scheduledMinutes,
        scheduledHours: (s.scheduledMinutes / 60).toFixed(2),
        actualWorkedMinutes: s.actualWorkedMinutes,
        actualWorkedHours: (s.actualWorkedMinutes / 60).toFixed(2),
        regularHours: (s.regularMinutes / 60).toFixed(2),
        overtimeMinutes: s.overtimeMinutes,
        overtimeHours: (s.overtimeMinutes / 60).toFixed(2),
        breakMinutes: s.breakMinutes,
        varianceMinutes: s.actualWorkedMinutes - s.scheduledMinutes,
        laborCost: fromMinorUnits(s.laborCostMinor, params.decimals),
      }))
      .sort((a, b) => Number(b.laborCost) - Number(a.laborCost)),
    periodBreakdown: Array.from(periodMap.values())
      .map((p) => ({
        periodKey: p.periodKey,
        workedHours: (p.workedMinutes / 60).toFixed(2),
        overtimeHours: (p.overtimeMinutes / 60).toFixed(2),
        laborCost: fromMinorUnits(p.laborCostMinor, params.decimals),
        netSales: fromMinorUnits(p.netSalesMinor, params.decimals),
        laborCostPercent: formatMarginPercent(p.laborCostMinor, p.netSalesMinor),
      }))
      .sort((a, b) => a.periodKey.localeCompare(b.periodKey)),
  };
}

const createShiftSchema = z.object({
  userId: z.string().min(1),
  roleName: z.string().optional(),
  station: z.string().optional(),
  startsAt: z.string().min(1),
  endsAt: z.string().min(1),
  hourlyRate: z.union([z.string(), z.number()]).default("0.00"),
  notes: z.string().optional(),
});

const updateShiftSchema = z.object({
  station: z.string().nullable().optional(),
  startsAt: z.string().optional(),
  endsAt: z.string().optional(),
  hourlyRate: z.union([z.string(), z.number()]).optional(),
  status: z.enum(SHIFT_STATUSES).optional(),
  notes: z.string().nullable().optional(),
});

const pinClockSchema = z.object({
  pin: z.string().trim().min(4).max(6),
  action: z.enum(["clock_in", "break_start", "break_end", "clock_out"]),
  hourlyRate: z.union([z.string(), z.number()]).optional(),
  notes: z.string().optional(),
});

export function registerStaffSchedulingRoutes(app: Express): void {
  // List shifts for restaurant
  app.get(
    "/api/restaurants/:restaurantId/shifts",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("staff:read", "orders:read"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasStaffSchedulingTables) {
          return res.status(409).json({
            error: "Staff scheduling requires migration 0019_staff_scheduling_and_time_clock.sql",
          });
        }

        const { restaurantId } = req.params;
        const conditions = [eq(staffShifts.restaurantId, restaurantId)];
        if (typeof req.query.userId === "string" && req.query.userId.trim()) {
          conditions.push(eq(staffShifts.userId, req.query.userId.trim()));
        }
        if (typeof req.query.startDate === "string" && req.query.startDate.trim()) {
          const sd = new Date(req.query.startDate);
          if (!Number.isNaN(sd.getTime())) conditions.push(gte(staffShifts.startsAt, sd));
        }
        if (typeof req.query.endDate === "string" && req.query.endDate.trim()) {
          const ed = new Date(req.query.endDate);
          if (!Number.isNaN(ed.getTime())) conditions.push(lte(staffShifts.startsAt, ed));
        }

        const rows = await db
          .select({
            id: staffShifts.id,
            restaurantId: staffShifts.restaurantId,
            userId: staffShifts.userId,
            firstName: users.firstName,
            lastName: users.lastName,
            email: users.email,
            roleName: staffShifts.roleName,
            station: staffShifts.station,
            startsAt: staffShifts.startsAt,
            endsAt: staffShifts.endsAt,
            hourlyRate: staffShifts.hourlyRate,
            status: staffShifts.status,
            notes: staffShifts.notes,
          })
          .from(staffShifts)
          .leftJoin(users, eq(staffShifts.userId, users.id))
          .where(and(...conditions))
          .orderBy(asc(staffShifts.startsAt));

        res.json({ shifts: rows });
      } catch (error) {
        console.error("List shifts error:", error);
        res.status(500).json({ error: "Failed to load shifts" });
      }
    }
  );

  // Create shift
  app.post(
    "/api/restaurants/:restaurantId/shifts",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("staff:update", "settings:update"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasStaffSchedulingTables) {
          return res.status(409).json({
            error: "Staff scheduling requires migration 0019_staff_scheduling_and_time_clock.sql",
          });
        }

        const parsed = createShiftSchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            error: "Invalid shift data",
            details: z.flattenError(parsed.error).fieldErrors,
          });
        }

        const { restaurantId } = req.params;
        const data = parsed.data;
        const startsAt = new Date(data.startsAt);
        const endsAt = new Date(data.endsAt);
        if (
          Number.isNaN(startsAt.getTime()) ||
          Number.isNaN(endsAt.getTime()) ||
          endsAt <= startsAt
        ) {
          return res.status(400).json({ error: "Shift endsAt must be after startsAt" });
        }

        const [membership] = await db
          .select({ id: restaurantUsers.id, isActive: restaurantUsers.isActive })
          .from(restaurantUsers)
          .where(
            and(
              eq(restaurantUsers.restaurantId, restaurantId),
              eq(restaurantUsers.userId, data.userId)
            )
          );
        if (!membership || !membership.isActive) {
          return res.status(404).json({ error: "Active staff member not found for this restaurant" });
        }

        const [rest] = await db
          .select({ currency: restaurants.currency })
          .from(restaurants)
          .where(eq(restaurants.id, restaurantId));
        const currCheck = validateImmutableTransactionCurrency(rest?.currency, "restaurant");
        const decimals = currCheck.decimals ?? 2;

        const parsedRate = parseMonetaryInput(String(data.hourlyRate), {
          maxDecimals: decimals,
          allowNegative: false,
        });
        if (!parsedRate.valid || parsedRate.minorUnits === undefined) {
          return res.status(400).json({ error: "Invalid hourlyRate" });
        }

        const [shift] = await db
          .insert(staffShifts)
          .values({
            restaurantId,
            userId: data.userId,
            roleName: data.roleName?.trim() || null,
            station: data.station?.trim() || null,
            startsAt,
            endsAt,
            hourlyRate: fromMinorUnits(parsedRate.minorUnits, decimals),
            status: "scheduled",
            notes: data.notes?.trim() || null,
            createdBy: req.user?.userId || null,
          })
          .returning();

        res.status(201).json({ shift });
      } catch (error) {
        console.error("Create shift error:", error);
        res.status(500).json({ error: "Failed to create shift" });
      }
    }
  );

  // Update shift
  app.patch(
    "/api/restaurants/:restaurantId/shifts/:shiftId",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("staff:update", "settings:update"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasStaffSchedulingTables) {
          return res.status(409).json({
            error: "Staff scheduling requires migration 0019_staff_scheduling_and_time_clock.sql",
          });
        }

        const parsed = updateShiftSchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({ error: "Invalid shift update" });
        }

        const { restaurantId, shiftId } = req.params;
        const [existing] = await db
          .select()
          .from(staffShifts)
          .where(and(eq(staffShifts.id, shiftId), eq(staffShifts.restaurantId, restaurantId)));

        if (!existing) {
          return res.status(404).json({ error: "Shift not found" });
        }

        const startsAt = parsed.data.startsAt ? new Date(parsed.data.startsAt) : existing.startsAt;
        const endsAt = parsed.data.endsAt ? new Date(parsed.data.endsAt) : existing.endsAt;
        if (
          Number.isNaN(startsAt.getTime()) ||
          Number.isNaN(endsAt.getTime()) ||
          endsAt <= startsAt
        ) {
          return res.status(400).json({ error: "Shift endsAt must be after startsAt" });
        }

        const updates: Record<string, any> = {
          startsAt,
          endsAt,
          updatedAt: new Date(),
        };
        if (parsed.data.station !== undefined) updates.station = parsed.data.station;
        if (parsed.data.status !== undefined) updates.status = parsed.data.status;
        if (parsed.data.notes !== undefined) updates.notes = parsed.data.notes;
        if (parsed.data.hourlyRate !== undefined) {
          const [rest] = await db
            .select({ currency: restaurants.currency })
            .from(restaurants)
            .where(eq(restaurants.id, restaurantId));
          const decimals = validateImmutableTransactionCurrency(rest?.currency, "restaurant").decimals ?? 2;
          const parsedRate = parseMonetaryInput(String(parsed.data.hourlyRate), {
            maxDecimals: decimals,
            allowNegative: false,
          });
          if (!parsedRate.valid || parsedRate.minorUnits === undefined) {
            return res.status(400).json({ error: "Invalid hourlyRate" });
          }
          updates.hourlyRate = fromMinorUnits(parsedRate.minorUnits, decimals);
        }

        const [updated] = await db
          .update(staffShifts)
          .set(updates)
          .where(eq(staffShifts.id, shiftId))
          .returning();

        res.json({ shift: updated });
      } catch (error) {
        console.error("Update shift error:", error);
        res.status(500).json({ error: "Failed to update shift" });
      }
    }
  );

  // List time-clock records
  app.get(
    "/api/restaurants/:restaurantId/time-clock",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("staff:read", "orders:read"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasStaffSchedulingTables) {
          return res.status(409).json({
            error: "Time clock requires migration 0019_staff_scheduling_and_time_clock.sql",
          });
        }

        const { restaurantId } = req.params;
        const conditions = [eq(staffTimeClocks.restaurantId, restaurantId)];
        if (typeof req.query.status === "string" && req.query.status.trim()) {
          conditions.push(eq(staffTimeClocks.status, req.query.status.trim()));
        }
        if (typeof req.query.startDate === "string" && req.query.startDate.trim()) {
          const sd = new Date(req.query.startDate);
          if (!Number.isNaN(sd.getTime())) conditions.push(gte(staffTimeClocks.clockInAt, sd));
        }
        if (typeof req.query.endDate === "string" && req.query.endDate.trim()) {
          const ed = new Date(req.query.endDate);
          if (!Number.isNaN(ed.getTime())) conditions.push(lte(staffTimeClocks.clockInAt, ed));
        }

        const rows = await db
          .select({
            id: staffTimeClocks.id,
            userId: staffTimeClocks.userId,
            firstName: users.firstName,
            lastName: users.lastName,
            email: users.email,
            shiftId: staffTimeClocks.shiftId,
            clockInAt: staffTimeClocks.clockInAt,
            breakStartAt: staffTimeClocks.breakStartAt,
            breakMinutes: staffTimeClocks.breakMinutes,
            clockOutAt: staffTimeClocks.clockOutAt,
            hourlyRate: staffTimeClocks.hourlyRate,
            workedMinutes: staffTimeClocks.workedMinutes,
            laborCost: staffTimeClocks.laborCost,
            status: staffTimeClocks.status,
            notes: staffTimeClocks.notes,
          })
          .from(staffTimeClocks)
          .leftJoin(users, eq(staffTimeClocks.userId, users.id))
          .where(and(...conditions))
          .orderBy(desc(staffTimeClocks.clockInAt))
          .limit(100);

        res.json({ timeClocks: rows });
      } catch (error) {
        console.error("List time clock error:", error);
        res.status(500).json({ error: "Failed to load time-clock entries" });
      }
    }
  );

  // PIN-based clock-in / break-start / break-end / clock-out
  app.post(
    "/api/restaurants/:restaurantId/time-clock/pin",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasStaffSchedulingTables) {
          return res.status(409).json({
            error: "Time clock requires migration 0019_staff_scheduling_and_time_clock.sql",
          });
        }

        const parsed = pinClockSchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            error: "Invalid PIN or clock action",
            details: z.flattenError(parsed.error).fieldErrors,
          });
        }

        const { restaurantId } = req.params;
        const { pin, action, hourlyRate: requestedRate, notes } = parsed.data;

        const [rest] = await db
          .select({ currency: restaurants.currency })
          .from(restaurants)
          .where(eq(restaurants.id, restaurantId));
        const decimals =
          validateImmutableTransactionCurrency(rest?.currency, "restaurant").decimals ?? 2;

        const result = await db.transaction(async (tx) => {
          const [staff] = await tx
            .select({
              userId: restaurantUsers.userId,
              isActive: restaurantUsers.isActive,
              firstName: users.firstName,
              lastName: users.lastName,
            })
            .from(restaurantUsers)
            .innerJoin(users, eq(restaurantUsers.userId, users.id))
            .where(
              and(
                eq(restaurantUsers.restaurantId, restaurantId),
                eq(restaurantUsers.pin, pin),
                eq(restaurantUsers.isActive, true)
              )
            );

          if (!staff) {
            return { errorStatus: 401 as const, errorBody: { error: "Invalid staff PIN" } };
          }

          const [activeClock] = await tx
            .select()
            .from(staffTimeClocks)
            .where(
              and(
                eq(staffTimeClocks.restaurantId, restaurantId),
                eq(staffTimeClocks.userId, staff.userId),
                inArray(staffTimeClocks.status, ["clocked_in", "on_break"])
              )
            )
            .for("update");

          const now = new Date();

          if (action === "clock_in") {
            if (activeClock) {
              return {
                errorStatus: 409 as const,
                errorBody: { error: "Staff member is already clocked in" },
              };
            }

            // Link today's scheduled/confirmed shift if present
            const windowStart = new Date(now.getTime() - 4 * 60 * 60 * 1000);
            const windowEnd = new Date(now.getTime() + 4 * 60 * 60 * 1000);
            const [matchingShift] = await tx
              .select()
              .from(staffShifts)
              .where(
                and(
                  eq(staffShifts.restaurantId, restaurantId),
                  eq(staffShifts.userId, staff.userId),
                  inArray(staffShifts.status, ["scheduled", "confirmed"]),
                  gte(staffShifts.startsAt, windowStart),
                  lte(staffShifts.startsAt, windowEnd)
                )
              )
              .orderBy(asc(staffShifts.startsAt))
              .limit(1);

            let effectiveRateStr = matchingShift?.hourlyRate || "0.00";
            if (requestedRate !== undefined) {
              const parsedRate = parseMonetaryInput(String(requestedRate), {
                maxDecimals: decimals,
                allowNegative: false,
              });
              if (!parsedRate.valid || parsedRate.minorUnits === undefined) {
                return { errorStatus: 400 as const, errorBody: { error: "Invalid hourlyRate" } };
              }
              effectiveRateStr = fromMinorUnits(parsedRate.minorUnits, decimals);
            }

            const [created] = await tx
              .insert(staffTimeClocks)
              .values({
                restaurantId,
                userId: staff.userId,
                shiftId: matchingShift?.id ?? null,
                clockInAt: now,
                hourlyRate: effectiveRateStr,
                status: "clocked_in",
                notes: notes?.trim() || null,
              })
              .returning();

            return { clock: created, staffName: `${staff.firstName || ""} ${staff.lastName || ""}`.trim() };
          }

          if (!activeClock) {
            return {
              errorStatus: 404 as const,
              errorBody: { error: "No active clock-in session found for this PIN" },
            };
          }

          if (action === "break_start") {
            if (activeClock.status === "on_break") {
              return { errorStatus: 409 as const, errorBody: { error: "Already on break" } };
            }
            const [updated] = await tx
              .update(staffTimeClocks)
              .set({ status: "on_break", breakStartAt: now, updatedAt: now })
              .where(eq(staffTimeClocks.id, activeClock.id))
              .returning();
            return { clock: updated, staffName: `${staff.firstName || ""} ${staff.lastName || ""}`.trim() };
          }

          if (action === "break_end") {
            if (activeClock.status !== "on_break") {
              return { errorStatus: 400 as const, errorBody: { error: "Not currently on break" } };
            }
            const addedBreak = activeClock.breakStartAt
              ? Math.max(0, Math.floor((now.getTime() - new Date(activeClock.breakStartAt).getTime()) / 60000))
              : 0;
            const [updated] = await tx
              .update(staffTimeClocks)
              .set({
                status: "clocked_in",
                breakStartAt: null,
                breakMinutes: (activeClock.breakMinutes || 0) + addedBreak,
                updatedAt: now,
              })
              .where(eq(staffTimeClocks.id, activeClock.id))
              .returning();
            return { clock: updated, staffName: `${staff.firstName || ""} ${staff.lastName || ""}`.trim() };
          }

          // clock_out
          let totalBreak = activeClock.breakMinutes || 0;
          if (activeClock.status === "on_break" && activeClock.breakStartAt) {
            totalBreak += Math.max(
              0,
              Math.floor((now.getTime() - new Date(activeClock.breakStartAt).getTime()) / 60000)
            );
          }

          const labor = computeWorkedAndLaborCost({
            clockInAt: activeClock.clockInAt,
            clockOutAt: now,
            breakMinutes: totalBreak,
            hourlyRate: activeClock.hourlyRate,
            decimals,
          });

          const [updated] = await tx
            .update(staffTimeClocks)
            .set({
              status: "clocked_out",
              breakStartAt: null,
              breakMinutes: totalBreak,
              clockOutAt: now,
              workedMinutes: labor.workedMinutes,
              laborCost: labor.laborCost,
              updatedAt: now,
            })
            .where(eq(staffTimeClocks.id, activeClock.id))
            .returning();

          if (activeClock.shiftId) {
            await tx
              .update(staffShifts)
              .set({ status: "completed", updatedAt: now })
              .where(eq(staffShifts.id, activeClock.shiftId));
          }

          return { clock: updated, staffName: `${staff.firstName || ""} ${staff.lastName || ""}`.trim() };
        });

        if ("errorStatus" in result && result.errorStatus) {
          return res.status(result.errorStatus).json(result.errorBody);
        }

        res.json({
          message: `${action.replace("_", " ")} recorded`,
          staffName: result.staffName,
          timeClock: result.clock,
        });
      } catch (error) {
        console.error("PIN time clock error:", error);
        res.status(500).json({ error: "Failed to process PIN clock action" });
      }
    }
  );

  // Labor cost & labor-cost % vs net sales report
  app.get(
    "/api/restaurants/:restaurantId/reports/labor",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("reports:read"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasStaffSchedulingTables) {
          return res.status(409).json({
            error: "Labor reporting requires migration 0019_staff_scheduling_and_time_clock.sql",
          });
        }

        const { restaurantId } = req.params;
        const now = new Date();
        const defaultStart = new Date(now);
        defaultStart.setDate(defaultStart.getDate() - 30);
        defaultStart.setHours(0, 0, 0, 0);

        const startDate = req.query.startDate
          ? new Date(String(req.query.startDate))
          : defaultStart;
        const endDate = req.query.endDate ? new Date(String(req.query.endDate)) : now;
        if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
          return res.status(400).json({ error: "Invalid startDate or endDate" });
        }

        const [rest] = await db
          .select({ id: restaurants.id, name: restaurants.name, currency: restaurants.currency })
          .from(restaurants)
          .where(eq(restaurants.id, restaurantId));
        if (!rest) return res.status(404).json({ error: "Restaurant not found" });

        const currCheck = validateImmutableTransactionCurrency(rest.currency, "restaurant");
        const decimals = currCheck.decimals ?? 2;
        const currency = currCheck.currency || rest.currency || "USD";

        const clocks = await db
          .select({
            workedMinutes: staffTimeClocks.workedMinutes,
            breakMinutes: staffTimeClocks.breakMinutes,
            laborCost: staffTimeClocks.laborCost,
            status: staffTimeClocks.status,
          })
          .from(staffTimeClocks)
          .where(
            and(
              eq(staffTimeClocks.restaurantId, restaurantId),
              gte(staffTimeClocks.clockInAt, startDate),
              lte(staffTimeClocks.clockInAt, endDate)
            )
          );

        const periodOrders = await db
          .select({
            status: orders.status,
            subtotal: orders.subtotal,
            taxAmount: orders.taxAmount,
            tipAmount: orders.tipAmount,
            discountAmount: orders.discountAmount,
          })
          .from(orders)
          .where(
            and(
              eq(orders.restaurantId, restaurantId),
              gte(orders.createdAt, startDate),
              lte(orders.createdAt, endDate)
            )
          );

        let netSalesMinor = BigInt(0);
        for (const o of periodOrders) {
          if (o.status === "cancelled") continue;
          const sub = parseMonetaryInput(o.subtotal || "0.00", { maxDecimals: decimals, allowNegative: false }).minorUnits ?? BigInt(0);
          const tax = parseMonetaryInput(o.taxAmount || "0.00", { maxDecimals: decimals, allowNegative: false }).minorUnits ?? BigInt(0);
          const tip = parseMonetaryInput(o.tipAmount || "0.00", { maxDecimals: decimals, allowNegative: false }).minorUnits ?? BigInt(0);
          const disc = parseMonetaryInput(o.discountAmount || "0.00", { maxDecimals: decimals, allowNegative: false }).minorUnits ?? BigInt(0);
          netSalesMinor += sub + tax + tip - disc;
        }

        const summary = computeLaborCostSummary({
          clocks,
          netSales: fromMinorUnits(netSalesMinor, decimals),
          decimals,
        });

        res.json({
          restaurant: { id: rest.id, name: rest.name, currency },
          period: { startDate: startDate.toISOString(), endDate: endDate.toISOString() },
          summary,
        });
      } catch (error) {
        console.error("Labor report error:", error);
        res.status(500).json({ error: "Failed to generate labor report" });
      }
    }
  );

  // Daily attendance overview (active clock-ins, breaks, missed clock-outs, overtime alerts)
  app.get(
    "/api/restaurants/:restaurantId/attendance/overview",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("staff:read", "orders:read"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasStaffSchedulingTables) {
          return res.status(409).json({
            error: "Attendance requires migration 0019_staff_scheduling_and_time_clock.sql",
          });
        }

        const { restaurantId } = req.params;
        const now = new Date();
        const defaultStart = new Date(now);
        defaultStart.setDate(defaultStart.getDate() - 7);
        defaultStart.setHours(0, 0, 0, 0);

        const startDate = req.query.startDate
          ? new Date(String(req.query.startDate))
          : defaultStart;
        const endDate = req.query.endDate ? new Date(String(req.query.endDate)) : now;
        if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
          return res.status(400).json({ error: "Invalid startDate or endDate" });
        }

        const shiftRows = await db
          .select({
            id: staffShifts.id,
            userId: staffShifts.userId,
            firstName: users.firstName,
            lastName: users.lastName,
            email: users.email,
            station: staffShifts.station,
            startsAt: staffShifts.startsAt,
            endsAt: staffShifts.endsAt,
            hourlyRate: staffShifts.hourlyRate,
            status: staffShifts.status,
          })
          .from(staffShifts)
          .leftJoin(users, eq(staffShifts.userId, users.id))
          .where(
            and(
              eq(staffShifts.restaurantId, restaurantId),
              gte(staffShifts.startsAt, startDate),
              lte(staffShifts.startsAt, endDate)
            )
          )
          .orderBy(asc(staffShifts.startsAt));

        const clockRows = await db
          .select({
            id: staffTimeClocks.id,
            userId: staffTimeClocks.userId,
            firstName: users.firstName,
            lastName: users.lastName,
            email: users.email,
            shiftId: staffTimeClocks.shiftId,
            clockInAt: staffTimeClocks.clockInAt,
            clockOutAt: staffTimeClocks.clockOutAt,
            breakMinutes: staffTimeClocks.breakMinutes,
            hourlyRate: staffTimeClocks.hourlyRate,
            workedMinutes: staffTimeClocks.workedMinutes,
            laborCost: staffTimeClocks.laborCost,
            status: staffTimeClocks.status,
          })
          .from(staffTimeClocks)
          .leftJoin(users, eq(staffTimeClocks.userId, users.id))
          .where(
            and(
              eq(staffTimeClocks.restaurantId, restaurantId),
              gte(staffTimeClocks.clockInAt, startDate)
            )
          )
          .orderBy(desc(staffTimeClocks.clockInAt));

        const overview = computeAttendanceOverview({
          clocks: clockRows.map((c) => ({
            ...c,
            staffName:
              [c.firstName, c.lastName].filter(Boolean).join(" ") || c.email || "Staff",
          })),
          shifts: shiftRows,
          now,
        });

        res.json({
          overview,
          shifts: shiftRows,
          timeClocks: clockRows,
        });
      } catch (error) {
        console.error("Attendance overview error:", error);
        res.status(500).json({ error: "Failed to load attendance overview" });
      }
    }
  );

  // Reassign shift to another active staff member / station
  app.post(
    "/api/restaurants/:restaurantId/shifts/:shiftId/assign",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("staff:update", "settings:update"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasStaffSchedulingTables) {
          return res.status(409).json({
            error: "Staff scheduling requires migration 0019_staff_scheduling_and_time_clock.sql",
          });
        }

        const { restaurantId, shiftId } = req.params;
        const userId = typeof req.body?.userId === "string" ? req.body.userId.trim() : "";
        const station = typeof req.body?.station === "string" ? req.body.station.trim() : undefined;
        if (!userId) {
          return res.status(400).json({ error: "userId is required" });
        }

        const [membership] = await db
          .select({ id: restaurantUsers.id, isActive: restaurantUsers.isActive })
          .from(restaurantUsers)
          .where(
            and(
              eq(restaurantUsers.restaurantId, restaurantId),
              eq(restaurantUsers.userId, userId)
            )
          );
        if (!membership || !membership.isActive) {
          return res.status(404).json({ error: "Active staff member not found in restaurant" });
        }

        const [updated] = await db
          .update(staffShifts)
          .set({
            userId,
            ...(station !== undefined ? { station } : {}),
            updatedAt: new Date(),
          })
          .where(and(eq(staffShifts.id, shiftId), eq(staffShifts.restaurantId, restaurantId)))
          .returning();

        if (!updated) {
          return res.status(404).json({ error: "Shift not found" });
        }

        res.json({ message: "Shift reassigned", shift: updated });
      } catch (error) {
        console.error("Assign shift error:", error);
        res.status(500).json({ error: "Failed to reassign shift" });
      }
    }
  );

  // Audited manager correction for a time-clock record
  app.patch(
    "/api/restaurants/:restaurantId/time-clock/:clockId",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("staff:update", "settings:update"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasStaffSchedulingTables) {
          return res.status(409).json({
            error: "Time clock requires migration 0019_staff_scheduling_and_time_clock.sql",
          });
        }

        const schema = z.object({
          clockInAt: z.string().optional(),
          clockOutAt: z.string().nullable().optional(),
          breakMinutes: z.coerce.number().int().min(0).max(600).optional(),
          hourlyRate: z.union([z.string(), z.number()]).optional(),
          notes: z.string().nullable().optional(),
          reason: z.string().trim().min(1, "Correction reason is required for audit trail"),
        });

        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            error: "Invalid time-clock correction",
            details: z.flattenError(parsed.error).fieldErrors,
          });
        }

        const { restaurantId, clockId } = req.params;
        const patch = parsed.data;

        const [rest] = await db
          .select({ currency: restaurants.currency })
          .from(restaurants)
          .where(eq(restaurants.id, restaurantId));
        const decimals =
          validateImmutableTransactionCurrency(rest?.currency, "restaurant").decimals ?? 2;

        const result = await db.transaction(async (tx) => {
          const [existing] = await tx
            .select()
            .from(staffTimeClocks)
            .where(
              and(
                eq(staffTimeClocks.id, clockId),
                eq(staffTimeClocks.restaurantId, restaurantId)
              )
            )
            .for("update");

          if (!existing) {
            return { errorStatus: 404 as const, errorBody: { error: "Time-clock entry not found" } };
          }

          const nextClockIn = patch.clockInAt ? new Date(patch.clockInAt) : existing.clockInAt;
          const nextClockOut =
            patch.clockOutAt === null
              ? null
              : patch.clockOutAt !== undefined
                ? new Date(patch.clockOutAt)
                : existing.clockOutAt;

          if (
            Number.isNaN(nextClockIn.getTime()) ||
            (nextClockOut && Number.isNaN(nextClockOut.getTime()))
          ) {
            return { errorStatus: 400 as const, errorBody: { error: "Invalid clockInAt or clockOutAt" } };
          }
          if (nextClockOut && nextClockOut < nextClockIn) {
            return {
              errorStatus: 400 as const,
              errorBody: { error: "clockOutAt cannot be before clockInAt" },
            };
          }

          const nextBreak = patch.breakMinutes ?? existing.breakMinutes;
          let nextRate = existing.hourlyRate;
          if (patch.hourlyRate !== undefined) {
            const parsedRate = parseMonetaryInput(String(patch.hourlyRate), {
              maxDecimals: decimals,
              allowNegative: false,
            });
            if (!parsedRate.valid || parsedRate.minorUnits === undefined) {
              return { errorStatus: 400 as const, errorBody: { error: "Invalid hourlyRate" } };
            }
            nextRate = fromMinorUnits(parsedRate.minorUnits, decimals);
          }

          const nextStatus = nextClockOut ? "clocked_out" : "clocked_in";
          let workedMinutes = 0;
          let laborCost = "0.00";
          if (nextClockOut) {
            const calc = computeWorkedAndLaborCost({
              clockInAt: nextClockIn,
              clockOutAt: nextClockOut,
              breakMinutes: nextBreak,
              hourlyRate: nextRate,
              decimals,
            });
            workedMinutes = calc.workedMinutes;
            laborCost = calc.laborCost;
          }

          const [updated] = await tx
            .update(staffTimeClocks)
            .set({
              clockInAt: nextClockIn,
              clockOutAt: nextClockOut,
              breakMinutes: nextBreak,
              hourlyRate: nextRate,
              workedMinutes,
              laborCost,
              status: nextStatus,
              ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
              updatedAt: new Date(),
            })
            .where(eq(staffTimeClocks.id, clockId))
            .returning();

          await tx.insert(adminAuditLogs).values({
            adminUserId: req.user!.userId,
            action: "time_clock.corrected",
            targetType: "time_clock",
            targetId: clockId,
            targetName: existing.userId,
            previousValue: existing,
            newValue: updated,
            metadata: {
              restaurantId,
              reason: patch.reason,
            },
          });

          return { updated };
        });

        if ("errorStatus" in result && result.errorStatus) {
          return res.status(result.errorStatus).json(result.errorBody);
        }

        res.json({ message: "Time clock corrected", timeClock: result.updated });
      } catch (error) {
        console.error("Correct time clock error:", error);
        res.status(500).json({ error: "Failed to correct time-clock record" });
      }
    }
  );

  const loadLaborAnalyticsForRestaurant = async (params: {
    restaurantId: string;
    startDate: Date;
    endDate: Date;
    groupBy: "day" | "week";
  }) => {
    const { restaurantId, startDate, endDate, groupBy } = params;
    const [rest] = await db
      .select({ id: restaurants.id, name: restaurants.name, currency: restaurants.currency })
      .from(restaurants)
      .where(eq(restaurants.id, restaurantId));
    if (!rest) return null;

    const currCheck = validateImmutableTransactionCurrency(rest.currency, "restaurant");
    const decimals = currCheck.decimals ?? 2;
    const currency = currCheck.currency || rest.currency || "USD";

    const shiftRows = await db
      .select({
        userId: staffShifts.userId,
        firstName: users.firstName,
        lastName: users.lastName,
        email: users.email,
        startsAt: staffShifts.startsAt,
        endsAt: staffShifts.endsAt,
        status: staffShifts.status,
      })
      .from(staffShifts)
      .leftJoin(users, eq(staffShifts.userId, users.id))
      .where(
        and(
          eq(staffShifts.restaurantId, restaurantId),
          gte(staffShifts.startsAt, startDate),
          lte(staffShifts.startsAt, endDate)
        )
      );

    const clockRows = await db
      .select({
        userId: staffTimeClocks.userId,
        firstName: users.firstName,
        lastName: users.lastName,
        email: users.email,
        clockInAt: staffTimeClocks.clockInAt,
        workedMinutes: staffTimeClocks.workedMinutes,
        breakMinutes: staffTimeClocks.breakMinutes,
        laborCost: staffTimeClocks.laborCost,
        status: staffTimeClocks.status,
      })
      .from(staffTimeClocks)
      .leftJoin(users, eq(staffTimeClocks.userId, users.id))
      .where(
        and(
          eq(staffTimeClocks.restaurantId, restaurantId),
          gte(staffTimeClocks.clockInAt, startDate),
          lte(staffTimeClocks.clockInAt, endDate)
        )
      );

    const orderRows = await db
      .select({
        status: orders.status,
        subtotal: orders.subtotal,
        taxAmount: orders.taxAmount,
        tipAmount: orders.tipAmount,
        discountAmount: orders.discountAmount,
        createdAt: orders.createdAt,
      })
      .from(orders)
      .where(
        and(
          eq(orders.restaurantId, restaurantId),
          gte(orders.createdAt, startDate),
          lte(orders.createdAt, endDate)
        )
      );

    const analytics = computeLaborAnalytics({
      shifts: shiftRows.map((s) => ({
        userId: s.userId,
        staffName: [s.firstName, s.lastName].filter(Boolean).join(" ") || s.email || "Staff",
        startsAt: s.startsAt,
        endsAt: s.endsAt,
        status: s.status,
      })),
      clocks: clockRows.map((c) => ({
        userId: c.userId,
        staffName: [c.firstName, c.lastName].filter(Boolean).join(" ") || c.email || "Staff",
        clockInAt: c.clockInAt,
        workedMinutes: c.workedMinutes,
        breakMinutes: c.breakMinutes,
        laborCost: c.laborCost,
        status: c.status,
      })),
      ordersRows: orderRows,
      decimals,
      groupBy,
    });

    return {
      restaurant: { id: rest.id, name: rest.name, currency },
      period: { startDate: startDate.toISOString(), endDate: endDate.toISOString() },
      groupBy,
      ...analytics,
    };
  };

  // Staff-wise & daily/weekly labor analytics
  app.get(
    "/api/restaurants/:restaurantId/reports/labor-analytics",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("reports:read"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasStaffSchedulingTables) {
          return res.status(409).json({
            error: "Labor analytics requires migration 0019_staff_scheduling_and_time_clock.sql",
          });
        }

        const { restaurantId } = req.params;
        const now = new Date();
        const defaultStart = new Date(now);
        defaultStart.setDate(defaultStart.getDate() - 14);
        defaultStart.setHours(0, 0, 0, 0);

        const startDate = req.query.startDate
          ? new Date(String(req.query.startDate))
          : defaultStart;
        const endDate = req.query.endDate ? new Date(String(req.query.endDate)) : now;
        const groupBy = req.query.groupBy === "week" ? "week" : "day";
        if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
          return res.status(400).json({ error: "Invalid startDate or endDate" });
        }

        const data = await loadLaborAnalyticsForRestaurant({
          restaurantId,
          startDate,
          endDate,
          groupBy,
        });
        if (!data) return res.status(404).json({ error: "Restaurant not found" });
        res.json(data);
      } catch (error) {
        console.error("Labor analytics error:", error);
        res.status(500).json({ error: "Failed to generate labor analytics" });
      }
    }
  );

  // Payroll-ready CSV export
  app.get(
    "/api/restaurants/:restaurantId/reports/payroll.csv",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("reports:read"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasStaffSchedulingTables) {
          return res.status(409).json({
            error: "Payroll export requires migration 0019_staff_scheduling_and_time_clock.sql",
          });
        }

        const { restaurantId } = req.params;
        const now = new Date();
        const defaultStart = new Date(now);
        defaultStart.setDate(defaultStart.getDate() - 14);
        defaultStart.setHours(0, 0, 0, 0);

        const startDate = req.query.startDate
          ? new Date(String(req.query.startDate))
          : defaultStart;
        const endDate = req.query.endDate ? new Date(String(req.query.endDate)) : now;
        if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
          return res.status(400).json({ error: "Invalid startDate or endDate" });
        }

        const data = await loadLaborAnalyticsForRestaurant({
          restaurantId,
          startDate,
          endDate,
          groupBy: "day",
        });
        if (!data) return res.status(404).json({ error: "Restaurant not found" });

        const csv = buildCsvDocument(
          [
            "Staff ID",
            "Staff Name",
            "Scheduled Hours",
            "Actual Hours",
            "Regular Hours",
            "Overtime Hours",
            "Break Minutes",
            "Variance Minutes",
            "Labor Cost",
            "Currency",
          ],
          data.staffBreakdown.map((s) => [
            s.userId,
            s.staffName,
            s.scheduledHours,
            s.actualWorkedHours,
            s.regularHours,
            s.overtimeHours,
            s.breakMinutes,
            s.varianceMinutes,
            s.laborCost,
            data.restaurant.currency,
          ])
        );

        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="payroll-${restaurantId.slice(0, 8)}.csv"`
        );
        res.send(csv);
      } catch (error) {
        console.error("Payroll CSV export error:", error);
        res.status(500).json({ error: "Failed to export payroll CSV" });
      }
    }
  );
}
