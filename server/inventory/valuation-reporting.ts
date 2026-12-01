/**
 * Inventory Valuation & Reporting Service
 *
 * Aggregates current stock valuation, purchasing cost history, recipe/manual
 * consumption, waste impact, stocktake variances, and movement history from
 * existing ledger tables without mutating historical records.
 *
 * Uses exact scale-2 BigInt arithmetic, respects each restaurant's configured
 * currency (defaulting to INR / en-IN when unset), and distinguishes missing
 * cost data rather than inventing zero values.
 */
import { and, desc, eq, gte, inArray, lte } from "drizzle-orm";
import {
  inventoryItems,
  inventoryTransactions,
  purchaseOrderItems,
  purchaseOrders,
  restaurants,
  stocktakeItems,
  stocktakeSessions,
  suppliers,
} from "@shared/schema";
import { DEFAULT_CURRENCY_CODE, getCurrencyConfig, getCurrencyMinorUnitDecimals } from "@shared/currency";
import { fromMinorUnits, parseMonetaryInput } from "@shared/math";
import {
  getInventoryItemColumns,
  getInventoryTransactionColumns,
  getRestaurantColumns,
  getSchemaCapabilities,
} from "../db-compat";
import { parseStockUnits } from "./deduction";
import { computeLineTotalMinor, parseNonNegativeCostScale2 } from "./purchasing";
import { queryWasteLogsAndSummary } from "./waste";

export const REPORT_CSV_SECTIONS = [
  "valuation",
  "purchasing",
  "consumption",
  "waste",
  "stocktake",
  "movements",
] as const;

export type ReportCsvSection = (typeof REPORT_CSV_SECTIONS)[number];

export class InventoryReportError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "InventoryReportError";
    this.statusCode = statusCode;
  }
}

export interface InventoryReportFilters {
  restaurantId: string;
  startDate?: string;
  endDate?: string;
  inventoryItemId?: string;
  supplierId?: string;
  transactionType?: string;
}

function parseOptionalDate(value: string | undefined, label: string): Date | undefined {
  if (!value) return undefined;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) {
    throw new InventoryReportError(400, `Invalid ${label}`);
  }
  return d;
}

function parseSignedScale2(value: unknown): bigint | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = parseMonetaryInput(value, { maxDecimals: 2, allowNegative: true });
  return parsed.valid && parsed.minorUnits !== undefined ? parsed.minorUnits : null;
}

function computeSignedCostMinor(qtyScale2: bigint, unitCostScale2: bigint): bigint {
  const absQty = qtyScale2 < BigInt(0) ? -qtyScale2 : qtyScale2;
  const absCost = computeLineTotalMinor(absQty, unitCostScale2);
  return qtyScale2 < BigInt(0) ? -absCost : absCost;
}

