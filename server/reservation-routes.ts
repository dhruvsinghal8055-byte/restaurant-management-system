import type { Express, RequestHandler } from "express";
import { and, asc, eq, gte, lte } from "drizzle-orm";
import { Server as SocketIOServer } from "socket.io";
import { z } from "zod";
import {
  adminAuditLogs,
  diningTables,
  restaurants,
  tableReservations,
  waitlistEntries,
} from "@shared/schema";
import { db } from "./db";
import { getSchemaCapabilities } from "./db-compat";
import {
  authenticate,
  requireActiveRestaurant,
  requirePermission,
  requireRestaurantAccess,
  resolveTenantBySlug,
} from "./auth/middleware";
import { getTenantRoom } from "./auth/socket-auth";
import { resolveOrderCustomerLink } from "./crm-routes";
import { buildCsvDocument } from "./reporting-routes";

export const RESERVATION_STATUSES = [
  "pending",
  "confirmed",
  "seated",
  "completed",
  "cancelled",
  "no_show",
] as const;

export const WAITLIST_STATUSES = [
  "waiting",
  "notified",
  "seated",
  "cancelled",
  "expired",
] as const;

const INACTIVE_RESERVATION_STATUSES = new Set(["cancelled", "no_show", "completed"]);

export function hasReservationConflict(params: {
  candidateStart: Date;
  candidateDurationMinutes: number;
  existingReservations: Array<{
    id: string;
    tableId: string | null;
    reservedFor: Date | string;
    durationMinutes: number;
    status: string;
  }>;
  targetTableId: string;
  excludeReservationId?: string;
}): { conflict: boolean; conflictingReservationId?: string } {
  const startA = params.candidateStart.getTime();
  const endA = startA + Math.max(15, params.candidateDurationMinutes) * 60 * 1000;

  for (const existing of params.existingReservations) {
    if (params.excludeReservationId && existing.id === params.excludeReservationId) continue;
    if (existing.tableId !== params.targetTableId) continue;
    if (INACTIVE_RESERVATION_STATUSES.has(existing.status)) continue;

    const startB = new Date(existing.reservedFor).getTime();
    const endB = startB + Math.max(15, existing.durationMinutes || 90) * 60 * 1000;
    if (startA < endB && startB < endA) {
      return { conflict: true, conflictingReservationId: existing.id };
    }
  }
  return { conflict: false };
}

export function findBestWaitlistMatch<
  T extends { id: string; partySize: number; status: string; createdAt: Date | string }
>(entries: T[], tableCapacity: number): T | null {
  const eligible = entries
    .filter((e) => e.status === "waiting" && e.partySize <= tableCapacity)
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  return eligible[0] ?? null;
}

function toPercentString(numerator: number, denominator: number): string {
  if (denominator <= 0) return "0.00";
  return ((numerator / denominator) * 100).toFixed(2);
}

export function computeReservationAnalytics(params: {
  reservationsRows: Array<{
    id: string;
    tableId: string | null;
    partySize: number;
    reservedFor: Date | string;
    status: string;
  }>;
  waitlistRows: Array<{
    partySize: number;
    estimatedWaitMinutes: number;
    status: string;
    notifiedAt: Date | string | null;
    seatedAt: Date | string | null;
    createdAt: Date | string;
  }>;
  tablesRows: Array<{
    id: string;
    capacity: number | null;
    isActive: boolean | null;
  }>;
}) {
  const { reservationsRows, waitlistRows, tablesRows } = params;

  let confirmedCount = 0;
  let seatedOrCompletedCount = 0;
  let cancelledCount = 0;
  let noShowCount = 0;
  let totalCovers = 0;

  const utilizedTableIds = new Set<string>();
  const hourMap = new Map<number, { reservationsCount: number; coversCount: number }>();

  for (const r of reservationsRows) {
    if (r.status === "confirmed" || r.status === "pending") confirmedCount += 1;
    if (r.status === "seated" || r.status === "completed") seatedOrCompletedCount += 1;
    if (r.status === "cancelled") cancelledCount += 1;
    if (r.status === "no_show") noShowCount += 1;

    if (r.status !== "cancelled" && r.status !== "no_show") {
      totalCovers += r.partySize || 0;
      if (r.tableId) utilizedTableIds.add(r.tableId);
      const hour = new Date(r.reservedFor).getUTCHours();
      const entry = hourMap.get(hour) || { reservationsCount: 0, coversCount: 0 };
      entry.reservationsCount += 1;
      entry.coversCount += r.partySize || 0;
      hourMap.set(hour, entry);
    }
  }

  const totalReservations = reservationsRows.length;
  const activeTables = tablesRows.filter((t) => t.isActive !== false);
  const totalSeatCapacity = activeTables.reduce((sum, t) => sum + (t.capacity || 0), 0);

  let waitlistSeatedCount = 0;
  let waitlistDroppedCount = 0;
  let quotedWaitSum = 0;
  let actualWaitSum = 0;
  let actualWaitCount = 0;

  for (const w of waitlistRows) {
    quotedWaitSum += w.estimatedWaitMinutes || 0;
    if (w.status === "seated") {
      waitlistSeatedCount += 1;
      const endTs = w.seatedAt || w.notifiedAt;
      if (endTs) {
        const mins = Math.max(
          0,
          (new Date(endTs).getTime() - new Date(w.createdAt).getTime()) / 60000
        );
        actualWaitSum += mins;
        actualWaitCount += 1;
      }
    } else if (w.status === "cancelled" || w.status === "expired") {
      waitlistDroppedCount += 1;
    }
  }

  const totalWaitlist = waitlistRows.length;

  return {
    summary: {
      totalReservations,
      confirmedCount,
      seatedOrCompletedCount,
      cancelledCount,
      noShowCount,
      totalCovers,
      seatingConversionRate: toPercentString(seatedOrCompletedCount, totalReservations),
      cancellationRate: toPercentString(cancelledCount, totalReservations),
      noShowRate: toPercentString(noShowCount, totalReservations),
    },
    tableUtilization: {
      activeTablesCount: activeTables.length,
      utilizedTablesCount: utilizedTableIds.size,
      totalSeatCapacity,
      utilizationRate: toPercentString(utilizedTableIds.size, activeTables.length),
    },
    peakHours: Array.from(hourMap.entries())
      .map(([hour, stats]) => ({
        hour,
        label: `${String(hour).padStart(2, "0")}:00`,
        reservationsCount: stats.reservationsCount,
        coversCount: stats.coversCount,
      }))
      .sort((a, b) => b.reservationsCount - a.reservationsCount || a.hour - b.hour),
    waitlistPerformance: {
      totalWaitlist,
      waitlistSeatedCount,
      waitlistDroppedCount,
      waitlistConversionRate: toPercentString(waitlistSeatedCount, totalWaitlist),
      avgQuotedWaitMinutes:
        totalWaitlist > 0 ? Math.round((quotedWaitSum / totalWaitlist) * 10) / 10 : 0,
      avgActualWaitMinutes:
        actualWaitCount > 0 ? Math.round((actualWaitSum / actualWaitCount) * 10) / 10 : 0,
    },
  };
}

