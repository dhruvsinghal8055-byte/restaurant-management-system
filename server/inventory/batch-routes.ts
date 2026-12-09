import type { Express } from "express";
import { and, asc, desc, eq } from "drizzle-orm";
import { db, withTransactionRetry } from "../db";
import {
  inventoryBatches,
  inventoryBatchMovements,
  inventoryItems,
  purchaseOrders,
  restaurantFeatureAllowlist,
  suppliers,
} from "@shared/schema";
import {
  authenticate,
  requireActiveRestaurant,
  requirePermission,
  requireRestaurantAccess,
} from "../auth/middleware";
import { getSchemaCapabilities } from "../db-compat";
import {
  getExpiryWarningDays,
  isBatchExpired,
  setExpiryWarningDays,
  syncExpiryAlertsInTx,
} from "./batches";

async function isInventoryEnabled(restaurantId: string): Promise<boolean> {
  const [feature] = await db
    .select()
    .from(restaurantFeatureAllowlist)
    .where(
      and(
        eq(restaurantFeatureAllowlist.restaurantId, restaurantId),
        eq(restaurantFeatureAllowlist.featureKey, "inventory_management"),
        eq(restaurantFeatureAllowlist.isEnabled, true)
      )
    );
  return !!feature;
}

export function registerBatchRoutes(app: Express): void {
  // List inventory batches with traceability and expiry status
  app.get(
    "/api/restaurants/:restaurantId/inventory-batches",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        if (!(await isInventoryEnabled(restaurantId))) {
          return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        }

        const caps = await getSchemaCapabilities();
        if (!caps.hasInventoryBatchTables) {
          return res.json({ batches: [], expiryWarningDays: 7 });
        }

        const warningDays = await getExpiryWarningDays(db, restaurantId);
        // Safe on-read expiry alert sync
        await db.transaction((tx) => syncExpiryAlertsInTx(tx, restaurantId));

        const conditions = [eq(inventoryBatches.restaurantId, restaurantId)];
        if (typeof req.query.inventoryItemId === "string" && req.query.inventoryItemId) {
          conditions.push(eq(inventoryBatches.inventoryItemId, req.query.inventoryItemId));
        }

        const rows = await db
          .select({
            batch: inventoryBatches,
            itemName: inventoryItems.name,
            itemUnit: inventoryItems.unit,
            supplierName: suppliers.name,
            poNumber: purchaseOrders.poNumber,
          })
          .from(inventoryBatches)
          .innerJoin(inventoryItems, eq(inventoryBatches.inventoryItemId, inventoryItems.id))
          .leftJoin(suppliers, eq(inventoryBatches.supplierId, suppliers.id))
          .leftJoin(purchaseOrders, eq(inventoryBatches.purchaseOrderId, purchaseOrders.id))
          .where(and(...conditions))
          .orderBy(asc(inventoryBatches.expiryDate), asc(inventoryBatches.receivedAt));

        const nowMs = Date.now();
        const windowEndMs = nowMs + warningDays * 24 * 60 * 60 * 1000;
        const statusFilter = typeof req.query.status === "string" ? req.query.status : "all";

        const enriched = rows
          .map((r) => {
            const rem = Number(r.batch.remainingQuantity);
            const expired = rem > 0 && isBatchExpired(r.batch.expiryDate, nowMs);
            const expMs = r.batch.expiryDate ? new Date(r.batch.expiryDate).getTime() : null;
            const expiringSoon =
              rem > 0 && !expired && expMs !== null && Number.isFinite(expMs) && expMs <= windowEndMs;

            return {
              ...r.batch,
              itemName: r.itemName,
              itemUnit: r.itemUnit,
              supplierName: r.supplierName ?? null,
              poNumber: r.poNumber ?? null,
              isExpired: expired,
              isExpiringSoon: expiringSoon,
              isDepleted: rem <= 0,
            };
          })
          .filter((b) => {
            if (statusFilter === "active") return !b.isDepleted && !b.isExpired;
            if (statusFilter === "expiring") return b.isExpiringSoon;
            if (statusFilter === "expired") return b.isExpired;
            if (statusFilter === "depleted") return b.isDepleted;
            return true;
          });

        res.json({ batches: enriched, expiryWarningDays: warningDays });
      } catch (error) {
        console.error("List inventory batches error:", error);
        res.status(500).json({ error: "Failed to load inventory batches" });
      }
    }
  );

  // Get movement ledger for a specific batch
  app.get(
    "/api/restaurants/:restaurantId/inventory-batches/:batchId/movements",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId, batchId } = req.params;
        if (!(await isInventoryEnabled(restaurantId))) {
          return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        }

        const caps = await getSchemaCapabilities();
        if (!caps.hasInventoryBatchTables) {
          return res.json({ movements: [] });
        }

        const [batch] = await db
          .select()
          .from(inventoryBatches)
          .where(and(eq(inventoryBatches.id, batchId), eq(inventoryBatches.restaurantId, restaurantId)))
          .limit(1);

        if (!batch) {
          return res.status(404).json({ error: "Batch not found" });
        }

        const movements = await db
          .select()
          .from(inventoryBatchMovements)
          .where(
            and(
              eq(inventoryBatchMovements.restaurantId, restaurantId),
              eq(inventoryBatchMovements.batchId, batchId)
            )
          )
          .orderBy(desc(inventoryBatchMovements.createdAt));

        res.json({ batch, movements });
      } catch (error) {
        console.error("Get batch movements error:", error);
        res.status(500).json({ error: "Failed to load batch movements" });
      }
    }
  );

  // Get / update expiry warning window
  app.get(
    "/api/restaurants/:restaurantId/inventory-expiry-settings",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        if (!(await isInventoryEnabled(restaurantId))) {
          return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        }
        const expiryWarningDays = await getExpiryWarningDays(db, restaurantId);
        res.json({ expiryWarningDays });
      } catch (error) {
        console.error("Get expiry settings error:", error);
        res.status(500).json({ error: "Failed to load expiry settings" });
      }
    }
  );

  app.put(
    "/api/restaurants/:restaurantId/inventory-expiry-settings",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        if (!(await isInventoryEnabled(restaurantId))) {
          return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        }

        const days = Number(req.body?.expiryWarningDays);
        if (!Number.isInteger(days) || days < 0 || days > 365) {
          return res.status(400).json({ error: "expiryWarningDays must be an integer between 0 and 365" });
        }

        const caps = await getSchemaCapabilities();
        await withTransactionRetry(async (tx) => {
          await setExpiryWarningDays(tx, restaurantId, days);
          if (caps.hasInventoryBatchTables) {
            await syncExpiryAlertsInTx(tx, restaurantId);
          }
        });

        res.json({ expiryWarningDays: days });
      } catch (error) {
        console.error("Update expiry settings error:", error);
        res.status(500).json({ error: "Failed to update expiry settings" });
      }
    }
  );

  // Explicit/scheduled trigger to sync expiry alerts
  app.post(
    "/api/restaurants/:restaurantId/inventory-alerts/sync-expiry",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        if (!(await isInventoryEnabled(restaurantId))) {
          return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        }

        const caps = await getSchemaCapabilities();
        if (!caps.hasInventoryBatchTables) {
          return res.json({ activeAlerts: 0 });
        }

        const result = await withTransactionRetry((tx) => syncExpiryAlertsInTx(tx, restaurantId));
        res.json(result);
      } catch (error) {
        console.error("Sync expiry alerts error:", error);
        res.status(500).json({ error: "Failed to sync expiry alerts" });
      }
    }
  );
}
