/**
 * Prep Recipes & Sub-Recipe Production Service
 *
 * Manages prepared-item bills of materials (prep_recipes + prep_recipe_ingredients),
 * exact BigInt scale-2 cost roll-ups (incorporating live FEFO batch costs when
 * available), atomic batch production with deterministic locking, idempotency,
 * yield variance / loss tracking, and full batch traceability.
 */
import crypto from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import {
  inventoryBatches,
  inventoryBatchMovements,
  inventoryItems,
  prepProductionIngredients,
  prepProductionLogs,
  prepRecipes,
  prepRecipeIngredients,
} from "@shared/schema";
import { fromMinorUnits } from "@shared/math";
import {
  areUnitsCompatible,
  convertInventoryQuantityScale2,
  InventoryUnitError,
} from "@shared/inventory-units";
import { getInventoryItemColumns, getSchemaCapabilities } from "../db-compat";
import {
  insertInventoryTransactionCompat,
  parseStockUnits,
  syncInventoryAlertsInTx,
} from "./deduction";
import {
  computeLineTotalMinor,
  parseNonNegativeCostScale2,
  parsePositiveQtyScale2,
} from "./purchasing";
import { consumeBatchesFefoInTx, planFefoDeduction, syncExpiryAlertsInTx } from "./batches";

export class PrepRecipeError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "PrepRecipeError";
    this.statusCode = statusCode;
  }
}

export function computeScaledQtyMinor2(baseQtyMinor2: bigint, scaleFactorMinor2: bigint): bigint {
  // Both are scale 2; product is scale 4 -> round half-up to scale 2
  const scaled = (baseQtyMinor2 * scaleFactorMinor2 + BigInt(50)) / BigInt(100);
  return scaled;
}

export function computeUnitCostFromTotalMinor2(totalCostMinor2: bigint, yieldMinor2: bigint): bigint {
  if (yieldMinor2 <= BigInt(0)) {
    throw new PrepRecipeError(400, "Yield must be greater than zero");
  }
  return (totalCostMinor2 * BigInt(100) + yieldMinor2 / BigInt(2)) / yieldMinor2;
}

export function computeYieldVariance(expectedMinor2: bigint, actualMinor2: bigint): {
  expectedYield: string;
  actualYield: string;
  yieldVariance: string;
  productionLossQty: string;
} {
  const varianceMinor2 = actualMinor2 - expectedMinor2;
  const lossMinor2 = expectedMinor2 > actualMinor2 ? expectedMinor2 - actualMinor2 : BigInt(0);
  return {
    expectedYield: fromMinorUnits(expectedMinor2, 2),
    actualYield: fromMinorUnits(actualMinor2, 2),
    yieldVariance: fromMinorUnits(varianceMinor2, 2),
    productionLossQty: fromMinorUnits(lossMinor2, 2),
  };
}

export function generatePrepBatchNumber(): string {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  const rand = crypto.randomBytes(2).toString("hex").toUpperCase();
  return `PREP-${y}${m}${d}-${rand}`;
}

export interface PrepIngredientInput {
  inventoryItemId: string;
  quantity: string | number;
  unit: string;
  notes?: string | null;
}

