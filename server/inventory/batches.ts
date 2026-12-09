/**
 * Inventory Batch, Lot Traceability & FEFO Expiry Service
 *
 * Implements:
 * - Batch creation on partial/full PO receiving
 * - Exact BigInt scale-2 FEFO (First Expired, First Out) consumption
 * - Strict protection against consuming expired stock during sales
 * - Exact batch-level restoration on order cancellation / item removal
 * - Batch-aware waste recording
 * - Configurable expiry warning windows & idempotent inventory_alerts sync
 */
import { and, asc, eq, gt, inArray } from "drizzle-orm";
import {
  inventoryAlerts,
  inventoryBatches,
  inventoryBatchMovements,
  inventoryItems,
  restaurantSettings,
} from "@shared/schema";
import { fromMinorUnits } from "@shared/math";
import { parseStockUnits } from "./deduction";

export const DEFAULT_EXPIRY_WARNING_DAYS = 7;
export const EXPIRY_WARNING_SETTING_KEY = "inventory_expiry_warning_days";

export interface FefoBatchCandidate {
  id: string;
  batchNumber: string;
  remainingQuantity: string | number;
  receivedAt: Date | string;
  expiryDate: Date | string | null;
}

export interface FefoAllocation {
  batchId: string;
  batchNumber: string;
  deductedMinor2: bigint;
  previousRemainingMinor2: bigint;
  newRemainingMinor2: bigint;
}

export function isBatchExpired(expiryDate: Date | string | null | undefined, nowMs = Date.now()): boolean {
  if (!expiryDate) return false;
  const ms = expiryDate instanceof Date ? expiryDate.getTime() : Date.parse(String(expiryDate));
  return Number.isFinite(ms) && ms <= nowMs;
}

/**
 * Pure FEFO planner.
 * - Valid (unexpired) batches are consumed earliest-expiry first, then non-expiring
 *   batches (oldest received first).
 * - Expired batches are NEVER consumed unless `includeExpiredFirst` is explicitly true
 *   (used only for expired waste disposal, never for order sales).
 */
export function planFefoDeduction(
  batches: FefoBatchCandidate[],
  neededMinor2: bigint,
  nowMs = Date.now(),
  options?: { includeExpiredFirst?: boolean }
): {
  allocations: FefoAllocation[];
  allocatedMinor2: bigint;
  unbatchedMinor2: bigint;
  expiredSkippedMinor2: bigint;
} {
  if (neededMinor2 <= BigInt(0)) {
    return {
      allocations: [],
      allocatedMinor2: BigInt(0),
      unbatchedMinor2: BigInt(0),
      expiredSkippedMinor2: BigInt(0),
    };
  }

  let expiredSkippedMinor2 = BigInt(0);
  const valid: Array<{ batch: FefoBatchCandidate; rem: bigint; expMs: number | null; recMs: number }> = [];
  const expired: Array<{ batch: FefoBatchCandidate; rem: bigint; expMs: number; recMs: number }> = [];

  for (const b of batches) {
    const rem = parseStockUnits(b.remainingQuantity);
    if (rem <= BigInt(0)) continue;

    const expMs = b.expiryDate
      ? b.expiryDate instanceof Date
        ? b.expiryDate.getTime()
        : Date.parse(String(b.expiryDate))
      : null;
    const recMs = b.receivedAt instanceof Date ? b.receivedAt.getTime() : Date.parse(String(b.receivedAt));

    if (expMs !== null && Number.isFinite(expMs) && expMs <= nowMs) {
      expired.push({ batch: b, rem, expMs, recMs: Number.isFinite(recMs) ? recMs : 0 });
      expiredSkippedMinor2 += rem;
    } else {
      valid.push({
        batch: b,
        rem,
        expMs: expMs !== null && Number.isFinite(expMs) ? expMs : null,
        recMs: Number.isFinite(recMs) ? recMs : 0,
      });
    }
  }

  valid.sort((a, b) => {
    if (a.expMs !== null && b.expMs !== null) {
      if (a.expMs !== b.expMs) return a.expMs - b.expMs;
    } else if (a.expMs !== null) {
      return -1; // expiring batches before non-expiring batches
    } else if (b.expMs !== null) {
      return 1;
    }
    if (a.recMs !== b.recMs) return a.recMs - b.recMs;
    return a.batch.id.localeCompare(b.batch.id);
  });

  expired.sort((a, b) => {
    if (a.expMs !== b.expMs) return a.expMs - b.expMs;
    if (a.recMs !== b.recMs) return a.recMs - b.recMs;
    return a.batch.id.localeCompare(b.batch.id);
  });

  const ordered = options?.includeExpiredFirst ? [...expired, ...valid] : valid;
  let remainingNeed = neededMinor2;
  const allocations: FefoAllocation[] = [];
  let allocatedMinor2 = BigInt(0);

  for (const entry of ordered) {
    if (remainingNeed <= BigInt(0)) break;
    const take = entry.rem < remainingNeed ? entry.rem : remainingNeed;
    if (take <= BigInt(0)) continue;
    allocations.push({
      batchId: entry.batch.id,
      batchNumber: entry.batch.batchNumber,
      deductedMinor2: take,
      previousRemainingMinor2: entry.rem,
      newRemainingMinor2: entry.rem - take,
    });
    allocatedMinor2 += take;
    remainingNeed -= take;
  }

  return {
    allocations,
    allocatedMinor2,
    unbatchedMinor2: remainingNeed,
    expiredSkippedMinor2: options?.includeExpiredFirst ? BigInt(0) : expiredSkippedMinor2,
  };
}

