import { and, eq, gt, inArray, isNull, like, ne, or, sql } from "drizzle-orm";
import {
  inventoryAlerts,
  inventoryItems,
  inventoryTransactions,
  menuItemRecipes,
  orderItems,
  restaurantFeatureAllowlist,
} from "@shared/schema";
import { fromMinorUnits, parseMonetaryInput } from "@shared/math";
import {
  getInventoryItemColumns,
  getInventoryTransactionColumns,
  getSchemaCapabilities,
  type SchemaCapabilities,
} from "../db-compat";
import { consumeBatchesFefoInTx, restoreBatchesForOrderInTx } from "./batches";
import { syncAuto86ForInventoryItemsInTx } from "./controls-and-analytics";

const STOCK_DECIMALS = 2;
const RECIPE_DECIMALS = 4;
const SCALE_4_TO_2_DIVISOR = BigInt(100);
const SCALE_4_TO_2_HALF = BigInt(50);

export const CONFIRMED_INVENTORY_STATUSES = [
  "confirmed",
  "preparing",
  "ready",
  "served",
  "completed",
] as const;

export function isConfirmedInventoryStatus(status?: string | null): boolean {
  return Boolean(status && (CONFIRMED_INVENTORY_STATUSES as readonly string[]).includes(status));
}

async function isInventoryManagementEnabledInTx(tx: any, restaurantId: string): Promise<boolean> {
  const now = new Date();
  const [feature] = await tx
    .select({ id: restaurantFeatureAllowlist.id })
    .from(restaurantFeatureAllowlist)
    .where(
      and(
        eq(restaurantFeatureAllowlist.restaurantId, restaurantId),
        eq(restaurantFeatureAllowlist.featureKey, "inventory_management"),
        eq(restaurantFeatureAllowlist.isEnabled, true),
        or(isNull(restaurantFeatureAllowlist.expiresAt), gt(restaurantFeatureAllowlist.expiresAt, now))
      )
    );
  return !!feature;
}

function roundScale4ToScale2(valueScale4: bigint): bigint {
  if (valueScale4 >= BigInt(0)) {
    return (valueScale4 + SCALE_4_TO_2_HALF) / SCALE_4_TO_2_DIVISOR;
  }
  return -((-valueScale4 + SCALE_4_TO_2_HALF) / SCALE_4_TO_2_DIVISOR);
}

export function parseStockUnits(value: unknown): bigint {
  const parsed = parseMonetaryInput(value ?? "0.00", {
    maxDecimals: STOCK_DECIMALS,
    allowNegative: true,
    rounding: "roundHalfUp",
  });
  return parsed.valid && parsed.minorUnits !== undefined ? parsed.minorUnits : BigInt(0);
}

function parseRecipeUnits(value: unknown): bigint {
  const parsed = parseMonetaryInput(value ?? "0", {
    maxDecimals: RECIPE_DECIMALS,
    allowNegative: false,
    rounding: "reject",
  });
  if (!parsed.valid || parsed.minorUnits === undefined) {
    throw new Error(`Invalid recipe quantity '${String(value)}': ${parsed.error || "failed to parse"}`);
  }
  return parsed.minorUnits;
}

function extractSelectedModifierIds(modifiersField: unknown): Set<string> {
  const ids = new Set<string>();
  if (!Array.isArray(modifiersField)) return ids;
  for (const mod of modifiersField) {
    if (mod && typeof mod === "object") {
      const m = mod as Record<string, unknown>;
      const id = m.id ?? m.modifierId;
      if (typeof id === "string" && id.trim()) {
        ids.add(id.trim());
      }
    }
  }
  return ids;
}

function getOrderTag(orderId: string): string {
  return `[order:${orderId}]`;
}

function getOrderItemTag(orderId: string, orderItemId: string): string {
  return `[order:${orderId}][item:${orderItemId}]`;
}

