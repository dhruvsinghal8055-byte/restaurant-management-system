/**
 * Suppliers & Purchasing Service
 *
 * Manages purchase order lifecycles (draft -> submitted -> partially_received /
 * received / cancelled) with exact scale-2 BigInt arithmetic, Indian unit
 * conversions, deterministic row-locked receiving, and idempotency keys.
 */
import crypto from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import {
  inventoryItems,
  purchaseOrderItems,
  purchaseOrderReceipts,
  purchaseOrders,
  type PurchaseOrderReceiptLine,
} from "@shared/schema";
import { fromMinorUnits, parseMonetaryInput } from "@shared/math";
import {
  convertInventoryQuantityScale2,
  convertUnitCostScale2,
  InventoryUnitError,
} from "@shared/inventory-units";
import { getInventoryItemColumns, getSchemaCapabilities } from "../db-compat";
import {
  insertInventoryTransactionCompat,
  parseStockUnits,
  syncInventoryAlertsInTx,
} from "./deduction";
import { createBatchOnReceiveInTx } from "./batches";

export const PO_STATUSES = [
  "draft",
  "submitted",
  "partially_received",
  "received",
  "cancelled",
] as const;

export type PurchaseOrderStatus = (typeof PO_STATUSES)[number];

export class PurchasingError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "PurchasingError";
    this.statusCode = statusCode;
  }
}

export function computeLineTotalMinor(qtyScale2: bigint, unitCostScale2: bigint): bigint {
  // Both inputs are scale 2 (10^2). Product is scale 4; round half-up to scale 2.
  return (qtyScale2 * unitCostScale2 + BigInt(50)) / BigInt(100);
}

export function parsePositiveQtyScale2(value: unknown, fieldName = "quantity"): bigint {
  const parsed = parseMonetaryInput(value, { maxDecimals: 2, allowNegative: false });
  if (!parsed.valid || parsed.minorUnits === undefined || parsed.minorUnits <= BigInt(0)) {
    throw new PurchasingError(400, `${fieldName} must be a positive number with at most 2 decimal places`);
  }
  return parsed.minorUnits;
}

export function parseNonNegativeCostScale2(value: unknown, fieldName = "unitCost"): bigint {
  const parsed = parseMonetaryInput(value, { maxDecimals: 2, allowNegative: false });
  if (!parsed.valid || parsed.minorUnits === undefined || parsed.minorUnits < BigInt(0)) {
    throw new PurchasingError(400, `${fieldName} must be a non-negative amount with at most 2 decimal places`);
  }
  return parsed.minorUnits;
}

export interface PurchaseOrderLineInput {
  inventoryItemId: string;
  quantityOrdered: string | number;
  unit?: string;
  unitCost?: string | number;
  notes?: string | null;
}

