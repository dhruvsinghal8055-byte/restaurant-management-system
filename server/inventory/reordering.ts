/**
 * Smart Reordering & Multi-Supplier Catalog Service
 *
 * Manages per-item supplier catalog entries (vendor SKU, contracted unit price,
 * MOQ, lead time, preferred vendor), computes exact BigInt scale-2 par-level
 * reorder suggestions accounting for outstanding POs, and generates grouped
 * draft purchase orders without duplicate or excessive ordering.
 */
import { and, asc, eq, inArray, ne } from "drizzle-orm";
import {
  inventoryItems,
  purchaseOrderItems,
  purchaseOrders,
  restaurants,
  supplierItems,
  suppliers,
} from "@shared/schema";
import { fromMinorUnits, parseMonetaryInput } from "@shared/math";
import { getInventoryItemColumns, getRestaurantColumns, getSchemaCapabilities } from "../db-compat";
import {
  buildPurchaseOrderLines,
  computeLineTotalMinor,
  generatePoNumber,
  parseNonNegativeCostScale2,
  parsePositiveQtyScale2,
  PurchasingError,
} from "./purchasing";
import { parseStockUnits } from "./deduction";

export const OUTSTANDING_PO_STATUSES = ["draft", "submitted", "partially_received"] as const;

export interface CatalogCandidate {
  id: string;
  supplierId: string;
  inventoryItemId: string;
  vendorSku: string | null;
  unitPrice: string;
  minOrderQty: string;
  leadTimeDays: number;
  isPreferred: boolean;
  isActive: boolean;
  supplierActive?: boolean;
  supplierName?: string;
}

export interface ReorderCalculationInput {
  currentStock: string | number | null | undefined;
  minStockLevel: string | number | null | undefined;
  maxStockLevel: string | number | null | undefined;
  outstandingQty: string | number | null | undefined;
  minOrderQty?: string | number | null | undefined;
  unitCost: string | number | null | undefined;
}

export interface ReorderCalculationResult {
  needsReorder: boolean;
  currentStock: string;
  minStockLevel: string;
  maxStockLevel: string;
  outstandingQty: string;
  shortfallQty: string;
  minOrderQty: string;
  suggestedQty: string;
  moqApplied: boolean;
  unitCost: string;
  estimatedLineTotal: string;
}

export function selectBestSupplierForItem(
  item: { supplierId?: string | null; costPerUnit?: string | null },
  catalogEntries: CatalogCandidate[],
  activeSupplierIds: Set<string>
): {
  supplierId: string | null;
  catalogEntryId: string | null;
  vendorSku: string | null;
  unitPrice: string;
  minOrderQty: string;
  leadTimeDays: number;
  source: "preferred_catalog" | "catalog_lowest_price" | "item_default" | "unassigned";
} {
  const eligible = catalogEntries.filter(
    (entry) => entry.isActive && activeSupplierIds.has(entry.supplierId)
  );

  if (eligible.length > 0) {
    const sorted = [...eligible].sort((a, b) => {
      if (a.isPreferred !== b.isPreferred) return a.isPreferred ? -1 : 1;
      const aMatchesDefault = item.supplierId && a.supplierId === item.supplierId;
      const bMatchesDefault = item.supplierId && b.supplierId === item.supplierId;
      if (aMatchesDefault !== bMatchesDefault) return aMatchesDefault ? -1 : 1;

      const aPrice = parseNonNegativeCostScale2(a.unitPrice, "unitPrice");
      const bPrice = parseNonNegativeCostScale2(b.unitPrice, "unitPrice");
      if (aPrice !== bPrice) return aPrice < bPrice ? -1 : 1;

      if (a.leadTimeDays !== b.leadTimeDays) return a.leadTimeDays - b.leadTimeDays;
      return a.supplierId.localeCompare(b.supplierId);
    });

    const chosen = sorted[0];
    return {
      supplierId: chosen.supplierId,
      catalogEntryId: chosen.id,
      vendorSku: chosen.vendorSku ?? null,
      unitPrice: fromMinorUnits(parseNonNegativeCostScale2(chosen.unitPrice, "unitPrice"), 2),
      minOrderQty: fromMinorUnits(parsePositiveQtyScale2(chosen.minOrderQty, "minOrderQty"), 2),
      leadTimeDays: Number.isFinite(chosen.leadTimeDays) ? chosen.leadTimeDays : 1,
      source: chosen.isPreferred ? "preferred_catalog" : "catalog_lowest_price",
    };
  }

  if (item.supplierId && activeSupplierIds.has(item.supplierId)) {
    const fallbackCost = parseNonNegativeCostScale2(item.costPerUnit ?? "0.00", "costPerUnit");
    return {
      supplierId: item.supplierId,
      catalogEntryId: null,
      vendorSku: null,
      unitPrice: fromMinorUnits(fallbackCost, 2),
      minOrderQty: "1.00",
      leadTimeDays: 1,
      source: "item_default",
    };
  }

  const fallbackCost = parseNonNegativeCostScale2(item.costPerUnit ?? "0.00", "costPerUnit");
  return {
    supplierId: null,
    catalogEntryId: null,
    vendorSku: null,
    unitPrice: fromMinorUnits(fallbackCost, 2),
    minOrderQty: "1.00",
    leadTimeDays: 1,
    source: "unassigned",
  };
}