export async function upsertPrepRecipeInTx(
  tx: any,
  params: {
    restaurantId: string;
    targetInventoryItemId: string;
    name: string;
    expectedYield: string | number;
    yieldUnit: string;
    shelfLifeDays?: number | null;
    notes?: string | null;
    isActive?: boolean;
    ingredients: PrepIngredientInput[];
  }
) {
  const caps = await getSchemaCapabilities(tx);
  if (!caps.hasPrepRecipeTables) {
    throw new PrepRecipeError(503, "Prep recipes require Migration 0015");
  }

  const cleanName = typeof params.name === "string" ? params.name.trim() : "";
  if (!cleanName) throw new PrepRecipeError(400, "Prep recipe name is required");
  if (!params.targetInventoryItemId) {
    throw new PrepRecipeError(400, "targetInventoryItemId is required");
  }
  if (!Array.isArray(params.ingredients) || params.ingredients.length === 0) {
    throw new PrepRecipeError(400, "At least one raw ingredient is required");
  }

  const expectedYieldMinor2 = parsePositiveQtyScale2(params.expectedYield, "expectedYield");
  const cleanYieldUnit = String(params.yieldUnit || "").trim();
  if (!cleanYieldUnit) throw new PrepRecipeError(400, "yieldUnit is required");

  if (params.shelfLifeDays !== undefined && params.shelfLifeDays !== null) {
    const days = Number(params.shelfLifeDays);
    if (!Number.isInteger(days) || days < 0 || days > 3650) {
      throw new PrepRecipeError(400, "shelfLifeDays must be a non-negative integer");
    }
  }

  const [targetItem] = await tx
    .select(getInventoryItemColumns(caps))
    .from(inventoryItems)
    .where(
      and(
        eq(inventoryItems.id, params.targetInventoryItemId),
        eq(inventoryItems.restaurantId, params.restaurantId)
      )
    );
  if (!targetItem) {
    throw new PrepRecipeError(404, "Target prepared inventory item not found");
  }
  if (!areUnitsCompatible(cleanYieldUnit, targetItem.unit)) {
    throw new PrepRecipeError(
      400,
      `Yield unit '${cleanYieldUnit}' is incompatible with target item unit '${targetItem.unit}'`
    );
  }

  const uniqueIngIds = Array.from(new Set(params.ingredients.map((i) => i.inventoryItemId)));
  if (uniqueIngIds.length !== params.ingredients.length) {
    throw new PrepRecipeError(400, "Duplicate ingredients are not allowed in a prep recipe");
  }
  if (uniqueIngIds.includes(params.targetInventoryItemId)) {
    throw new PrepRecipeError(400, "A prep recipe cannot use its own target item as an ingredient");
  }

  const ingRows = await tx
    .select(getInventoryItemColumns(caps))
    .from(inventoryItems)
    .where(
      and(
        eq(inventoryItems.restaurantId, params.restaurantId),
        inArray(inventoryItems.id, uniqueIngIds)
      )
    );
  const ingById = new Map<string, any>(ingRows.map((r: any) => [r.id, r]));

  const validatedIngredients: Array<{
    inventoryItemId: string;
    quantity: string;
    unit: string;
    notes: string | null;
  }> = [];

  for (const ing of params.ingredients) {
    const inv = ingById.get(ing.inventoryItemId);
    if (!inv) {
      throw new PrepRecipeError(404, `Ingredient ${ing.inventoryItemId} not found for this restaurant`);
    }
    const qtyMinor2 = parsePositiveQtyScale2(ing.quantity, "ingredient quantity");
    const unitStr = String(ing.unit || "").trim();
    if (!areUnitsCompatible(unitStr, inv.unit)) {
      throw new PrepRecipeError(
        400,
        `Unit '${unitStr}' for '${inv.name}' is incompatible with inventory unit '${inv.unit}'`
      );
    }
    validatedIngredients.push({
      inventoryItemId: inv.id,
      quantity: fromMinorUnits(qtyMinor2, 2),
      unit: unitStr,
      notes: typeof ing.notes === "string" ? ing.notes.trim() || null : null,
    });
  }

  const [recipe] = await tx
    .insert(prepRecipes)
    .values({
      restaurantId: params.restaurantId,
      targetInventoryItemId: params.targetInventoryItemId,
      name: cleanName,
      expectedYield: fromMinorUnits(expectedYieldMinor2, 2),
      yieldUnit: cleanYieldUnit,
      shelfLifeDays: params.shelfLifeDays ?? null,
      notes: typeof params.notes === "string" ? params.notes.trim() || null : null,
      isActive: params.isActive !== undefined ? Boolean(params.isActive) : true,
    })
    .onConflictDoUpdate({
      target: [prepRecipes.restaurantId, prepRecipes.targetInventoryItemId],
      set: {
        name: cleanName,
        expectedYield: fromMinorUnits(expectedYieldMinor2, 2),
        yieldUnit: cleanYieldUnit,
        shelfLifeDays: params.shelfLifeDays ?? null,
        notes: typeof params.notes === "string" ? params.notes.trim() || null : null,
        isActive: params.isActive !== undefined ? Boolean(params.isActive) : true,
        updatedAt: new Date(),
      },
    })
    .returning();

  await tx.delete(prepRecipeIngredients).where(eq(prepRecipeIngredients.prepRecipeId, recipe.id));

  const insertedIngredients = await tx
    .insert(prepRecipeIngredients)
    .values(
      validatedIngredients.map((v) => ({
        restaurantId: params.restaurantId,
        prepRecipeId: recipe.id,
        inventoryItemId: v.inventoryItemId,
        quantity: v.quantity,
        unit: v.unit,
        notes: v.notes,
      }))
    )
    .returning();

  return { recipe, ingredients: insertedIngredients };
}

