/**
 * Waste & Spoilage Service
 *
 * Atomically deducts wasted stock with row-level locking, converts compatible
 * Indian units (g <-> kg, ml <-> litre, dozen <-> pieces), prevents negative
 * stock, and records linked inventory transactions and waste logs.
 */
import { and, desc, eq, gte, inArray, lte } from "drizzle-orm";
import {
  inventoryBatches,
  inventoryBatchMovements,
  inventoryItems,
  inventoryWasteLogs,
  users,
} from "@shared/schema";
import { fromMinorUnits } from "@shared/math";
import { convertInventoryQuantityScale2, InventoryUnitError } from "@shared/inventory-units";
import { getInventoryItemColumns, getSchemaCapabilities } from "../db-compat";
import {
  insertInventoryTransactionCompat,
  parseStockUnits,
  syncInventoryAlertsInTx,
} from "./deduction";
import { consumeBatchesFefoInTx, syncExpiryAlertsInTx } from "./batches";
import {
  computeLineTotalMinor,
  parseNonNegativeCostScale2,
  parsePositiveQtyScale2,
} from "./purchasing";

export const WASTE_REASONS = [
  "expired",
  "damaged",
  "preparation_waste",
  "spoilage",
  "other",
] as const;

export type WasteReason = (typeof WASTE_REASONS)[number];

export class WasteError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "WasteError";
    this.statusCode = statusCode;
  }
}

export function isValidWasteReason(reason: unknown): reason is WasteReason {
  return typeof reason === "string" && (WASTE_REASONS as readonly string[]).includes(reason);
}