export async function insertInventoryTransactionCompat(
  tx: any,
  caps: SchemaCapabilities,
  values: {
    restaurantId: string;
    inventoryItemId: string;
    orderId?: string | null;
    userId?: string | null;
    type: string;
    quantity: string;
    previousStock?: string | null;
    newStock?: string | null;
    costPerUnit?: string | null;
    idempotencyKey?: string | null;
    notes?: string | null;
  }
): Promise<any> {
  if (caps.hasInventoryOrderColumns) {
    const [row] = await tx
      .insert(inventoryTransactions)
      .values({
        restaurantId: values.restaurantId,
        inventoryItemId: values.inventoryItemId,
        orderId: values.orderId ?? null,
        userId: values.userId ?? null,
        type: values.type,
        quantity: values.quantity,
        previousStock: values.previousStock ?? null,
        newStock: values.newStock ?? null,
        costPerUnit: values.costPerUnit ?? null,
        idempotencyKey: values.idempotencyKey ?? null,
        notes: values.notes ?? null,
      })
      .returning(getInventoryTransactionColumns(caps));
    return row;
  }

  const res = await tx.execute(sql`
    INSERT INTO "inventory_transactions" (
      "restaurant_id", "inventory_item_id", "user_id", "type",
      "quantity", "previous_stock", "new_stock", "cost_per_unit", "notes"
    ) VALUES (
      ${values.restaurantId},
      ${values.inventoryItemId},
      ${values.userId ?? null},
      ${values.type},
      ${values.quantity},
      ${values.previousStock ?? null},
      ${values.newStock ?? null},
      ${values.costPerUnit ?? null},
      ${values.notes ?? null}
    )
    RETURNING
      "id",
      "restaurant_id" AS "restaurantId",
      "inventory_item_id" AS "inventoryItemId",
      "user_id" AS "userId",
      "type",
      "quantity",
      "previous_stock" AS "previousStock",
      "new_stock" AS "newStock",
      "cost_per_unit" AS "costPerUnit",
      "notes",
      "created_at" AS "createdAt"
  `);
  return res?.rows?.[0];
}

export async function syncInventoryAlertsInTx(
  tx: any,
  restaurantId: string,
  item: { id: string; name: string; unit: string; minStockLevel: string | null },
  newStockMinor2: bigint
): Promise<void> {
  const minLevelMinor2 = parseStockUnits(item.minStockLevel ?? "0.00");
  const existingAlerts = await tx
    .select()
    .from(inventoryAlerts)
    .where(
      and(
        eq(inventoryAlerts.restaurantId, restaurantId),
        eq(inventoryAlerts.inventoryItemId, item.id),
        eq(inventoryAlerts.isResolved, false)
      )
    );

  const hasLowAlert = existingAlerts.some((a: any) => a.alertType === "low_stock");
  const hasOutAlert = existingAlerts.some((a: any) => a.alertType === "out_of_stock");

  if (newStockMinor2 <= BigInt(0)) {
    if (!hasOutAlert) {
      await tx.insert(inventoryAlerts).values({
        restaurantId,
        inventoryItemId: item.id,
        alertType: "out_of_stock",
        message: `${item.name} is out of stock`,
        isResolved: false,
      });
    }
  } else {
    if (hasOutAlert) {
      await tx
        .update(inventoryAlerts)
        .set({ isResolved: true, resolvedAt: new Date() })
        .where(
          and(
            eq(inventoryAlerts.restaurantId, restaurantId),
            eq(inventoryAlerts.inventoryItemId, item.id),
            eq(inventoryAlerts.alertType, "out_of_stock"),
            eq(inventoryAlerts.isResolved, false)
          )
        );
    }

    if (newStockMinor2 <= minLevelMinor2) {
      if (!hasLowAlert) {
        const formatted = fromMinorUnits(newStockMinor2, STOCK_DECIMALS);
        await tx.insert(inventoryAlerts).values({
          restaurantId,
          inventoryItemId: item.id,
          alertType: "low_stock",
          message: `${item.name} is below minimum stock level (${formatted} ${item.unit} remaining)`,
          isResolved: false,
        });
      }
    } else if (hasLowAlert) {
      await tx
        .update(inventoryAlerts)
        .set({ isResolved: true, resolvedAt: new Date() })
        .where(
          and(
            eq(inventoryAlerts.restaurantId, restaurantId),
            eq(inventoryAlerts.inventoryItemId, item.id),
            eq(inventoryAlerts.alertType, "low_stock"),
            eq(inventoryAlerts.isResolved, false)
          )
        );
    }
  }

  await syncAuto86ForInventoryItemsInTx(tx, restaurantId, [item.id]);
}