export async function estimatePrepRecipeCost(
  executor: any,
  restaurantId: string,
  recipe: any,
  ingredients: any[]
) {
  const caps = await getSchemaCapabilities(executor);
  const invIds = Array.from(new Set(ingredients.map((i) => i.inventoryItemId)));
  const invRows =
    invIds.length > 0
      ? await executor
          .select(getInventoryItemColumns(caps))
          .from(inventoryItems)
          .where(and(eq(inventoryItems.restaurantId, restaurantId), inArray(inventoryItems.id, invIds)))
      : [];
  const invById = new Map<string, any>(invRows.map((r: any) => [r.id, r]));

  const batchesByInv = new Map<string, any[]>();
  if (caps.hasInventoryBatchTables && invIds.length > 0) {
    const batchRows = await executor
      .select()
      .from(inventoryBatches)
      .where(
        and(
          eq(inventoryBatches.restaurantId, restaurantId),
          inArray(inventoryBatches.inventoryItemId, invIds)
        )
      );
    for (const b of batchRows) {
      const list = batchesByInv.get(b.inventoryItemId) ?? [];
      list.push(b);
      batchesByInv.set(b.inventoryItemId, list);
    }
  }

  let totalCostMinor2 = BigInt(0);
  const breakdown: any[] = [];

  for (const ing of ingredients) {
    const inv = invById.get(ing.inventoryItemId);
    if (!inv) continue;
    const baseQtyMinor2 = parseStockUnits(ing.quantity);
    let convertedQtyMinor2 = baseQtyMinor2;
    try {
      convertedQtyMinor2 = convertInventoryQuantityScale2(baseQtyMinor2, ing.unit, inv.unit);
    } catch {
      convertedQtyMinor2 = baseQtyMinor2;
    }

    const fallbackCostMinor2 = parseNonNegativeCostScale2(inv.costPerUnit ?? "0.00", "costPerUnit");
    const batches = batchesByInv.get(inv.id) ?? [];
    let lineCostMinor2 = BigInt(0);

    if (batches.length > 0) {
      const batchById = new Map<string, any>(batches.map((b) => [b.id, b]));
      const plan = planFefoDeduction(batches, convertedQtyMinor2);
      for (const alloc of plan.allocations) {
        const b = batchById.get(alloc.batchId);
        const bCost = parseNonNegativeCostScale2(b?.unitCost ?? inv.costPerUnit ?? "0.00", "unitCost");
        lineCostMinor2 += computeLineTotalMinor(alloc.deductedMinor2, bCost);
      }
      if (plan.unbatchedMinor2 > BigInt(0)) {
        lineCostMinor2 += computeLineTotalMinor(plan.unbatchedMinor2, fallbackCostMinor2);
      }
    } else {
      lineCostMinor2 = computeLineTotalMinor(convertedQtyMinor2, fallbackCostMinor2);
    }

    totalCostMinor2 += lineCostMinor2;
    breakdown.push({
      ...ing,
      inventoryItemName: inv.name,
      inventoryUnit: inv.unit,
      convertedQuantity: fromMinorUnits(convertedQtyMinor2, 2),
      estimatedCost: fromMinorUnits(lineCostMinor2, 2),
    });
  }

  const expectedYieldMinor2 = parsePositiveQtyScale2(recipe.expectedYield, "expectedYield");
  const expectedUnitCostMinor2 = computeUnitCostFromTotalMinor2(totalCostMinor2, expectedYieldMinor2);

  return {
    totalBatchCost: fromMinorUnits(totalCostMinor2, 2),
    expectedUnitCost: fromMinorUnits(expectedUnitCostMinor2, 2),
    ingredients: breakdown,
  };
}

