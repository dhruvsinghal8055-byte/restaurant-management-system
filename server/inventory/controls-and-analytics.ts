/**
 * POS Stock Guards, Auto-86 Sync, Procurement Analytics, Invoice Variance & Dry-Run PO Dispatch
 */
import crypto from "node:crypto";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import {
  adminAuditLogs,
  inventoryControlSettings,
  inventoryItems,
  menuItemRecipes,
  menuItems,
  purchaseOrderDispatches,
  purchaseOrderInvoices,
  purchaseOrderItems,
  purchaseOrderReceipts,
  purchaseOrders,
  supplierItems,
  suppliers,
  type PurchaseOrderInvoiceLine,
} from "@shared/schema";
import { fromMinorUnits } from "@shared/math";
import { getInventoryItemColumns, getSchemaCapabilities } from "../db-compat";
import { parseStockUnits } from "./deduction";
import {
  computeLineTotalMinor,
  parseNonNegativeCostScale2,
  parsePositiveQtyScale2,
  PurchasingError,
} from "./purchasing";

export class StockGuardError extends Error {
  statusCode: number;
  blockedItems: any[];
  constructor(statusCode: number, message: string, blockedItems: any[] = []) {
    super(message);
    this.name = "StockGuardError";
    this.statusCode = statusCode;
    this.blockedItems = blockedItems;
  }
}

export interface InventoryControlsConfig {
  lowStockWarningEnabled: boolean;
  outOfStockBlockingEnabled: boolean;
  auto86Enabled: boolean;
}

export const DEFAULT_INVENTORY_CONTROLS: InventoryControlsConfig = {
  lowStockWarningEnabled: false,
  outOfStockBlockingEnabled: false,
  auto86Enabled: false,
};

function parseRecipeScale4ToScale2(qtyStr: unknown, multiplier: number): bigint {
  const num = Number(qtyStr ?? 0);
  if (!Number.isFinite(num) || num <= 0 || multiplier <= 0) return BigInt(0);
  const scale4 = BigInt(Math.round(num * 10000)) * BigInt(multiplier);
  return (scale4 + BigInt(50)) / BigInt(100);
}

export async function getInventoryControlSettings(
  executor: any,
  restaurantId: string
): Promise<InventoryControlsConfig> {
  const caps = await getSchemaCapabilities(executor);
  if (!caps.hasInventoryControlTables) {
    return { ...DEFAULT_INVENTORY_CONTROLS };
  }

  const [row] = await executor
    .select()
    .from(inventoryControlSettings)
    .where(eq(inventoryControlSettings.restaurantId, restaurantId))
    .limit(1);

  if (!row) return { ...DEFAULT_INVENTORY_CONTROLS };
  return {
    lowStockWarningEnabled: Boolean(row.lowStockWarningEnabled),
    outOfStockBlockingEnabled: Boolean(row.outOfStockBlockingEnabled),
    auto86Enabled: Boolean(row.auto86Enabled),
  };
}

