import type { Express } from "express";
import { and, eq, gte, inArray } from "drizzle-orm";
import { Server as SocketIOServer } from "socket.io";
import {
  categories,
  menuItems,
  orderItems,
  orders,
  orderStatusHistory,
} from "@shared/schema";
import {
  computeKdsPerformanceMetrics,
  inferItemCourse,
  KDS_COURSES,
  normalizeKitchenStation,
  ORDER_PRIORITIES,
  type KdsCourse,
  type OrderPriority,
} from "@shared/kds";
import { db } from "./db";
import { getOrderColumns, getSchemaCapabilities } from "./db-compat";
import {
  authenticate,
  requireActiveRestaurant,
  requirePermission,
  requireRestaurantAccess,
} from "./auth/middleware";
import { requireFeature } from "./auth/feature-gating";
import { getKitchenRoom, getOrderRoom, getTenantRoom } from "./auth/socket-auth";

export function userHasFullOrderUpdatePermission(user?: Express.Request["user"]): boolean {
  if (!user) return false;
  if (user.isSuperAdmin) return true;
  const perms = user.permissions || [];
  return (
    perms.includes("*") ||
    perms.includes("orders:*") ||
    perms.includes("orders:update")
  );
}

export function registerKdsRoutes(app: Express): void {
  // Update order KDS priority (normal | high | rush)
  app.patch(
    "/api/restaurants/:restaurantId/orders/:orderId/priority",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requireFeature("pos"),
    requirePermission("orders:update", "orders:update:status"),
    async (req, res) => {
      try {
        const { restaurantId, orderId } = req.params;
        const rawPriority = typeof req.body?.priority === "string"
          ? req.body.priority.trim().toLowerCase()
          : "";

        if (!ORDER_PRIORITIES.includes(rawPriority as OrderPriority)) {
          return res.status(400).json({
            error: `Invalid priority. Must be one of: ${ORDER_PRIORITIES.join(", ")}`,
          });
        }

        const caps = await getSchemaCapabilities();
        if (!caps.hasOrderPriority) {
          return res.status(409).json({
            error: "Order priority requires database migration 0017_kds_stations_and_priority.sql",
          });
        }

        const result = await db.transaction(async (tx) => {
          const txCaps = await getSchemaCapabilities(tx);
          const orderCols = getOrderColumns(txCaps);

          const [order] = await tx
            .select(orderCols)
            .from(orders)
            .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)))
            .for("update");

          if (!order) {
            return { errorStatus: 404 as const, errorBody: { error: "Order not found" } };
          }

          if (["completed", "cancelled"].includes(order.status || "")) {
            return {
              errorStatus: 400 as const,
              errorBody: { error: "Cannot change priority of completed or cancelled order" },
            };
          }

          const [updatedOrder] = await tx
            .update(orders)
            .set({
              priority: rawPriority,
              updatedAt: new Date(),
            })
            .where(eq(orders.id, orderId))
            .returning(orderCols);

          return { updatedOrder };
        });

        if ("errorStatus" in result && result.errorStatus) {
          return res.status(result.errorStatus).json(result.errorBody);
        }

        const io = app.get("io") as SocketIOServer | undefined;
        if (io && result.updatedOrder) {
          const payload = {
            orderId,
            restaurantId,
            priority: rawPriority,
            displayNumber: result.updatedOrder.displayNumber,
          };
          io.to(getTenantRoom(restaurantId)).emit("order:priority-changed", payload);
          io.to(getKitchenRoom(restaurantId)).emit("order:priority-changed", payload);
          io.to(getOrderRoom(orderId)).emit("order:priority-changed", payload);
        }

        res.json({ message: "Order priority updated", order: result.updatedOrder });
      } catch (error) {
        console.error("Update order priority error:", error);
        res.status(500).json({ error: "Failed to update order priority" });
      }
    }
  );

  // Mark all active items for a specific kitchen station ready on an order (atomic & idempotent)
  app.post(
    "/api/restaurants/:restaurantId/orders/:orderId/stations/:station/ready",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requireFeature("pos"),
    requirePermission("orders:update", "orders:update:status"),
    async (req, res) => {
      try {
        const { restaurantId, orderId, station } = req.params;
        const normalizedStation = normalizeKitchenStation(station);
        if (!station?.trim() || normalizedStation === "all") {
          return res.status(400).json({ error: "A specific kitchen station is required" });
        }

        const caps = await getSchemaCapabilities();
        const result = await db.transaction(async (tx) => {
          const [order] = await tx
            .select({
              id: orders.id,
              status: orders.status,
              displayNumber: orders.displayNumber,
            })
            .from(orders)
            .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)))
            .for("update");

          if (!order) {
            return { errorStatus: 404 as const, errorBody: { error: "Order not found" } };
          }

          if (["completed", "cancelled"].includes(order.status || "")) {
            return {
              errorStatus: 400 as const,
              errorBody: { error: "Cannot modify completed or cancelled order" },
            };
          }

          const items = await tx
            .select({
              id: orderItems.id,
              status: orderItems.status,
              ...(caps.hasMenuItemKitchenStation ? { kitchenStation: menuItems.kitchenStation } : {}),
            })
            .from(orderItems)
            .leftJoin(menuItems, eq(orderItems.menuItemId, menuItems.id))
            .where(eq(orderItems.orderId, orderId));

          const targetItemIds = items
            .filter((item) => {
              const itemStation = normalizeKitchenStation((item as any).kitchenStation);
              return (
                itemStation === normalizedStation &&
                !["ready", "served", "cancelled"].includes(item.status || "")
              );
            })
            .map((item) => item.id);

          if (targetItemIds.length === 0) {
            return { updatedItems: [] as any[] };
          }

          const now = new Date();
          const updatedItems = await tx
            .update(orderItems)
            .set({
              status: "ready",
              preparedAt: now,
              updatedAt: now,
            })
            .where(and(eq(orderItems.orderId, orderId), inArray(orderItems.id, targetItemIds)))
            .returning();

          return { updatedItems };
        });

        if ("errorStatus" in result && result.errorStatus) {
          return res.status(result.errorStatus).json(result.errorBody);
        }

        const io = app.get("io") as SocketIOServer | undefined;
        if (io && result.updatedItems.length > 0) {
          for (const item of result.updatedItems) {
            const payload = {
              orderId,
              restaurantId,
              itemId: item.id,
              station: normalizedStation,
              status: item.status,
              item,
            };
            io.to(getTenantRoom(restaurantId)).emit("order:item-updated", payload);
            io.to(getKitchenRoom(restaurantId)).emit("order:item-updated", payload);
            io.to(getOrderRoom(orderId)).emit("order:item-updated", payload);
          }
        }

        res.json({
          message: "Station items marked ready",
          station: normalizedStation,
          updatedCount: result.updatedItems.length,
          items: result.updatedItems,
        });
      } catch (error) {
        console.error("Station bump ready error:", error);
        res.status(500).json({ error: "Failed to mark station items ready" });
      }
    }
  );

  const handleCourseAction = async (
    req: Parameters<Express["post"]>[1] extends (...args: any) => any ? any : never,
    res: any,
    action: "hold" | "fire"
  ) => {
    try {
      const { restaurantId, orderId, course } = req.params;
      const normalizedCourse = (course || "").trim().toLowerCase() as KdsCourse;
      if (!KDS_COURSES.includes(normalizedCourse)) {
        return res.status(400).json({
          error: `Invalid course. Must be one of: ${KDS_COURSES.join(", ")}`,
        });
      }

      const result = await db.transaction(async (tx) => {
        const [order] = await tx
          .select({ id: orders.id, status: orders.status })
          .from(orders)
          .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)))
          .for("update");

        if (!order) {
          return { errorStatus: 404 as const, errorBody: { error: "Order not found" } };
        }
        if (["completed", "cancelled", "served"].includes(order.status || "")) {
          return {
            errorStatus: 400 as const,
            errorBody: { error: `Cannot ${action} course on ${order.status} order` },
          };
        }

        const rows = await tx
          .select({
            id: orderItems.id,
            status: orderItems.status,
            sentToKitchenAt: orderItems.sentToKitchenAt,
            notes: orderItems.notes,
            tags: menuItems.tags,
            categoryName: categories.name,
          })
          .from(orderItems)
          .leftJoin(menuItems, eq(orderItems.menuItemId, menuItems.id))
          .leftJoin(categories, eq(menuItems.categoryId, categories.id))
          .where(eq(orderItems.orderId, orderId));

        const targetIds = rows
          .filter((row) => {
            const itemCourse = inferItemCourse({
              categoryName: row.categoryName,
              tags: row.tags,
              notes: row.notes,
            });
            if (itemCourse !== normalizedCourse) return false;
            if (action === "hold") {
              return (row.status || "pending") === "pending";
            }
            return row.status === "held" || (row.status === "pending" && !row.sentToKitchenAt);
          })
          .map((row) => row.id);

        if (targetIds.length === 0) {
          return { updatedItems: [] as any[] };
        }

        const now = new Date();
        const updatedItems = await tx
          .update(orderItems)
          .set(
            action === "hold"
              ? { status: "held", sentToKitchenAt: null, updatedAt: now }
              : { status: "pending", sentToKitchenAt: now, updatedAt: now }
          )
          .where(and(eq(orderItems.orderId, orderId), inArray(orderItems.id, targetIds)))
          .returning();

        return { updatedItems };
      });

      if ("errorStatus" in result && result.errorStatus) {
        return res.status(result.errorStatus).json(result.errorBody);
      }

      const io = app.get("io") as SocketIOServer | undefined;
      if (io && result.updatedItems.length > 0) {
        for (const item of result.updatedItems) {
          const payload = {
            orderId,
            restaurantId,
            itemId: item.id,
            course: normalizedCourse,
            status: item.status,
            item,
          };
          io.to(getTenantRoom(restaurantId)).emit("order:item-updated", payload);
          io.to(getKitchenRoom(restaurantId)).emit("order:item-updated", payload);
          io.to(getOrderRoom(orderId)).emit("order:item-updated", payload);
        }
      }

      res.json({
        message: action === "hold" ? "Course placed on hold" : "Course fired to kitchen",
        course: normalizedCourse,
        updatedCount: result.updatedItems.length,
        items: result.updatedItems,
      });
    } catch (error) {
      console.error(`Course ${action} error:`, error);
      res.status(500).json({ error: `Failed to ${action} course` });
    }
  };

  // Hold or fire a course (starter | main | dessert | beverage)
  app.post(
    "/api/restaurants/:restaurantId/orders/:orderId/courses/:course/hold",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requireFeature("pos"),
    requirePermission("orders:update", "orders:update:status"),
    (req, res) => handleCourseAction(req, res, "hold")
  );

  app.post(
    "/api/restaurants/:restaurantId/orders/:orderId/courses/:course/fire",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requireFeature("pos"),
    requirePermission("orders:update", "orders:update:status"),
    (req, res) => handleCourseAction(req, res, "fire")
  );

  // Expediter / Runner handoff: ready -> served (atomic across order & items)
  app.post(
    "/api/restaurants/:restaurantId/orders/:orderId/handoff",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requireFeature("pos"),
    requirePermission("orders:update", "orders:update:status"),
    async (req, res) => {
      try {
        const { restaurantId, orderId } = req.params;
        const userId = req.user!.userId;
        const notes = typeof req.body?.notes === "string" ? req.body.notes.trim() : "";

        const result = await db.transaction(async (tx) => {
          const txCaps = await getSchemaCapabilities(tx);
          const orderCols = getOrderColumns(txCaps);

          const [order] = await tx
            .select(orderCols)
            .from(orders)
            .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)))
            .for("update");

          if (!order) {
            return { errorStatus: 404 as const, errorBody: { error: "Order not found" } };
          }

          if (order.status === "served") {
            return { updatedOrder: order, updatedItems: [] as any[], alreadyServed: true };
          }

          if (order.status !== "ready") {
            return {
              errorStatus: 400 as const,
              errorBody: { error: `Order must be ready before runner handoff (current: ${order.status})` },
            };
          }

          const now = new Date();
          const existingItems = await tx
            .select({ id: orderItems.id, status: orderItems.status })
            .from(orderItems)
            .where(eq(orderItems.orderId, orderId));

          const servableIds = existingItems
            .filter((i) => !["cancelled", "served"].includes(i.status || ""))
            .map((i) => i.id);

          const updatedItems =
            servableIds.length > 0
              ? await tx
                  .update(orderItems)
                  .set({ status: "served", servedAt: now, updatedAt: now })
                  .where(and(eq(orderItems.orderId, orderId), inArray(orderItems.id, servableIds)))
                  .returning()
              : [];

          const [updatedOrder] = await tx
            .update(orders)
            .set({ status: "served", updatedAt: now })
            .where(eq(orders.id, orderId))
            .returning(orderCols);

          await tx.insert(orderStatusHistory).values({
            orderId,
            userId,
            fromStatus: "ready",
            toStatus: "served",
            notes: notes || "Expediter/runner handoff",
          });

          return { updatedOrder, updatedItems, alreadyServed: false };
        });

        if ("errorStatus" in result && result.errorStatus) {
          return res.status(result.errorStatus).json(result.errorBody);
        }

        const io = app.get("io") as SocketIOServer | undefined;
        if (io && result.updatedOrder && !result.alreadyServed) {
          const statusPayload = {
            orderId,
            fromStatus: "ready",
            toStatus: "served",
            displayNumber: result.updatedOrder.displayNumber,
          };
          io.to(getTenantRoom(restaurantId)).emit("order:status-changed", statusPayload);
          io.to(getKitchenRoom(restaurantId)).emit("order:status-changed", statusPayload);
          io.to(getOrderRoom(orderId)).emit("order:status-changed", statusPayload);
        }

        res.json({
          message: "Order handed off to runner/server",
          order: result.updatedOrder,
          servedItemsCount: result.updatedItems.length,
        });
      } catch (error) {
        console.error("Expediter handoff error:", error);
        res.status(500).json({ error: "Failed to complete runner handoff" });
      }
    }
  );

  // Kitchen prep-time and throughput metrics using order_items timestamps
  app.get(
    "/api/restaurants/:restaurantId/kds/metrics",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requireFeature("pos"),
    requirePermission("orders:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const parsedHours = Number(req.query.windowHours);
        const windowHours =
          Number.isFinite(parsedHours) && parsedHours >= 1 && parsedHours <= 168
            ? Math.floor(parsedHours)
            : 24;
        const since = new Date(Date.now() - windowHours * 3600 * 1000);

        const caps = await getSchemaCapabilities();

        const recentOrders = await db
          .select({
            id: orders.id,
            status: orders.status,
            createdAt: orders.createdAt,
            completedAt: orders.completedAt,
          })
          .from(orders)
          .where(and(eq(orders.restaurantId, restaurantId), gte(orders.createdAt, since)));

        const orderIds = recentOrders.map((o) => o.id);
        const recentItems =
          orderIds.length > 0
            ? await db
                .select({
                  status: orderItems.status,
                  quantity: orderItems.quantity,
                  createdAt: orderItems.createdAt,
                  sentToKitchenAt: orderItems.sentToKitchenAt,
                  preparedAt: orderItems.preparedAt,
                  servedAt: orderItems.servedAt,
                  ...(caps.hasMenuItemKitchenStation
                    ? { kitchenStation: menuItems.kitchenStation }
                    : {}),
                })
                .from(orderItems)
                .leftJoin(menuItems, eq(orderItems.menuItemId, menuItems.id))
                .where(inArray(orderItems.orderId, orderIds))
            : [];

        const metrics = computeKdsPerformanceMetrics(recentOrders, recentItems, windowHours);
        res.json({ metrics });
      } catch (error) {
        console.error("Get KDS metrics error:", error);
        res.status(500).json({ error: "Failed to load kitchen metrics" });
      }
    }
  );
}
