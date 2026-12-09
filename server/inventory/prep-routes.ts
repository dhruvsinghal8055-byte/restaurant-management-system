import type { Express } from "express";
import { and, asc, desc, eq } from "drizzle-orm";
import { db, withTransactionRetry } from "../db";
import {
  inventoryItems,
  prepProductionIngredients,
  prepProductionLogs,
  prepRecipes,
  prepRecipeIngredients,
  restaurantFeatureAllowlist,
} from "@shared/schema";
import {
  authenticate,
  requireActiveRestaurant,
  requirePermission,
  requireRestaurantAccess,
} from "../auth/middleware";
import { getSchemaCapabilities } from "../db-compat";
import {
  estimatePrepRecipeCost,
  PrepRecipeError,
  producePrepBatchInTx,
  upsertPrepRecipeInTx,
} from "./prep-recipes";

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

export function registerPrepRoutes(app: Express): void {
  // List prep recipes with ingredient BOM & rolled-up cost estimates
  app.get(
    "/api/restaurants/:restaurantId/prep-recipes",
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
        if (!caps.hasPrepRecipeTables) {
          return res.json({ prepRecipes: [] });
        }

        const recipes = await db
          .select({
            recipe: prepRecipes,
            targetItemName: inventoryItems.name,
            targetItemUnit: inventoryItems.unit,
            targetCurrentStock: inventoryItems.currentStock,
            targetCostPerUnit: inventoryItems.costPerUnit,
          })
          .from(prepRecipes)
          .innerJoin(inventoryItems, eq(prepRecipes.targetInventoryItemId, inventoryItems.id))
          .where(eq(prepRecipes.restaurantId, restaurantId))
          .orderBy(asc(prepRecipes.name));

        const allIngs = await db
          .select()
          .from(prepRecipeIngredients)
          .where(eq(prepRecipeIngredients.restaurantId, restaurantId));

        const ingsByRecipe = new Map<string, any[]>();
        for (const ing of allIngs) {
          const list = ingsByRecipe.get(ing.prepRecipeId) ?? [];
          list.push(ing);
          ingsByRecipe.set(ing.prepRecipeId, list);
        }

        const enriched = await Promise.all(
          recipes.map(async (r) => {
            const ings = ingsByRecipe.get(r.recipe.id) ?? [];
            const costSummary = await estimatePrepRecipeCost(db, restaurantId, r.recipe, ings);
            return {
              ...r.recipe,
              targetItemName: r.targetItemName,
              targetItemUnit: r.targetItemUnit,
              targetCurrentStock: r.targetCurrentStock,
              targetCostPerUnit: r.targetCostPerUnit,
              totalBatchCost: costSummary.totalBatchCost,
              expectedUnitCost: costSummary.expectedUnitCost,
              ingredients: costSummary.ingredients,
            };
          })
        );

        res.json({ prepRecipes: enriched });
      } catch (error) {
        console.error("List prep recipes error:", error);
        res.status(500).json({ error: "Failed to load prep recipes" });
      }
    }
  );

  // Create or update a prep recipe
  app.post(
    "/api/restaurants/:restaurantId/prep-recipes",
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
          targetInventoryItemId,
          name,
          expectedYield,
          yieldUnit,
          shelfLifeDays,
          notes,
          isActive,
          ingredients,
        } = req.body ?? {};

        const result = await withTransactionRetry((tx) =>
          upsertPrepRecipeInTx(tx, {
            restaurantId,
            targetInventoryItemId,
            name,
            expectedYield,
            yieldUnit,
            shelfLifeDays: shelfLifeDays !== undefined && shelfLifeDays !== "" && shelfLifeDays !== null
              ? Number(shelfLifeDays)
              : null,
            notes,
            isActive,
            ingredients,
          })
        );

        res.status(201).json(result);
      } catch (error: any) {
        if (error instanceof PrepRecipeError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        console.error("Save prep recipe error:", error);
        res.status(500).json({ error: "Failed to save prep recipe" });
      }
    }
  );

  // Delete a prep recipe
  app.delete(
    "/api/restaurants/:restaurantId/prep-recipes/:prepRecipeId",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("menu:delete"),
    async (req, res) => {
      try {
        const { restaurantId, prepRecipeId } = req.params;
        if (!(await isInventoryEnabled(restaurantId))) {
          return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        }

        const caps = await getSchemaCapabilities();
        if (!caps.hasPrepRecipeTables) {
          return res.status(503).json({ error: "Prep recipes require Migration 0015" });
        }

        const [deleted] = await db
          .delete(prepRecipes)
          .where(and(eq(prepRecipes.id, prepRecipeId), eq(prepRecipes.restaurantId, restaurantId)))
          .returning();

        if (!deleted) {
          return res.status(404).json({ error: "Prep recipe not found" });
        }

        res.json({ deleted: true, id: prepRecipeId });
      } catch (error) {
        console.error("Delete prep recipe error:", error);
        res.status(500).json({ error: "Failed to delete prep recipe" });
      }
    }
  );

  // Produce a prep batch (atomic raw deduction + FEFO + yield variance + prepared batch creation)
  app.post(
    "/api/restaurants/:restaurantId/prep-recipes/:prepRecipeId/produce",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, prepRecipeId } = req.params;
        if (!(await isInventoryEnabled(restaurantId))) {
          return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        }

        const rawKey = req.get("Idempotency-Key") ?? req.body?.idempotencyKey ?? null;
        const idempotencyKey = typeof rawKey === "string" && rawKey.trim() ? rawKey.trim() : null;
        const { scaleFactor, actualYield, batchNumber, expiryDate, notes } = req.body ?? {};

        const result = await withTransactionRetry((tx) =>
          producePrepBatchInTx(tx, {
            restaurantId,
            prepRecipeId,
            userId: req.user?.userId ?? null,
            scaleFactor,
            actualYield,
            batchNumber,
            expiryDate,
            notes,
            idempotencyKey,
          })
        );

        res.status(result.duplicate ? 200 : 201).json(result);
      } catch (error: any) {
        if (error instanceof PrepRecipeError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        if (error?.code === "23505") {
          return res.status(409).json({ error: "Duplicate idempotency key for prep production" });
        }
        console.error("Produce prep batch error:", error);
        res.status(500).json({ error: "Failed to produce prep batch" });
      }
    }
  );

  // List prep production logs with yield variance & traceability
  app.get(
    "/api/restaurants/:restaurantId/prep-productions",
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
        if (!caps.hasPrepRecipeTables) {
          return res.json({ productions: [] });
        }

        const logs = await db
          .select({
            log: prepProductionLogs,
            recipeName: prepRecipes.name,
            targetItemName: inventoryItems.name,
            targetItemUnit: inventoryItems.unit,
          })
          .from(prepProductionLogs)
          .innerJoin(prepRecipes, eq(prepProductionLogs.prepRecipeId, prepRecipes.id))
          .innerJoin(inventoryItems, eq(prepProductionLogs.targetInventoryItemId, inventoryItems.id))
          .where(eq(prepProductionLogs.restaurantId, restaurantId))
          .orderBy(desc(prepProductionLogs.producedAt));

        const ingLogs = await db
          .select()
          .from(prepProductionIngredients)
          .where(eq(prepProductionIngredients.restaurantId, restaurantId));

        const ingByLog = new Map<string, any[]>();
        for (const il of ingLogs) {
          const list = ingByLog.get(il.prepProductionLogId) ?? [];
          list.push(il);
          ingByLog.set(il.prepProductionLogId, list);
        }

        res.json({
          productions: logs.map((r) => ({
            ...r.log,
            recipeName: r.recipeName,
            targetItemName: r.targetItemName,
            targetItemUnit: r.targetItemUnit,
            ingredients: ingByLog.get(r.log.id) ?? [],
          })),
        });
      } catch (error) {
        console.error("List prep productions error:", error);
        res.status(500).json({ error: "Failed to load prep productions" });
      }
    }
  );
}