export async function recordWasteInTx(
  tx: any,
  params: {
    restaurantId: string;
    inventoryItemId: string;
    quantity: string | number;
    unit?: string | null;
    reason: unknown;
    notes?: string | null;
    wastedAt?: string | Date | null;
    userId?: string | null;
    idempotencyKey?: string | null;
    batchId?: string | null;
  }
) {
  const {
    restaurantId,
    inventoryItemId,
    quantity,
    unit = null,
    reason,
    notes = null,
    wastedAt = null,
    userId = null,
    idempotencyKey = null,
    batchId = null,
  } = params;

  if (!inventoryItemId) {
    throw new WasteError(400, "inventoryItemId is required");
  }
  if (!isValidWasteReason(reason)) {
    throw new WasteError(
      400,
      `Invalid waste reason. Must be one of: ${WASTE_REASONS.join(", ")}`
    );
  }

  const wasteQtyMinor = parsePositiveQtyScale2(quantity, "quantity");
  const caps = await getSchemaCapabilities(tx);

  // Lock inventory item row deterministically first so concurrent waste calls serialize
  const [invItem] = await tx
    .select(getInventoryItemColumns(caps))
    .from(inventoryItems)
    .where(and(eq(inventoryItems.id, inventoryItemId), eq(inventoryItems.restaurantId, restaurantId)))
    .for("update");

  if (!invItem || invItem.isActive === false) {
    throw new WasteError(404, "Inventory item not found");
  }

  // Check idempotency key after acquiring item lock
  if (idempotencyKey) {
    const [existingLog] = await tx
      .select()
      .from(inventoryWasteLogs)
      .where(
        and(
          eq(inventoryWasteLogs.restaurantId, restaurantId),
          eq(inventoryWasteLogs.idempotencyKey, idempotencyKey)
        )
      );

    if (existingLog) {
      if (existingLog.inventoryItemId !== inventoryItemId) {
        throw new WasteError(409, "Idempotency key already used for a different inventory item");
      }
      return {
        duplicate: true,
        wasteLog: existingLog,
        newStock: invItem.currentStock,
      };
    }
  }

  let effectiveWasteQtyMinor = wasteQtyMinor;
  if (unit !== null && unit !== undefined && String(unit).trim() !== "") {
    try {
      effectiveWasteQtyMinor = convertInventoryQuantityScale2(wasteQtyMinor, String(unit), invItem.unit);
    } catch (err) {
      if (err instanceof InventoryUnitError) {
        throw new WasteError(400, err.message);
      }
      throw err;
    }
  }

  const prevStockMinor = parseStockUnits(invItem.currentStock);
  const newStockMinor = prevStockMinor - effectiveWasteQtyMinor;
  if (newStockMinor < BigInt(0)) {
    throw new WasteError(
      400,
      `Insufficient stock for '${invItem.name}': requested waste ${fromMinorUnits(effectiveWasteQtyMinor, 2)} ${invItem.unit}, available ${fromMinorUnits(prevStockMinor, 2)} ${invItem.unit}`
    );
  }

  let lockedExplicitBatch: any = null;
  if (batchId && caps.hasInventoryBatchTables) {
    const [b] = await tx
      .select()
      .from(inventoryBatches)
      .where(
        and(
          eq(inventoryBatches.id, batchId),
          eq(inventoryBatches.restaurantId, restaurantId),
          eq(inventoryBatches.inventoryItemId, inventoryItemId)
        )
      )
      .for("update");
    if (!b) {
      throw new WasteError(404, "Selected inventory batch not found for this item");
    }
    const batchRemMinor = parseStockUnits(b.remainingQuantity);
    if (batchRemMinor < effectiveWasteQtyMinor) {
      throw new WasteError(
        400,
        `Insufficient stock in batch '${b.batchNumber}': requested ${fromMinorUnits(effectiveWasteQtyMinor, 2)} ${invItem.unit}, available ${fromMinorUnits(batchRemMinor, 2)} ${invItem.unit}`
      );
    }
    lockedExplicitBatch = b;
  }

  const unitCostMinor = parseNonNegativeCostScale2(invItem.costPerUnit ?? "0.00", "costPerUnit");
  const totalCostImpactMinor = computeLineTotalMinor(effectiveWasteQtyMinor, unitCostMinor);

  const qtyStr = fromMinorUnits(effectiveWasteQtyMinor, 2);
  const prevStockStr = fromMinorUnits(prevStockMinor, 2);
  const newStockStr = fromMinorUnits(newStockMinor, 2);
  const unitCostStr = fromMinorUnits(unitCostMinor, 2);
  const totalCostImpactStr = fromMinorUnits(totalCostImpactMinor, 2);

  const now = new Date();
  const effectiveWastedAt = wastedAt ? new Date(wastedAt) : now;
  if (Number.isNaN(effectiveWastedAt.getTime())) {
    throw new WasteError(400, "Invalid wastedAt timestamp");
  }

  await tx
    .update(inventoryItems)
    .set({
      currentStock: newStockStr,
      updatedAt: now,
    })
    .where(eq(inventoryItems.id, invItem.id));

  const txNotes = `Waste (${reason})${notes ? `: ${notes}` : ""}`;
  const createdTx = await insertInventoryTransactionCompat(tx, caps, {
    restaurantId,
    inventoryItemId: invItem.id,
    userId,
    type: "waste",
    quantity: `-${qtyStr}`,
    previousStock: prevStockStr,
    newStock: newStockStr,
    costPerUnit: unitCostStr,
    idempotencyKey: caps.hasInventoryOrderColumns && idempotencyKey ? `waste:${idempotencyKey}` : null,
    notes: txNotes,
  });

  const [wasteLog] = await tx
    .insert(inventoryWasteLogs)
    .values({
      restaurantId,
      inventoryItemId: invItem.id,
      inventoryTransactionId: createdTx.id,
      ...(caps.hasInventoryBatchTables && lockedExplicitBatch ? { batchId: lockedExplicitBatch.id } : {}),
      recordedBy: userId,
      reason,
      quantity: qtyStr,
      unit: invItem.unit,
      unitCost: unitCostStr,
      totalCostImpact: totalCostImpactStr,
      notes: notes ?? null,
      idempotencyKey: idempotencyKey || null,
      wastedAt: effectiveWastedAt,
    })
    .returning();

  if (caps.hasInventoryBatchTables) {
    if (lockedExplicitBatch) {
      const prevRem = parseStockUnits(lockedExplicitBatch.remainingQuantity);
      const newRem = prevRem - effectiveWasteQtyMinor;
      await tx
        .update(inventoryBatches)
        .set({ remainingQuantity: fromMinorUnits(newRem, 2), updatedAt: now })
        .where(eq(inventoryBatches.id, lockedExplicitBatch.id));

      await tx.insert(inventoryBatchMovements).values({
        restaurantId,
        batchId: lockedExplicitBatch.id,
        inventoryItemId: invItem.id,
        inventoryTransactionId: createdTx.id,
        wasteLogId: wasteLog.id,
        movementType: "waste",
        quantity: `-${qtyStr}`,
        previousRemaining: fromMinorUnits(prevRem, 2),
        newRemaining: fromMinorUnits(newRem, 2),
        notes: txNotes,
      });

      await syncExpiryAlertsInTx(tx, restaurantId, invItem.id);
    } else {
      await consumeBatchesFefoInTx(tx, {
        restaurantId,
        inventoryItemId: invItem.id,
        inventoryTransactionId: createdTx.id,
        neededMinor2: effectiveWasteQtyMinor,
        movementType: "waste",
        wasteLogId: wasteLog.id,
        includeExpiredFirst: reason === "expired",
        notes: txNotes,
      });
    }
  }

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

  return {
    duplicate: false,
    wasteLog,
    transaction: createdTx,
    newStock: newStockStr,
  };
}

export interface WasteFilterParams {
  restaurantId: string;
  inventoryItemId?: string;
  reason?: string;
  startDate?: string;
  endDate?: string;
}

