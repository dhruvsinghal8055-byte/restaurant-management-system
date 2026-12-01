/**
 * Stocktake & Reconciliation Service
 *
 * Manages physical count sessions (draft -> in_progress -> submitted ->
 * approved / cancelled), computes exact signed variances, enforces manager
 * approval authority, and applies adjustments atomically with row locks.
 */
import crypto from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import {
  inventoryItems,
  stocktakeItems,
  stocktakeSessions,
} from "@shared/schema";
import { fromMinorUnits, parseMonetaryInput } from "@shared/math";
import { convertInventoryQuantityScale2, InventoryUnitError } from "@shared/inventory-units";
import { getInventoryItemColumns, getSchemaCapabilities } from "../db-compat";
import {
  insertInventoryTransactionCompat,
  parseStockUnits,
  syncInventoryAlertsInTx,
} from "./deduction";
import {
  computeLineTotalMinor,
  parseNonNegativeCostScale2,
} from "./purchasing";

export const STOCKTAKE_STATUSES = [
  "draft",
  "in_progress",
  "submitted",
  "approved",
  "cancelled",
] as const;

export type StocktakeStatus = (typeof STOCKTAKE_STATUSES)[number];

export class StocktakeError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "StocktakeError";
    this.statusCode = statusCode;
  }
}

export function hasStocktakeApprovalAuthority(user?: {
  isSuperAdmin?: boolean;
  roleName?: string | null;
  permissions?: string[];
} | null): boolean {
  if (!user) return false;
  if (user.isSuperAdmin) return true;
  const role = (user.roleName ?? "").trim().toLowerCase();
  if (role === "admin" || role === "manager") return true;
  const perms = user.permissions ?? [];
  return (
    perms.includes("*") ||
    perms.includes("menu:*") ||
    perms.includes("stocktake:approve")
  );
}

export function generateStocktakeNumber(): string {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  const rand = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `ST-${y}${m}${d}-${rand}`;
}

export interface StocktakeCountInput {
  inventoryItemId: string;
  countedQuantity: string | number;
  unit?: string | null;
  notes?: string | null;
}

export async function recordStocktakeCountsInTx(
  tx: any,
  params: {
    restaurantId: string;
    sessionId: string;
    items: StocktakeCountInput[];
    userId?: string | null;
  }
) {
  const { restaurantId, sessionId, items, userId = null } = params;
  if (!Array.isArray(items) || items.length === 0) {
    throw new StocktakeError(400, "At least one item count is required");
  }

  const caps = await getSchemaCapabilities(tx);

  const [session] = await tx
    .select()
    .from(stocktakeSessions)
    .where(and(eq(stocktakeSessions.id, sessionId), eq(stocktakeSessions.restaurantId, restaurantId)))
    .for("update");

  if (!session) {
    throw new StocktakeError(404, "Stocktake session not found");
  }
  if (!["draft", "in_progress"].includes(session.status)) {
    throw new StocktakeError(400, `Cannot record counts for stocktake in '${session.status}' status`);
  }

  const seenInvIds = new Set<string>();
  const parsedInputs: Array<{ inventoryItemId: string; countedMinor: bigint; unit: string | null; notes: string | null }> = [];
  for (const entry of items) {
    if (!entry.inventoryItemId) {
      throw new StocktakeError(400, "inventoryItemId is required on each count");
    }
    if (seenInvIds.has(entry.inventoryItemId)) {
      throw new StocktakeError(400, `Duplicate inventoryItemId ${entry.inventoryItemId} in count batch`);
    }
    seenInvIds.add(entry.inventoryItemId);

    const parsed = parseMonetaryInput(entry.countedQuantity, { maxDecimals: 2, allowNegative: false });
    if (!parsed.valid || parsed.minorUnits === undefined || parsed.minorUnits < BigInt(0)) {
      throw new StocktakeError(400, `Invalid countedQuantity '${String(entry.countedQuantity)}'`);
    }
    parsedInputs.push({
      inventoryItemId: entry.inventoryItemId,
      countedMinor: parsed.minorUnits,
      unit: typeof entry.unit === "string" && entry.unit.trim() ? entry.unit.trim() : null,
      notes: typeof entry.notes === "string" && entry.notes.trim() ? entry.notes.trim() : null,
    });
  }

  const invIds = Array.from(seenInvIds).sort();
  const invRows = await tx
    .select(getInventoryItemColumns(caps))
    .from(inventoryItems)
    .where(and(eq(inventoryItems.restaurantId, restaurantId), inArray(inventoryItems.id, invIds)));
  const invById = new Map<string, any>(invRows.map((r: any) => [r.id, r]));

  const existingCounts = await tx
    .select()
    .from(stocktakeItems)
    .where(eq(stocktakeItems.stocktakeSessionId, sessionId));
  const existingByInvId = new Map<string, any>(existingCounts.map((c: any) => [c.inventoryItemId, c]));

  const now = new Date();
  for (const input of parsedInputs) {
    const invItem = invById.get(input.inventoryItemId);
    if (!invItem || invItem.isActive === false) {
      throw new StocktakeError(404, `Inventory item ${input.inventoryItemId} not found for this restaurant`);
    }

    let effectiveCountedMinor = input.countedMinor;
    if (input.unit) {
      try {
        effectiveCountedMinor = convertInventoryQuantityScale2(input.countedMinor, input.unit, invItem.unit);
      } catch (err) {
        if (err instanceof InventoryUnitError) {
          throw new StocktakeError(400, err.message);
        }
        throw err;
      }
    }

    const systemMinor = parseStockUnits(invItem.currentStock);
    const varianceMinor = effectiveCountedMinor - systemMinor;
    const unitCostMinor = parseNonNegativeCostScale2(invItem.costPerUnit ?? "0.00", "costPerUnit");
    const absVarianceMinor = varianceMinor < BigInt(0) ? -varianceMinor : varianceMinor;
    const absCostMinor = computeLineTotalMinor(absVarianceMinor, unitCostMinor);
    const signedCostMinor = varianceMinor < BigInt(0) ? -absCostMinor : absCostMinor;

    const values = {
      itemName: invItem.name,
      unit: invItem.unit,
      systemQuantity: fromMinorUnits(systemMinor, 2),
      countedQuantity: fromMinorUnits(effectiveCountedMinor, 2),
      varianceQuantity: fromMinorUnits(varianceMinor, 2),
      unitCost: fromMinorUnits(unitCostMinor, 2),
      varianceCost: fromMinorUnits(signedCostMinor, 2),
      countedBy: userId,
      countedAt: now,
      notes: input.notes,
      updatedAt: now,
    };

    const existing = existingByInvId.get(invItem.id);
    if (existing) {
      await tx
        .update(stocktakeItems)
        .set(values)
        .where(eq(stocktakeItems.id, existing.id));
    } else {
      await tx.insert(stocktakeItems).values({
        stocktakeSessionId: sessionId,
        inventoryItemId: invItem.id,
        ...values,
      });
    }
  }

  const allItems = await tx
    .select()
    .from(stocktakeItems)
    .where(eq(stocktakeItems.stocktakeSessionId, sessionId))
    .orderBy(asc(stocktakeItems.itemName));

  let totalVarianceCostMinor = BigInt(0);
  for (const row of allItems) {
    const parsedCost = parseMonetaryInput(row.varianceCost ?? "0.00", { maxDecimals: 2, allowNegative: true });
    if (parsedCost.valid && parsedCost.minorUnits !== undefined) {
      totalVarianceCostMinor += parsedCost.minorUnits;
    }
  }

  const [updatedSession] = await tx
    .update(stocktakeSessions)
    .set({
      status: "in_progress",
      totalItemsCounted: allItems.length,
      totalVarianceCost: fromMinorUnits(totalVarianceCostMinor, 2),
      updatedAt: now,
    })
    .where(eq(stocktakeSessions.id, sessionId))
    .returning();

  return { session: updatedSession, items: allItems };
}

