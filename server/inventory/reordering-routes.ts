import type { Express } from "express";
import { and, asc, eq, ne } from "drizzle-orm";
import { db, withTransactionRetry } from "../db";
import {
  inventoryItems,
  restaurantFeatureAllowlist,
  supplierItems,
  suppliers,
} from "@shared/schema";
import {
  authenticate,
  requireActiveRestaurant,
  requirePermission,
  requireRestaurantAccess,
} from "../auth/middleware";
import { getSchemaCapabilities } from "../db-compat";
import { fromMinorUnits } from "@shared/math";
import {
  parseNonNegativeCostScale2,
  parsePositiveQtyScale2,
  PurchasingError,
} from "./purchasing";
import {
  computeReorderSuggestions,
  createDraftPurchaseOrdersFromSuggestionsInTx,
  upsertSupplierItemInTx,
} from "./reordering";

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

export function registerReorderingRoutes(app: Express): void {
  // List multi-supplier catalog entries for a restaurant (optionally filtered by inventoryItemId or supplierId)
  app.get(
    "/api/restaurants/:restaurantId/supplier-items",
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
        if (!caps.hasSupplierCatalogTable) {
          return res.json({ supplierItems: [] });
        }

        const conditions = [eq(supplierItems.restaurantId, restaurantId)];
        if (typeof req.query.inventoryItemId === "string" && req.query.inventoryItemId) {
          conditions.push(eq(supplierItems.inventoryItemId, req.query.inventoryItemId));
        }
        if (typeof req.query.supplierId === "string" && req.query.supplierId) {
          conditions.push(eq(supplierItems.supplierId, req.query.supplierId));
        }

        const rows = await db
          .select({
            id: supplierItems.id,
            restaurantId: supplierItems.restaurantId,
            supplierId: supplierItems.supplierId,
            inventoryItemId: supplierItems.inventoryItemId,
            vendorSku: supplierItems.vendorSku,
            unitPrice: supplierItems.unitPrice,
            minOrderQty: supplierItems.minOrderQty,
            leadTimeDays: supplierItems.leadTimeDays,
            isPreferred: supplierItems.isPreferred,
            isActive: supplierItems.isActive,
            notes: supplierItems.notes,
            createdAt: supplierItems.createdAt,
            updatedAt: supplierItems.updatedAt,
            supplierName: suppliers.name,
            supplierIsActive: suppliers.isActive,
            inventoryItemName: inventoryItems.name,
            inventoryUnit: inventoryItems.unit,
          })
          .from(supplierItems)
          .innerJoin(suppliers, eq(supplierItems.supplierId, suppliers.id))
          .innerJoin(inventoryItems, eq(supplierItems.inventoryItemId, inventoryItems.id))
          .where(and(...conditions))
          .orderBy(asc(inventoryItems.name), asc(suppliers.name));

        res.json({ supplierItems: rows });
      } catch (error) {
        console.error("List supplier items error:", error);
        res.status(500).json({ error: "Failed to load supplier catalog" });
      }
    }
  );

  // Create or upsert supplier catalog entry
  app.post(
    "/api/restaurants/:restaurantId/supplier-items",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("menu:create"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        if (!(await isInventoryEnabled(restaurantId))) {
          return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        }

        const {
          supplierId,
          inventoryItemId,
          vendorSku,
          unitPrice,
          minOrderQty,
          leadTimeDays,
          isPreferred,
          isActive,
          notes,
        } = req.body ?? {};

        if (!supplierId || !inventoryItemId || unitPrice === undefined || unitPrice === null) {
          return res.status(400).json({ error: "supplierId, inventoryItemId, and unitPrice are required" });
        }

        const saved = await withTransactionRetry((tx) =>
          upsertSupplierItemInTx(tx, {
            restaurantId,
            supplierId,
            inventoryItemId,
            vendorSku,
            unitPrice,
            minOrderQty,
            leadTimeDays,
            isPreferred,
            isActive,
            notes,
          })
        );

        res.status(201).json(saved);
      } catch (error: any) {
        if (error instanceof PurchasingError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        console.error("Create supplier item error:", error);
        res.status(500).json({ error: "Failed to save supplier catalog entry" });
      }
    }
  );

  // Update supplier catalog entry
  app.patch(
    "/api/restaurants/:restaurantId/supplier-items/:catalogId",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, catalogId } = req.params;
        if (!(await isInventoryEnabled(restaurantId))) {
          return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        }

        const caps = await getSchemaCapabilities();
        if (!caps.hasSupplierCatalogTable) {
          return res.status(503).json({ error: "Supplier catalog requires Migration 0013" });
        }

        const updated = await withTransactionRetry(async (tx) => {
          const [existing] = await tx
            .select()
            .from(supplierItems)
            .where(and(eq(supplierItems.id, catalogId), eq(supplierItems.restaurantId, restaurantId)));

          if (!existing) {
            throw new PurchasingError(404, "Supplier catalog entry not found");
          }

          const nextUnitPrice =
            req.body?.unitPrice !== undefined
              ? fromMinorUnits(parseNonNegativeCostScale2(req.body.unitPrice, "unitPrice"), 2)
              : existing.unitPrice;
          const nextMoq =
            req.body?.minOrderQty !== undefined
              ? fromMinorUnits(parsePositiveQtyScale2(req.body.minOrderQty, "minOrderQty"), 2)
              : existing.minOrderQty;
          const nextLead =
            req.body?.leadTimeDays !== undefined ? Number(req.body.leadTimeDays) : existing.leadTimeDays;
          if (!Number.isInteger(nextLead) || nextLead < 0) {
            throw new PurchasingError(400, "leadTimeDays must be a non-negative integer");
          }

          const nextPreferred =
            req.body?.isPreferred !== undefined ? Boolean(req.body.isPreferred) : existing.isPreferred;
          if (nextPreferred) {
            await tx
              .update(supplierItems)
              .set({ isPreferred: false, updatedAt: new Date() })
              .where(
                and(
                  eq(supplierItems.restaurantId, restaurantId),
                  eq(supplierItems.inventoryItemId, existing.inventoryItemId),
                  ne(supplierItems.id, catalogId)
                )
              );
          }

          const [row] = await tx
            .update(supplierItems)
            .set({
              vendorSku:
                req.body?.vendorSku !== undefined
                  ? typeof req.body.vendorSku === "string"
                    ? req.body.vendorSku.trim() || null
                    : null
                  : existing.vendorSku,
              unitPrice: nextUnitPrice,
              minOrderQty: nextMoq,
              leadTimeDays: nextLead,
              isPreferred: nextPreferred,
              isActive: req.body?.isActive !== undefined ? Boolean(req.body.isActive) : existing.isActive,
              notes:
                req.body?.notes !== undefined
                  ? typeof req.body.notes === "string"
                    ? req.body.notes.trim() || null
                    : null
                  : existing.notes,
              updatedAt: new Date(),
            })
            .where(and(eq(supplierItems.id, catalogId), eq(supplierItems.restaurantId, restaurantId)))
            .returning();

          return row;
        });

        res.json(updated);
      } catch (error: any) {
        if (error instanceof PurchasingError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        console.error("Update supplier item error:", error);
        res.status(500).json({ error: "Failed to update supplier catalog entry" });
      }
    }
  );

  // Delete supplier catalog entry
  app.delete(
    "/api/restaurants/:restaurantId/supplier-items/:catalogId",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("menu:delete"),
    async (req, res) => {
      try {
        const { restaurantId, catalogId } = req.params;
        if (!(await isInventoryEnabled(restaurantId))) {
          return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        }

        const caps = await getSchemaCapabilities();
        if (!caps.hasSupplierCatalogTable) {
          return res.status(503).json({ error: "Supplier catalog requires Migration 0013" });
        }

        const [deleted] = await db
          .delete(supplierItems)
          .where(and(eq(supplierItems.id, catalogId), eq(supplierItems.restaurantId, restaurantId)))
          .returning();

        if (!deleted) {
          return res.status(404).json({ error: "Supplier catalog entry not found" });
        }

        res.json({ deleted: true, id: catalogId });
      } catch (error) {
        console.error("Delete supplier item error:", error);
        res.status(500).json({ error: "Failed to delete supplier catalog entry" });
      }
    }
  );

  // Compute par-level reorder suggestions grouped by supplier
  app.get(
    "/api/restaurants/:restaurantId/reorder-suggestions",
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
          return res.status(503).json({ error: "Suppliers and purchasing require Migration 0006" });
        }

        const suggestions = await computeReorderSuggestions(db, restaurantId);
        res.json(suggestions);
      } catch (error) {
        console.error("Reorder suggestions error:", error);
        res.status(500).json({ error: "Failed to compute reorder suggestions" });
      }
    }
  );

  // One-click create draft POs from supplier-grouped reorder suggestions
  app.post(
    "/api/restaurants/:restaurantId/reorder-suggestions/create-pos",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("menu:create"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        if (!(await isInventoryEnabled(restaurantId))) {
          return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        }

        const caps = await getSchemaCapabilities();
        if (!caps.hasPurchasingTables) {
          return res.status(503).json({ error: "Suppliers and purchasing require Migration 0006" });
        }

        const supplierIds = Array.isArray(req.body?.supplierIds) ? req.body.supplierIds : undefined;
        const result = await withTransactionRetry((tx) =>
          createDraftPurchaseOrdersFromSuggestionsInTx(tx, {
            restaurantId,
            userId: req.user!.userId,
            supplierIds,
          })
        );

        res.status(result.createdPurchaseOrders.length > 0 ? 201 : 200).json(result);
      } catch (error: any) {
        if (error instanceof PurchasingError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        console.error("Create reorder POs error:", error);
        res.status(500).json({ error: "Failed to create draft purchase orders" });
      }
    }
  );
}