export async function queryWasteLogsAndSummary(executor: any, params: WasteFilterParams) {
  const { restaurantId, inventoryItemId, reason, startDate, endDate } = params;
  const caps = await getSchemaCapabilities(executor);

  if (!caps.hasWasteTables) {
    return {
      logs: [],
      summary: {
        totalEvents: 0,
        totalQuantity: "0.00",
        totalCostImpact: "0.00",
        byReason: [],
      },
    };
  }

  const conditions: any[] = [eq(inventoryWasteLogs.restaurantId, restaurantId)];
  if (inventoryItemId) {
    conditions.push(eq(inventoryWasteLogs.inventoryItemId, inventoryItemId));
  }
  if (reason) {
    if (!isValidWasteReason(reason)) {
      throw new WasteError(400, `Invalid waste reason filter '${reason}'`);
    }
    conditions.push(eq(inventoryWasteLogs.reason, reason));
  }
  if (startDate) {
    const start = new Date(startDate);
    if (Number.isNaN(start.getTime())) {
      throw new WasteError(400, "Invalid startDate filter");
    }
    conditions.push(gte(inventoryWasteLogs.wastedAt, start));
  }
  if (endDate) {
    const end = new Date(endDate);
    if (Number.isNaN(end.getTime())) {
      throw new WasteError(400, "Invalid endDate filter");
    }
    conditions.push(lte(inventoryWasteLogs.wastedAt, end));
  }

  const [rawLogs, invRows] = await Promise.all([
    caps.hasInventoryBatchTables
      ? executor
          .select()
          .from(inventoryWasteLogs)
          .where(and(...conditions))
          .orderBy(desc(inventoryWasteLogs.wastedAt))
      : executor
          .select({
            id: inventoryWasteLogs.id,
            restaurantId: inventoryWasteLogs.restaurantId,
            inventoryItemId: inventoryWasteLogs.inventoryItemId,
            inventoryTransactionId: inventoryWasteLogs.inventoryTransactionId,
            recordedBy: inventoryWasteLogs.recordedBy,
            reason: inventoryWasteLogs.reason,
            quantity: inventoryWasteLogs.quantity,
            unit: inventoryWasteLogs.unit,
            unitCost: inventoryWasteLogs.unitCost,
            totalCostImpact: inventoryWasteLogs.totalCostImpact,
            notes: inventoryWasteLogs.notes,
            idempotencyKey: inventoryWasteLogs.idempotencyKey,
            wastedAt: inventoryWasteLogs.wastedAt,
            createdAt: inventoryWasteLogs.createdAt,
          })
          .from(inventoryWasteLogs)
          .where(and(...conditions))
          .orderBy(desc(inventoryWasteLogs.wastedAt)),
    executor
      .select(getInventoryItemColumns(caps))
      .from(inventoryItems)
      .where(eq(inventoryItems.restaurantId, restaurantId)),
  ]);

  const invNameById = new Map<string, string>(invRows.map((i: any) => [i.id, i.name]));

  // Resolve staff names without failing if userIds are empty
  const userIds = Array.from(new Set(rawLogs.map((l: any) => l.recordedBy).filter(Boolean))) as string[];
  const userNameById = new Map<string, string>();
  if (userIds.length > 0) {
    const userRows = await executor
      .select({
        id: users.id,
        firstName: users.firstName,
        lastName: users.lastName,
        email: users.email,
      })
      .from(users)
      .where(inArray(users.id, userIds));
    for (const u of userRows) {
      const full = [u.firstName, u.lastName].filter(Boolean).join(" ").trim();
      userNameById.set(u.id, full || u.email || u.id);
    }
  }

  let totalQtyMinor = BigInt(0);
  let totalCostMinor = BigInt(0);
  const byReasonMap = new Map<string, { count: number; qtyMinor: bigint; costMinor: bigint }>();

  const logs = rawLogs.map((log: any) => {
    const qMinor = parseStockUnits(log.quantity);
    const cMinor = parseNonNegativeCostScale2(log.totalCostImpact ?? "0.00", "totalCostImpact");
    totalQtyMinor += qMinor;
    totalCostMinor += cMinor;

    const bucket = byReasonMap.get(log.reason) ?? { count: 0, qtyMinor: BigInt(0), costMinor: BigInt(0) };
    bucket.count += 1;
    bucket.qtyMinor += qMinor;
    bucket.costMinor += cMinor;
    byReasonMap.set(log.reason, bucket);

    return {
      ...log,
      itemName: invNameById.get(log.inventoryItemId) ?? "Unknown Item",
      recordedByName: log.recordedBy ? userNameById.get(log.recordedBy) ?? null : null,
    };
  });

  const byReason = Array.from(byReasonMap.entries()).map(([r, b]) => ({
    reason: r,
    count: b.count,
    totalQuantity: fromMinorUnits(b.qtyMinor, 2),
    totalCostImpact: fromMinorUnits(b.costMinor, 2),
  }));

  return {
    logs,
    summary: {
      totalEvents: logs.length,
      totalQuantity: fromMinorUnits(totalQtyMinor, 2),
      totalCostImpact: fromMinorUnits(totalCostMinor, 2),
      byReason,
    },
  };
}