const createReservationSchema = z.object({
  tableId: z.string().nullable().optional(),
  customerId: z.string().nullable().optional(),
  customerName: z.string().trim().min(1, "Customer name is required"),
  customerPhone: z.string().trim().optional(),
  customerEmail: z.string().trim().email().optional().or(z.literal("")),
  partySize: z.coerce.number().int().min(1).max(50),
  reservedFor: z.string().min(1, "Reservation time is required"),
  durationMinutes: z.coerce.number().int().min(15).max(480).default(90),
  notes: z.string().optional(),
});

const updateReservationSchema = z.object({
  tableId: z.string().nullable().optional(),
  partySize: z.coerce.number().int().min(1).max(50).optional(),
  reservedFor: z.string().optional(),
  durationMinutes: z.coerce.number().int().min(15).max(480).optional(),
  status: z.enum(RESERVATION_STATUSES).optional(),
  notes: z.string().nullable().optional(),
  cancelReason: z.string().optional(),
});

const createWaitlistSchema = z.object({
  customerId: z.string().nullable().optional(),
  customerName: z.string().trim().min(1, "Customer name is required"),
  customerPhone: z.string().trim().optional(),
  customerEmail: z.string().trim().email().optional().or(z.literal("")),
  partySize: z.coerce.number().int().min(1).max(50),
  estimatedWaitMinutes: z.coerce.number().int().min(0).max(300).default(15),
  notes: z.string().optional(),
});