export async function upsertInventoryControlSettingsInTx(
  tx: any,
  params: {
    restaurantId: string;
    userId: string;
    lowStockWarningEnabled?: boolean;
    outOfStockBlockingEnabled?: boolean;
    auto86Enabled?: boolean;
  }
): Promise<InventoryControlsConfig> {
  const caps = await getSchemaCapabilities(tx);
  if (!caps.hasInventoryControlTables) {
    throw new PurchasingError(503, "Inventory controls require Migration 0016");
  }

  const current = await getInventoryControlSettings(tx, params.restaurantId);
  const next: InventoryControlsConfig = {
    lowStockWarningEnabled:
      params.lowStockWarningEnabled !== undefined
        ? Boolean(params.lowStockWarningEnabled)
        : current.lowStockWarningEnabled,
    outOfStockBlockingEnabled:
      params.outOfStockBlockingEnabled !== undefined
        ? Boolean(params.outOfStockBlockingEnabled)
        : current.outOfStockBlockingEnabled,
    auto86Enabled:
      params.auto86Enabled !== undefined ? Boolean(params.auto86Enabled) : current.auto86Enabled,
  };

  await tx
    .insert(inventoryControlSettings)
    .values({
      restaurantId: params.restaurantId,
      lowStockWarningEnabled: next.lowStockWarningEnabled,
      outOfStockBlockingEnabled: next.outOfStockBlockingEnabled,
      auto86Enabled: next.auto86Enabled,
      updatedBy: params.userId,
    })
    .onConflictDoUpdate({
      target: [inventoryControlSettings.restaurantId],
      set: {
        lowStockWarningEnabled: next.lowStockWarningEnabled,
        outOfStockBlockingEnabled: next.outOfStockBlockingEnabled,
        auto86Enabled: next.auto86Enabled,
        updatedBy: params.userId,
        updatedAt: new Date(),
      },
    });

  return next;
}

/**
 * Validates stock availability for POS/QR order creation.
 * Locks required inventory items deterministically inside `tx` to prevent
 * concurrent overselling when outOfStockBlockingEnabled or lowStockWarningEnabled is active.
 */
export async function validateOrderStockInTx(
  tx: any,
  params: {
    restaurantId: string;
    items: Array<{ menuItemId?: string | null; quantity?: number; modifiers?: any[] }>;
  }
): Promise<{
  allowed: boolean;
  warnings: Array<{ inventoryItemId: string; itemName: string; available: string; required: string; unit: string }>;
  blockedItems: Array<{ inventoryItemId: string; itemName: string; available: string; required: string; unit: string }>;
}> {
  const controls = await getInventoryControlSettings(tx, params.restaurantId);
  if (!controls.lowStockWarningEnabled && !controls.outOfStockBlockingEnabled) {
    return { allowed: true, warnings: [], blockedItems: [] };
  }

  const menuItemIds = Array.from(
    new Set(params.items.map((i) => i.menuItemId).filter((id): id is string => Boolean(id)))
  );
  if (menuItemIds.length === 0) {
    return { allowed: true, warnings: [], blockedItems: [] };
  }

  const recipes = await tx
    .select()
    .from(menuItemRecipes)
    .where(
      and(
        eq(menuItemRecipes.restaurantId, params.restaurantId),
        inArray(menuItemRecipes.menuItemId, menuItemIds)
      )
    );
  if (recipes.length === 0) {
    return { allowed: true, warnings: [], blockedItems: [] };
  }

  const requiredByInv = new Map<string, bigint>();
  for (const orderLine of params.items) {
    if (!orderLine.menuItemId) continue;
    const qty = orderLine.quantity && orderLine.quantity > 0 ? orderLine.quantity : 1;
    const selectedMods = new Set(
      Array.isArray(orderLine.modifiers)
        ? orderLine.modifiers.map((m: any) => m?.id || m?.modifierId).filter(Boolean)
        : []
    );

    for (const r of recipes) {
      if (r.menuItemId !== orderLine.menuItemId) continue;
      if (r.modifierId && !selectedMods.has(r.modifierId)) continue;
      const reqMinor2 = parseRecipeScale4ToScale2(r.quantity, qty);
      if (reqMinor2 > BigInt(0)) {
        requiredByInv.set(r.inventoryItemId, (requiredByInv.get(r.inventoryItemId) ?? BigInt(0)) + reqMinor2);
      }
    }
  }

  if (requiredByInv.size === 0) {
    return { allowed: true, warnings: [], blockedItems: [] };
  }

  const caps = await getSchemaCapabilities(tx);
  const sortedInvIds = Array.from(requiredByInv.keys()).sort();
  const warnings: any[] = [];
  const blockedItems: any[] = [];

  for (const invId of sortedInvIds) {
    const [inv] = await tx
      .select(getInventoryItemColumns(caps))
      .from(inventoryItems)
      .where(and(eq(inventoryItems.id, invId), eq(inventoryItems.restaurantId, params.restaurantId)))
      .for("update");
    if (!inv) continue;

    const availMinor2 = parseStockUnits(inv.currentStock);
    const minMinor2 = parseStockUnits(inv.minStockLevel ?? "0.00");
    const reqMinor2 = requiredByInv.get(invId)!;

    if (availMinor2 < reqMinor2) {
      blockedItems.push({
        inventoryItemId: inv.id,
        itemName: inv.name,
        available: fromMinorUnits(availMinor2, 2),
        required: fromMinorUnits(reqMinor2, 2),
        unit: inv.unit,
      });
    } else if (controls.lowStockWarningEnabled && availMinor2 - reqMinor2 <= minMinor2) {
      warnings.push({
        inventoryItemId: inv.id,
        itemName: inv.name,
        available: fromMinorUnits(availMinor2, 2),
        required: fromMinorUnits(reqMinor2, 2),
        unit: inv.unit,
      });
    }
  }

  if (controls.outOfStockBlockingEnabled && blockedItems.length > 0) {
    return { allowed: false, warnings, blockedItems };
  }

  return { allowed: true, warnings, blockedItems };
}

