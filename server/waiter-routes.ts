import type { Express, Request } from "express";
import type { Server as SocketIOServer } from "socket.io";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db, withTransactionRetry } from "./db";
import {
  diningTables,
  orders,
  qrTokens,
  restaurantUsers,
  roles,
  serviceRequests,
  users,
} from "@shared/schema";
import {
  authenticate,
  requireActiveRestaurant,
  requirePermission,
  requireRestaurantAccess,
} from "./auth/middleware";
import { getTenantRoom } from "./auth/socket-auth";
import { getOrderColumns, getSchemaCapabilities } from "./db-compat";

export const FLOOR_STAFF_ROLES = new Set(["server", "manager", "admin"]);

export const SERVICE_REQUEST_TYPES = [
  "waiter_call",
  "bill_request",
  "water_cutlery",
  "assistance",
] as const;
export type ServiceRequestType = (typeof SERVICE_REQUEST_TYPES)[number];

export const SERVICE_REQUEST_STATUSES = [
  "open",
  "acknowledged",
  "resolved",
  "cancelled",
] as const;
export type ServiceRequestStatus = (typeof SERVICE_REQUEST_STATUSES)[number];

export const SERVICE_REQUEST_SOURCES = ["qr", "pos"] as const;
export type ServiceRequestSource = (typeof SERVICE_REQUEST_SOURCES)[number];

export const ALLOWED_SERVICE_REQUEST_TRANSITIONS: Record<
  ServiceRequestStatus,
  readonly ServiceRequestStatus[]
> = {
  open: ["acknowledged", "resolved", "cancelled"],
  acknowledged: ["resolved", "cancelled"],
  resolved: [],
  cancelled: [],
};

export function isValidServiceRequestType(value: unknown): value is ServiceRequestType {
  return typeof value === "string" && (SERVICE_REQUEST_TYPES as readonly string[]).includes(value);
}

export function isValidServiceRequestSource(value: unknown): value is ServiceRequestSource {
  return typeof value === "string" && (SERVICE_REQUEST_SOURCES as readonly string[]).includes(value);
}

export function validateServiceRequestTransition(
  currentStatus: string,
  nextStatus: ServiceRequestStatus
): { valid: true } | { valid: false; error: string } {
  if (!(SERVICE_REQUEST_STATUSES as readonly string[]).includes(currentStatus)) {
    return { valid: false, error: `Unknown current service request status: ${currentStatus}` };
  }
  const allowed = ALLOWED_SERVICE_REQUEST_TRANSITIONS[currentStatus as ServiceRequestStatus];
  if (!allowed.includes(nextStatus)) {
    return {
      valid: false,
      error: `Invalid status transition from '${currentStatus}' to '${nextStatus}'`,
    };
  }
  return { valid: true };
}

export function canManageTableAssignments(user: Request["user"] | undefined): boolean {
  if (!user) return false;
  if (user.isSuperAdmin) return true;
  const perms = user.permissions || [];
  if (
    perms.includes("*") ||
    perms.includes("staff:update") ||
    perms.includes("staff:*") ||
    perms.includes("tables:assign")
  ) {
    return true;
  }
  const roleName = user.roleName?.toLowerCase();
  return roleName === "manager" || roleName === "admin";
}

export function emitTenantEvent(
  app: Express,
  restaurantId: string,
  event: string,
  payload: unknown
): void {
  const io = app.get("io") as SocketIOServer | undefined;
  if (!io) return;
  io.to(getTenantRoom(restaurantId)).emit(event, payload);
}

/**
 * Validates that `userId` is an active staff member of `restaurantId`
 * (optionally restricted to floor roles: server, manager, admin),
 * locking in canonical order: users -> restaurant_users -> roles.
 */