async function applyStockDeltaBatchInTx(
  tx: any,
  caps: SchemaCapabilities,
  params: {
    restaurantId: string;
    orderId: string;
    userId?: string | null;
    deltasScale2: Map<string, bigint>;
    type: "sale" | "return";
    buildIdempotencyKey: (invId: string) => string;
    buildNotes: (invId: string) => string;
  }
): Promise<number> {
  const { restaurantId, orderId, userId = null, deltasScale2, type, buildIdempotencyKey, buildNotes } = params;
  const sortedIds = Array.from(deltasScale2.keys()).sort();
  let updatedCount = 0;

  for (const invId of sortedIds) {
    const absDelta2 = deltasScale2.get(invId)!;
    if (absDelta2 <= BigInt(0)) continue;

    const [invItem] = await tx
      .select(getInventoryItemColumns(caps))
      .from(inventoryItems)
      .where(and(eq(inventoryItems.id, invId), eq(inventoryItems.restaurantId, restaurantId)))
      .for("update");

    if (!invItem) continue;

    const previousStockMinor2 = parseStockUnits(invItem.currentStock);
    const signedDelta2 = type === "sale" ? -absDelta2 : absDelta2;
    const newStockMinor2 = previousStockMinor2 + signedDelta2;

    await tx
      .update(inventoryItems)
      .set({
        currentStock: fromMinorUnits(newStockMinor2, STOCK_DECIMALS),
        updatedAt: new Date(),
      })
      .where(eq(inventoryItems.id, invId));

    const createdTx = await insertInventoryTransactionCompat(tx, caps, {
      restaurantId,
      inventoryItemId: invId,
      orderId,
      userId,
      type,
      quantity: fromMinorUnits(signedDelta2, STOCK_DECIMALS),
      previousStock: fromMinorUnits(previousStockMinor2, STOCK_DECIMALS),
      newStock: fromMinorUnits(newStockMinor2, STOCK_DECIMALS),
      costPerUnit: invItem.costPerUnit ?? "0.00",
      idempotencyKey: caps.hasInventoryOrderColumns ? buildIdempotencyKey(invId) : null,
      notes: buildNotes(invId),
    });

    if (caps.hasInventoryBatchTables && createdTx?.id) {
      if (type === "sale") {
        await consumeBatchesFefoInTx(tx, {
          restaurantId,
          inventoryItemId: invId,
          inventoryTransactionId: createdTx.id,
          orderId,
          neededMinor2: absDelta2,
          movementType: "deduct",
          notes: buildNotes(invId),
        });
      } else {
        await restoreBatchesForOrderInTx(tx, {
          restaurantId,
          inventoryItemId: invId,
          orderId,
          inventoryTransactionId: createdTx.id,
          restoreMinor2: absDelta2,
          notes: buildNotes(invId),
        });
      }
    }

    await syncInventoryAlertsInTx(tx, restaurantId, invItem, newStockMinor2);
    updatedCount++;
  }

  return updatedCount;
}