/**
 * Syncs automatic-86 menu availability when inventory changes.
 * Only re-enables items that have `autoDisabledByStock = true`, respecting manual overrides.
 */
export async function syncAuto86ForInventoryItemsInTx(
  tx: any,
  restaurantId: string,
  inventoryItemIds: string[]
): Promise<void> {
  if (inventoryItemIds.length === 0) return;
  const caps = await getSchemaCapabilities(tx);
  if (!caps.hasInventoryControlTables || !caps.hasMenuItemAuto86Column) return;

  const controls = await getInventoryControlSettings(tx, restaurantId);
  if (!controls.auto86Enabled) return;

  const affectedRecipes = await tx
    .select({ menuItemId: menuItemRecipes.menuItemId })
    .from(menuItemRecipes)
    .where(
      and(
        eq(menuItemRecipes.restaurantId, restaurantId),
        inArray(menuItemRecipes.inventoryItemId, inventoryItemIds),
        isNull(menuItemRecipes.modifierId)
      )
    );

  const menuItemIds: string[] = Array.from(
    new Set(affectedRecipes.map((r: any) => String(r.menuItemId)))
  );
  if (menuItemIds.length === 0) return;

  for (const menuItemId of menuItemIds) {
    const [mItem] = await tx
      .select()
      .from(menuItems)
      .where(and(eq(menuItems.id, menuItemId), eq(menuItems.restaurantId, restaurantId)));
    if (!mItem) continue;

    const baseIngredients = await tx
      .select()
      .from(menuItemRecipes)
      .where(
        and(
          eq(menuItemRecipes.restaurantId, restaurantId),
          eq(menuItemRecipes.menuItemId, menuItemId),
          isNull(menuItemRecipes.modifierId)
        )
      );
    if (baseIngredients.length === 0) continue;

    const ingIds = baseIngredients.map((i: any) => i.inventoryItemId);
    const invRows = await tx
      .select(getInventoryItemColumns(caps))
      .from(inventoryItems)
      .where(and(eq(inventoryItems.restaurantId, restaurantId), inArray(inventoryItems.id, ingIds)));
    const invMap = new Map<string, any>(invRows.map((r: any) => [r.id, r]));

    let allAvailable = true;
    for (const ing of baseIngredients) {
      const inv = invMap.get(ing.inventoryItemId);
      if (!inv) {
        allAvailable = false;
        break;
      }
      const stockMinor2 = parseStockUnits(inv.currentStock);
      const neededForOneMinor2 = parseRecipeScale4ToScale2(ing.quantity, 1);
      if (stockMinor2 <= BigInt(0) || stockMinor2 < neededForOneMinor2) {
        allAvailable = false;
        break;
      }
    }

    if (!allAvailable && mItem.isAvailable) {
      await tx
        .update(menuItems)
        .set({ isAvailable: false, autoDisabledByStock: true, updatedAt: new Date() })
        .where(eq(menuItems.id, mItem.id));
    } else if (allAvailable && !mItem.isAvailable && mItem.autoDisabledByStock) {
      await tx
        .update(menuItems)
        .set({ isAvailable: true, autoDisabledByStock: false, updatedAt: new Date() })
        .where(eq(menuItems.id, mItem.id));
    }
  }
}