export async function buildPurchaseOrderLines(
  tx: any,
  restaurantId: string,
  items: PurchaseOrderLineInput[],
  taxAmountInput?: string | number | null
): Promise<{
  preparedLines: Array<{
    inventoryItemId: string;
    itemName: string;
    unit: string;
    quantityOrdered: string;
    quantityReceived: string;
    unitCost: string;
    totalCost: string;
    notes: string | null;
  }>;
  subtotal: string;
  taxAmount: string;
  total: string;
}> {
  if (!Array.isArray(items) || items.length === 0) {
    throw new PurchasingError(400, "At least one purchase order item is required");
  }

  const caps = await getSchemaCapabilities(tx);
  const uniqueInvIds = Array.from(new Set(items.map((i) => i.inventoryItemId).filter(Boolean))).sort();
  if (uniqueInvIds.length === 0) {
    throw new PurchasingError(400, "Valid inventoryItemId is required for each line item");
  }

  const invRows = await tx
    .select(getInventoryItemColumns(caps))
    .from(inventoryItems)
    .where(and(eq(inventoryItems.restaurantId, restaurantId), inArray(inventoryItems.id, uniqueInvIds)));

  const invById = new Map<string, any>(invRows.map((r: any) => [r.id, r]));

  let subtotalMinor = BigInt(0);
  const preparedLines: Array<{
    inventoryItemId: string;
    itemName: string;
    unit: string;
    quantityOrdered: string;
    quantityReceived: string;
    unitCost: string;
    totalCost: string;
    notes: string | null;
  }> = [];

  for (const line of items) {
    const inv = invById.get(line.inventoryItemId);
    if (!inv) {
      throw new PurchasingError(404, `Inventory item ${line.inventoryItemId} not found for this restaurant`);
    }

    let qtyMinor2 = parsePositiveQtyScale2(line.quantityOrdered, "quantityOrdered");
    const hasCustomUnitCost = line.unitCost !== undefined && line.unitCost !== null && line.unitCost !== "";
    const costSource = hasCustomUnitCost ? line.unitCost : (inv.costPerUnit ?? "0.00");
    let unitCostMinor2 = parseNonNegativeCostScale2(costSource, "unitCost");

    if (line.unit !== undefined && line.unit !== null && String(line.unit).trim() !== "") {
      try {
        qtyMinor2 = convertInventoryQuantityScale2(qtyMinor2, String(line.unit), inv.unit);
        if (hasCustomUnitCost) {
          unitCostMinor2 = convertUnitCostScale2(unitCostMinor2, String(line.unit), inv.unit);
        }
      } catch (err) {
        if (err instanceof InventoryUnitError) {
          throw new PurchasingError(400, err.message);
        }
        throw err;
      }
    }

    const lineTotalMinor2 = computeLineTotalMinor(qtyMinor2, unitCostMinor2);
    subtotalMinor += lineTotalMinor2;

    preparedLines.push({
      inventoryItemId: inv.id,
      itemName: inv.name,
      unit: inv.unit,
      quantityOrdered: fromMinorUnits(qtyMinor2, 2),
      quantityReceived: "0.00",
      unitCost: fromMinorUnits(unitCostMinor2, 2),
      totalCost: fromMinorUnits(lineTotalMinor2, 2),
      notes: line.notes ?? null,
    });
  }

  const taxMinor2 =
    taxAmountInput !== undefined && taxAmountInput !== null && taxAmountInput !== ""
      ? parseNonNegativeCostScale2(taxAmountInput, "taxAmount")
      : BigInt(0);
  const totalMinor2 = subtotalMinor + taxMinor2;

  return {
    preparedLines,
    subtotal: fromMinorUnits(subtotalMinor, 2),
    taxAmount: fromMinorUnits(taxMinor2, 2),
    total: fromMinorUnits(totalMinor2, 2),
  };
}

export function generatePoNumber(): string {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  const rand = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `PO-${y}${m}${d}-${rand}`;
}

export interface ReceiveLineInput {
  purchaseOrderItemId: string;
  quantity: string | number;
  batchNumber?: string | null;
  expiryDate?: string | Date | null;
}