export async function submitStocktakeInTx(
  tx: any,
  params: { restaurantId: string; sessionId: string; userId?: string | null }
) {
  const { restaurantId, sessionId, userId = null } = params;
  const [session] = await tx
    .select()
    .from(stocktakeSessions)
    .where(and(eq(stocktakeSessions.id, sessionId), eq(stocktakeSessions.restaurantId, restaurantId)))
    .for("update");

  if (!session) throw new StocktakeError(404, "Stocktake session not found");
  if (!["draft", "in_progress"].includes(session.status)) {
    throw new StocktakeError(400, `Cannot submit stocktake in '${session.status}' status`);
  }

  const items = await tx
    .select()
    .from(stocktakeItems)
    .where(eq(stocktakeItems.stocktakeSessionId, sessionId));
  if (items.length === 0) {
    throw new StocktakeError(400, "Cannot submit a stocktake session with no counted items");
  }

  const now = new Date();
  const [updated] = await tx
    .update(stocktakeSessions)
    .set({
      status: "submitted",
      submittedBy: userId,
      submittedAt: now,
      updatedAt: now,
    })
    .where(eq(stocktakeSessions.id, sessionId))
    .returning();

  return { session: updated, items };
}

export async function approveStocktakeInTx(
  tx: any,
  params: {
    restaurantId: string;
    sessionId: string;
    userId?: string | null;
    idempotencyKey?: string | null;
  }
) {
  const { restaurantId, sessionId, userId = null, idempotencyKey = null } = params;
  const caps = await getSchemaCapabilities(tx);

  const [session] = await tx
    .select()
    .from(stocktakeSessions)
    .where(and(eq(stocktakeSessions.id, sessionId), eq(stocktakeSessions.restaurantId, restaurantId)))
    .for("update");

  if (!session) throw new StocktakeError(404, "Stocktake session not found");

  if (idempotencyKey) {
    const [existingWithKey] = await tx
      .select()
      .from(stocktakeSessions)
      .where(
        and(
          eq(stocktakeSessions.restaurantId, restaurantId),
          eq(stocktakeSessions.approvalIdempotencyKey, idempotencyKey)
        )
      );
    if (existingWithKey) {
      if (existingWithKey.id !== sessionId) {
        throw new StocktakeError(409, "Idempotency key already used for a different stocktake session");
      }
      const existingItems = await tx
        .select()
        .from(stocktakeItems)
        .where(eq(stocktakeItems.stocktakeSessionId, sessionId))
        .orderBy(asc(stocktakeItems.itemName));
      return { duplicate: true, session: existingWithKey, items: existingItems };
    }
  }

  if (session.status !== "submitted") {
    throw new StocktakeError(400, `Cannot approve stocktake in '${session.status}' status`);
  }

  const items = await tx
    .select()
    .from(stocktakeItems)
    .where(eq(stocktakeItems.stocktakeSessionId, sessionId))
    .orderBy(asc(stocktakeItems.inventoryItemId));

  if (items.length === 0) {
    throw new StocktakeError(400, "Cannot approve a stocktake session with no counted items");
  }

  // Deterministically lock affected inventory items
  const invIdsToLock: string[] = Array.from(new Set<string>(items.map((i: any) => String(i.inventoryItemId)))).sort();
  const lockedInvById = new Map<string, any>();
  for (const invId of invIdsToLock) {
    const [invItem] = await tx
      .select(getInventoryItemColumns(caps))
      .from(inventoryItems)
      .where(and(eq(inventoryItems.id, invId), eq(inventoryItems.restaurantId, restaurantId)))
      .for("update");
    if (!invItem) {
      throw new StocktakeError(404, `Inventory item ${invId} not found`);
    }
    lockedInvById.set(invId, invItem);
  }

  const now = new Date();
  for (const stItem of items) {
    const varianceMinor = parseStockUnits(stItem.varianceQuantity);
    if (varianceMinor === BigInt(0)) continue;

    const invItem = lockedInvById.get(stItem.inventoryItemId)!;
    const prevStockMinor = parseStockUnits(invItem.currentStock);
    const newStockMinor = prevStockMinor + varianceMinor;
    if (newStockMinor < BigInt(0)) {
      throw new StocktakeError(
        400,
        `Cannot apply stocktake variance for '${invItem.name}': resulting stock (${fromMinorUnits(newStockMinor, 2)} ${invItem.unit}) would be negative`
      );
    }

    const prevStockStr = fromMinorUnits(prevStockMinor, 2);
    const varianceStr = fromMinorUnits(varianceMinor, 2);
    const newStockStr = fromMinorUnits(newStockMinor, 2);

    await tx
      .update(inventoryItems)
      .set({
        currentStock: newStockStr,
        updatedAt: now,
      })
      .where(eq(inventoryItems.id, invItem.id));

    const createdTx = await insertInventoryTransactionCompat(tx, caps, {
      restaurantId,
      inventoryItemId: invItem.id,
      userId,
      type: "adjustment",
      quantity: varianceStr,
      previousStock: prevStockStr,
      newStock: newStockStr,
      costPerUnit: stItem.unitCost,
      idempotencyKey: caps.hasInventoryOrderColumns ? `stocktake_approve:${session.id}:${stItem.id}` : null,
      notes: `Stocktake ${session.sessionNumber} approved (counted ${stItem.countedQuantity} vs system ${stItem.systemQuantity})`,
    });

    await tx
      .update(stocktakeItems)
      .set({
        inventoryTransactionId: createdTx.id,
        updatedAt: now,
      })
      .where(eq(stocktakeItems.id, stItem.id));

    await syncInventoryAlertsInTx(
      tx,
      restaurantId,
      {
        id: invItem.id,
        name: invItem.name,
        unit: invItem.unit,
        minStockLevel: invItem.minStockLevel,
      },
      newStockMinor
    );
  }

  const [updatedSession] = await tx
    .update(stocktakeSessions)
    .set({
      status: "approved",
      approvedBy: userId,
      approvedAt: now,
      approvalIdempotencyKey: idempotencyKey || null,
      updatedAt: now,
    })
    .where(eq(stocktakeSessions.id, sessionId))
    .returning();

  const updatedItems = await tx
    .select()
    .from(stocktakeItems)
    .where(eq(stocktakeItems.stocktakeSessionId, sessionId))
    .orderBy(asc(stocktakeItems.itemName));

  return { duplicate: false, session: updatedSession, items: updatedItems };
}

export async function cancelStocktakeInTx(
  tx: any,
  params: { restaurantId: string; sessionId: string; userId?: string | null }
) {
  const { restaurantId, sessionId, userId = null } = params;
  const [session] = await tx
    .select()
    .from(stocktakeSessions)
    .where(and(eq(stocktakeSessions.id, sessionId), eq(stocktakeSessions.restaurantId, restaurantId)))
    .for("update");

  if (!session) throw new StocktakeError(404, "Stocktake session not found");
  if (!["draft", "in_progress", "submitted"].includes(session.status)) {
    throw new StocktakeError(400, `Cannot cancel stocktake in '${session.status}' status`);
  }

  const now = new Date();
  const [updated] = await tx
    .update(stocktakeSessions)
    .set({
      status: "cancelled",
      cancelledBy: userId,
      cancelledAt: now,
      updatedAt: now,
    })
    .where(eq(stocktakeSessions.id, sessionId))
    .returning();

  return updated;
}