export function registerReservationRoutes(
  app: Express,
  deps?: { publicRateLimiter?: RequestHandler }
): void {
  const rateLimitMw: RequestHandler = deps?.publicRateLimiter || ((_req, _res, next) => next());
  const emitTenantUpdate = (restaurantId: string, event: string, payload: Record<string, any>) => {
    const io = app.get("io") as SocketIOServer | undefined;
    if (io) {
      io.to(getTenantRoom(restaurantId)).emit(event, payload);
    }
  };

  // List reservations for restaurant
  app.get(
    "/api/restaurants/:restaurantId/reservations",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("tables:read", "orders:read"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasReservationTables) {
          return res.status(409).json({
            error: "Reservations require migration 0018_table_reservations_and_waitlist.sql",
          });
        }

        const { restaurantId } = req.params;
        const conditions = [eq(tableReservations.restaurantId, restaurantId)];
        if (typeof req.query.status === "string" && req.query.status.trim()) {
          conditions.push(eq(tableReservations.status, req.query.status.trim()));
        }
        if (typeof req.query.tableId === "string" && req.query.tableId.trim()) {
          conditions.push(eq(tableReservations.tableId, req.query.tableId.trim()));
        }
        if (typeof req.query.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)) {
          const dayStart = new Date(`${req.query.date}T00:00:00.000Z`);
          const dayEnd = new Date(`${req.query.date}T23:59:59.999Z`);
          conditions.push(gte(tableReservations.reservedFor, dayStart));
          conditions.push(lte(tableReservations.reservedFor, dayEnd));
        }

        const rows = await db
          .select({
            id: tableReservations.id,
            restaurantId: tableReservations.restaurantId,
            tableId: tableReservations.tableId,
            tableNumber: diningTables.number,
            tableName: diningTables.name,
            customerId: tableReservations.customerId,
            customerName: tableReservations.customerName,
            customerPhone: tableReservations.customerPhone,
            customerEmail: tableReservations.customerEmail,
            partySize: tableReservations.partySize,
            reservedFor: tableReservations.reservedFor,
            durationMinutes: tableReservations.durationMinutes,
            status: tableReservations.status,
            notes: tableReservations.notes,
            seatedAt: tableReservations.seatedAt,
            cancelledAt: tableReservations.cancelledAt,
            cancelReason: tableReservations.cancelReason,
            createdAt: tableReservations.createdAt,
          })
          .from(tableReservations)
          .leftJoin(diningTables, eq(tableReservations.tableId, diningTables.id))
          .where(and(...conditions))
          .orderBy(asc(tableReservations.reservedFor));

        res.json({ reservations: rows });
      } catch (error) {
        console.error("List reservations error:", error);
        res.status(500).json({ error: "Failed to load reservations" });
      }
    }
  );

  // Create reservation with table capacity, availability & conflict validation + CRM linking
  app.post(
    "/api/restaurants/:restaurantId/reservations",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("tables:update", "orders:create"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasReservationTables) {
          return res.status(409).json({
            error: "Reservations require migration 0018_table_reservations_and_waitlist.sql",
          });
        }

        const parsed = createReservationSchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            error: "Invalid reservation data",
            details: z.flattenError(parsed.error).fieldErrors,
          });
        }

        const data = parsed.data;
        const reservedForDate = new Date(data.reservedFor);
        if (Number.isNaN(reservedForDate.getTime())) {
          return res.status(400).json({ error: "Invalid reservation date/time" });
        }

        const { restaurantId } = req.params;
        const result = await db.transaction(async (tx) => {
          if (data.tableId) {
            const [table] = await tx
              .select()
              .from(diningTables)
              .where(
                and(
                  eq(diningTables.id, data.tableId),
                  eq(diningTables.restaurantId, restaurantId)
                )
              )
              .for("update");

            if (!table) {
              return { errorStatus: 404 as const, errorBody: { error: "Table not found" } };
            }
            if (!table.isActive) {
              return { errorStatus: 400 as const, errorBody: { error: "Table is inactive" } };
            }
            if ((table.capacity || 0) < data.partySize) {
              return {
                errorStatus: 400 as const,
                errorBody: {
                  error: `Table ${table.number} capacity (${table.capacity}) is smaller than party size (${data.partySize})`,
                },
              };
            }

            const existingForTable = await tx
              .select({
                id: tableReservations.id,
                tableId: tableReservations.tableId,
                reservedFor: tableReservations.reservedFor,
                durationMinutes: tableReservations.durationMinutes,
                status: tableReservations.status,
              })
              .from(tableReservations)
              .where(
                and(
                  eq(tableReservations.restaurantId, restaurantId),
                  eq(tableReservations.tableId, data.tableId)
                )
              );

            const conflictCheck = hasReservationConflict({
              candidateStart: reservedForDate,
              candidateDurationMinutes: data.durationMinutes,
              existingReservations: existingForTable,
              targetTableId: data.tableId,
            });
            if (conflictCheck.conflict) {
              return {
                errorStatus: 409 as const,
                errorBody: {
                  error: "Selected table is already reserved during this time slot",
                  conflictingReservationId: conflictCheck.conflictingReservationId,
                },
              };
            }
          }

          let linkedCustomerId: string | null = data.customerId ?? null;
          let linkedName = data.customerName;
          let linkedPhone: string | null = data.customerPhone || null;
          let linkedEmail: string | null = data.customerEmail || null;

          if (caps.hasCustomersTable) {
            const link = await resolveOrderCustomerLink(tx, restaurantId, {
              customerId: data.customerId ?? null,
              customerName: data.customerName,
              customerPhone: data.customerPhone,
              customerEmail: data.customerEmail || null,
            });
            if (!link.ok) {
              return { errorStatus: link.status as 400, errorBody: { error: link.error } };
            }
            linkedCustomerId = link.customerId;
            linkedName = link.customerName || data.customerName;
            linkedPhone = link.customerPhone;
            linkedEmail = link.customerEmail;
          }

          const [created] = await tx
            .insert(tableReservations)
            .values({
              restaurantId,
              tableId: data.tableId ?? null,
              customerId: linkedCustomerId,
              customerName: linkedName,
              customerPhone: linkedPhone,
              customerEmail: linkedEmail,
              partySize: data.partySize,
              reservedFor: reservedForDate,
              durationMinutes: data.durationMinutes,
              status: "confirmed",
              notes: data.notes?.trim() || null,
              createdBy: req.user?.userId || null,
            })
            .returning();

          return { reservation: created };
        });

        if ("errorStatus" in result && result.errorStatus) {
          return res.status(result.errorStatus).json(result.errorBody);
        }

        emitTenantUpdate(restaurantId, "reservation:updated", {
          reservationId: result.reservation.id,
          status: result.reservation.status,
        });
        res.status(201).json({ reservation: result.reservation });
      } catch (error) {
        console.error("Create reservation error:", error);
        res.status(500).json({ error: "Failed to create reservation" });
      }
    }
  );

  // Edit / update reservation with conflict re-check
  app.patch(
    "/api/restaurants/:restaurantId/reservations/:reservationId",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("tables:update", "orders:update"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasReservationTables) {
          return res.status(409).json({
            error: "Reservations require migration 0018_table_reservations_and_waitlist.sql",
          });
        }

        const parsed = updateReservationSchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            error: "Invalid reservation update",
            details: z.flattenError(parsed.error).fieldErrors,
          });
        }

        const { restaurantId, reservationId } = req.params;
        const patch = parsed.data;

        const result = await db.transaction(async (tx) => {
          const [existing] = await tx
            .select()
            .from(tableReservations)
            .where(
              and(
                eq(tableReservations.id, reservationId),
                eq(tableReservations.restaurantId, restaurantId)
              )
            )
            .for("update");

          if (!existing) {
            return { errorStatus: 404 as const, errorBody: { error: "Reservation not found" } };
          }

          const targetTableId =
            patch.tableId !== undefined ? patch.tableId : existing.tableId;
          const targetPartySize = patch.partySize ?? existing.partySize;
          const targetDuration = patch.durationMinutes ?? existing.durationMinutes;
          const targetReservedFor = patch.reservedFor
            ? new Date(patch.reservedFor)
            : existing.reservedFor;

          if (Number.isNaN(targetReservedFor.getTime())) {
            return { errorStatus: 400 as const, errorBody: { error: "Invalid reservation time" } };
          }

          if (
            targetTableId &&
            !INACTIVE_RESERVATION_STATUSES.has(patch.status || existing.status)
          ) {
            const [table] = await tx
              .select()
              .from(diningTables)
              .where(
                and(
                  eq(diningTables.id, targetTableId),
                  eq(diningTables.restaurantId, restaurantId)
                )
              )
              .for("update");

            if (!table || !table.isActive) {
              return { errorStatus: 400 as const, errorBody: { error: "Table unavailable" } };
            }
            if ((table.capacity || 0) < targetPartySize) {
              return {
                errorStatus: 400 as const,
                errorBody: { error: "Table capacity is smaller than party size" },
              };
            }

            const existingForTable = await tx
              .select({
                id: tableReservations.id,
                tableId: tableReservations.tableId,
                reservedFor: tableReservations.reservedFor,
                durationMinutes: tableReservations.durationMinutes,
                status: tableReservations.status,
              })
              .from(tableReservations)
              .where(
                and(
                  eq(tableReservations.restaurantId, restaurantId),
                  eq(tableReservations.tableId, targetTableId)
                )
              );

            const conflictCheck = hasReservationConflict({
              candidateStart: targetReservedFor,
              candidateDurationMinutes: targetDuration,
              existingReservations: existingForTable,
              targetTableId,
              excludeReservationId: reservationId,
            });
            if (conflictCheck.conflict) {
              return {
                errorStatus: 409 as const,
                errorBody: { error: "Table already reserved during this time slot" },
              };
            }
          }

          const now = new Date();
          const updates: Record<string, any> = {
            tableId: targetTableId,
            partySize: targetPartySize,
            reservedFor: targetReservedFor,
            durationMinutes: targetDuration,
            updatedAt: now,
          };
          if (patch.status !== undefined) {
            updates.status = patch.status;
            if (patch.status === "seated") updates.seatedAt = now;
            if (patch.status === "cancelled") {
              updates.cancelledAt = now;
              updates.cancelReason = patch.cancelReason || null;
            }
          }
          if (patch.notes !== undefined) updates.notes = patch.notes;

          const [updated] = await tx
            .update(tableReservations)
            .set(updates)
            .where(eq(tableReservations.id, reservationId))
            .returning();

          return { reservation: updated };
        });

        if ("errorStatus" in result && result.errorStatus) {
          return res.status(result.errorStatus).json(result.errorBody);
        }

        emitTenantUpdate(restaurantId, "reservation:updated", {
          reservationId,
          status: result.reservation.status,
        });
        res.json({ reservation: result.reservation });
      } catch (error) {
        console.error("Update reservation error:", error);
        res.status(500).json({ error: "Failed to update reservation" });
      }
    }
  );

  // Cancel reservation
  app.delete(
    "/api/restaurants/:restaurantId/reservations/:reservationId",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("tables:update", "orders:update"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasReservationTables) {
          return res.status(409).json({
            error: "Reservations require migration 0018_table_reservations_and_waitlist.sql",
          });
        }

        const { restaurantId, reservationId } = req.params;
        const [cancelled] = await db
          .update(tableReservations)
          .set({
            status: "cancelled",
            cancelledAt: new Date(),
            cancelReason: typeof req.body?.reason === "string" ? req.body.reason : null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(tableReservations.id, reservationId),
              eq(tableReservations.restaurantId, restaurantId)
            )
          )
          .returning();

        if (!cancelled) {
          return res.status(404).json({ error: "Reservation not found" });
        }

        emitTenantUpdate(restaurantId, "reservation:updated", {
          reservationId,
          status: "cancelled",
        });
        res.json({ message: "Reservation cancelled", reservation: cancelled });
      } catch (error) {
        console.error("Cancel reservation error:", error);
        res.status(500).json({ error: "Failed to cancel reservation" });
      }
    }
  );

  // POS / Waiter floor-plan seating handoff for a reservation
  app.post(
    "/api/restaurants/:restaurantId/reservations/:reservationId/seat",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("tables:update", "orders:update"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasReservationTables) {
          return res.status(409).json({
            error: "Reservations require migration 0018_table_reservations_and_waitlist.sql",
          });
        }

        const { restaurantId, reservationId } = req.params;
        const requestedTableId =
          typeof req.body?.tableId === "string" ? req.body.tableId.trim() : null;

        const result = await db.transaction(async (tx) => {
          const [reservation] = await tx
            .select()
            .from(tableReservations)
            .where(
              and(
                eq(tableReservations.id, reservationId),
                eq(tableReservations.restaurantId, restaurantId)
              )
            )
            .for("update");

          if (!reservation) {
            return { errorStatus: 404 as const, errorBody: { error: "Reservation not found" } };
          }
          if (INACTIVE_RESERVATION_STATUSES.has(reservation.status)) {
            return {
              errorStatus: 400 as const,
              errorBody: { error: `Cannot seat a ${reservation.status} reservation` },
            };
          }

          const tableId = requestedTableId || reservation.tableId;
          if (!tableId) {
            return {
              errorStatus: 400 as const,
              errorBody: { error: "A table must be assigned before seating" },
            };
          }

          const [table] = await tx
            .select()
            .from(diningTables)
            .where(
              and(eq(diningTables.id, tableId), eq(diningTables.restaurantId, restaurantId))
            )
            .for("update");

          if (!table || !table.isActive) {
            return { errorStatus: 404 as const, errorBody: { error: "Table not found or inactive" } };
          }
          if (table.status === "occupied") {
            return {
              errorStatus: 409 as const,
              errorBody: { error: `Table ${table.number} is currently occupied` },
            };
          }
          if ((table.capacity || 0) < reservation.partySize) {
            return {
              errorStatus: 400 as const,
              errorBody: { error: `Table ${table.number} capacity is too small for party` },
            };
          }

          const now = new Date();
          const [updatedReservation] = await tx
            .update(tableReservations)
            .set({
              tableId,
              status: "seated",
              seatedAt: now,
              updatedAt: now,
            })
            .where(eq(tableReservations.id, reservationId))
            .returning();

          const [updatedTable] = await tx
            .update(diningTables)
            .set({ status: "occupied", updatedAt: now })
            .where(eq(diningTables.id, tableId))
            .returning();

          return { reservation: updatedReservation, table: updatedTable };
        });

        if ("errorStatus" in result && result.errorStatus) {
          return res.status(result.errorStatus).json(result.errorBody);
        }

        emitTenantUpdate(restaurantId, "reservation:updated", {
          reservationId,
          status: "seated",
          tableId: result.table.id,
        });
        emitTenantUpdate(restaurantId, "table:updated", {
          tableId: result.table.id,
          status: "occupied",
        });

        res.json({
          message: `Seated party at Table ${result.table.number}`,
          reservation: result.reservation,
          table: result.table,
        });
      } catch (error) {
        console.error("Seat reservation error:", error);
        res.status(500).json({ error: "Failed to seat reservation" });
      }
    }
  );

  // List waitlist queue
  app.get(
    "/api/restaurants/:restaurantId/waitlist",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("tables:read", "orders:read"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasReservationTables) {
          return res.status(409).json({
            error: "Waitlist requires migration 0018_table_reservations_and_waitlist.sql",
          });
        }

        const { restaurantId } = req.params;
        const rows = await db
          .select()
          .from(waitlistEntries)
          .where(eq(waitlistEntries.restaurantId, restaurantId))
          .orderBy(asc(waitlistEntries.createdAt));

        res.json({ waitlist: rows });
      } catch (error) {
        console.error("List waitlist error:", error);
        res.status(500).json({ error: "Failed to load waitlist" });
      }
    }
  );

  // Add party to waitlist with CRM customer linking
  app.post(
    "/api/restaurants/:restaurantId/waitlist",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("tables:update", "orders:create"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasReservationTables) {
          return res.status(409).json({
            error: "Waitlist requires migration 0018_table_reservations_and_waitlist.sql",
          });
        }

        const parsed = createWaitlistSchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            error: "Invalid waitlist data",
            details: z.flattenError(parsed.error).fieldErrors,
          });
        }

        const { restaurantId } = req.params;
        const data = parsed.data;

        let linkedCustomerId: string | null = data.customerId ?? null;
        let linkedName = data.customerName;
        let linkedPhone: string | null = data.customerPhone || null;
        let linkedEmail: string | null = data.customerEmail || null;

        if (caps.hasCustomersTable) {
          const link = await resolveOrderCustomerLink(db, restaurantId, {
            customerId: data.customerId ?? null,
            customerName: data.customerName,
            customerPhone: data.customerPhone,
            customerEmail: data.customerEmail || null,
          });
          if (!link.ok) {
            return res.status(link.status).json({ error: link.error });
          }
          linkedCustomerId = link.customerId;
          linkedName = link.customerName || data.customerName;
          linkedPhone = link.customerPhone;
          linkedEmail = link.customerEmail;
        }

        const [entry] = await db
          .insert(waitlistEntries)
          .values({
            restaurantId,
            customerId: linkedCustomerId,
            customerName: linkedName,
            customerPhone: linkedPhone,
            customerEmail: linkedEmail,
            partySize: data.partySize,
            estimatedWaitMinutes: data.estimatedWaitMinutes,
            status: "waiting",
            notes: data.notes?.trim() || null,
          })
          .returning();

        emitTenantUpdate(restaurantId, "waitlist:updated", {
          entryId: entry.id,
          status: entry.status,
        });
        res.status(201).json({ entry });
      } catch (error) {
        console.error("Create waitlist entry error:", error);
        res.status(500).json({ error: "Failed to add to waitlist" });
      }
    }
  );

  // Promote eligible waiting party when a suitable table becomes available
  app.post(
    "/api/restaurants/:restaurantId/waitlist/promote",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("tables:update", "orders:update"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasReservationTables) {
          return res.status(409).json({
            error: "Waitlist requires migration 0018_table_reservations_and_waitlist.sql",
          });
        }

        const { restaurantId } = req.params;
        const tableId = typeof req.body?.tableId === "string" ? req.body.tableId.trim() : "";
        const entryId = typeof req.body?.entryId === "string" ? req.body.entryId.trim() : "";
        const seatImmediately = Boolean(req.body?.seatImmediately);

        if (!tableId) {
          return res.status(400).json({ error: "tableId is required to promote waitlist entry" });
        }

        const result = await db.transaction(async (tx) => {
          const [table] = await tx
            .select()
            .from(diningTables)
            .where(and(eq(diningTables.id, tableId), eq(diningTables.restaurantId, restaurantId)))
            .for("update");

          if (!table || !table.isActive) {
            return { errorStatus: 404 as const, errorBody: { error: "Table not found or inactive" } };
          }
          if (table.status === "occupied") {
            return {
              errorStatus: 409 as const,
              errorBody: { error: `Table ${table.number} is currently occupied` },
            };
          }

          const waitingRows = await tx
            .select()
            .from(waitlistEntries)
            .where(
              and(
                eq(waitlistEntries.restaurantId, restaurantId),
                eq(waitlistEntries.status, "waiting")
              )
            )
            .orderBy(asc(waitlistEntries.createdAt))
            .for("update");

          const match = entryId
            ? waitingRows.find((w) => w.id === entryId && w.partySize <= (table.capacity || 0)) || null
            : findBestWaitlistMatch(waitingRows, table.capacity || 0);

          if (!match) {
            return {
              errorStatus: 404 as const,
              errorBody: { error: "No eligible waiting party fits this table capacity" },
            };
          }

          const now = new Date();
          const nextStatus = seatImmediately ? "seated" : "notified";
          const [updatedEntry] = await tx
            .update(waitlistEntries)
            .set({
              status: nextStatus,
              assignedTableId: tableId,
              notifiedAt: now,
              ...(seatImmediately ? { seatedAt: now } : {}),
              updatedAt: now,
            })
            .where(eq(waitlistEntries.id, match.id))
            .returning();

          if (seatImmediately) {
            await tx
              .update(diningTables)
              .set({ status: "occupied", updatedAt: now })
              .where(eq(diningTables.id, tableId));
          }

          return { entry: updatedEntry, table };
        });

        if ("errorStatus" in result && result.errorStatus) {
          return res.status(result.errorStatus).json(result.errorBody);
        }

        emitTenantUpdate(restaurantId, "waitlist:updated", {
          entryId: result.entry.id,
          status: result.entry.status,
          tableId: result.table.id,
        });
        if (seatImmediately) {
          emitTenantUpdate(restaurantId, "table:updated", {
            tableId: result.table.id,
            status: "occupied",
          });
        }

        res.json({
          message: seatImmediately
            ? `Seated ${result.entry.customerName} at Table ${result.table.number}`
            : `Notified ${result.entry.customerName} for Table ${result.table.number}`,
          entry: result.entry,
          table: result.table,
        });
      } catch (error) {
        console.error("Promote waitlist error:", error);
        res.status(500).json({ error: "Failed to promote waitlist entry" });
      }
    }
  );

  // Update waitlist entry status
  app.patch(
    "/api/restaurants/:restaurantId/waitlist/:entryId",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("tables:update", "orders:update"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasReservationTables) {
          return res.status(409).json({
            error: "Waitlist requires migration 0018_table_reservations_and_waitlist.sql",
          });
        }

        const { restaurantId, entryId } = req.params;
        const schema = z.object({
          status: z.enum(WAITLIST_STATUSES).optional(),
          estimatedWaitMinutes: z.coerce.number().int().min(0).max(300).optional(),
          notes: z.string().nullable().optional(),
        });
        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({ error: "Invalid waitlist update" });
        }

        const now = new Date();
        const updates: Record<string, any> = { updatedAt: now };
        if (parsed.data.status !== undefined) {
          updates.status = parsed.data.status;
          if (parsed.data.status === "notified") updates.notifiedAt = now;
          if (parsed.data.status === "seated") updates.seatedAt = now;
          if (parsed.data.status === "cancelled") updates.cancelledAt = now;
        }
        if (parsed.data.estimatedWaitMinutes !== undefined) {
          updates.estimatedWaitMinutes = parsed.data.estimatedWaitMinutes;
        }
        if (parsed.data.notes !== undefined) updates.notes = parsed.data.notes;

        const [updated] = await db
          .update(waitlistEntries)
          .set(updates)
          .where(
            and(
              eq(waitlistEntries.id, entryId),
              eq(waitlistEntries.restaurantId, restaurantId)
            )
          )
          .returning();

        if (!updated) {
          return res.status(404).json({ error: "Waitlist entry not found" });
        }

        emitTenantUpdate(restaurantId, "waitlist:updated", {
          entryId: updated.id,
          status: updated.status,
        });
        res.json({ entry: updated });
      } catch (error) {
        console.error("Update waitlist entry error:", error);
        res.status(500).json({ error: "Failed to update waitlist entry" });
      }
    }
  );

  // Dry-run reservation reminder (no real external messages)
  app.post(
    "/api/restaurants/:restaurantId/reservations/:reservationId/remind",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("tables:update", "orders:update"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasReservationTables) {
          return res.status(409).json({
            error: "Reservations require migration 0018_table_reservations_and_waitlist.sql",
          });
        }

        const { restaurantId, reservationId } = req.params;
        const [reservation] = await db
          .select()
          .from(tableReservations)
          .where(
            and(
              eq(tableReservations.id, reservationId),
              eq(tableReservations.restaurantId, restaurantId)
            )
          );

        if (!reservation) {
          return res.status(404).json({ error: "Reservation not found" });
        }
        if (INACTIVE_RESERVATION_STATUSES.has(reservation.status)) {
          return res.status(400).json({
            error: `Cannot send reminder for ${reservation.status} reservation`,
          });
        }

        const channel = reservation.customerPhone
          ? "sms_dry_run"
          : reservation.customerEmail
            ? "email_dry_run"
            : "in_app_dry_run";

        await db.insert(adminAuditLogs).values({
          adminUserId: req.user!.userId,
          action: "reservation.reminder.dry_run",
          targetType: "reservation",
          targetId: reservation.id,
          targetName: reservation.customerName,
          metadata: {
            restaurantId,
            channel,
            reservedFor: reservation.reservedFor,
            partySize: reservation.partySize,
            dryRun: true,
          },
        });

        res.json({
          dryRun: true,
          channel,
          message: `Dry-run reminder logged for ${reservation.customerName}`,
          reservation,
        });
      } catch (error) {
        console.error("Dry-run reminder error:", error);
        res.status(500).json({ error: "Failed to log reminder" });
      }
    }
  );

  // Dry-run waitlist guest notification (no real external messages)
  app.post(
    "/api/restaurants/:restaurantId/waitlist/:entryId/notify",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("tables:update", "orders:update"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasReservationTables) {
          return res.status(409).json({
            error: "Waitlist requires migration 0018_table_reservations_and_waitlist.sql",
          });
        }

        const { restaurantId, entryId } = req.params;
        const now = new Date();
        const [updated] = await db
          .update(waitlistEntries)
          .set({
            status: "notified",
            notifiedAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(waitlistEntries.id, entryId),
              eq(waitlistEntries.restaurantId, restaurantId)
            )
          )
          .returning();

        if (!updated) {
          return res.status(404).json({ error: "Waitlist entry not found" });
        }

        emitTenantUpdate(restaurantId, "waitlist:updated", {
          entryId: updated.id,
          status: updated.status,
        });

        res.json({
          dryRun: true,
          message: `Dry-run table-ready notification logged for ${updated.customerName}`,
          entry: updated,
        });
      } catch (error) {
        console.error("Notify waitlist error:", error);
        res.status(500).json({ error: "Failed to notify guest" });
      }
    }
  );

  // Public guest reservation info by restaurant slug
  app.get(
    "/api/public/reservations/:tenantSlug/info",
    rateLimitMw,
    resolveTenantBySlug,
    async (req, res) => {
      const restaurant = req.restaurant;
      if (!restaurant || !restaurant.isActive) {
        return res.status(404).json({ error: "Restaurant not found or inactive" });
      }
      res.json({
        restaurant: {
          id: restaurant.id,
          name: restaurant.name,
          slug: restaurant.slug,
          address: restaurant.address,
          phone: restaurant.phone,
        },
      });
    }
  );

  // Public guest reservation booking (pending confirmation)
  app.post(
    "/api/public/reservations/:tenantSlug/book",
    rateLimitMw,
    resolveTenantBySlug,
    async (req, res) => {
      try {
        const restaurant = req.restaurant;
        if (!restaurant || !restaurant.isActive) {
          return res.status(404).json({ error: "Restaurant not found or inactive" });
        }

        const caps = await getSchemaCapabilities();
        if (!caps.hasReservationTables) {
          return res.status(409).json({
            error: "Reservations require migration 0018_table_reservations_and_waitlist.sql",
          });
        }

        const parsed = createReservationSchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            error: "Invalid reservation booking",
            details: z.flattenError(parsed.error).fieldErrors,
          });
        }

        const data = parsed.data;
        const reservedForDate = new Date(data.reservedFor);
        if (Number.isNaN(reservedForDate.getTime())) {
          return res.status(400).json({ error: "Invalid reservation date/time" });
        }

        const restaurantId = restaurant.id;
        let linkedCustomerId: string | null = null;
        let linkedName = data.customerName;
        let linkedPhone: string | null = data.customerPhone || null;
        let linkedEmail: string | null = data.customerEmail || null;

        if (caps.hasCustomersTable) {
          const link = await resolveOrderCustomerLink(db, restaurantId, {
            customerId: null,
            customerName: data.customerName,
            customerPhone: data.customerPhone,
            customerEmail: data.customerEmail || null,
          });
          if (!link.ok) {
            return res.status(link.status).json({ error: link.error });
          }
          linkedCustomerId = link.customerId;
          linkedName = link.customerName || data.customerName;
          linkedPhone = link.customerPhone;
          linkedEmail = link.customerEmail;
        }

        const [created] = await db
          .insert(tableReservations)
          .values({
            restaurantId,
            tableId: null,
            customerId: linkedCustomerId,
            customerName: linkedName,
            customerPhone: linkedPhone,
            customerEmail: linkedEmail,
            partySize: data.partySize,
            reservedFor: reservedForDate,
            durationMinutes: data.durationMinutes,
            status: "pending",
            notes: data.notes?.trim() || null,
          })
          .returning();

        emitTenantUpdate(restaurantId, "reservation:updated", {
          reservationId: created.id,
          status: created.status,
        });

        res.status(201).json({ reservation: created });
      } catch (error) {
        console.error("Public reservation book error:", error);
        res.status(500).json({ error: "Failed to book reservation" });
      }
    }
  );

  // Public guest reservation status lookup
  app.get(
    "/api/public/reservations/:reservationId/status",
    rateLimitMw,
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasReservationTables) {
          return res.status(409).json({ error: "Reservations unavailable" });
        }

        const [row] = await db
          .select({
            id: tableReservations.id,
            restaurantId: tableReservations.restaurantId,
            restaurantName: restaurants.name,
            restaurantSlug: restaurants.slug,
            customerName: tableReservations.customerName,
            partySize: tableReservations.partySize,
            reservedFor: tableReservations.reservedFor,
            durationMinutes: tableReservations.durationMinutes,
            status: tableReservations.status,
            tableNumber: diningTables.number,
            notes: tableReservations.notes,
          })
          .from(tableReservations)
          .innerJoin(restaurants, eq(tableReservations.restaurantId, restaurants.id))
          .leftJoin(diningTables, eq(tableReservations.tableId, diningTables.id))
          .where(eq(tableReservations.id, req.params.reservationId));

        if (!row) {
          return res.status(404).json({ error: "Reservation not found" });
        }

        res.json({ reservation: row });
      } catch (error) {
        console.error("Public reservation status error:", error);
        res.status(500).json({ error: "Failed to load reservation status" });
      }
    }
  );

  // Public guest reservation cancellation
  app.post(
    "/api/public/reservations/:reservationId/cancel",
    rateLimitMw,
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasReservationTables) {
          return res.status(409).json({ error: "Reservations unavailable" });
        }

        const [existing] = await db
          .select()
          .from(tableReservations)
          .where(eq(tableReservations.id, req.params.reservationId));

        if (!existing) {
          return res.status(404).json({ error: "Reservation not found" });
        }
        if (!["pending", "confirmed"].includes(existing.status)) {
          return res.status(400).json({
            error: `Cannot cancel a ${existing.status} reservation`,
          });
        }

        const [cancelled] = await db
          .update(tableReservations)
          .set({
            status: "cancelled",
            cancelledAt: new Date(),
            cancelReason: "Cancelled by guest",
            updatedAt: new Date(),
          })
          .where(eq(tableReservations.id, existing.id))
          .returning();

        emitTenantUpdate(existing.restaurantId, "reservation:updated", {
          reservationId: cancelled.id,
          status: "cancelled",
        });

        res.json({ message: "Reservation cancelled", reservation: cancelled });
      } catch (error) {
        console.error("Public cancel reservation error:", error);
        res.status(500).json({ error: "Failed to cancel reservation" });
      }
    }
  );

  // Public guest waitlist acceptance / decline
  app.post(
    "/api/public/waitlist/:entryId/respond",
    rateLimitMw,
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasReservationTables) {
          return res.status(409).json({ error: "Waitlist unavailable" });
        }

        const action = req.body?.action;
        if (action !== "accept" && action !== "decline") {
          return res.status(400).json({ error: "Action must be 'accept' or 'decline'" });
        }

        const [existing] = await db
          .select()
          .from(waitlistEntries)
          .where(eq(waitlistEntries.id, req.params.entryId));

        if (!existing) {
          return res.status(404).json({ error: "Waitlist entry not found" });
        }

        if (!["waiting", "notified"].includes(existing.status)) {
          return res.status(400).json({ error: `Waitlist entry is already ${existing.status}` });
        }

        const now = new Date();
        const [updated] = await db
          .update(waitlistEntries)
          .set(
            action === "accept"
              ? {
                  notes: existing.notes
                    ? `${existing.notes} | Guest accepted`
                    : "Guest accepted",
                  updatedAt: now,
                }
              : {
                  status: "cancelled",
                  cancelledAt: now,
                  notes: existing.notes
                    ? `${existing.notes} | Guest declined`
                    : "Guest declined",
                  updatedAt: now,
                }
          )
          .where(eq(waitlistEntries.id, existing.id))
          .returning();

        emitTenantUpdate(existing.restaurantId, "waitlist:updated", {
          entryId: updated.id,
          status: updated.status,
        });

        res.json({
          message: action === "accept" ? "Spot confirmed" : "Waitlist spot declined",
          entry: updated,
        });
      } catch (error) {
        console.error("Waitlist guest respond error:", error);
        res.status(500).json({ error: "Failed to update waitlist response" });
      }
    }
  );

  // Reservation & waitlist analytics
  app.get(
    "/api/restaurants/:restaurantId/reservations/analytics",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("reports:read"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasReservationTables) {
          return res.status(409).json({
            error: "Reservations require migration 0018_table_reservations_and_waitlist.sql",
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

        const resConditions = [
          eq(tableReservations.restaurantId, restaurantId),
          gte(tableReservations.reservedFor, startDate),
          lte(tableReservations.reservedFor, endDate),
        ];
        if (typeof req.query.status === "string" && req.query.status.trim() && req.query.status !== "all") {
          resConditions.push(eq(tableReservations.status, req.query.status.trim()));
        }

        const reservationsRows = await db
          .select({
            id: tableReservations.id,
            tableId: tableReservations.tableId,
            partySize: tableReservations.partySize,
            reservedFor: tableReservations.reservedFor,
            status: tableReservations.status,
          })
          .from(tableReservations)
          .where(and(...resConditions));

        const waitlistRows = await db
          .select({
            partySize: waitlistEntries.partySize,
            estimatedWaitMinutes: waitlistEntries.estimatedWaitMinutes,
            status: waitlistEntries.status,
            notifiedAt: waitlistEntries.notifiedAt,
            seatedAt: waitlistEntries.seatedAt,
            createdAt: waitlistEntries.createdAt,
          })
          .from(waitlistEntries)
          .where(
            and(
              eq(waitlistEntries.restaurantId, restaurantId),
              gte(waitlistEntries.createdAt, startDate),
              lte(waitlistEntries.createdAt, endDate)
            )
          );

        const tablesRows = await db
          .select({
            id: diningTables.id,
            capacity: diningTables.capacity,
            isActive: diningTables.isActive,
          })
          .from(diningTables)
          .where(eq(diningTables.restaurantId, restaurantId));

        const analytics = computeReservationAnalytics({
          reservationsRows,
          waitlistRows,
          tablesRows,
        });

        res.json({
          period: { startDate: startDate.toISOString(), endDate: endDate.toISOString() },
          ...analytics,
        });
      } catch (error) {
        console.error("Reservation analytics error:", error);
        res.status(500).json({ error: "Failed to load reservation analytics" });
      }
    }
  );

  // Reservations CSV export
  app.get(
    "/api/restaurants/:restaurantId/reservations/export.csv",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("reports:read"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasReservationTables) {
          return res.status(409).json({
            error: "Reservations require migration 0018_table_reservations_and_waitlist.sql",
          });
        }

        const { restaurantId } = req.params;
        const conditions = [eq(tableReservations.restaurantId, restaurantId)];
        if (typeof req.query.status === "string" && req.query.status.trim() && req.query.status !== "all") {
          conditions.push(eq(tableReservations.status, req.query.status.trim()));
        }
        if (typeof req.query.startDate === "string" && req.query.startDate.trim()) {
          const sd = new Date(req.query.startDate);
          if (!Number.isNaN(sd.getTime())) conditions.push(gte(tableReservations.reservedFor, sd));
        }
        if (typeof req.query.endDate === "string" && req.query.endDate.trim()) {
          const ed = new Date(req.query.endDate);
          if (!Number.isNaN(ed.getTime())) conditions.push(lte(tableReservations.reservedFor, ed));
        }

        const rows = await db
          .select({
            id: tableReservations.id,
            customerName: tableReservations.customerName,
            customerPhone: tableReservations.customerPhone,
            partySize: tableReservations.partySize,
            tableNumber: diningTables.number,
            reservedFor: tableReservations.reservedFor,
            durationMinutes: tableReservations.durationMinutes,
            status: tableReservations.status,
            notes: tableReservations.notes,
          })
          .from(tableReservations)
          .leftJoin(diningTables, eq(tableReservations.tableId, diningTables.id))
          .where(and(...conditions))
          .orderBy(asc(tableReservations.reservedFor));

        const csv = buildCsvDocument(
          [
            "Reservation ID",
            "Guest Name",
            "Phone",
            "Party Size",
            "Table",
            "Reserved For",
            "Duration (mins)",
            "Status",
            "Notes",
          ],
          rows.map((r) => [
            r.id,
            r.customerName,
            r.customerPhone || "",
            r.partySize,
            r.tableNumber || "Unassigned",
            r.reservedFor.toISOString(),
            r.durationMinutes,
            r.status,
            r.notes || "",
          ])
        );

        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="reservations-${restaurantId.slice(0, 8)}.csv"`
        );
        res.send(csv);
      } catch (error) {
        console.error("Reservations CSV export error:", error);
        res.status(500).json({ error: "Failed to export reservations CSV" });
      }
    }
  );
}