export async function getExpiryWarningDays(executor: any, restaurantId: string): Promise<number> {
  const [row] = await executor
    .select()
    .from(restaurantSettings)
    .where(
      and(
        eq(restaurantSettings.restaurantId, restaurantId),
        eq(restaurantSettings.settingKey, EXPIRY_WARNING_SETTING_KEY)
      )
    )
    .limit(1);

  const raw = (row?.settingValue as any)?.days;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_EXPIRY_WARNING_DAYS;
}

export async function setExpiryWarningDays(
  executor: any,
  restaurantId: string,
  days: number
): Promise<number> {
  if (!Number.isInteger(days) || days < 0 || days > 365) {
    throw new Error("expiryWarningDays must be an integer between 0 and 365");
  }
  await executor
    .insert(restaurantSettings)
    .values({
      restaurantId,
      settingKey: EXPIRY_WARNING_SETTING_KEY,
      settingValue: { days },
    })
    .onConflictDoUpdate({
      target: [restaurantSettings.restaurantId, restaurantSettings.settingKey],
      set: {
        settingValue: { days },
        updatedAt: new Date(),
      },
    });
  return days;
}

export async function createBatchOnReceiveInTx(
  tx: any,
  params: {
    restaurantId: string;
    inventoryItemId: string;
    supplierId: string | null;
    purchaseOrderId: string;
    purchaseOrderReceiptId: string;
    inventoryTransactionId: string;
    batchNumber: string;
    quantityStr: string;
    unitCost: string;
    receivedAt: Date;
    expiryDate: Date | null;
    notes?: string | null;
  }
) {
  const [batch] = await tx
    .insert(inventoryBatches)
    .values({
      restaurantId: params.restaurantId,
      inventoryItemId: params.inventoryItemId,
      supplierId: params.supplierId,
      purchaseOrderId: params.purchaseOrderId,
      purchaseOrderReceiptId: params.purchaseOrderReceiptId,
      batchNumber: params.batchNumber,
      receivedQuantity: params.quantityStr,
      remainingQuantity: params.quantityStr,
      unitCost: params.unitCost,
      receivedAt: params.receivedAt,
      expiryDate: params.expiryDate,
      notes: params.notes ?? null,
    })
    .returning();

  await tx.insert(inventoryBatchMovements).values({
    restaurantId: params.restaurantId,
    batchId: batch.id,
    inventoryItemId: params.inventoryItemId,
    inventoryTransactionId: params.inventoryTransactionId,
    movementType: "receive",
    quantity: params.quantityStr,
    previousRemaining: "0.00",
    newRemaining: params.quantityStr,
    notes: `PO batch received (${params.batchNumber})`,
  });

  await syncExpiryAlertsInTx(tx, params.restaurantId, params.inventoryItemId);
  return batch;
}

