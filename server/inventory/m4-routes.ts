import type { Express } from "express";
import { and, desc, eq } from "drizzle-orm";
import { db, withTransactionRetry } from "../db";
import {
  purchaseOrderDispatches,
  purchaseOrderInvoices,
  purchaseOrders,
  restaurantFeatureAllowlist,
} from "@shared/schema";
import {
  authenticate,
  requireActiveRestaurant,
  requirePermission,
  requireRestaurantAccess,
} from "../auth/middleware";
import { getSchemaCapabilities } from "../db-compat";
import { PurchasingError } from "./purchasing";
import {
  createPurchaseOrderInvoiceInTx,
  dispatchPurchaseOrderDryRunInTx,
  getInventoryControlSettings,
  getProcurementAnalytics,
  reviewPurchaseOrderInvoiceInTx,
  upsertInventoryControlSettingsInTx,
} from "./controls-and-analytics";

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

export function registerInventoryM4Routes(app: Express): void {
  // 1. Get / update restaurant-level stock guard & auto-86 settings
  app.get(
    "/api/restaurants/:restaurantId/inventory-controls",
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
        const settings = await getInventoryControlSettings(db, restaurantId);
        res.json(settings);
      } catch (error) {
        console.error("Get inventory controls error:", error);
        res.status(500).json({ error: "Failed to load inventory control settings" });
      }
    }
  );

  app.put(
    "/api/restaurants/:restaurantId/inventory-controls",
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
        const { lowStockWarningEnabled, outOfStockBlockingEnabled, auto86Enabled } = req.body ?? {};
        const updated = await withTransactionRetry((tx) =>
          upsertInventoryControlSettingsInTx(tx, {
            restaurantId,
            userId: req.user!.userId,
            lowStockWarningEnabled,
            outOfStockBlockingEnabled,
            auto86Enabled,
          })
        );
        res.json(updated);
      } catch (error: any) {
        if (error instanceof PurchasingError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        console.error("Update inventory controls error:", error);
        res.status(500).json({ error: "Failed to update inventory control settings" });
      }
    }
  );

  // 2. Procurement analytics (price variance, lead-time performance, purchase history)
  app.get(
    "/api/restaurants/:restaurantId/procurement-analytics",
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
        if (!caps.hasPurchasingTables) {
          return res.json({
            totalPriceVariance: "0.00",
            priceVarianceItems: [],
            leadTimePerformance: [],
            purchaseHistory: [],
          });
        }
        const analytics = await getProcurementAnalytics(db, restaurantId);
        res.json(analytics);
      } catch (error) {
        console.error("Procurement analytics error:", error);
        res.status(500).json({ error: "Failed to compute procurement analytics" });
      }
    }
  );

  // 3. PO Invoice-vs-receipt variance recording & review
  app.get(
    "/api/restaurants/:restaurantId/purchase-orders/:poId/invoices",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId, poId } = req.params;
        if (!(await isInventoryEnabled(restaurantId))) {
          return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        }
        const caps = await getSchemaCapabilities();
        if (!caps.hasInventoryControlTables) {
          return res.json({ invoices: [] });
        }
        const rows = await db
          .select()
          .from(purchaseOrderInvoices)
          .where(
            and(
              eq(purchaseOrderInvoices.restaurantId, restaurantId),
              eq(purchaseOrderInvoices.purchaseOrderId, poId)
            )
          )
          .orderBy(desc(purchaseOrderInvoices.createdAt));
        res.json({ invoices: rows });
      } catch (error) {
        console.error("List PO invoices error:", error);
        res.status(500).json({ error: "Failed to load PO invoices" });
      }
    }
  );

  app.post(
    "/api/restaurants/:restaurantId/purchase-orders/:poId/invoices",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("menu:create"),
    async (req, res) => {
      try {
        const { restaurantId, poId } = req.params;
        if (!(await isInventoryEnabled(restaurantId))) {
          return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        }
        const { invoiceNumber, invoiceDate, lines } = req.body ?? {};
        const created = await withTransactionRetry((tx) =>
          createPurchaseOrderInvoiceInTx(tx, {
            restaurantId,
            purchaseOrderId: poId,
            invoiceNumber,
            invoiceDate,
            lines,
            userId: req.user!.userId,
          })
        );
        res.status(201).json(created);
      } catch (error: any) {
        if (error instanceof PurchasingError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        if (error?.code === "23505") {
          return res.status(409).json({ error: "Invoice number already recorded for this purchase order" });
        }
        console.error("Create PO invoice error:", error);
        res.status(500).json({ error: "Failed to record PO invoice" });
      }
    }
  );

  app.patch(
    "/api/restaurants/:restaurantId/purchase-order-invoices/:invoiceId/review",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, invoiceId } = req.params;
        if (!(await isInventoryEnabled(restaurantId))) {
          return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        }
        const { reviewStatus, reviewNotes } = req.body ?? {};
        const updated = await withTransactionRetry((tx) =>
          reviewPurchaseOrderInvoiceInTx(tx, {
            restaurantId,
            invoiceId,
            reviewStatus,
            reviewNotes,
            userId: req.user!.userId,
          })
        );
        res.json(updated);
      } catch (error: any) {
        if (error instanceof PurchasingError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        console.error("Review PO invoice error:", error);
        res.status(500).json({ error: "Failed to review PO invoice" });
      }
    }
  );

  // 4. Dry-run & printable PO dispatch workflow
  app.get(
    "/api/restaurants/:restaurantId/purchase-orders/:poId/dispatch",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId, poId } = req.params;
        if (!(await isInventoryEnabled(restaurantId))) {
          return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        }
        const caps = await getSchemaCapabilities();
        if (!caps.hasInventoryControlTables) {
          return res.json({ dispatches: [] });
        }
        const [po] = await db
          .select({ id: purchaseOrders.id })
          .from(purchaseOrders)
          .where(and(eq(purchaseOrders.id, poId), eq(purchaseOrders.restaurantId, restaurantId)));
        if (!po) {
          return res.status(404).json({ error: "Purchase order not found" });
        }
        const rows = await db
          .select()
          .from(purchaseOrderDispatches)
          .where(
            and(
              eq(purchaseOrderDispatches.restaurantId, restaurantId),
              eq(purchaseOrderDispatches.purchaseOrderId, poId)
            )
          )
          .orderBy(desc(purchaseOrderDispatches.dispatchedAt));
        res.json({ dispatches: rows });
      } catch (error) {
        console.error("List PO dispatches error:", error);
        res.status(500).json({ error: "Failed to load PO dispatches" });
      }
    }
  );

  app.post(
    "/api/restaurants/:restaurantId/purchase-orders/:poId/dispatch",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, poId } = req.params;
        if (!(await isInventoryEnabled(restaurantId))) {
          return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        }
        const { channel, recipient, notes } = req.body ?? {};
        const result = await withTransactionRetry((tx) =>
          dispatchPurchaseOrderDryRunInTx(tx, {
            restaurantId,
            purchaseOrderId: poId,
            channel,
            recipient,
            notes,
            userId: req.user!.userId,
          })
        );
        res.status(201).json(result);
      } catch (error: any) {
        if (error instanceof PurchasingError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        console.error("Dispatch PO error:", error);
        res.status(500).json({ error: "Failed to dispatch purchase order" });
      }
    }
  );
}