async function computeRecipeRequirementForItem(
  tx: any,
  restaurantId: string,
  menuItemId: string | null | undefined,
  quantity: number,
  modifiersField: unknown
): Promise<Map<string, bigint>> {
  const result = new Map<string, bigint>();
  if (!menuItemId || quantity <= 0) return result;

  const recipes = await tx
    .select()
    .from(menuItemRecipes)
    .where(and(eq(menuItemRecipes.restaurantId, restaurantId), eq(menuItemRecipes.menuItemId, menuItemId)));

  if (recipes.length === 0) return result;

  const itemQty = BigInt(quantity);
  const selectedModifiers = extractSelectedModifierIds(modifiersField);
  const scale4Map = new Map<string, bigint>();

  for (const recipe of recipes) {
    if (recipe.modifierId && !selectedModifiers.has(recipe.modifierId)) continue;
    const recipeQty4 = parseRecipeUnits(recipe.quantity);
    const totalDelta4 = recipeQty4 * itemQty;
    if (totalDelta4 <= BigInt(0)) continue;
    scale4Map.set(recipe.inventoryItemId, (scale4Map.get(recipe.inventoryItemId) ?? BigInt(0)) + totalDelta4);
  }

  for (const [invId, val4] of Array.from(scale4Map.entries())) {
    const val2 = roundScale4ToScale2(val4);
    if (val2 > BigInt(0)) result.set(invId, val2);
  }
  return result;
}