export async function validateRestaurantStaffMember(
  tx: Parameters<Parameters<typeof withTransactionRetry>[0]>[0],
  restaurantId: string,
  userId: string,
  options: { requireFloorRole?: boolean } = {}
): Promise<{ valid: true; roleName: string } | { valid: false; error: string }> {
  const userRows = await tx.execute(sql`
    SELECT "id", COALESCE("is_active", true) AS is_active
    FROM "users"
    WHERE "id" = ${userId}
    FOR SHARE
  `);
  const userRow = (userRows.rows as Array<{ id: string; is_active: boolean }>)[0];
  if (!userRow || !userRow.is_active) {
    return { valid: false, error: "Staff user must be active" };
  }

  const membershipRows = await tx.execute(sql`
    SELECT "id", "role_id", COALESCE("is_active", true) AS is_active
    FROM "restaurant_users"
    WHERE "restaurant_id" = ${restaurantId}
      AND "user_id" = ${userId}
    FOR SHARE
  `);
  const membership = (
    membershipRows.rows as Array<{ id: string; role_id: string; is_active: boolean }>
  )[0];
  if (!membership || !membership.is_active) {
    return {
      valid: false,
      error: "Staff user must be an active member of this restaurant",
    };
  }

  const roleRows = await tx.execute(sql`
    SELECT "name"
    FROM "roles"
    WHERE "id" = ${membership.role_id}
      AND "restaurant_id" = ${restaurantId}
    FOR SHARE
  `);
  const roleRow = (roleRows.rows as Array<{ name: string }>)[0];
  if (!roleRow) {
    return { valid: false, error: "Staff role not found in this restaurant" };
  }

  const normalizedRole = roleRow.name.toLowerCase();
  if (options.requireFloorRole && !FLOOR_STAFF_ROLES.has(normalizedRole)) {
    return {
      valid: false,
      error: "Assigned waiter must hold a floor role (server, manager, or admin)",
    };
  }

  return { valid: true, roleName: normalizedRole };
}

function formatStaffName(firstName?: string | null, lastName?: string | null, email?: string | null): string | null {
  const full = [firstName, lastName].filter(Boolean).join(" ").trim();
  return full || email || null;
}