export async function receivePurchaseOrderInTx(
  tx: any,
  params: {
    restaurantId: string;
    purchaseOrderId: string;
    userId?: string | null;
    idempotencyKey?: string | null;
    notes?: string | null;
    receiveAll?: boolean;
    lines?: ReceiveLineInput[];
  }
) {
  const {
    restaurantId,
    purchaseOrderId,
    userId = null,
    idempotencyKey = null,
    notes = null,
    receiveAll = false,
    lines = [],
  } = params;

  const caps = await getSchemaCapabilities(tx);

  // Lock PO row first
  const [po] = await tx
    .select()
    .from(purchaseOrders)
    .where(and(eq(purchaseOrders.id, purchaseOrderId), eq(purchaseOrders.restaurantId, restaurantId)))
    .for("update");

  if (!po) {
    throw new PurchasingError(404, "Purchase order not found");
  }

  // Idempotency check
  if (idempotencyKey) {
    const [existingReceipt] = await tx
      .select()
      .from(purchaseOrderReceipts)
      .where(
        and(
          eq(purchaseOrderReceipts.restaurantId, restaurantId),
          eq(purchaseOrderReceipts.idempotencyKey, idempotencyKey)
        )
      );

    if (existingReceipt) {
      if (existingReceipt.purchaseOrderId !== purchaseOrderId) {
        throw new PurchasingError(409, "Idempotency key already used for a different purchase order");
      }
      const currentItems = await tx
        .select()
        .from(purchaseOrderItems)
        .where(eq(purchaseOrderItems.purchaseOrderId, purchaseOrderId))
        .orderBy(asc(purchaseOrderItems.createdAt));

      return {
        duplicate: true,
        purchaseOrder: po,
        items: currentItems,
        receipt: existingReceipt,
      };
    }
  }

  if (!["submitted", "partially_received"].includes(po.status)) {
    throw new PurchasingError(
      400,
      `Cannot receive goods for purchase order in '${po.status}' status`
    );
  }

  const poItems = await tx
    .select()
    .from(purchaseOrderItems)
    .where(eq(purchaseOrderItems.purchaseOrderId, purchaseOrderId))
    .orderBy(asc(purchaseOrderItems.createdAt));

  if (poItems.length === 0) {
    throw new PurchasingError(400, "Purchase order has no items to receive");
  }

  const poItemById = new Map<string, any>(poItems.map((i: any) => [i.id, i]));
  const qtyByPoItemId = new Map<string, bigint>();
  const batchMetaByPoItemId = new Map<string, { batchNumber?: string | null; expiryDate: Date | null }>();

  if (receiveAll) {
    for (const item of poItems) {
      const orderedMinor = parseStockUnits(item.quantityOrdered);
      const receivedMinor = parseStockUnits(item.quantityReceived);
      const remaining = orderedMinor - receivedMinor;
      if (remaining > BigInt(0)) {
        qtyByPoItemId.set(item.id, remaining);
        batchMetaByPoItemId.set(item.id, { batchNumber: null, expiryDate: null });
      }
    }
  } else {
    if (!Array.isArray(lines) || lines.length === 0) {
      throw new PurchasingError(400, "Receiving lines or receiveAll=true is required");
    }
    for (const line of lines) {
      if (!line.purchaseOrderItemId) {
        throw new PurchasingError(400, "purchaseOrderItemId is required on each receiving line");
      }
      if (qtyByPoItemId.has(line.purchaseOrderItemId)) {
        throw new PurchasingError(400, `Duplicate purchaseOrderItemId ${line.purchaseOrderItemId} in receiving payload`);
      }
      const poItem = poItemById.get(line.purchaseOrderItemId);
      if (!poItem) {
        throw new PurchasingError(404, `Purchase order item ${line.purchaseOrderItemId} not found`);
      }
      const qtyMinor = parsePositiveQtyScale2(line.quantity, "quantity");
      const orderedMinor = parseStockUnits(poItem.quantityOrdered);
      const alreadyReceivedMinor = parseStockUnits(poItem.quantityReceived);
      const remainingMinor = orderedMinor - alreadyReceivedMinor;
      if (qtyMinor > remainingMinor) {
        throw new PurchasingError(
          400,
          `Cannot receive ${fromMinorUnits(qtyMinor, 2)} of '${poItem.itemName}'; only ${fromMinorUnits(remainingMinor, 2)} remaining`
        );
      }
      let parsedExpiry: Date | null = null;
      if (line.expiryDate !== undefined && line.expiryDate !== null && line.expiryDate !== "") {
        parsedExpiry = new Date(line.expiryDate);
        if (Number.isNaN(parsedExpiry.getTime())) {
          throw new PurchasingError(400, `Invalid expiryDate for '${poItem.itemName}'`);
        }
      }
      qtyByPoItemId.set(poItem.id, qtyMinor);
      batchMetaByPoItemId.set(poItem.id, {
        batchNumber: typeof line.batchNumber === "string" ? line.batchNumber.trim() || null : null,
        expiryDate: parsedExpiry,
      });
    }
  }

  if (qtyByPoItemId.size === 0) {
    throw new PurchasingError(400, "No remaining quantities to receive");
  }

  // Deterministically lock affected inventory_items rows
  const invIdsToLock = Array.from(
    new Set(
      Array.from(qtyByPoItemId.keys()).map((poItemId) => poItemById.get(poItemId)!.inventoryItemId as string)
    )
  ).sort();

  const lockedInvById = new Map<string, any>();
  for (const invId of invIdsToLock) {
    const [invItem] = await tx
      .select(getInventoryItemColumns(caps))
      .from(inventoryItems)
      .where(and(eq(inventoryItems.id, invId), eq(inventoryItems.restaurantId, restaurantId)))
      .for("update");
    if (!invItem) {
      throw new PurchasingError(404, `Linked inventory item ${invId} not found`);
    }
    lockedInvById.set(invId, invItem);
  }

  const receiptLines: PurchaseOrderReceiptLine[] = [];
  for (const [poItemId, qtyMinor] of Array.from(qtyByPoItemId.entries())) {
    const poItem = poItemById.get(poItemId)!;
    const unitCostMinor = parseNonNegativeCostScale2(poItem.unitCost, "unitCost");
    const lineTotalMinor = computeLineTotalMinor(qtyMinor, unitCostMinor);
    receiptLines.push({
      purchaseOrderItemId: poItemId,
      inventoryItemId: poItem.inventoryItemId,
      quantityReceived: fromMinorUnits(qtyMinor, 2),
      unitCost: poItem.unitCost,
      totalCost: fromMinorUnits(lineTotalMinor, 2),
    });
  }

  const [receipt] = await tx
    .insert(purchaseOrderReceipts)
    .values({
      restaurantId,
      purchaseOrderId,
      idempotencyKey: idempotencyKey || null,
      receivedBy: userId,
      notes,
      items: receiptLines,
    })
    .returning();

  const now = new Date();
  for (const line of receiptLines) {
    const poItem = poItemById.get(line.purchaseOrderItemId)!;
    const deltaMinor = parseStockUnits(line.quantityReceived);
    const prevReceivedMinor = parseStockUnits(poItem.quantityReceived);
    const newReceivedMinor = prevReceivedMinor + deltaMinor;

    await tx
      .update(purchaseOrderItems)
      .set({
        quantityReceived: fromMinorUnits(newReceivedMinor, 2),
        updatedAt: now,
      })
      .where(eq(purchaseOrderItems.id, poItem.id));

    const invItem = lockedInvById.get(poItem.inventoryItemId)!;
    const prevStockMinor = parseStockUnits(invItem.currentStock);
    const newStockMinor = prevStockMinor + deltaMinor;
    const prevStockStr = fromMinorUnits(prevStockMinor, 2);
    const deltaStr = fromMinorUnits(deltaMinor, 2);
    const newStockStr = fromMinorUnits(newStockMinor, 2);

    // Update running in-memory stock for multiple PO lines targeting the same inventory item
    invItem.currentStock = newStockStr;

    await tx
      .update(inventoryItems)
      .set({
        currentStock: newStockStr,
        costPerUnit: poItem.unitCost,
        lastRestockedAt: now,
        updatedAt: now,
      })
      .where(eq(inventoryItems.id, invItem.id));

    const createdTx = await insertInventoryTransactionCompat(tx, caps, {
      restaurantId,
      inventoryItemId: invItem.id,
      userId,
      type: "restock",
      quantity: deltaStr,
      previousStock: prevStockStr,
      newStock: newStockStr,
      costPerUnit: poItem.unitCost,
      idempotencyKey: caps.hasInventoryOrderColumns ? `po_receive:${receipt.id}:${poItem.id}` : null,
      notes: `PO ${po.poNumber} received${notes ? `: ${notes}` : ""}`,
    });

    if (caps.hasInventoryBatchTables && createdTx?.id) {
      const batchMeta = batchMetaByPoItemId.get(poItem.id);
      const autoLot = `${po.poNumber}-${String(receipt.id).slice(0, 6).toUpperCase()}`;
      await createBatchOnReceiveInTx(tx, {
        restaurantId,
        inventoryItemId: invItem.id,
        supplierId: po.supplierId,
        purchaseOrderId: po.id,
        purchaseOrderReceiptId: receipt.id,
        inventoryTransactionId: createdTx.id,
        batchNumber: batchMeta?.batchNumber || autoLot,
        quantityStr: deltaStr,
        unitCost: poItem.unitCost,
        receivedAt: now,
        expiryDate: batchMeta?.expiryDate ?? null,
        notes: notes ?? null,
      });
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
  }

  const updatedItems = await tx
    .select()
    .from(purchaseOrderItems)
    .where(eq(purchaseOrderItems.purchaseOrderId, purchaseOrderId))
    .orderBy(asc(purchaseOrderItems.createdAt));

  const allReceived = updatedItems.every(
    (item: any) => parseStockUnits(item.quantityReceived) >= parseStockUnits(item.quantityOrdered)
  );
  const newStatus: PurchaseOrderStatus = allReceived ? "received" : "partially_received";

  const [updatedPo] = await tx
    .update(purchaseOrders)
    .set({
      status: newStatus,
      receivedAt: allReceived ? now : po.receivedAt,
      updatedAt: now,
    })
    .where(eq(purchaseOrders.id, purchaseOrderId))
    .returning();

  return {
    duplicate: false,
    purchaseOrder: updatedPo,
    items: updatedItems,
    receipt,
  };
}