export async function consumeBatchesFefoInTx(
  tx: any,
  params: {
    restaurantId: string;
    inventoryItemId: string;
    inventoryTransactionId: string;
    orderId?: string | null;
    neededMinor2: bigint;
    movementType?: "deduct" | "waste";
    wasteLogId?: string | null;
    includeExpiredFirst?: boolean;
    notes?: string | null;
  }
) {
  const batches = await tx
    .select()
    .from(inventoryBatches)
    .where(
      and(
        eq(inventoryBatches.restaurantId, params.restaurantId),
        eq(inventoryBatches.inventoryItemId, params.inventoryItemId),
        gt(inventoryBatches.remainingQuantity, "0.00")
      )
    )
    .orderBy(asc(inventoryBatches.expiryDate), asc(inventoryBatches.receivedAt))
    .for("update");

  if (batches.length === 0) {
    return {
      allocations: [] as FefoAllocation[],
      allocatedMinor2: BigInt(0),
      unbatchedMinor2: params.neededMinor2,
      expiredSkippedMinor2: BigInt(0),
    };
  }

  const plan = planFefoDeduction(batches, params.neededMinor2, Date.now(), {
    includeExpiredFirst: params.includeExpiredFirst,
  });

  const now = new Date();
  for (const alloc of plan.allocations) {
    const newRemStr = fromMinorUnits(alloc.newRemainingMinor2, 2);
    const prevRemStr = fromMinorUnits(alloc.previousRemainingMinor2, 2);
    const dedStr = fromMinorUnits(-alloc.deductedMinor2, 2);

    await tx
      .update(inventoryBatches)
      .set({ remainingQuantity: newRemStr, updatedAt: now })
      .where(eq(inventoryBatches.id, alloc.batchId));

    await tx.insert(inventoryBatchMovements).values({
      restaurantId: params.restaurantId,
      batchId: alloc.batchId,
      inventoryItemId: params.inventoryItemId,
      inventoryTransactionId: params.inventoryTransactionId,
      orderId: params.orderId ?? null,
      wasteLogId: params.wasteLogId ?? null,
      movementType: params.movementType ?? "deduct",
      quantity: dedStr,
      previousRemaining: prevRemStr,
      newRemaining: newRemStr,
      notes: params.notes ?? `FEFO ${params.movementType ?? "deduct"} (${alloc.batchNumber})`,
    });
  }

  await syncExpiryAlertsInTx(tx, params.restaurantId, params.inventoryItemId);
  return plan;
}

export async function restoreBatchesForOrderInTx(
  tx: any,
  params: {
    restaurantId: string;
    inventoryItemId: string;
    orderId: string;
    inventoryTransactionId: string;
    restoreMinor2: bigint;
    notes?: string | null;
  }
) {
  if (params.restoreMinor2 <= BigInt(0)) return BigInt(0);

  const movements = await tx
    .select()
    .from(inventoryBatchMovements)
    .where(
      and(
        eq(inventoryBatchMovements.restaurantId, params.restaurantId),
        eq(inventoryBatchMovements.orderId, params.orderId),
        eq(inventoryBatchMovements.inventoryItemId, params.inventoryItemId),
        inArray(inventoryBatchMovements.movementType, ["deduct", "restore"])
      )
    )
    .orderBy(asc(inventoryBatchMovements.createdAt));

  if (movements.length === 0) return BigInt(0);

  // Net deducted per batch = sum(-quantity)
  const netByBatch = new Map<string, bigint>();
  for (const m of movements) {
    const q = parseStockUnits(m.quantity);
    netByBatch.set(m.batchId, (netByBatch.get(m.batchId) ?? BigInt(0)) - q);
  }

  let remainingToRestore = params.restoreMinor2;
  let totalRestored = BigInt(0);
  const now = new Date();

  const batchIds = Array.from(netByBatch.entries())
    .filter(([, net]) => net > BigInt(0))
    .map(([id]) => id)
    .sort();

  for (const batchId of batchIds) {
    if (remainingToRestore <= BigInt(0)) break;
    const netDeducted = netByBatch.get(batchId) ?? BigInt(0);
    if (netDeducted <= BigInt(0)) continue;

    const [batch] = await tx
      .select()
      .from(inventoryBatches)
      .where(and(eq(inventoryBatches.id, batchId), eq(inventoryBatches.restaurantId, params.restaurantId)))
      .for("update");

    if (!batch) continue;

    const prevRem = parseStockUnits(batch.remainingQuantity);
    const maxCap = parseStockUnits(batch.receivedQuantity) - prevRem;
    const cap = netDeducted < maxCap ? netDeducted : maxCap;
    const restoreAmt = remainingToRestore < cap ? remainingToRestore : cap;
    if (restoreAmt <= BigInt(0)) continue;

    const newRem = prevRem + restoreAmt;
    await tx
      .update(inventoryBatches)
      .set({ remainingQuantity: fromMinorUnits(newRem, 2), updatedAt: now })
      .where(eq(inventoryBatches.id, batch.id));

    await tx.insert(inventoryBatchMovements).values({
      restaurantId: params.restaurantId,
      batchId: batch.id,
      inventoryItemId: params.inventoryItemId,
      inventoryTransactionId: params.inventoryTransactionId,
      orderId: params.orderId,
      movementType: "restore",
      quantity: fromMinorUnits(restoreAmt, 2),
      previousRemaining: fromMinorUnits(prevRem, 2),
      newRemaining: fromMinorUnits(newRem, 2),
      notes: params.notes ?? `Order cancellation/return restored to batch ${batch.batchNumber}`,
    });

    remainingToRestore -= restoreAmt;
    totalRestored += restoreAmt;
  }

  await syncExpiryAlertsInTx(tx, params.restaurantId, params.inventoryItemId);
  return totalRestored;
}