export function computeInvoiceVariance(
  poItems: Array<{
    id: string;
    inventoryItemId: string;
    itemName: string;
    quantityReceived: string;
    unitCost: string;
  }>,
  submittedLines: Array<{
    purchaseOrderItemId: string;
    billedQuantity: string | number;
    billedUnitCost: string | number;
  }>
): {
  lines: PurchaseOrderInvoiceLine[];
  billedSubtotal: string;
  receivedValue: string;
  quantityVariance: string;
  priceVariance: string;
} {
  const poItemMap = new Map(poItems.map((i) => [i.id, i]));
  let billedSubtotalMinor = BigInt(0);
  let receivedValueMinor = BigInt(0);
  let totalQtyVarMinor = BigInt(0);
  const lines: PurchaseOrderInvoiceLine[] = [];

  for (const sub of submittedLines) {
    const poItem = poItemMap.get(sub.purchaseOrderItemId);
    if (!poItem) {
      throw new PurchasingError(404, `PO item ${sub.purchaseOrderItemId} not found on this purchase order`);
    }

    const billedQtyMinor = parsePositiveQtyScale2(sub.billedQuantity, "billedQuantity");
    const billedCostMinor = parseNonNegativeCostScale2(sub.billedUnitCost, "billedUnitCost");
    const recQtyMinor = parseStockUnits(poItem.quantityReceived);
    const poCostMinor = parseNonNegativeCostScale2(poItem.unitCost, "unitCost");

    const billedLineMinor = computeLineTotalMinor(billedQtyMinor, billedCostMinor);
    const recLineMinor = computeLineTotalMinor(recQtyMinor, poCostMinor);
    const qtyVarMinor = billedQtyMinor - recQtyMinor;
    const priceVarMinor = billedLineMinor - recLineMinor;

    billedSubtotalMinor += billedLineMinor;
    receivedValueMinor += recLineMinor;
    totalQtyVarMinor += qtyVarMinor;

    lines.push({
      purchaseOrderItemId: poItem.id,
      inventoryItemId: poItem.inventoryItemId,
      itemName: poItem.itemName,
      billedQuantity: fromMinorUnits(billedQtyMinor, 2),
      receivedQuantity: fromMinorUnits(recQtyMinor, 2),
      billedUnitCost: fromMinorUnits(billedCostMinor, 2),
      poUnitCost: fromMinorUnits(poCostMinor, 2),
      quantityVariance: fromMinorUnits(qtyVarMinor, 2),
      priceVariance: fromMinorUnits(priceVarMinor, 2),
    });
  }

  return {
    lines,
    billedSubtotal: fromMinorUnits(billedSubtotalMinor, 2),
    receivedValue: fromMinorUnits(receivedValueMinor, 2),
    quantityVariance: fromMinorUnits(totalQtyVarMinor, 2),
    priceVariance: fromMinorUnits(billedSubtotalMinor - receivedValueMinor, 2),
  };
}