export function calculateReorderSuggestion(
  input: ReorderCalculationInput
): ReorderCalculationResult {
  const currentMinor2 = parseStockUnits(input.currentStock ?? "0");
  const minMinor2 = parseStockUnits(input.minStockLevel ?? "0");
  const maxMinor2 = parseStockUnits(input.maxStockLevel ?? "0");
  const outstandingMinor2 = parseStockUnits(input.outstandingQty ?? "0");
  const moqMinor2 =
    input.minOrderQty !== undefined && input.minOrderQty !== null && input.minOrderQty !== ""
      ? parsePositiveQtyScale2(input.minOrderQty, "minOrderQty")
      : BigInt(100); // 1.00
  const unitCostMinor2 = parseNonNegativeCostScale2(input.unitCost ?? "0", "unitCost");

  const effectiveStockMinor2 = currentMinor2 + outstandingMinor2;
  const rawShortfallMinor2 = maxMinor2 > effectiveStockMinor2 ? maxMinor2 - effectiveStockMinor2 : BigInt(0);

  // Trigger reorder only when par level (maxStockLevel) is configured (> 0),
  // current or projected stock is at or below minStockLevel, and outstanding POs do not already cover par.
  const belowMinThreshold = currentMinor2 <= minMinor2 || effectiveStockMinor2 <= minMinor2;
  const needsReorder = maxMinor2 > BigInt(0) && belowMinThreshold && rawShortfallMinor2 > BigInt(0);

  if (!needsReorder) {
    return {
      needsReorder: false,
      currentStock: fromMinorUnits(currentMinor2, 2),
      minStockLevel: fromMinorUnits(minMinor2, 2),
      maxStockLevel: fromMinorUnits(maxMinor2, 2),
      outstandingQty: fromMinorUnits(outstandingMinor2, 2),
      shortfallQty: "0.00",
      minOrderQty: fromMinorUnits(moqMinor2, 2),
      suggestedQty: "0.00",
      moqApplied: false,
      unitCost: fromMinorUnits(unitCostMinor2, 2),
      estimatedLineTotal: "0.00",
    };
  }

  const moqApplied = rawShortfallMinor2 < moqMinor2;
  const suggestedMinor2 = moqApplied ? moqMinor2 : rawShortfallMinor2;
  const estimatedMinor2 = computeLineTotalMinor(suggestedMinor2, unitCostMinor2);

  return {
    needsReorder: true,
    currentStock: fromMinorUnits(currentMinor2, 2),
    minStockLevel: fromMinorUnits(minMinor2, 2),
    maxStockLevel: fromMinorUnits(maxMinor2, 2),
    outstandingQty: fromMinorUnits(outstandingMinor2, 2),
    shortfallQty: fromMinorUnits(rawShortfallMinor2, 2),
    minOrderQty: fromMinorUnits(moqMinor2, 2),
    suggestedQty: fromMinorUnits(suggestedMinor2, 2),
    moqApplied,
    unitCost: fromMinorUnits(unitCostMinor2, 2),
    estimatedLineTotal: fromMinorUnits(estimatedMinor2, 2),
  };
}