export function registerWaiterRoutes(app: Express): void {
  // 1. List active floor staff for waiter table/request assignment
  app.get(
    [
      "/api/restaurants/:restaurantId/waiter/staff",
      "/api/restaurants/:restaurantId/floor-staff",
    ],
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("tables:read", "staff:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const rows = await db
          .select({
            restaurantUserId: restaurantUsers.id,
            userId: users.id,
            firstName: users.firstName,
            lastName: users.lastName,
            email: users.email,
            roleId: roles.id,
            roleName: roles.name,
            userActive: users.isActive,
            membershipActive: restaurantUsers.isActive,
          })
          .from(restaurantUsers)
          .innerJoin(users, eq(restaurantUsers.userId, users.id))
          .innerJoin(roles, eq(restaurantUsers.roleId, roles.id))
          .where(
            and(
              eq(restaurantUsers.restaurantId, restaurantId),
              eq(roles.restaurantId, restaurantId),
              eq(restaurantUsers.isActive, true),
              eq(users.isActive, true)
            )
          );

        const floorStaff = rows
          .filter((r) => FLOOR_STAFF_ROLES.has(r.roleName.toLowerCase()))
          .map((r) => ({
            restaurantUserId: r.restaurantUserId,
            userId: r.userId,
            name: formatStaffName(r.firstName, r.lastName, r.email),
            firstName: r.firstName,
            lastName: r.lastName,
            email: r.email,
            roleId: r.roleId,
            roleName: r.roleName,
          }));

        res.json({ staff: floorStaff });
      } catch (error) {
        console.error("List floor staff error:", error);
        res.status(500).json({ error: "Failed to list floor staff" });
      }
    }
  );

  // 2. Assign, reassign, or remove a floor server on a dining table (Manager/Admin controlled)
  app.patch(
    "/api/restaurants/:restaurantId/tables/:tableId/assign",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("tables:update"),
    async (req, res) => {
      try {
        if (!canManageTableAssignments(req.user)) {
          return res.status(403).json({
            error: "Forbidden",
            message: "Manager or admin permissions required to assign tables",
          });
        }

        const { restaurantId, tableId } = req.params;
        const { assignedServerId } = req.body ?? {};

        if (assignedServerId === undefined) {
          return res.status(400).json({
            error: "assignedServerId is required (pass null to unassign)",
          });
        }
        if (assignedServerId !== null && typeof assignedServerId !== "string") {
          return res.status(400).json({ error: "assignedServerId must be a string or null" });
        }

        const result = await withTransactionRetry(async (tx) => {
          let assignedServerName: string | null = null;
          if (assignedServerId !== null) {
            const check = await validateRestaurantStaffMember(tx, restaurantId, assignedServerId, {
              requireFloorRole: true,
            });
            if (!check.valid) {
              return { status: 400 as const, body: { error: check.error } };
            }
            const [staffUser] = await tx
              .select({ firstName: users.firstName, lastName: users.lastName, email: users.email })
              .from(users)
              .where(eq(users.id, assignedServerId))
              .limit(1);
            assignedServerName = formatStaffName(
              staffUser?.firstName,
              staffUser?.lastName,
              staffUser?.email
            );
          }

          const [existing] = await tx
            .select()
            .from(diningTables)
            .where(and(eq(diningTables.id, tableId), eq(diningTables.restaurantId, restaurantId)))
            .limit(1);

          if (!existing) {
            return { status: 404 as const, body: { error: "Table not found" } };
          }

          const [updated] = await tx
            .update(diningTables)
            .set({ assignedServerId, updatedAt: new Date() })
            .where(and(eq(diningTables.id, tableId), eq(diningTables.restaurantId, restaurantId)))
            .returning();

          return {
            status: 200 as const,
            previousServerId: existing.assignedServerId ?? null,
            body: { ...updated, assignedServerName },
          };
        });

        if (result.status === 200) {
          emitTenantEvent(app, restaurantId, "table:assigned", {
            tableId,
            restaurantId,
            assignedServerId: result.body.assignedServerId,
            assignedServerName: result.body.assignedServerName,
            previousServerId: result.previousServerId,
            table: result.body,
          });
          emitTenantEvent(app, restaurantId, "table:updated", result.body);
        }

        res.status(result.status).json(result.body);
      } catch (error) {
        console.error("Assign table server error:", error);
        res.status(500).json({ error: "Failed to update table assignment" });
      }
    }
  );

  // 3. List service requests for a restaurant (tenant-scoped)
  app.get(
    "/api/restaurants/:restaurantId/service-requests",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("tables:read", "orders:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const { status, tableId, assignedTo, mine } = req.query;

        const conditions = [eq(serviceRequests.restaurantId, restaurantId)];
        if (typeof status === "string" && status.length > 0) {
          if (status === "active") {
            conditions.push(inArray(serviceRequests.status, ["open", "acknowledged"]));
          } else if ((SERVICE_REQUEST_STATUSES as readonly string[]).includes(status)) {
            conditions.push(eq(serviceRequests.status, status));
          } else {
            return res.status(400).json({ error: "Invalid status filter" });
          }
        }
        if (typeof tableId === "string" && tableId.length > 0) {
          conditions.push(eq(serviceRequests.tableId, tableId));
        }
        if (typeof assignedTo === "string" && assignedTo.length > 0) {
          conditions.push(eq(serviceRequests.assignedTo, assignedTo));
        }

        const rows = await db
          .select({
            request: serviceRequests,
            tableNumber: diningTables.number,
            tableName: diningTables.name,
            tableSection: diningTables.section,
            tableAssignedServerId: diningTables.assignedServerId,
            assigneeFirstName: users.firstName,
            assigneeLastName: users.lastName,
            assigneeEmail: users.email,
          })
          .from(serviceRequests)
          .leftJoin(diningTables, eq(serviceRequests.tableId, diningTables.id))
          .leftJoin(users, eq(serviceRequests.assignedTo, users.id))
          .where(and(...conditions))
          .orderBy(desc(serviceRequests.createdAt));

        const currentUserId = req.user?.userId;
        const mapped = rows
          .filter((row) => {
            if (mine === "true" && currentUserId) {
              return (
                row.request.assignedTo === currentUserId ||
                row.tableAssignedServerId === currentUserId
              );
            }
            return true;
          })
          .map((row) => ({
            ...row.request,
            tableNumber: row.tableNumber ?? null,
            tableName: row.tableName ?? null,
            tableSection: row.tableSection ?? null,
            assignedToName: formatStaffName(
              row.assigneeFirstName,
              row.assigneeLastName,
              row.assigneeEmail
            ),
          }));

        res.json({ serviceRequests: mapped });
      } catch (error) {
        console.error("List service requests error:", error);
        res.status(500).json({ error: "Failed to list service requests" });
      }
    }
  );

  // 4. Create service request (POS / Waiter / Staff)
  app.post(
    "/api/restaurants/:restaurantId/service-requests",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("tables:update", "orders:create", "orders:update"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const {
          tableId = null,
          orderId = null,
          requestType,
          source = "pos",
          customerName = null,
          notes = null,
          assignedTo = undefined,
        } = req.body ?? {};

        if (!isValidServiceRequestType(requestType)) {
          return res.status(400).json({
            error: `requestType must be one of: ${SERVICE_REQUEST_TYPES.join(", ")}`,
          });
        }
        if (!isValidServiceRequestSource(source)) {
          return res.status(400).json({ error: "source must be 'qr' or 'pos'" });
        }

        const result = await withTransactionRetry(async (tx) => {
          let resolvedAssignee: string | null = assignedTo ?? null;

          if (tableId) {
            const tableRows = await tx.execute(sql`
              SELECT "id", "assigned_server_id"
              FROM "dining_tables"
              WHERE "id" = ${tableId} AND "restaurant_id" = ${restaurantId}
              FOR SHARE
            `);
            const tableRow = (
              tableRows.rows as Array<{ id: string; assigned_server_id: string | null }>
            )[0];
            if (!tableRow) {
              return { status: 400 as const, body: { error: "Table does not belong to this restaurant" } };
            }
            if (assignedTo === undefined && tableRow.assigned_server_id) {
              const check = await validateRestaurantStaffMember(
                tx,
                restaurantId,
                tableRow.assigned_server_id
              );
              if (check.valid) {
                resolvedAssignee = tableRow.assigned_server_id;
              }
            }
          }

          if (orderId) {
            const orderRows = await tx.execute(sql`
              SELECT "id"
              FROM "orders"
              WHERE "id" = ${orderId} AND "restaurant_id" = ${restaurantId}
              FOR SHARE
            `);
            if (orderRows.rows.length === 0) {
              return { status: 400 as const, body: { error: "Order does not belong to this restaurant" } };
            }
          }

          if (resolvedAssignee) {
            const staffCheck = await validateRestaurantStaffMember(tx, restaurantId, resolvedAssignee);
            if (!staffCheck.valid) {
              return { status: 400 as const, body: { error: staffCheck.error } };
            }
          }

          const [created] = await tx
            .insert(serviceRequests)
            .values({
              restaurantId,
              tableId,
              orderId,
              requestType,
              status: "open",
              source,
              customerName,
              notes,
              assignedTo: resolvedAssignee,
            })
            .returning();

          return { status: 201 as const, body: created };
        });

        if (result.status === 201) {
          emitTenantEvent(app, restaurantId, "service-request:created", result.body);
        }

        res.status(result.status).json(result.body);
      } catch (error) {
        console.error("Create service request error:", error);
        res.status(500).json({ error: "Failed to create service request" });
      }
    }
  );

  // 5. Assign / reassign a staff member to a service request
  app.patch(
    "/api/restaurants/:restaurantId/service-requests/:requestId/assign",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("tables:update", "orders:update"),
    async (req, res) => {
      try {
        const { restaurantId, requestId } = req.params;
        const { assignedTo } = req.body ?? {};

        if (assignedTo === undefined) {
          return res.status(400).json({ error: "assignedTo is required (pass null to unassign)" });
        }
        if (assignedTo !== null && typeof assignedTo !== "string") {
          return res.status(400).json({ error: "assignedTo must be a string or null" });
        }

        const result = await withTransactionRetry(async (tx) => {
          if (assignedTo !== null) {
            const check = await validateRestaurantStaffMember(tx, restaurantId, assignedTo);
            if (!check.valid) {
              return { status: 400 as const, body: { error: check.error } };
            }
          }

          const [existing] = await tx
            .select()
            .from(serviceRequests)
            .where(
              and(eq(serviceRequests.id, requestId), eq(serviceRequests.restaurantId, restaurantId))
            )
            .limit(1);

          if (!existing) {
            return { status: 404 as const, body: { error: "Service request not found" } };
          }
          if (existing.status === "resolved" || existing.status === "cancelled") {
            return {
              status: 400 as const,
              body: { error: `Cannot assign a ${existing.status} service request` },
            };
          }

          const [updated] = await tx
            .update(serviceRequests)
            .set({ assignedTo, updatedAt: new Date() })
            .where(
              and(eq(serviceRequests.id, requestId), eq(serviceRequests.restaurantId, restaurantId))
            )
            .returning();

          return { status: 200 as const, previousStatus: existing.status, body: updated };
        });

        if (result.status === 200) {
          emitTenantEvent(app, restaurantId, "service-request:updated", {
            ...result.body,
            previousStatus: result.previousStatus,
          });
        }

        res.status(result.status).json(result.body);
      } catch (error) {
        console.error("Assign service request error:", error);
        res.status(500).json({ error: "Failed to assign service request" });
      }
    }
  );

  // 6. Acknowledge / Resolve / Cancel transitions with audit tracking
  async function handleStatusTransition(
    req: Request,
    nextStatus: "acknowledged" | "resolved" | "cancelled"
  ) {
    const { restaurantId, requestId } = req.params;
    const actorUserId = req.user?.userId;
    const resolutionNotes =
      typeof req.body?.resolutionNotes === "string" ? req.body.resolutionNotes : undefined;

    if (!actorUserId) {
      return { status: 401 as const, body: { error: "Authentication required" } };
    }

    return withTransactionRetry(async (tx) => {
      const actorCheck = await validateRestaurantStaffMember(tx, restaurantId, actorUserId);
      if (!actorCheck.valid) {
        return { status: 403 as const, body: { error: actorCheck.error } };
      }

      const [existing] = await tx
        .select()
        .from(serviceRequests)
        .where(
          and(eq(serviceRequests.id, requestId), eq(serviceRequests.restaurantId, restaurantId))
        )
        .limit(1);

      if (!existing) {
        return { status: 404 as const, body: { error: "Service request not found" } };
      }

      const transition = validateServiceRequestTransition(existing.status, nextStatus);
      if (!transition.valid) {
        return { status: 400 as const, body: { error: transition.error } };
      }

      const now = new Date();
      const updateFields: Partial<typeof serviceRequests.$inferInsert> = {
        status: nextStatus,
        updatedAt: now,
      };

      if (nextStatus === "acknowledged") {
        updateFields.acknowledgedBy = actorUserId;
        updateFields.acknowledgedAt = now;
        if (!existing.assignedTo) {
          updateFields.assignedTo = actorUserId;
        }
      } else if (nextStatus === "resolved") {
        updateFields.resolvedBy = actorUserId;
        updateFields.resolvedAt = now;
        if (resolutionNotes !== undefined) {
          updateFields.resolutionNotes = resolutionNotes;
        }
      } else if (nextStatus === "cancelled") {
        updateFields.cancelledBy = actorUserId;
        updateFields.cancelledAt = now;
        if (resolutionNotes !== undefined) {
          updateFields.resolutionNotes = resolutionNotes;
        }
      }

      const [updated] = await tx
        .update(serviceRequests)
        .set(updateFields)
        .where(
          and(eq(serviceRequests.id, requestId), eq(serviceRequests.restaurantId, restaurantId))
        )
        .returning();

      return { status: 200 as const, previousStatus: existing.status, body: updated };
    });
  }

  for (const action of ["acknowledge", "resolve", "cancel"] as const) {
    const targetStatus =
      action === "acknowledge" ? "acknowledged" : action === "resolve" ? "resolved" : "cancelled";

    app.patch(
      `/api/restaurants/:restaurantId/service-requests/:requestId/${action}`,
      authenticate,
      requireRestaurantAccess,
      requireActiveRestaurant,
      requirePermission("tables:update", "orders:update"),
      async (req, res) => {
        try {
          const { restaurantId } = req.params;
          const result = await handleStatusTransition(req, targetStatus);
          if (result.status === 200) {
            emitTenantEvent(app, restaurantId, "service-request:updated", {
              ...result.body,
              previousStatus: result.previousStatus,
            });
          }
          res.status(result.status).json(result.body);
        } catch (error) {
          console.error(`Service request ${action} error:`, error);
          res.status(500).json({ error: `Failed to ${action} service request` });
        }
      }
    );
  }

  // 7. Public QR endpoint for customer waiter calls & bill/water requests
  app.post("/api/public/qr/:token/service-requests", async (req, res) => {
    try {
      const { token } = req.params;
      const { requestType, orderId = null, customerName = null, notes = null } = req.body ?? {};

      if (!isValidServiceRequestType(requestType)) {
        return res.status(400).json({
          error: `requestType must be one of: ${SERVICE_REQUEST_TYPES.join(", ")}`,
        });
      }

      const [qrToken] = await db
        .select()
        .from(qrTokens)
        .where(and(eq(qrTokens.token, token), eq(qrTokens.isActive, true)))
        .limit(1);

      if (!qrToken) {
        return res.status(404).json({ error: "QR token not found or inactive" });
      }
      if (qrToken.expiresAt && new Date(qrToken.expiresAt) < new Date()) {
        return res.status(410).json({ error: "QR token has expired" });
      }

      const restaurantId = qrToken.restaurantId;

      const result = await withTransactionRetry(async (tx) => {
        let resolvedAssignee: string | null = null;
        if (qrToken.tableId) {
          const tableRows = await tx.execute(sql`
            SELECT "id", "assigned_server_id"
            FROM "dining_tables"
            WHERE "id" = ${qrToken.tableId} AND "restaurant_id" = ${restaurantId}
            FOR SHARE
          `);
          const tableRow = (
            tableRows.rows as Array<{ id: string; assigned_server_id: string | null }>
          )[0];
          if (tableRow?.assigned_server_id) {
            const check = await validateRestaurantStaffMember(
              tx,
              restaurantId,
              tableRow.assigned_server_id
            );
            if (check.valid) {
              resolvedAssignee = tableRow.assigned_server_id;
            }
          }
        }

        if (orderId) {
          const orderRows = await tx.execute(sql`
            SELECT "id"
            FROM "orders"
            WHERE "id" = ${orderId} AND "restaurant_id" = ${restaurantId}
            FOR SHARE
          `);
          if (orderRows.rows.length === 0) {
            return { status: 400 as const, body: { error: "Order does not belong to this restaurant" } };
          }
        }

        const [created] = await tx
          .insert(serviceRequests)
          .values({
            restaurantId,
            tableId: qrToken.tableId,
            orderId,
            qrTokenId: qrToken.id,
            requestType,
            status: "open",
            source: "qr",
            customerName,
            notes,
            assignedTo: resolvedAssignee,
          })
          .returning();

        return { status: 201 as const, body: created };
      });

      if (result.status === 201) {
        emitTenantEvent(app, restaurantId, "service-request:created", result.body);
      }

      res.status(result.status).json(result.body);
    } catch (error) {
      console.error("Public QR service request error:", error);
      res.status(500).json({ error: "Failed to submit service request" });
    }
  });

  // 8. Unified Waiter Dashboard snapshot endpoint
  app.get(
    "/api/restaurants/:restaurantId/waiter/dashboard",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("tables:read", "orders:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const currentUserId = req.user?.userId ?? null;
        const caps = await getSchemaCapabilities();

        const [tableRows, activeRequests, activeOrders] = await Promise.all([
          caps.hasWaiterTableColumns
            ? db
                .select({
                  table: diningTables,
                  serverFirstName: users.firstName,
                  serverLastName: users.lastName,
                  serverEmail: users.email,
                })
                .from(diningTables)
                .leftJoin(users, eq(diningTables.assignedServerId, users.id))
                .where(eq(diningTables.restaurantId, restaurantId))
                .orderBy(diningTables.number)
            : (
                await db
                  .select({
                    id: diningTables.id,
                    restaurantId: diningTables.restaurantId,
                    number: diningTables.number,
                    name: diningTables.name,
                    capacity: diningTables.capacity,
                    section: diningTables.section,
                    status: diningTables.status,
                    isActive: diningTables.isActive,
                    positionX: diningTables.positionX,
                    positionY: diningTables.positionY,
                    createdAt: diningTables.createdAt,
                    updatedAt: diningTables.updatedAt,
                  })
                  .from(diningTables)
                  .where(eq(diningTables.restaurantId, restaurantId))
                  .orderBy(diningTables.number)
              ).map((row) => ({
                table: { ...row, assignedServerId: null },
                serverFirstName: null,
                serverLastName: null,
                serverEmail: null,
              })),
          caps.hasServiceRequestsTable
            ? db
                .select({
                  request: serviceRequests,
                  tableNumber: diningTables.number,
                  tableName: diningTables.name,
                  tableSection: diningTables.section,
                  assigneeFirstName: users.firstName,
                  assigneeLastName: users.lastName,
                  assigneeEmail: users.email,
                })
                .from(serviceRequests)
                .leftJoin(diningTables, eq(serviceRequests.tableId, diningTables.id))
                .leftJoin(users, eq(serviceRequests.assignedTo, users.id))
                .where(
                  and(
                    eq(serviceRequests.restaurantId, restaurantId),
                    inArray(serviceRequests.status, ["open", "acknowledged"])
                  )
                )
                .orderBy(desc(serviceRequests.createdAt))
            : Promise.resolve([]),
          db
            .select(getOrderColumns(caps))
            .from(orders)
            .where(
              and(
                eq(orders.restaurantId, restaurantId),
                inArray(orders.status, ["pending", "confirmed", "preparing", "ready", "served"])
              )
            )
            .orderBy(desc(orders.createdAt)),
        ]);

        const tables = tableRows.map((row) => ({
          ...row.table,
          assignedServerName: formatStaffName(
            row.serverFirstName,
            row.serverLastName,
            row.serverEmail
          ),
          isAssignedToMe: !!currentUserId && row.table.assignedServerId === currentUserId,
        }));

        const requests = activeRequests.map((row) => ({
          ...row.request,
          tableNumber: row.tableNumber ?? null,
          tableName: row.tableName ?? null,
          tableSection: row.tableSection ?? null,
          assignedToName: formatStaffName(
            row.assigneeFirstName,
            row.assigneeLastName,
            row.assigneeEmail
          ),
        }));

        res.json({
          tables,
          assignedTables: tables.filter((t) => t.isAssignedToMe),
          serviceRequests: requests,
          liveOrders: activeOrders,
          summary: {
            assignedTablesCount: tables.filter((t) => t.isAssignedToMe).length,
            openRequestsCount: requests.filter((r) => r.status === "open").length,
            acknowledgedRequestsCount: requests.filter((r) => r.status === "acknowledged").length,
            myActiveRequestsCount: requests.filter(
              (r) => !!currentUserId && r.assignedTo === currentUserId
            ).length,
            readyOrdersCount: activeOrders.filter((o) => o.status === "ready").length,
          },
        });
      } catch (error) {
        console.error("Waiter dashboard error:", error);
        res.status(500).json({ error: "Failed to load waiter dashboard" });
      }
    }
  );
}