async function loadNetDeductedMap(
  tx: any,
  caps: SchemaCapabilities,
  restaurantId: string,
  orderId: string,
  orderItemId?: string
): Promise<{ netByInv: Map<string, bigint>; txCount: number }> {
  const cols = getInventoryTransactionColumns(caps);
  const rows =
    caps.hasInventoryOrderColumns && !orderItemId
      ? await tx
          .select(cols)
          .from(inventoryTransactions)
          .where(and(eq(inventoryTransactions.restaurantId, restaurantId), eq(inventoryTransactions.orderId, orderId)))
      : await tx
          .select(cols)
          .from(inventoryTransactions)
          .where(
            and(
              eq(inventoryTransactions.restaurantId, restaurantId),
              like(
                inventoryTransactions.notes,
                `%${orderItemId ? getOrderItemTag(orderId, orderItemId) : `[order:${orderId}`}%`
              )
            )
          );

  const netByInv = new Map<string, bigint>();
  for (const row of rows) {
    if (row.type !== "sale" && row.type !== "return") continue;
    const signedQty2 = parseStockUnits(row.quantity);
    // sale is negative (-deducted), return is positive (+restored) -> netDeducted = sum(-quantity)
    const current = netByInv.get(row.inventoryItemId) ?? BigInt(0);
    netByInv.set(row.inventoryItemId, current - signedQty2);
  }
  return { netByInv, txCount: rows.length };
}

export interface OrderInventoryResult {
  deducted: boolean;
  restored?: boolean;
  itemCount: number;
}

/**
 * Transactionally deducts recipe + modifier ingredients for an order upon confirmation.
 * Idempotent per order/item: repeated calls on the same order are safe no-ops.
 */
export async function deductInventoryForOrder(
  tx: any,
  params: { restaurantId: string; orderId: string; userId?: string | null; orderNumber?: string | null }
): Promise<OrderInventoryResult> {
  const { restaurantId, orderId, userId = null, orderNumber } = params;
  if (!(await isInventoryManagementEnabledInTx(tx, restaurantId))) {
    return { deducted: false, itemCount: 0 };
  }
  const caps = await getSchemaCapabilities(tx);

  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`inv_order:${orderId}`}))`);

  // Check if whole-order deduction already occurred
  const { netByInv: existingOrderNet } = await loadNetDeductedMap(tx, caps, restaurantId, orderId);
  if (Array.from(existingOrderNet.values()).some((v) => v > BigInt(0))) {
    return { deducted: false, itemCount: 0 };
  }

  const items = await tx
    .select()
    .from(orderItems)
    .where(and(eq(orderItems.orderId, orderId), ne(orderItems.status, "cancelled")));

  if (items.length === 0) {
    return { deducted: false, itemCount: 0 };
  }

  let updatedCount = 0;
  for (const item of items) {
    const { netByInv: existingItemNet } = await loadNetDeductedMap(tx, caps, restaurantId, orderId, item.id);
    if (Array.from(existingItemNet.values()).some((v) => v > BigInt(0))) continue;

    const deltas2 = await computeRecipeRequirementForItem(
      tx,
      restaurantId,
      item.menuItemId,
      Number(item.quantity),
      item.modifiers
    );
    if (deltas2.size === 0) continue;

    const itemTag = getOrderItemTag(orderId, item.id);
    updatedCount += await applyStockDeltaBatchInTx(tx, caps, {
      restaurantId,
      orderId,
      userId,
      deltasScale2: deltas2,
      type: "sale",
      buildIdempotencyKey: (invId) => `order_item_deduct:${orderId}:${item.id}:${invId}:0`,
      buildNotes: () => `${itemTag} ${getOrderTag(orderId)} Auto-deducted for order ${orderNumber || orderId}`,
    });
  }

  return { deducted: updatedCount > 0, itemCount: updatedCount };
}

/**
 * Deducts inventory for newly added items on an already-confirmed order.
 */
export async function deductAddedOrderItems(
  tx: any,
  params: { restaurantId: string; orderId: string; items: any[]; userId?: string | null; orderNumber?: string | null }
): Promise<OrderInventoryResult> {
  const { restaurantId, orderId, items, userId = null, orderNumber } = params;
  if (!(await isInventoryManagementEnabledInTx(tx, restaurantId))) {
    return { deducted: false, itemCount: 0 };
  }
  const caps = await getSchemaCapabilities(tx);

  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`inv_order:${orderId}`}))`);

  let updatedCount = 0;
  for (const item of items) {
    if (item.status === "cancelled") continue;
    const { netByInv, txCount } = await loadNetDeductedMap(tx, caps, restaurantId, orderId, item.id);
    if (Array.from(netByInv.values()).some((v) => v > BigInt(0))) continue;

    const deltas2 = await computeRecipeRequirementForItem(
      tx,
      restaurantId,
      item.menuItemId,
      Number(item.quantity),
      item.modifiers
    );
    if (deltas2.size === 0) continue;

    const itemTag = getOrderItemTag(orderId, item.id);
    updatedCount += await applyStockDeltaBatchInTx(tx, caps, {
      restaurantId,
      orderId,
      userId,
      deltasScale2: deltas2,
      type: "sale",
      buildIdempotencyKey: (invId) => `order_item_deduct:${orderId}:${item.id}:${invId}:${txCount}`,
      buildNotes: () => `${itemTag} ${getOrderTag(orderId)} Auto-deducted added item on order ${orderNumber || orderId}`,
    });
  }

  return { deducted: updatedCount > 0, itemCount: updatedCount };
}

/**
 * Synchronizes inventory delta when an item on a confirmed order changes quantity or is cancelled/uncancelled.
 * Restorations always use exact previously-deducted quantities so later recipe edits never inflate stock.
 */