export async function getOutstandingOrderQtyByItem(
  executor: any,
  restaurantId: string
): Promise<Map<string, bigint>> {
  const poRows = await executor
    .select({ id: purchaseOrders.id, status: purchaseOrders.status })
    .from(purchaseOrders)
    .where(
      and(
        eq(purchaseOrders.restaurantId, restaurantId),
        inArray(purchaseOrders.status, [...OUTSTANDING_PO_STATUSES])
      )
    );

  const outstandingMap = new Map<string, bigint>();
  if (poRows.length === 0) return outstandingMap;

  const poIds = poRows.map((p: any) => p.id);
  const lineRows = await executor
    .select({
      inventoryItemId: purchaseOrderItems.inventoryItemId,
      quantityOrdered: purchaseOrderItems.quantityOrdered,
      quantityReceived: purchaseOrderItems.quantityReceived,
    })
    .from(purchaseOrderItems)
    .where(inArray(purchaseOrderItems.purchaseOrderId, poIds));

  for (const line of lineRows) {
    const ordered = parseStockUnits(line.quantityOrdered);
    const received = parseStockUnits(line.quantityReceived);
    const remaining = ordered > received ? ordered - received : BigInt(0);
    if (remaining > BigInt(0)) {
      outstandingMap.set(
        line.inventoryItemId,
        (outstandingMap.get(line.inventoryItemId) ?? BigInt(0)) + remaining
      );
    }
  }

  return outstandingMap;
}

export async function computeReorderSuggestions(executor: any, restaurantId: string) {
  const caps = await getSchemaCapabilities(executor);
  const invRows = await executor
    .select(getInventoryItemColumns(caps))
    .from(inventoryItems)
    .where(and(eq(inventoryItems.restaurantId, restaurantId), eq(inventoryItems.isActive, true)))
    .orderBy(asc(inventoryItems.name));

  const supplierRows = await executor
    .select()
    .from(suppliers)
    .where(eq(suppliers.restaurantId, restaurantId))
    .orderBy(asc(suppliers.name));

  const supplierById = new Map<string, any>(supplierRows.map((s: any) => [s.id, s]));
  const activeSupplierIds = new Set<string>(
    supplierRows.filter((s: any) => s.isActive).map((s: any) => s.id)
  );

  const catalogByItem = new Map<string, CatalogCandidate[]>();
  if (caps.hasSupplierCatalogTable) {
    const catalogRows = await executor
      .select()
      .from(supplierItems)
      .where(eq(supplierItems.restaurantId, restaurantId));

    for (const row of catalogRows) {
      const list = catalogByItem.get(row.inventoryItemId) ?? [];
      list.push(row);
      catalogByItem.set(row.inventoryItemId, list);
    }
  }

  const outstandingMap = await getOutstandingOrderQtyByItem(executor, restaurantId);

  const groupMap = new Map<
    string,
    {
      supplier: any;
      items: any[];
      totalEstimatedMinor: bigint;
      maxLeadTimeDays: number;
    }
  >();
  const unassignedItems: any[] = [];

  for (const item of invRows) {
    const catalogEntries = catalogByItem.get(item.id) ?? [];
    const chosen = selectBestSupplierForItem(item, catalogEntries, activeSupplierIds);
    const outstandingMinor = outstandingMap.get(item.id) ?? BigInt(0);

    const calc = calculateReorderSuggestion({
      currentStock: item.currentStock,
      minStockLevel: item.minStockLevel,
      maxStockLevel: item.maxStockLevel,
      outstandingQty: fromMinorUnits(outstandingMinor, 2),
      minOrderQty: chosen.minOrderQty,
      unitCost: chosen.unitPrice,
    });

    if (!calc.needsReorder) continue;

    const suggestionRow = {
      inventoryItemId: item.id,
      itemName: item.name,
      sku: item.sku ?? null,
      unit: item.unit,
      vendorSku: chosen.vendorSku,
      catalogEntryId: chosen.catalogEntryId,
      supplierSource: chosen.source,
      leadTimeDays: chosen.leadTimeDays,
      ...calc,
    };

    if (!chosen.supplierId) {
      unassignedItems.push(suggestionRow);
      continue;
    }

    const sup = supplierById.get(chosen.supplierId);
    const existingGroup = groupMap.get(chosen.supplierId) ?? {
      supplier: sup,
      items: [],
      totalEstimatedMinor: BigInt(0),
      maxLeadTimeDays: 0,
    };
    const estMinor = parseMonetaryInput(calc.estimatedLineTotal, { maxDecimals: 2 }).minorUnits ?? BigInt(0);
    existingGroup.items.push(suggestionRow);
    existingGroup.totalEstimatedMinor += estMinor;
    if (chosen.leadTimeDays > existingGroup.maxLeadTimeDays) {
      existingGroup.maxLeadTimeDays = chosen.leadTimeDays;
    }
    groupMap.set(chosen.supplierId, existingGroup);
  }

  const groups = Array.from(groupMap.values()).map((g) => ({
    supplier: g.supplier,
    itemCount: g.items.length,
    maxLeadTimeDays: g.maxLeadTimeDays,
    totalEstimatedCost: fromMinorUnits(g.totalEstimatedMinor, 2),
    items: g.items,
  }));

  return {
    groups,
    unassignedItems,
    totalSuggestedItems:
      groups.reduce((acc, g) => acc + g.itemCount, 0) + unassignedItems.length,
  };
}