export async function createPurchaseOrderInvoiceInTx(
  tx: any,
  params: {
    restaurantId: string;
    purchaseOrderId: string;
    invoiceNumber: string;
    invoiceDate?: string | Date | null;
    lines: Array<{ purchaseOrderItemId: string; billedQuantity: string | number; billedUnitCost: string | number }>;
    userId: string;
  }
) {
  const caps = await getSchemaCapabilities(tx);
  if (!caps.hasInventoryControlTables) {
    throw new PurchasingError(503, "Invoice matching requires Migration 0016");
  }

  const cleanNum = typeof params.invoiceNumber === "string" ? params.invoiceNumber.trim() : "";
  if (!cleanNum) throw new PurchasingError(400, "invoiceNumber is required");
  if (!Array.isArray(params.lines) || params.lines.length === 0) {
    throw new PurchasingError(400, "At least one invoice line is required");
  }

  const [po] = await tx
    .select()
    .from(purchaseOrders)
    .where(and(eq(purchaseOrders.id, params.purchaseOrderId), eq(purchaseOrders.restaurantId, params.restaurantId)));
  if (!po) throw new PurchasingError(404, "Purchase order not found");

  const poItems = await tx
    .select()
    .from(purchaseOrderItems)
    .where(eq(purchaseOrderItems.purchaseOrderId, po.id));

  const calc = computeInvoiceVariance(poItems, params.lines);
  const invDate = params.invoiceDate ? new Date(params.invoiceDate) : new Date();
  if (Number.isNaN(invDate.getTime())) {
    throw new PurchasingError(400, "Invalid invoiceDate");
  }

  const [created] = await tx
    .insert(purchaseOrderInvoices)
    .values({
      restaurantId: params.restaurantId,
      purchaseOrderId: po.id,
      invoiceNumber: cleanNum,
      invoiceDate: invDate,
      billedSubtotal: calc.billedSubtotal,
      receivedValue: calc.receivedValue,
      quantityVariance: calc.quantityVariance,
      priceVariance: calc.priceVariance,
      lineItems: calc.lines,
      reviewStatus: "pending",
      createdBy: params.userId,
    })
    .returning();

  return created;
}

export async function reviewPurchaseOrderInvoiceInTx(
  tx: any,
  params: {
    restaurantId: string;
    invoiceId: string;
    reviewStatus: "approved" | "disputed" | "resolved";
    reviewNotes?: string | null;
    userId: string;
  }
) {
  const caps = await getSchemaCapabilities(tx);
  if (!caps.hasInventoryControlTables) {
    throw new PurchasingError(503, "Invoice review requires Migration 0016");
  }

  if (!["approved", "disputed", "resolved"].includes(params.reviewStatus)) {
    throw new PurchasingError(400, "reviewStatus must be 'approved', 'disputed', or 'resolved'");
  }

  const [existing] = await tx
    .select()
    .from(purchaseOrderInvoices)
    .where(
      and(
        eq(purchaseOrderInvoices.id, params.invoiceId),
        eq(purchaseOrderInvoices.restaurantId, params.restaurantId)
      )
    )
    .for("update");
  if (!existing) throw new PurchasingError(404, "Purchase order invoice not found");

  const now = new Date();
  const [updated] = await tx
    .update(purchaseOrderInvoices)
    .set({
      reviewStatus: params.reviewStatus,
      reviewNotes: typeof params.reviewNotes === "string" ? params.reviewNotes.trim() || null : existing.reviewNotes,
      reviewedBy: params.userId,
      reviewedAt: now,
      updatedAt: now,
    })
    .where(eq(purchaseOrderInvoices.id, existing.id))
    .returning();

  await tx.insert(adminAuditLogs).values({
    adminUserId: params.userId,
    action: `po_invoice_${params.reviewStatus}`,
    targetType: "purchase_order_invoice",
    targetId: existing.id,
    details: {
      restaurantId: params.restaurantId,
      purchaseOrderId: existing.purchaseOrderId,
      invoiceNumber: existing.invoiceNumber,
      quantityVariance: existing.quantityVariance,
      priceVariance: existing.priceVariance,
      reviewNotes: updated.reviewNotes,
    },
  });

  return updated;
}