export async function syncUpdatedOrderItemInventory(
  tx: any,
  params: {
    restaurantId: string;
    orderId: string;
    orderItemId: string;
    menuItemId: string | null | undefined;
    modifiers: unknown;
    oldQty: number;
    newQty: number;
    oldStatus: string;
    newStatus: string;
    userId?: string | null;
    orderNumber?: string | null;
  }
): Promise<OrderInventoryResult> {
  const {
    restaurantId,
    orderId,
    orderItemId,
    menuItemId,
    modifiers,
    oldQty,
    newQty,
    oldStatus,
    newStatus,
    userId = null,
    orderNumber,
  } = params;
  if (!(await isInventoryManagementEnabledInTx(tx, restaurantId))) {
    return { deducted: false, restored: false, itemCount: 0 };
  }
  const caps = await getSchemaCapabilities(tx);

  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`inv_order:${orderId}`}))`);

  const { netByInv, txCount } = await loadNetDeductedMap(tx, caps, restaurantId, orderId, orderItemId);
  const itemTag = getOrderItemTag(orderId, orderItemId);

  // 1) Item transitioned to cancelled -> restore exact remaining netDeducted for this item
  if (oldStatus !== "cancelled" && newStatus === "cancelled") {
    const toRestore = new Map<string, bigint>();
    for (const [invId, net] of Array.from(netByInv.entries())) {
      if (net > BigInt(0)) toRestore.set(invId, net);
    }
    if (toRestore.size === 0) return { deducted: false, restored: false, itemCount: 0 };

    const count = await applyStockDeltaBatchInTx(tx, caps, {
      restaurantId,
      orderId,
      userId,
      deltasScale2: toRestore,
      type: "return",
      buildIdempotencyKey: (invId) => `order_item_cancel:${orderId}:${orderItemId}:${invId}:${txCount}`,
      buildNotes: () => `${itemTag} ${getOrderTag(orderId)} Restored on item cancellation (${orderNumber || orderId})`,
    });
    return { deducted: false, restored: count > 0, itemCount: count };
  }

  // 2) Item uncancelled -> deduct current recipe * newQty
  if (oldStatus === "cancelled" && newStatus !== "cancelled") {
    const deltas2 = await computeRecipeRequirementForItem(tx, restaurantId, menuItemId, newQty, modifiers);
    if (deltas2.size === 0) return { deducted: false, itemCount: 0 };

    const count = await applyStockDeltaBatchInTx(tx, caps, {
      restaurantId,
      orderId,
      userId,
      deltasScale2: deltas2,
      type: "sale",
      buildIdempotencyKey: (invId) => `order_item_uncancel:${orderId}:${orderItemId}:${invId}:${txCount}`,
      buildNotes: () => `${itemTag} ${getOrderTag(orderId)} Deducted on item reactivation (${orderNumber || orderId})`,
    });
    return { deducted: count > 0, itemCount: count };
  }

  // 3) Cancelled item quantity change is a no-op
  if (newStatus === "cancelled" || newQty === oldQty) {
    return { deducted: false, restored: false, itemCount: 0 };
  }

  // 4) Quantity reduced -> restore proportional exact previously-deducted quantity
  if (newQty < oldQty && oldQty > 0) {
    const removedUnits = BigInt(oldQty - newQty);
    const oldUnits = BigInt(oldQty);
    const toRestore = new Map<string, bigint>();
    for (const [invId, net] of Array.from(netByInv.entries())) {
      if (net <= BigInt(0)) continue;
      const restoreAmt = (net * removedUnits + oldUnits / BigInt(2)) / oldUnits;
      const clamped = restoreAmt > net ? net : restoreAmt;
      if (clamped > BigInt(0)) toRestore.set(invId, clamped);
    }
    if (toRestore.size === 0) return { deducted: false, restored: false, itemCount: 0 };

    const count = await applyStockDeltaBatchInTx(tx, caps, {
      restaurantId,
      orderId,
      userId,
      deltasScale2: toRestore,
      type: "return",
      buildIdempotencyKey: (invId) => `order_item_qty_dec:${orderId}:${orderItemId}:${invId}:${txCount}`,
      buildNotes: () => `${itemTag} ${getOrderTag(orderId)} Restored qty reduction (${oldQty}->${newQty}) (${orderNumber || orderId})`,
    });
    return { deducted: false, restored: count > 0, itemCount: count };
  }

  // 5) Quantity increased -> deduct ONLY the added delta units
  if (newQty > oldQty) {
    const addedUnits = newQty - oldQty;
    const deltas2 = await computeRecipeRequirementForItem(tx, restaurantId, menuItemId, addedUnits, modifiers);
    if (deltas2.size === 0) return { deducted: false, itemCount: 0 };

    const count = await applyStockDeltaBatchInTx(tx, caps, {
      restaurantId,
      orderId,
      userId,
      deltasScale2: deltas2,
      type: "sale",
      buildIdempotencyKey: (invId) => `order_item_qty_inc:${orderId}:${orderItemId}:${invId}:${txCount}`,
      buildNotes: () => `${itemTag} ${getOrderTag(orderId)} Deducted qty increase (${oldQty}->${newQty}) (${orderNumber || orderId})`,
    });
    return { deducted: count > 0, itemCount: count };
  }

  return { deducted: false, restored: false, itemCount: 0 };
}

/**
 * Restores remaining deducted inventory when an item is deleted from a confirmed order.
 */
export async function restoreDeletedOrderItemInventory(
  tx: any,
  params: { restaurantId: string; orderId: string; orderItemId: string; userId?: string | null; orderNumber?: string | null }
): Promise<OrderInventoryResult> {
  const { restaurantId, orderId, orderItemId, userId = null, orderNumber } = params;
  if (!(await isInventoryManagementEnabledInTx(tx, restaurantId))) {
    return { deducted: false, restored: false, itemCount: 0 };
  }
  const caps = await getSchemaCapabilities(tx);

  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`inv_order:${orderId}`}))`);

  const { netByInv, txCount } = await loadNetDeductedMap(tx, caps, restaurantId, orderId, orderItemId);
  const toRestore = new Map<string, bigint>();
  for (const [invId, net] of Array.from(netByInv.entries())) {
    if (net > BigInt(0)) toRestore.set(invId, net);
  }
  if (toRestore.size === 0) return { deducted: false, restored: false, itemCount: 0 };

  const itemTag = getOrderItemTag(orderId, orderItemId);
  const count = await applyStockDeltaBatchInTx(tx, caps, {
    restaurantId,
    orderId,
    userId,
    deltasScale2: toRestore,
    type: "return",
    buildIdempotencyKey: (invId) => `order_item_delete:${orderId}:${orderItemId}:${invId}:${txCount}`,
    buildNotes: () => `${itemTag} ${getOrderTag(orderId)} Restored on item deletion (${orderNumber || orderId})`,
  });
  return { deducted: false, restored: count > 0, itemCount: count };
}