export async function producePrepBatchInTx(
  tx: any,
  params: {
    restaurantId: string;
    prepRecipeId: string;
    userId?: string | null;
    scaleFactor?: string | number;
    actualYield?: string | number | null;
    batchNumber?: string | null;
    expiryDate?: string | Date | null;
    notes?: string | null;
    idempotencyKey?: string | null;
  }
) {
  const caps = await getSchemaCapabilities(tx);
  if (!caps.hasPrepRecipeTables) {
    throw new PrepRecipeError(503, "Prep recipes require Migration 0015");
  }

  const [recipe] = await tx
    .select()
    .from(prepRecipes)
    .where(and(eq(prepRecipes.id, params.prepRecipeId), eq(prepRecipes.restaurantId, params.restaurantId)));

  if (!recipe) {
    throw new PrepRecipeError(404, "Prep recipe not found");
  }
  if (!recipe.isActive) {
    throw new PrepRecipeError(400, "Cannot produce an inactive prep recipe");
  }

  if (params.idempotencyKey) {
    const [existingLog] = await tx
      .select()
      .from(prepProductionLogs)
      .where(
        and(
          eq(prepProductionLogs.restaurantId, params.restaurantId),
          eq(prepProductionLogs.idempotencyKey, params.idempotencyKey)
        )
      )
      .limit(1);

    if (existingLog) {
      return { duplicate: true, productionLog: existingLog };
    }
  }

  const ingredients = await tx
    .select()
    .from(prepRecipeIngredients)
    .where(eq(prepRecipeIngredients.prepRecipeId, recipe.id))
    .orderBy(asc(prepRecipeIngredients.inventoryItemId));

  if (ingredients.length === 0) {
    throw new PrepRecipeError(400, "Prep recipe has no ingredients configured");
  }

  const scaleMinor2 =
    params.scaleFactor !== undefined && params.scaleFactor !== null && params.scaleFactor !== ""
      ? parsePositiveQtyScale2(params.scaleFactor, "scaleFactor")
      : BigInt(100); // 1.00

  const baseExpectedYieldMinor2 = parsePositiveQtyScale2(recipe.expectedYield, "expectedYield");
  const expectedYieldMinor2 = computeScaledQtyMinor2(baseExpectedYieldMinor2, scaleMinor2);
  if (expectedYieldMinor2 <= BigInt(0)) {
    throw new PrepRecipeError(400, "Scaled expected yield must be greater than zero");
  }

  const actualYieldMinor2 =
    params.actualYield !== undefined && params.actualYield !== null && params.actualYield !== ""
      ? parsePositiveQtyScale2(params.actualYield, "actualYield")
      : expectedYieldMinor2;

  let explicitExpiry: Date | null = null;
  if (params.expiryDate !== undefined && params.expiryDate !== null && params.expiryDate !== "") {
    explicitExpiry = new Date(params.expiryDate);
    if (Number.isNaN(explicitExpiry.getTime())) {
      throw new PrepRecipeError(400, "Invalid expiryDate");
    }
  } else if (recipe.shelfLifeDays !== null && recipe.shelfLifeDays !== undefined) {
    explicitExpiry = new Date(Date.now() + Number(recipe.shelfLifeDays) * 24 * 60 * 60 * 1000);
  }

  // Deterministically lock all involved inventory items (ingredients + target prepared item)
  const allInvIds = Array.from(
    new Set([recipe.targetInventoryItemId, ...ingredients.map((i: any) => i.inventoryItemId)])
  ).sort();

  const lockedInvById = new Map<string, any>();
  for (const invId of allInvIds) {
    const [invRow] = await tx
      .select(getInventoryItemColumns(caps))
      .from(inventoryItems)
      .where(and(eq(inventoryItems.id, invId), eq(inventoryItems.restaurantId, params.restaurantId)))
      .for("update");
    if (!invRow) {
      throw new PrepRecipeError(404, `Inventory item ${invId} not found`);
    }
    lockedInvById.set(invId, invRow);
  }

  const targetItem = lockedInvById.get(recipe.targetInventoryItemId)!;
  let actualYieldInTargetUnitMinor2 = actualYieldMinor2;
  try {
    actualYieldInTargetUnitMinor2 = convertInventoryQuantityScale2(
      actualYieldMinor2,
      recipe.yieldUnit,
      targetItem.unit
    );
  } catch (err) {
    if (err instanceof InventoryUnitError) {
      throw new PrepRecipeError(400, err.message);
    }
    throw err;
  }

  const now = new Date();
  const batchNumber =
    typeof params.batchNumber === "string" && params.batchNumber.trim()
      ? params.batchNumber.trim()
      : generatePrepBatchNumber();

  // Validate stock availability and deduct ingredients (respecting FEFO source batches)
  let totalIngredientCostMinor2 = BigInt(0);
  const consumedRecords: Array<{
    inventoryItemId: string;
    inventoryTransactionId: string;
    quantityConsumed: string;
    unit: string;
    unitCost: string;
    totalCost: string;
    sourceBatchIds: string[];
  }> = [];

  for (const ing of ingredients) {
    const rawItem = lockedInvById.get(ing.inventoryItemId)!;
    const scaledIngQtyMinor2 = computeScaledQtyMinor2(parseStockUnits(ing.quantity), scaleMinor2);
    let requiredInRawUnitMinor2 = scaledIngQtyMinor2;
    try {
      requiredInRawUnitMinor2 = convertInventoryQuantityScale2(
        scaledIngQtyMinor2,
        ing.unit,
        rawItem.unit
      );
    } catch (err) {
      if (err instanceof InventoryUnitError) {
        throw new PrepRecipeError(400, err.message);
      }
      throw err;
    }

    const prevStockMinor2 = parseStockUnits(rawItem.currentStock);
    if (prevStockMinor2 < requiredInRawUnitMinor2) {
      throw new PrepRecipeError(
        400,
        `Insufficient stock for '${rawItem.name}': need ${fromMinorUnits(requiredInRawUnitMinor2, 2)} ${rawItem.unit}, available ${fromMinorUnits(prevStockMinor2, 2)} ${rawItem.unit}`
      );
    }

    const newStockMinor2 = prevStockMinor2 - requiredInRawUnitMinor2;
    const reqStr = fromMinorUnits(requiredInRawUnitMinor2, 2);
    const fallbackUnitCostMinor2 = parseNonNegativeCostScale2(rawItem.costPerUnit ?? "0.00", "costPerUnit");

    await tx
      .update(inventoryItems)
      .set({ currentStock: fromMinorUnits(newStockMinor2, 2), updatedAt: now })
      .where(eq(inventoryItems.id, rawItem.id));

    const ingTx = await insertInventoryTransactionCompat(tx, caps, {
      restaurantId: params.restaurantId,
      inventoryItemId: rawItem.id,
      userId: params.userId ?? null,
      type: "usage",
      quantity: `-${reqStr}`,
      previousStock: fromMinorUnits(prevStockMinor2, 2),
      newStock: fromMinorUnits(newStockMinor2, 2),
      costPerUnit: fromMinorUnits(fallbackUnitCostMinor2, 2),
      notes: `Prep batch ${batchNumber} (${recipe.name})`,
    });

    await syncInventoryAlertsInTx(tx, params.restaurantId, rawItem, newStockMinor2);

    let ingTotalCostMinor2 = BigInt(0);
    const sourceBatchIds: string[] = [];

    if (caps.hasInventoryBatchTables && ingTx?.id) {
      const fefo = await consumeBatchesFefoInTx(tx, {
        restaurantId: params.restaurantId,
        inventoryItemId: rawItem.id,
        inventoryTransactionId: ingTx.id,
        neededMinor2: requiredInRawUnitMinor2,
        movementType: "deduct",
        notes: `Prep batch ${batchNumber} (${recipe.name})`,
      });

      if (fefo.allocations.length > 0) {
        const allocBatchIds = fefo.allocations.map((a) => a.batchId);
        const batchRows = await tx
          .select()
          .from(inventoryBatches)
          .where(inArray(inventoryBatches.id, allocBatchIds));
        const batchMap = new Map<string, any>(batchRows.map((b: any) => [b.id, b]));

        for (const alloc of fefo.allocations) {
          sourceBatchIds.push(alloc.batchId);
          const b = batchMap.get(alloc.batchId);
          const bCost = parseNonNegativeCostScale2(
            b?.unitCost ?? rawItem.costPerUnit ?? "0.00",
            "unitCost"
          );
          ingTotalCostMinor2 += computeLineTotalMinor(alloc.deductedMinor2, bCost);
        }
      }
      if (fefo.unbatchedMinor2 > BigInt(0)) {
        ingTotalCostMinor2 += computeLineTotalMinor(fefo.unbatchedMinor2, fallbackUnitCostMinor2);
      }
    } else {
      ingTotalCostMinor2 = computeLineTotalMinor(requiredInRawUnitMinor2, fallbackUnitCostMinor2);
    }

    const effectiveIngUnitCostMinor2 = computeUnitCostFromTotalMinor2(
      ingTotalCostMinor2,
      requiredInRawUnitMinor2
    );
    totalIngredientCostMinor2 += ingTotalCostMinor2;

    consumedRecords.push({
      inventoryItemId: rawItem.id,
      inventoryTransactionId: ingTx.id,
      quantityConsumed: reqStr,
      unit: rawItem.unit,
      unitCost: fromMinorUnits(effectiveIngUnitCostMinor2, 2),
      totalCost: fromMinorUnits(ingTotalCostMinor2, 2),
      sourceBatchIds,
    });
  }

  // Roll up actual unit cost & update target prepared inventory item
  const actualUnitCostMinor2 = computeUnitCostFromTotalMinor2(
    totalIngredientCostMinor2,
    actualYieldInTargetUnitMinor2
  );
  const actualUnitCostStr = fromMinorUnits(actualUnitCostMinor2, 2);
  const actualTargetQtyStr = fromMinorUnits(actualYieldInTargetUnitMinor2, 2);

  const prevTargetStockMinor2 = parseStockUnits(targetItem.currentStock);
  const newTargetStockMinor2 = prevTargetStockMinor2 + actualYieldInTargetUnitMinor2;

  await tx
    .update(inventoryItems)
    .set({
      currentStock: fromMinorUnits(newTargetStockMinor2, 2),
      costPerUnit: actualUnitCostStr,
      lastRestockedAt: now,
      updatedAt: now,
    })
    .where(eq(inventoryItems.id, targetItem.id));

  const targetTx = await insertInventoryTransactionCompat(tx, caps, {
    restaurantId: params.restaurantId,
    inventoryItemId: targetItem.id,
    userId: params.userId ?? null,
    type: "restock",
    quantity: actualTargetQtyStr,
    previousStock: fromMinorUnits(prevTargetStockMinor2, 2),
    newStock: fromMinorUnits(newTargetStockMinor2, 2),
    costPerUnit: actualUnitCostStr,
    notes: `Prep production ${batchNumber} (${recipe.name})`,
  });

  await syncInventoryAlertsInTx(tx, params.restaurantId, targetItem, newTargetStockMinor2);

  let resultingBatchId: string | null = null;
  if (caps.hasInventoryBatchTables && targetTx?.id) {
    const [createdBatch] = await tx
      .insert(inventoryBatches)
      .values({
        restaurantId: params.restaurantId,
        inventoryItemId: targetItem.id,
        supplierId: null,
        purchaseOrderId: null,
        purchaseOrderReceiptId: null,
        batchNumber,
        receivedQuantity: actualTargetQtyStr,
        remainingQuantity: actualTargetQtyStr,
        unitCost: actualUnitCostStr,
        receivedAt: now,
        expiryDate: explicitExpiry,
        notes: `Produced from prep recipe '${recipe.name}'`,
      })
      .returning();

    resultingBatchId = createdBatch.id;

    await tx.insert(inventoryBatchMovements).values({
      restaurantId: params.restaurantId,
      batchId: createdBatch.id,
      inventoryItemId: targetItem.id,
      inventoryTransactionId: targetTx.id,
      movementType: "receive",
      quantity: actualTargetQtyStr,
      previousRemaining: "0.00",
      newRemaining: actualTargetQtyStr,
      notes: `Prep batch produced (${batchNumber})`,
    });

    await syncExpiryAlertsInTx(tx, params.restaurantId, targetItem.id);
  }

  const variance = computeYieldVariance(expectedYieldMinor2, actualYieldMinor2);

  const [productionLog] = await tx
    .insert(prepProductionLogs)
    .values({
      restaurantId: params.restaurantId,
      prepRecipeId: recipe.id,
      targetInventoryItemId: targetItem.id,
      resultingTransactionId: targetTx?.id ?? null,
      resultingBatchId,
      producedBy: params.userId ?? null,
      batchNumber,
      scaleFactor: fromMinorUnits(scaleMinor2, 2),
      expectedYield: variance.expectedYield,
      actualYield: variance.actualYield,
      yieldVariance: variance.yieldVariance,
      productionLossQty: variance.productionLossQty,
      totalIngredientCost: fromMinorUnits(totalIngredientCostMinor2, 2),
      actualUnitCost: actualUnitCostStr,
      idempotencyKey: params.idempotencyKey || null,
      notes: typeof params.notes === "string" ? params.notes.trim() || null : null,
      producedAt: now,
    })
    .returning();

  const insertedIngLogs = await tx
    .insert(prepProductionIngredients)
    .values(
      consumedRecords.map((rec) => ({
        restaurantId: params.restaurantId,
        prepProductionLogId: productionLog.id,
        inventoryItemId: rec.inventoryItemId,
        inventoryTransactionId: rec.inventoryTransactionId,
        quantityConsumed: rec.quantityConsumed,
        unit: rec.unit,
        unitCost: rec.unitCost,
        totalCost: rec.totalCost,
        sourceBatchIds: rec.sourceBatchIds,
      }))
    )
    .returning();

  return {
    duplicate: false,
    productionLog,
    ingredients: insertedIngLogs,
  };
}