export async function dispatchPurchaseOrderDryRunInTx(
  tx: any,
  params: {
    restaurantId: string;
    purchaseOrderId: string;
    channel: "printable" | "dry_run_email" | "dry_run_whatsapp";
    recipient?: string | null;
    notes?: string | null;
    userId: string;
  }
) {
  const caps = await getSchemaCapabilities(tx);
  if (!caps.hasInventoryControlTables) {
    throw new PurchasingError(503, "PO dispatch requires Migration 0016");
  }

  if (!["printable", "dry_run_email", "dry_run_whatsapp"].includes(params.channel)) {
    throw new PurchasingError(400, "channel must be 'printable', 'dry_run_email', or 'dry_run_whatsapp'");
  }

  const [po] = await tx
    .select()
    .from(purchaseOrders)
    .where(and(eq(purchaseOrders.id, params.purchaseOrderId), eq(purchaseOrders.restaurantId, params.restaurantId)));
  if (!po) throw new PurchasingError(404, "Purchase order not found");

  const [sup] = await tx
    .select()
    .from(suppliers)
    .where(and(eq(suppliers.id, po.supplierId), eq(suppliers.restaurantId, params.restaurantId)));

  const resolvedRecipient =
    params.recipient?.trim() ||
    (params.channel === "dry_run_email" ? sup?.email : params.channel === "dry_run_whatsapp" ? sup?.phone : null) ||
    null;

  const status = params.channel === "printable" ? "printed" : "simulated";
  const prefix = params.channel === "printable" ? "print_po" : "sim_po";
  const referenceCode = `${prefix}_${crypto.randomUUID().slice(0, 12)}`;

  const [dispatch] = await tx
    .insert(purchaseOrderDispatches)
    .values({
      restaurantId: params.restaurantId,
      purchaseOrderId: po.id,
      channel: params.channel,
      recipient: resolvedRecipient,
      status,
      referenceCode,
      dispatchedBy: params.userId,
      notes: typeof params.notes === "string" ? params.notes.trim() || null : null,
    })
    .returning();

  return { dispatch, simulated: params.channel !== "printable" };
}