export async function getInventoryValuationReport(
  executor: any,
  filters: InventoryReportFilters
) {
  const { restaurantId, inventoryItemId, supplierId, transactionType } = filters;
  const start = parseOptionalDate(filters.startDate, "startDate");
  const end = parseOptionalDate(filters.endDate, "endDate");

  const caps = await getSchemaCapabilities(executor);

  const [restaurant] = await executor
    .select(getRestaurantColumns(caps))
    .from(restaurants)
    .where(eq(restaurants.id, restaurantId));
  if (!restaurant) {
    throw new InventoryReportError(404, "Restaurant not found");
  }
  const currency = restaurant.currency || DEFAULT_CURRENCY_CODE;
  const currencyConfig = getCurrencyConfig(currency);
  const decimals = getCurrencyMinorUnitDecimals(currency);

  // Load inventory items & suppliers for restaurant
  const [rawItems, supplierRows] = await Promise.all([
    executor
      .select(getInventoryItemColumns(caps))
      .from(inventoryItems)
      .where(eq(inventoryItems.restaurantId, restaurantId)),
    caps.hasPurchasingTables
      ? executor.select().from(suppliers).where(eq(suppliers.restaurantId, restaurantId))
      : Promise.resolve([]),
  ]);

  const supplierNameById = new Map<string, string>(supplierRows.map((s: any) => [s.id, s.name]));
  const itemById = new Map<string, any>(rawItems.map((i: any) => [i.id, i]));

  // Filter items for valuation & item-scoped aggregations
  const matchingItems = rawItems.filter((item: any) => {
    if (item.isActive === false) return false;
    if (inventoryItemId && item.id !== inventoryItemId) return false;
    if (supplierId && item.supplierId !== supplierId) return false;
    return true;
  });
  const allowedItemIdsForSupplier = supplierId
    ? new Set<string>(rawItems.filter((i: any) => i.supplierId === supplierId).map((i: any) => i.id))
    : null;

  // 1. Current Inventory Valuation (strictly distinguishes missing vs recorded cost)
  let totalStockValueMinor = BigInt(0);
  let valuedItemCount = 0;
  let unvaluedItemCount = 0;

  const valuationByItem = matchingItems.map((item: any) => {
    const stockMinor = parseStockUnits(item.currentStock);
    const hasRecordedCost =
      item.costPerUnit !== null &&
      item.costPerUnit !== undefined &&
      String(item.costPerUnit).trim() !== "";

    let recordedUnitCost: string | null = null;
    let currentStockValue: string | null = null;

    if (hasRecordedCost) {
      const unitCostMinor = parseNonNegativeCostScale2(item.costPerUnit, "costPerUnit");
      const valueMinor = computeSignedCostMinor(stockMinor, unitCostMinor);
      totalStockValueMinor += valueMinor;
      valuedItemCount += 1;
      recordedUnitCost = fromMinorUnits(unitCostMinor, decimals);
      currentStockValue = fromMinorUnits(valueMinor, decimals);
    } else {
      unvaluedItemCount += 1;
    }

    const linkedSupplierName = item.supplierId
      ? supplierNameById.get(item.supplierId) ?? item.supplier ?? null
      : item.supplier ?? null;

    return {
      inventoryItemId: item.id,
      name: item.name,
      sku: item.sku ?? null,
      unit: item.unit,
      supplierId: item.supplierId ?? null,
      supplierName: linkedSupplierName,
      currentStock: fromMinorUnits(stockMinor, 2),
      hasRecordedCost,
      recordedUnitCost,
      currentStockValue,
    };
  });

  // 2. Purchasing Cost History & Supplier-wise Purchasing
  let purchaseHistory: any[] = [];
  let supplierSummary: any[] = [];
  let totalPurchasingSpendMinor = BigInt(0);

  if (caps.hasPurchasingTables) {
    const poConditions: any[] = [eq(purchaseOrders.restaurantId, restaurantId)];
    if (supplierId) poConditions.push(eq(purchaseOrders.supplierId, supplierId));
    if (start) poConditions.push(gte(purchaseOrders.createdAt, start));
    if (end) poConditions.push(lte(purchaseOrders.createdAt, end));

    const poRows = await executor
      .select()
      .from(purchaseOrders)
      .where(and(...poConditions))
      .orderBy(desc(purchaseOrders.createdAt));

    if (poRows.length > 0) {
      const poIds = poRows.map((p: any) => p.id);
      const poById = new Map<string, any>(poRows.map((p: any) => [p.id, p]));
      const poItemRows = await executor
        .select()
        .from(purchaseOrderItems)
        .where(inArray(purchaseOrderItems.purchaseOrderId, poIds));

      const supAgg = new Map<
        string,
        {
          supplierId: string;
          supplierName: string;
          poIds: Set<string>;
          receivedPoIds: Set<string>;
          orderedCostMinor: bigint;
          receivedCostMinor: bigint;
        }
      >();

      for (const line of poItemRows) {
        if (inventoryItemId && line.inventoryItemId !== inventoryItemId) continue;
        const po = poById.get(line.purchaseOrderId);
        if (!po) continue;

        const supName = supplierNameById.get(po.supplierId) ?? "Unknown Supplier";
        const orderedQtyMinor = parseStockUnits(line.quantityOrdered);
        const receivedQtyMinor = parseStockUnits(line.quantityReceived);
        const unitCostMinor = parseNonNegativeCostScale2(line.unitCost, "unitCost");
        const orderedCostMinor = computeLineTotalMinor(orderedQtyMinor, unitCostMinor);
        const receivedCostMinor = computeLineTotalMinor(receivedQtyMinor, unitCostMinor);

        if (po.status !== "cancelled") {
          totalPurchasingSpendMinor += receivedCostMinor;
        }

        purchaseHistory.push({
          purchaseOrderId: po.id,
          poNumber: po.poNumber,
          status: po.status,
          supplierId: po.supplierId,
          supplierName: supName,
          inventoryItemId: line.inventoryItemId,
          itemName: line.itemName,
          unit: line.unit,
          quantityOrdered: line.quantityOrdered,
          quantityReceived: line.quantityReceived,
          unitCost: line.unitCost,
          orderedCost: fromMinorUnits(orderedCostMinor, decimals),
          receivedCost: fromMinorUnits(receivedCostMinor, decimals),
          currency: po.currency || currency,
          createdAt: po.createdAt,
        });

        const agg = supAgg.get(po.supplierId) ?? {
          supplierId: po.supplierId,
          supplierName: supName,
          poIds: new Set<string>(),
          receivedPoIds: new Set<string>(),
          orderedCostMinor: BigInt(0),
          receivedCostMinor: BigInt(0),
        };
        agg.poIds.add(po.id);
        if (po.status === "received" || po.status === "partially_received") {
          agg.receivedPoIds.add(po.id);
        }
        if (po.status !== "cancelled") {
          agg.orderedCostMinor += orderedCostMinor;
          agg.receivedCostMinor += receivedCostMinor;
        }
        supAgg.set(po.supplierId, agg);
      }

      supplierSummary = Array.from(supAgg.values()).map((a) => ({
        supplierId: a.supplierId,
        supplierName: a.supplierName,
        poCount: a.poIds.size,
        receivedPoCount: a.receivedPoIds.size,
        totalOrderedCost: fromMinorUnits(a.orderedCostMinor, decimals),
        totalReceivedCost: fromMinorUnits(a.receivedCostMinor, decimals),
      }));
    }
  }

  // 3 & 6. Inventory Movements & Ingredient Consumption (from actual inventory_transactions)
  const txConditions: any[] = [eq(inventoryTransactions.restaurantId, restaurantId)];
  if (inventoryItemId) txConditions.push(eq(inventoryTransactions.inventoryItemId, inventoryItemId));
  if (transactionType) txConditions.push(eq(inventoryTransactions.type, transactionType));
  if (start) txConditions.push(gte(inventoryTransactions.createdAt, start));
  if (end) txConditions.push(lte(inventoryTransactions.createdAt, end));

  const rawTxs = await executor
    .select(getInventoryTransactionColumns(caps))
    .from(inventoryTransactions)
    .where(and(...txConditions))
    .orderBy(desc(inventoryTransactions.createdAt));

  const filteredTxs = allowedItemIdsForSupplier
    ? rawTxs.filter((tx: any) => allowedItemIdsForSupplier.has(tx.inventoryItemId))
    : rawTxs;

  const consumptionMap = new Map<
    string,
    {
      inventoryItemId: string;
      itemName: string;
      unit: string;
      deductedMinor: bigint;
      restoredMinor: bigint;
      netCostMinor: bigint;
      missingCostCount: number;
    }
  >();
  let totalNetConsumptionCostMinor = BigInt(0);

  const movements = filteredTxs.map((tx: any) => {
    const item = itemById.get(tx.inventoryItemId);
    const qtyMinor = parseStockUnits(tx.quantity);
    const parsedUnitCost = parseSignedScale2(tx.costPerUnit);
    const historicalUnitCost = parsedUnitCost !== null ? fromMinorUnits(parsedUnitCost, decimals) : null;
    const costImpactMinor = parsedUnitCost !== null ? computeSignedCostMinor(qtyMinor, parsedUnitCost) : null;
    const historicalCostImpact = costImpactMinor !== null ? fromMinorUnits(costImpactMinor, decimals) : null;

    // Aggregate ingredient consumption for sale / return / usage transactions
    if (tx.type === "sale" || tx.type === "return" || tx.type === "usage") {
      const entry = consumptionMap.get(tx.inventoryItemId) ?? {
        inventoryItemId: tx.inventoryItemId,
        itemName: item?.name ?? "Unknown Item",
        unit: item?.unit ?? "",
        deductedMinor: BigInt(0),
        restoredMinor: BigInt(0),
        netCostMinor: BigInt(0),
        missingCostCount: 0,
      };
      if (qtyMinor < BigInt(0)) {
        entry.deductedMinor += -qtyMinor;
      } else {
        entry.restoredMinor += qtyMinor;
      }
      if (costImpactMinor !== null) {
        // Negative stock delta = positive consumption cost; positive return delta reduces consumption cost
        const consumedCost = -costImpactMinor;
        entry.netCostMinor += consumedCost;
        totalNetConsumptionCostMinor += consumedCost;
      } else {
        entry.missingCostCount += 1;
      }
      consumptionMap.set(tx.inventoryItemId, entry);
    }

    const supName = item?.supplierId
      ? supplierNameById.get(item.supplierId) ?? item.supplier ?? null
      : item?.supplier ?? null;

    return {
      id: tx.id,
      inventoryItemId: tx.inventoryItemId,
      itemName: item?.name ?? "Unknown Item",
      unit: item?.unit ?? "",
      supplierName: supName,
      type: tx.type,
      quantity: fromMinorUnits(qtyMinor, 2),
      previousStock: tx.previousStock ?? null,
      newStock: tx.newStock ?? null,
      historicalUnitCost,
      historicalCostImpact,
      orderId: tx.orderId ?? null,
      notes: tx.notes ?? null,
      createdAt: tx.createdAt,
    };
  });

  const consumptionByItem = Array.from(consumptionMap.values()).map((c) => ({
    inventoryItemId: c.inventoryItemId,
    itemName: c.itemName,
    unit: c.unit,
    deductedQuantity: fromMinorUnits(c.deductedMinor, 2),
    restoredQuantity: fromMinorUnits(c.restoredMinor, 2),
    netConsumedQuantity: fromMinorUnits(c.deductedMinor - c.restoredMinor, 2),
    netConsumptionCost: fromMinorUnits(c.netCostMinor, decimals),
    missingCostTransactionCount: c.missingCostCount,
  }));

  // 4. Waste & Spoilage Report
  const rawWaste = await queryWasteLogsAndSummary(executor, {
    restaurantId,
    inventoryItemId,
    startDate: filters.startDate,
    endDate: filters.endDate,
  });
  const wasteLogs = allowedItemIdsForSupplier
    ? rawWaste.logs.filter((l: any) => allowedItemIdsForSupplier.has(l.inventoryItemId))
    : rawWaste.logs;

  let wasteQtyMinor = BigInt(0);
  let wasteCostMinor = BigInt(0);
  const wasteByReasonMap = new Map<string, { count: number; qtyMinor: bigint; costMinor: bigint }>();
  for (const w of wasteLogs) {
    const qm = parseStockUnits(w.quantity);
    const cm = parseNonNegativeCostScale2(w.totalCostImpact ?? "0.00", "totalCostImpact");
    wasteQtyMinor += qm;
    wasteCostMinor += cm;
    const b = wasteByReasonMap.get(w.reason) ?? { count: 0, qtyMinor: BigInt(0), costMinor: BigInt(0) };
    b.count += 1;
    b.qtyMinor += qm;
    b.costMinor += cm;
    wasteByReasonMap.set(w.reason, b);
  }
  const wasteReport = {
    logs: wasteLogs,
    summary: {
      totalEvents: wasteLogs.length,
      totalQuantity: fromMinorUnits(wasteQtyMinor, 2),
      totalCostImpact: fromMinorUnits(wasteCostMinor, decimals),
      byReason: Array.from(wasteByReasonMap.entries()).map(([r, b]) => ({
        reason: r,
        count: b.count,
        totalQuantity: fromMinorUnits(b.qtyMinor, 2),
        totalCostImpact: fromMinorUnits(b.costMinor, decimals),
      })),
    },
  };

  // 5. Stocktake Variance & Adjustment Report
  let stocktakeSessionsList: any[] = [];
  let stocktakeVariances: any[] = [];
  let totalStocktakeVarianceCostMinor = BigInt(0);

  if (caps.hasStocktakeTables) {
    const stConditions: any[] = [eq(stocktakeSessions.restaurantId, restaurantId)];
    if (start) stConditions.push(gte(stocktakeSessions.createdAt, start));
    if (end) stConditions.push(lte(stocktakeSessions.createdAt, end));

    const sessions = await executor
      .select()
      .from(stocktakeSessions)
      .where(and(...stConditions))
      .orderBy(desc(stocktakeSessions.createdAt));

    if (sessions.length > 0) {
      const sIds = sessions.map((s: any) => s.id);
      const sById = new Map<string, any>(sessions.map((s: any) => [s.id, s]));
      const stItemRows = await executor
        .select()
        .from(stocktakeItems)
        .where(inArray(stocktakeItems.stocktakeSessionId, sIds));

      for (const row of stItemRows) {
        if (inventoryItemId && row.inventoryItemId !== inventoryItemId) continue;
        if (allowedItemIdsForSupplier && !allowedItemIdsForSupplier.has(row.inventoryItemId)) continue;
        const s = sById.get(row.stocktakeSessionId);
        if (!s) continue;

        const varCostMinor = parseSignedScale2(row.varianceCost ?? "0.00") ?? BigInt(0);
        if (s.status === "approved") {
          totalStocktakeVarianceCostMinor += varCostMinor;
        }
        stocktakeVariances.push({
          stocktakeSessionId: s.id,
          sessionNumber: s.sessionNumber,
          sessionStatus: s.status,
          inventoryItemId: row.inventoryItemId,
          itemName: row.itemName,
          unit: row.unit,
          systemQuantity: row.systemQuantity,
          countedQuantity: row.countedQuantity,
          varianceQuantity: row.varianceQuantity,
          unitCost: row.unitCost,
          varianceCost: row.varianceCost,
          inventoryTransactionId: row.inventoryTransactionId ?? null,
          countedAt: row.countedAt,
        });
      }
      stocktakeSessionsList = sessions;
    }
  }

  return {
    currency,
    locale: currencyConfig.defaultLocale,
    currencySymbol: currencyConfig.symbol,
    decimals,
    summary: {
      totalStockValue: fromMinorUnits(totalStockValueMinor, decimals),
      valuedItemCount,
      unvaluedItemCount,
      totalPurchasingSpend: fromMinorUnits(totalPurchasingSpendMinor, decimals),
      totalNetConsumptionCost: fromMinorUnits(totalNetConsumptionCostMinor, decimals),
      totalWasteCost: fromMinorUnits(wasteCostMinor, decimals),
      totalApprovedStocktakeVarianceCost: fromMinorUnits(totalStocktakeVarianceCostMinor, decimals),
      movementCount: movements.length,
    },
    valuationByItem,
    purchaseHistory,
    supplierSummary,
    consumptionByItem,
    wasteReport,
    stocktakeReport: {
      sessions: stocktakeSessionsList,
      variances: stocktakeVariances,
    },
    movements,
  };
}