/**
 * Transactionally restores all remaining net-deducted inventory quantities when an order is cancelled.
 * Idempotent per order: accounts for any partial item cancellations/deletions already restored.
 */
export async function restoreInventoryForOrder(
  tx: any,
  params: { restaurantId: string; orderId: string; userId?: string | null; orderNumber?: string | null }
): Promise<OrderInventoryResult> {
  const { restaurantId, orderId, userId = null, orderNumber } = params;
  if (!(await isInventoryManagementEnabledInTx(tx, restaurantId))) {
    return { deducted: false, itemCount: 0 };
  }
  const caps = await getSchemaCapabilities(tx);

  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`inv_order:${orderId}`}))`);

  const { netByInv, txCount } = await loadNetDeductedMap(tx, caps, restaurantId, orderId);
  const toRestore = new Map<string, bigint>();
  for (const [invId, net] of Array.from(netByInv.entries())) {
    if (net > BigInt(0)) toRestore.set(invId, net);
  }
  if (toRestore.size === 0) {
    return { deducted: false, restored: false, itemCount: 0 };
  }

  const restoredCount = await applyStockDeltaBatchInTx(tx, caps, {
    restaurantId,
    orderId,
    userId,
    deltasScale2: toRestore,
    type: "return",
    buildIdempotencyKey: (invId) => `order_restore:${orderId}:${invId}:${txCount}`,
    buildNotes: () => `[order:${orderId}:restore] ${getOrderTag(orderId)} Restored on cancellation of order ${orderNumber || orderId}`,
  });

  return { deducted: false, restored: restoredCount > 0, itemCount: restoredCount };
}