export async function createDraftPurchaseOrdersFromSuggestionsInTx(
  tx: any,
  params: {
    restaurantId: string;
    userId: string;
    supplierIds?: string[];
  }
) {
  const { restaurantId, userId, supplierIds } = params;
  const caps = await getSchemaCapabilities(tx);

  const [restaurant] = await tx
    .select(getRestaurantColumns(caps))
    .from(restaurants)
    .where(eq(restaurants.id, restaurantId));

  if (!restaurant) {
    throw new PurchasingError(404, "Restaurant not found");
  }

  // Lock active inventory items for this restaurant to serialize concurrent draft PO generation
  await tx
    .select({ id: inventoryItems.id })
    .from(inventoryItems)
    .where(and(eq(inventoryItems.restaurantId, restaurantId), eq(inventoryItems.isActive, true)))
    .for("update");

  const suggestions = await computeReorderSuggestions(tx, restaurantId);
  const filterSet =
    Array.isArray(supplierIds) && supplierIds.length > 0 ? new Set(supplierIds) : null;

  const targetGroups = filterSet
    ? suggestions.groups.filter((g) => filterSet.has(g.supplier.id))
    : suggestions.groups;

  const createdPurchaseOrders: any[] = [];

  for (const group of targetGroups) {
    if (!group.supplier?.isActive || group.items.length === 0) continue;

    // Validate MOQ on each line before creating PO
    const lineInputs = group.items.map((item) => {
      const qtyMinor = parsePositiveQtyScale2(item.suggestedQty, "suggestedQty");
      const moqMinor = parsePositiveQtyScale2(item.minOrderQty, "minOrderQty");
      if (qtyMinor < moqMinor) {
        throw new PurchasingError(
          400,
          `Order quantity for ${item.itemName} (${item.suggestedQty}) is below supplier MOQ (${item.minOrderQty})`
        );
      }
      return {
        inventoryItemId: item.inventoryItemId,
        quantityOrdered: item.suggestedQty,
        unitCost: item.unitCost,
        notes: item.vendorSku ? `Vendor SKU: ${item.vendorSku}` : null,
      };
    });

    const { preparedLines, subtotal, taxAmount, total } = await buildPurchaseOrderLines(
      tx,
      restaurantId,
      lineInputs,
      "0.00"
    );

    const expectedDate = new Date(Date.now() + group.maxLeadTimeDays * 24 * 60 * 60 * 1000);

    const [createdPo] = await tx
      .insert(purchaseOrders)
      .values({
        restaurantId,
        supplierId: group.supplier.id,
        poNumber: generatePoNumber(),
        status: "draft",
        currency: restaurant.currency || "USD",
        subtotal,
        taxAmount,
        total,
        expectedDeliveryDate: expectedDate,
        notes: "Auto-generated from par-level reorder suggestions",
        createdBy: userId,
      })
      .returning();

    const insertedItems = await tx
      .insert(purchaseOrderItems)
      .values(
        preparedLines.map((line) => ({
          ...line,
          purchaseOrderId: createdPo.id,
        }))
      )
      .returning();

    createdPurchaseOrders.push({
      ...createdPo,
      supplier: group.supplier,
      items: insertedItems,
    });
  }

  return {
    createdPurchaseOrders,
    unassignedItems: suggestions.unassignedItems,
  };
}