export async function syncExpiryAlertsInTx(
  tx: any,
  restaurantId: string,
  inventoryItemId?: string
): Promise<{ activeAlerts: number }> {
  const warningDays = await getExpiryWarningDays(tx, restaurantId);
  const now = new Date();
  const windowEndMs = now.getTime() + warningDays * 24 * 60 * 60 * 1000;

  const itemFilter = inventoryItemId
    ? and(eq(inventoryItems.restaurantId, restaurantId), eq(inventoryItems.id, inventoryItemId))
    : eq(inventoryItems.restaurantId, restaurantId);

  const items = await tx
    .select({ id: inventoryItems.id, name: inventoryItems.name, unit: inventoryItems.unit })
    .from(inventoryItems)
    .where(itemFilter);

  if (items.length === 0) return { activeAlerts: 0 };
  const itemById = new Map<string, { id: string; name: string; unit: string }>(
    items.map((i: any) => [i.id, i])
  );

  const batchCond = inventoryItemId
    ? and(
        eq(inventoryBatches.restaurantId, restaurantId),
        eq(inventoryBatches.inventoryItemId, inventoryItemId),
        gt(inventoryBatches.remainingQuantity, "0.00")
      )
    : and(
        eq(inventoryBatches.restaurantId, restaurantId),
        gt(inventoryBatches.remainingQuantity, "0.00")
      );

  const activeBatches = await tx.select().from(inventoryBatches).where(batchCond);

  const atRiskByItem = new Map<string, { expiredCount: number; expiringCount: number; earliestMessage: string }>();
  for (const b of activeBatches) {
    if (!b.expiryDate) continue;
    const expMs = new Date(b.expiryDate).getTime();
    if (!Number.isFinite(expMs) || expMs > windowEndMs) continue;

    const item = itemById.get(b.inventoryItemId);
    if (!item) continue;

    const dateStr = new Date(b.expiryDate).toISOString().slice(0, 10);
    const isExp = expMs <= now.getTime();
    const existing = atRiskByItem.get(b.inventoryItemId) ?? {
      expiredCount: 0,
      expiringCount: 0,
      earliestMessage: isExp
        ? `${item.name}: batch ${b.batchNumber} expired on ${dateStr} (${b.remainingQuantity} ${item.unit})`
        : `${item.name}: batch ${b.batchNumber} expires on ${dateStr} (${b.remainingQuantity} ${item.unit})`,
    };
    if (isExp) existing.expiredCount++;
    else existing.expiringCount++;
    atRiskByItem.set(b.inventoryItemId, existing);
  }

  let activeCount = 0;
  for (const item of items) {
    const risk = atRiskByItem.get(item.id);
    const existingExpiryAlerts = await tx
      .select()
      .from(inventoryAlerts)
      .where(
        and(
          eq(inventoryAlerts.restaurantId, restaurantId),
          eq(inventoryAlerts.inventoryItemId, item.id),
          eq(inventoryAlerts.alertType, "expiry"),
          eq(inventoryAlerts.isResolved, false)
        )
      );

    if (risk) {
      activeCount++;
      if (existingExpiryAlerts.length === 0) {
        await tx.insert(inventoryAlerts).values({
          restaurantId,
          inventoryItemId: item.id,
          alertType: "expiry",
          message: risk.earliestMessage,
          isResolved: false,
        });
      }
    } else if (existingExpiryAlerts.length > 0) {
      await tx
        .update(inventoryAlerts)
        .set({ isResolved: true, resolvedAt: now })
        .where(
          and(
            eq(inventoryAlerts.restaurantId, restaurantId),
            eq(inventoryAlerts.inventoryItemId, item.id),
            eq(inventoryAlerts.alertType, "expiry"),
            eq(inventoryAlerts.isResolved, false)
          )
        );
    }
  }

  return { activeAlerts: activeCount };
}