export async function getProcurementAnalytics(executor: any, restaurantId: string) {
  const caps = await getSchemaCapabilities(executor);
  const pos = await executor
    .select()
    .from(purchaseOrders)
    .where(eq(purchaseOrders.restaurantId, restaurantId))
    .orderBy(desc(purchaseOrders.createdAt));

  const supRows = await executor
    .select()
    .from(suppliers)
    .where(eq(suppliers.restaurantId, restaurantId));
  const supById = new Map<string, any>(supRows.map((s: any) => [s.id, s]));

  const poIds = pos.map((p: any) => p.id);
  const poItemRows =
    poIds.length > 0
      ? await executor.select().from(purchaseOrderItems).where(inArray(purchaseOrderItems.purchaseOrderId, poIds))
      : [];

  const catalogRows = caps.hasSupplierCatalogTable
    ? await executor.select().from(supplierItems).where(eq(supplierItems.restaurantId, restaurantId))
    : [];
  const catalogByPair = new Map<string, any>(
    catalogRows.map((c: any) => [`${c.supplierId}:${c.inventoryItemId}`, c])
  );

  // Price variance: contracted catalog price vs actual PO unitCost
  const priceVarianceItems: any[] = [];
  let totalPriceVarianceMinor = BigInt(0);
  const poById = new Map<string, any>(pos.map((p: any) => [p.id, p]));

  for (const line of poItemRows) {
    const po = poById.get(line.purchaseOrderId);
    if (!po || po.status === "cancelled") continue;
    const cat = catalogByPair.get(`${po.supplierId}:${line.inventoryItemId}`);
    if (!cat) continue;

    const contractedMinor = parseNonNegativeCostScale2(cat.unitPrice, "unitPrice");
    const actualMinor = parseNonNegativeCostScale2(line.unitCost, "unitCost");
    const unitVarMinor = actualMinor - contractedMinor;
    const qtyMinor = parseStockUnits(line.quantityOrdered);
    const totalVarMinor = computeLineTotalMinor(qtyMinor, unitVarMinor < BigInt(0) ? -unitVarMinor : unitVarMinor);
    const signedTotalVarMinor = unitVarMinor < BigInt(0) ? -totalVarMinor : totalVarMinor;
    totalPriceVarianceMinor += signedTotalVarMinor;

    priceVarianceItems.push({
      purchaseOrderId: po.id,
      poNumber: po.poNumber,
      supplierName: supById.get(po.supplierId)?.name ?? "Unknown",
      inventoryItemId: line.inventoryItemId,
      itemName: line.itemName,
      quantityOrdered: line.quantityOrdered,
      contractedUnitPrice: fromMinorUnits(contractedMinor, 2),
      actualUnitCost: fromMinorUnits(actualMinor, 2),
      unitVariance: fromMinorUnits(unitVarMinor, 2),
      totalSpendVariance: fromMinorUnits(signedTotalVarMinor, 2),
    });
  }

  // Lead-time performance per supplier
  const leadPerfBySupplier = new Map<
    string,
    { supplierId: string; supplierName: string; completedCount: number; onTimeCount: number; totalActualDays: number }
  >();
  for (const po of pos) {
    if (po.status !== "received" || !po.submittedAt || !po.receivedAt) continue;
    const actualDays = Math.max(
      0,
      (new Date(po.receivedAt).getTime() - new Date(po.submittedAt).getTime()) / (1000 * 60 * 60 * 24)
    );
    const onTime = po.expectedDeliveryDate
      ? new Date(po.receivedAt).getTime() <= new Date(po.expectedDeliveryDate).getTime()
      : true;
    const supName = supById.get(po.supplierId)?.name ?? "Unknown";
    const entry = leadPerfBySupplier.get(po.supplierId) ?? {
      supplierId: po.supplierId,
      supplierName: supName,
      completedCount: 0,
      onTimeCount: 0,
      totalActualDays: 0,
    };
    entry.completedCount++;
    if (onTime) entry.onTimeCount++;
    entry.totalActualDays += actualDays;
    leadPerfBySupplier.set(po.supplierId, entry);
  }

  const leadTimePerformance = Array.from(leadPerfBySupplier.values()).map((e) => ({
    supplierId: e.supplierId,
    supplierName: e.supplierName,
    completedCount: e.completedCount,
    onTimeCount: e.onTimeCount,
    onTimeRatePct: e.completedCount > 0 ? Math.round((e.onTimeCount / e.completedCount) * 100) : 0,
    avgLeadTimeDays: e.completedCount > 0 ? Number((e.totalActualDays / e.completedCount).toFixed(1)) : 0,
  }));

  const receiptCountRows =
    poIds.length > 0
      ? await executor.select().from(purchaseOrderReceipts).where(inArray(purchaseOrderReceipts.purchaseOrderId, poIds))
      : [];
  const receiptCountByPo = new Map<string, number>();
  for (const r of receiptCountRows) {
    receiptCountByPo.set(r.purchaseOrderId, (receiptCountByPo.get(r.purchaseOrderId) ?? 0) + 1);
  }

  return {
    totalPriceVariance: fromMinorUnits(totalPriceVarianceMinor, 2),
    priceVarianceItems,
    leadTimePerformance,
    purchaseHistory: pos.slice(0, 50).map((p: any) => ({
      id: p.id,
      poNumber: p.poNumber,
      supplierName: supById.get(p.supplierId)?.name ?? "Unknown",
      status: p.status,
      currency: p.currency,
      total: p.total,
      receiptCount: receiptCountByPo.get(p.id) ?? 0,
      createdAt: p.createdAt,
      receivedAt: p.receivedAt,
    })),
  };
}