export async function upsertSupplierItemInTx(
  tx: any,
  params: {
    restaurantId: string;
    supplierId: string;
    inventoryItemId: string;
    vendorSku?: string | null;
    unitPrice: string | number;
    minOrderQty?: string | number;
    leadTimeDays?: number;
    isPreferred?: boolean;
    isActive?: boolean;
    notes?: string | null;
  }
) {
  const {
    restaurantId,
    supplierId,
    inventoryItemId,
    vendorSku = null,
    unitPrice,
    minOrderQty = "1.00",
    leadTimeDays = 1,
    isPreferred = false,
    isActive = true,
    notes = null,
  } = params;

  const caps = await getSchemaCapabilities(tx);
  if (!caps.hasSupplierCatalogTable) {
    throw new PurchasingError(503, "Supplier catalog requires Migration 0013");
  }

  const [sup] = await tx
    .select()
    .from(suppliers)
    .where(and(eq(suppliers.id, supplierId), eq(suppliers.restaurantId, restaurantId)));
  if (!sup) {
    throw new PurchasingError(404, "Supplier not found for this restaurant");
  }

  const [inv] = await tx
    .select({ id: inventoryItems.id })
    .from(inventoryItems)
    .where(and(eq(inventoryItems.id, inventoryItemId), eq(inventoryItems.restaurantId, restaurantId)));
  if (!inv) {
    throw new PurchasingError(404, "Inventory item not found for this restaurant");
  }

  const unitPriceMinor2 = parseNonNegativeCostScale2(unitPrice, "unitPrice");
  const moqMinor2 = parsePositiveQtyScale2(minOrderQty, "minOrderQty");
  const parsedLead = Number(leadTimeDays);
  if (!Number.isInteger(parsedLead) || parsedLead < 0) {
    throw new PurchasingError(400, "leadTimeDays must be a non-negative integer");
  }

  if (isPreferred) {
    await tx
      .update(supplierItems)
      .set({ isPreferred: false, updatedAt: new Date() })
      .where(
        and(
          eq(supplierItems.restaurantId, restaurantId),
          eq(supplierItems.inventoryItemId, inventoryItemId),
          ne(supplierItems.supplierId, supplierId)
        )
      );
  }

  const [saved] = await tx
    .insert(supplierItems)
    .values({
      restaurantId,
      supplierId,
      inventoryItemId,
      vendorSku: typeof vendorSku === "string" ? vendorSku.trim() || null : null,
      unitPrice: fromMinorUnits(unitPriceMinor2, 2),
      minOrderQty: fromMinorUnits(moqMinor2, 2),
      leadTimeDays: parsedLead,
      isPreferred: Boolean(isPreferred),
      isActive: Boolean(isActive),
      notes: typeof notes === "string" ? notes.trim() || null : null,
    })
    .onConflictDoUpdate({
      target: [supplierItems.restaurantId, supplierItems.supplierId, supplierItems.inventoryItemId],
      set: {
        vendorSku: typeof vendorSku === "string" ? vendorSku.trim() || null : null,
        unitPrice: fromMinorUnits(unitPriceMinor2, 2),
        minOrderQty: fromMinorUnits(moqMinor2, 2),
        leadTimeDays: parsedLead,
        isPreferred: Boolean(isPreferred),
        isActive: Boolean(isActive),
        notes: typeof notes === "string" ? notes.trim() || null : null,
        updatedAt: new Date(),
      },
    })
    .returning();

  return saved;
}