function escapeCsvField(val: unknown): string {
  const raw = val === null || val === undefined ? "" : String(val);
  // Prevent CSV formula injection in Excel/Sheets
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function toCsv(headers: string[], rows: unknown[][]): string {
  const lines = [headers.map(escapeCsvField).join(",")];
  for (const row of rows) {
    lines.push(row.map(escapeCsvField).join(","));
  }
  return lines.join("\n");
}

export function buildValuationCsv(
  report: Awaited<ReturnType<typeof getInventoryValuationReport>>,
  section: ReportCsvSection
): string {
  const c = report.currency;
  switch (section) {
    case "valuation":
      return toCsv(
        ["Item", "SKU", "Unit", "Supplier", "Current Stock", `Recorded Unit Cost (${c})`, `Current Stock Value (${c})`, "Has Recorded Cost"],
        report.valuationByItem.map((r: any) => [
          r.name,
          r.sku ?? "",
          r.unit,
          r.supplierName ?? "",
          r.currentStock,
          r.recordedUnitCost ?? "",
          r.currentStockValue ?? "",
          r.hasRecordedCost ? "Yes" : "No",
        ])
      );
    case "purchasing":
      return toCsv(
        ["PO #", "Status", "Supplier", "Item", "Unit", "Ordered Qty", "Received Qty", `Unit Cost (${c})`, `Received Cost (${c})`, "Created At"],
        report.purchaseHistory.map((r: any) => [
          r.poNumber,
          r.status,
          r.supplierName,
          r.itemName,
          r.unit,
          r.quantityOrdered,
          r.quantityReceived,
          r.unitCost,
          r.receivedCost,
          new Date(r.createdAt).toISOString(),
        ])
      );
    case "consumption":
      return toCsv(
        ["Item", "Unit", "Deducted Qty", "Restored Qty", "Net Consumed Qty", `Net Consumption Cost (${c})`, "Missing Cost Tx Count"],
        report.consumptionByItem.map((r: any) => [
          r.itemName,
          r.unit,
          r.deductedQuantity,
          r.restoredQuantity,
          r.netConsumedQuantity,
          r.netConsumptionCost,
          r.missingCostTransactionCount,
        ])
      );
    case "waste":
      return toCsv(
        ["Wasted At", "Item", "Quantity", "Unit", "Reason", `Unit Cost (${c})`, `Total Cost Impact (${c})`, "Staff", "Notes"],
        report.wasteReport.logs.map((r: any) => [
          new Date(r.wastedAt).toISOString(),
          r.itemName,
          r.quantity,
          r.unit,
          r.reason,
          r.unitCost,
          r.totalCostImpact,
          r.recordedByName ?? "",
          r.notes ?? "",
        ])
      );
    case "stocktake":
      return toCsv(
        ["Session #", "Status", "Item", "Unit", "System Qty", "Counted Qty", "Variance Qty", `Unit Cost (${c})`, `Variance Cost (${c})`, "Counted At"],
        report.stocktakeReport.variances.map((r: any) => [
          r.sessionNumber,
          r.sessionStatus,
          r.itemName,
          r.unit,
          r.systemQuantity,
          r.countedQuantity,
          r.varianceQuantity,
          r.unitCost,
          r.varianceCost,
          new Date(r.countedAt).toISOString(),
        ])
      );
    case "movements":
      return toCsv(
        ["Created At", "Item", "Type", "Quantity", "Unit", "Previous Stock", "New Stock", `Historical Unit Cost (${c})`, `Historical Cost Impact (${c})`, "Order ID", "Notes"],
        report.movements.map((r: any) => [
          new Date(r.createdAt).toISOString(),
          r.itemName,
          r.type,
          r.quantity,
          r.unit,
          r.previousStock ?? "",
          r.newStock ?? "",
          r.historicalUnitCost ?? "",
          r.historicalCostImpact ?? "",
          r.orderId ?? "",
          r.notes ?? "",
        ])
      );
  }
}
