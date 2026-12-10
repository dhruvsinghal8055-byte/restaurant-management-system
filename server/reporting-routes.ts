import type { Express } from "express";
import { and, desc, eq, gte, inArray, lte } from "drizzle-orm";
import { z } from "zod";
import {
  adminAuditLogs,
  categories,
  inventoryItems,
  inventoryWasteLogs,
  menuItemRecipes,
  menuItems,
  orderItems,
  orderRefunds,
  orders,
  payments,
  promotionRedemptions,
  promotions,
  restaurants,
  users,
} from "@shared/schema";
import { fromMinorUnits, parseMonetaryInput } from "@shared/math";
import { db } from "./db";
import { getSchemaCapabilities, validateImmutableTransactionCurrency } from "./db-compat";
import {
  authenticate,
  requireActiveRestaurant,
  requirePermission,
  requireRestaurantAccess,
} from "./auth/middleware";

export interface ZReportOrderRow {
  source: string | null;
  status: string | null;
  subtotal: string | null;
  taxAmount: string | null;
  tipAmount: string | null;
  discountAmount: string | null;
  loyaltyDiscountAmount?: string | null;
  total: string | null;
}

export interface ZReportPaymentRow {
  method: string | null;
  amount: string | null;
  tipAmount?: string | null;
  status: string | null;
}

export interface ZReportRefundRow {
  amount: string | null;
  status?: string | null;
  method?: string | null;
}

function toMinorSafe(value: string | null | undefined, decimals: number): bigint {
  const parsed = parseMonetaryInput(value || "0.00", {
    maxDecimals: decimals,
    allowNegative: false,
  });
  return parsed.valid && parsed.minorUnits !== undefined ? parsed.minorUnits : BigInt(0);
}

export function computeZReportSummary(params: {
  ordersRows: ZReportOrderRow[];
  paymentsRows: ZReportPaymentRow[];
  refundsRows: ZReportRefundRow[];
  decimals: number;
  openingCashMinor?: bigint;
  countedCashMinor?: bigint | null;
}) {
  const {
    ordersRows,
    paymentsRows,
    refundsRows,
    decimals,
    openingCashMinor = BigInt(0),
    countedCashMinor = null,
  } = params;

  let totalOrders = 0;
  let cancelledOrders = 0;
  let subtotalMinor = BigInt(0);
  let taxMinor = BigInt(0);
  let tipMinor = BigInt(0);
  let discountMinor = BigInt(0);
  let grossSalesMinor = BigInt(0);

  const channelMap: Record<
    "pos" | "qr" | "online",
    { ordersCount: number; grossMinor: bigint; discountMinor: bigint }
  > = {
    pos: { ordersCount: 0, grossMinor: BigInt(0), discountMinor: BigInt(0) },
    qr: { ordersCount: 0, grossMinor: BigInt(0), discountMinor: BigInt(0) },
    online: { ordersCount: 0, grossMinor: BigInt(0), discountMinor: BigInt(0) },
  };

  for (const row of ordersRows) {
    if (row.status === "cancelled") {
      cancelledOrders += 1;
      continue;
    }
    totalOrders += 1;

    const sub = toMinorSafe(row.subtotal, decimals);
    const tax = toMinorSafe(row.taxAmount, decimals);
    const tip = toMinorSafe(row.tipAmount, decimals);
    const disc =
      toMinorSafe(row.discountAmount, decimals) +
      toMinorSafe(row.loyaltyDiscountAmount, decimals);
    const gross = sub + tax + tip;

    subtotalMinor += sub;
    taxMinor += tax;
    tipMinor += tip;
    discountMinor += disc;
    grossSalesMinor += gross;

    const channelKey =
      row.source === "qr" ? "qr" : row.source === "online" ? "online" : "pos";
    channelMap[channelKey].ordersCount += 1;
    channelMap[channelKey].grossMinor += gross;
    channelMap[channelKey].discountMinor += disc;
  }

  let refundsMinor = BigInt(0);
  let cashRefundsMinor = BigInt(0);
  for (const r of refundsRows) {
    if (r.status && !["completed", "succeeded"].includes(r.status)) continue;
    const amt = toMinorSafe(r.amount, decimals);
    refundsMinor += amt;
    if (r.method === "cash") {
      cashRefundsMinor += amt;
    }
  }

  const paymentMethodMap = new Map<string, { count: number; amountMinor: bigint }>();
  let totalCollectedMinor = BigInt(0);
  let cashCollectedMinor = BigInt(0);

  for (const p of paymentsRows) {
    if (p.status !== "completed") continue;
    const amt = toMinorSafe(p.amount, decimals) + toMinorSafe(p.tipAmount, decimals);
    const method = (p.method || "unknown").toLowerCase();
    totalCollectedMinor += amt;
    if (method === "cash") {
      cashCollectedMinor += amt;
    }
    const existing = paymentMethodMap.get(method) || { count: 0, amountMinor: BigInt(0) };
    existing.count += 1;
    existing.amountMinor += amt;
    paymentMethodMap.set(method, existing);
  }

  const netSalesMinor = grossSalesMinor - discountMinor - refundsMinor;
  const expectedCashMinor = openingCashMinor + cashCollectedMinor - cashRefundsMinor;
  const varianceMinor =
    countedCashMinor !== null ? countedCashMinor - expectedCashMinor : null;

  return {
    summary: {
      totalOrders,
      cancelledOrders,
      subtotal: fromMinorUnits(subtotalMinor, decimals),
      grossSales: fromMinorUnits(grossSalesMinor, decimals),
      taxes: fromMinorUnits(taxMinor, decimals),
      tips: fromMinorUnits(tipMinor, decimals),
      discounts: fromMinorUnits(discountMinor, decimals),
      refunds: fromMinorUnits(refundsMinor, decimals),
      netSales: fromMinorUnits(netSalesMinor, decimals),
      totalCollected: fromMinorUnits(totalCollectedMinor, decimals),
    },
    channels: (["pos", "qr", "online"] as const).map((channel) => ({
      channel,
      ordersCount: channelMap[channel].ordersCount,
      grossSales: fromMinorUnits(channelMap[channel].grossMinor, decimals),
      netSales: fromMinorUnits(
        channelMap[channel].grossMinor - channelMap[channel].discountMinor,
        decimals
      ),
    })),
    paymentMethods: Array.from(paymentMethodMap.entries())
      .map(([method, data]) => ({
        method,
        count: data.count,
        amount: fromMinorUnits(data.amountMinor, decimals),
      }))
      .sort((a, b) => a.method.localeCompare(b.method)),
    cashDrawer: {
      openingCash: fromMinorUnits(openingCashMinor, decimals),
      cashCollected: fromMinorUnits(cashCollectedMinor, decimals),
      cashRefunds: fromMinorUnits(cashRefundsMinor, decimals),
      expectedCash: fromMinorUnits(expectedCashMinor, decimals),
      countedCash:
        countedCashMinor !== null ? fromMinorUnits(countedCashMinor, decimals) : null,
      variance: varianceMinor !== null ? fromMinorUnits(varianceMinor, decimals) : null,
    },
  };
}

export interface CogsOrderItemInput {
  menuItemId: string | null;
  name: string;
  quantity: number;
  totalPrice: string | null;
  categoryId?: string | null;
  categoryName?: string | null;
  menuCost?: string | null;
  recipeUnitCostMinor?: bigint;
}

export function formatMarginPercent(marginMinor: bigint, salesMinor: bigint): string {
  if (salesMinor <= BigInt(0)) return "0.00";
  const bps = (marginMinor * BigInt(10000)) / salesMinor;
  const isNeg = bps < BigInt(0);
  const absBps = isNeg ? -bps : bps;
  const whole = absBps / BigInt(100);
  const frac = (absBps % BigInt(100)).toString().padStart(2, "0");
  return `${isNeg ? "-" : ""}${whole.toString()}.${frac}`;
}

export function computeCogsMarginReport(params: {
  items: CogsOrderItemInput[];
  refundsRows: ZReportRefundRow[];
  decimals: number;
}) {
  const { items, refundsRows, decimals } = params;
  const itemMap = new Map<
    string,
    {
      key: string;
      menuItemId: string | null;
      name: string;
      categoryName: string;
      unitsSold: number;
      salesMinor: bigint;
      cogsMinor: bigint;
    }
  >();

  let totalUnits = 0;
  let totalSalesMinor = BigInt(0);
  let totalCogsMinor = BigInt(0);

  for (const row of items) {
    const qty = Math.max(0, Number(row.quantity || 0));
    if (qty <= 0) continue;

    const salesMinor = toMinorSafe(row.totalPrice, decimals);
    const menuCostMinor = toMinorSafe(row.menuCost, decimals);
    const unitCostMinor =
      menuCostMinor > BigInt(0) ? menuCostMinor : row.recipeUnitCostMinor ?? BigInt(0);
    const cogsMinor = unitCostMinor * BigInt(qty);

    totalUnits += qty;
    totalSalesMinor += salesMinor;
    totalCogsMinor += cogsMinor;

    const key = row.menuItemId || `name:${row.name.trim().toLowerCase()}`;
    const existing = itemMap.get(key) || {
      key,
      menuItemId: row.menuItemId,
      name: row.name,
      categoryName: row.categoryName || "Uncategorized",
      unitsSold: 0,
      salesMinor: BigInt(0),
      cogsMinor: BigInt(0),
    };
    existing.unitsSold += qty;
    existing.salesMinor += salesMinor;
    existing.cogsMinor += cogsMinor;
    itemMap.set(key, existing);
  }

  let refundsMinor = BigInt(0);
  for (const r of refundsRows) {
    if (r.status && !["completed", "succeeded"].includes(r.status)) continue;
    refundsMinor += toMinorSafe(r.amount, decimals);
  }

  const grossMarginMinor = totalSalesMinor - totalCogsMinor;
  const netMarginAfterRefundsMinor = grossMarginMinor - refundsMinor;

  const itemBreakdown = Array.from(itemMap.values())
    .map((entry) => {
      const marginMinor = entry.salesMinor - entry.cogsMinor;
      const avgUnitCostMinor =
        entry.unitsSold > 0 ? entry.cogsMinor / BigInt(entry.unitsSold) : BigInt(0);
      return {
        menuItemId: entry.menuItemId,
        name: entry.name,
        categoryName: entry.categoryName,
        unitsSold: entry.unitsSold,
        sales: fromMinorUnits(entry.salesMinor, decimals),
        unitCost: fromMinorUnits(avgUnitCostMinor, decimals),
        cogs: fromMinorUnits(entry.cogsMinor, decimals),
        grossMargin: fromMinorUnits(marginMinor, decimals),
        marginPercent: formatMarginPercent(marginMinor, entry.salesMinor),
      };
    })
    .sort((a, b) => Number(b.sales) - Number(a.sales) || b.unitsSold - a.unitsSold);

  return {
    summary: {
      totalUnits,
      totalSales: fromMinorUnits(totalSalesMinor, decimals),
      totalCogs: fromMinorUnits(totalCogsMinor, decimals),
      refunds: fromMinorUnits(refundsMinor, decimals),
      grossMargin: fromMinorUnits(grossMarginMinor, decimals),
      netMarginAfterRefunds: fromMinorUnits(netMarginAfterRefundsMinor, decimals),
      marginPercent: formatMarginPercent(grossMarginMinor, totalSalesMinor),
    },
    items: itemBreakdown,
  };
}

export function escapeCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? "" : String(value);
  const safe = /^[=+\-@]/.test(raw) ? `'${raw}` : raw;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function buildCsvDocument(headers: string[], rows: Array<Array<unknown>>): string {
  const lines = [headers.map(escapeCsvCell).join(",")];
  for (const row of rows) {
    lines.push(row.map(escapeCsvCell).join(","));
  }
  return lines.join("\n");
}

export interface StaffOrderMetricInput {
  id: string;
  serverId: string | null;
  serverName?: string | null;
  status: string | null;
  total: string | null;
  tipAmount: string | null;
}

export interface StaffPaymentMetricInput {
  orderId: string;
  tipAmount?: string | null;
  status: string | null;
}

export function computeStaffPerformanceReport(params: {
  ordersRows: StaffOrderMetricInput[];
  paymentsRows: StaffPaymentMetricInput[];
  decimals: number;
}) {
  const { ordersRows, paymentsRows, decimals } = params;

  const paymentTipByOrder = new Map<string, bigint>();
  for (const p of paymentsRows) {
    if (p.status !== "completed") continue;
    const tip = toMinorSafe(p.tipAmount, decimals);
    if (tip > BigInt(0)) {
      paymentTipByOrder.set(p.orderId, (paymentTipByOrder.get(p.orderId) ?? BigInt(0)) + tip);
    }
  }

  const staffMap = new Map<
    string,
    {
      serverId: string | null;
      staffName: string;
      ordersCount: number;
      salesMinor: bigint;
      tipsMinor: bigint;
    }
  >();

  for (const row of ordersRows) {
    if (row.status === "cancelled") continue;
    const key = row.serverId || "unassigned";
    const staffName = row.serverId
      ? row.serverName?.trim() || "Staff"
      : "Unassigned / Self-Service";

    const orderTotalMinor = toMinorSafe(row.total, decimals);
    const orderTipMinor = toMinorSafe(row.tipAmount, decimals);
    const effectiveTipMinor =
      orderTipMinor > BigInt(0) ? orderTipMinor : paymentTipByOrder.get(row.id) ?? BigInt(0);

    const existing = staffMap.get(key) || {
      serverId: row.serverId,
      staffName,
      ordersCount: 0,
      salesMinor: BigInt(0),
      tipsMinor: BigInt(0),
    };
    existing.ordersCount += 1;
    existing.salesMinor += orderTotalMinor;
    existing.tipsMinor += effectiveTipMinor;
    staffMap.set(key, existing);
  }

  return Array.from(staffMap.values())
    .map((entry) => ({
      serverId: entry.serverId,
      staffName: entry.staffName,
      ordersCount: entry.ordersCount,
      sales: fromMinorUnits(entry.salesMinor, decimals),
      tips: fromMinorUnits(entry.tipsMinor, decimals),
      averageTicket: fromMinorUnits(
        entry.ordersCount > 0 ? entry.salesMinor / BigInt(entry.ordersCount) : BigInt(0),
        decimals
      ),
      _salesMinor: entry.salesMinor,
    }))
    .sort((a, b) => (b._salesMinor > a._salesMinor ? 1 : b._salesMinor < a._salesMinor ? -1 : 0))
    .map(({ _salesMinor: _ignored, ...rest }) => rest);
}

export function computeExceptionsAudit(params: {
  cancelledOrders: Array<{
    id: string;
    orderNumber: string;
    total: string | null;
    cancelReason: string | null;
    cancelledAt: Date | string | null;
    createdAt: Date | string;
  }>;
  refundRows: Array<{
    id: string;
    orderId: string;
    amount: string | null;
    reason?: string | null;
    status?: string | null;
    createdAt: Date | string;
  }>;
  decimals: number;
}) {
  const { cancelledOrders, refundRows, decimals } = params;

  let cancelledTotalMinor = BigInt(0);
  let refundsTotalMinor = BigInt(0);

  const events: Array<{
    id: string;
    type: "cancellation" | "refund";
    orderId: string;
    reference: string;
    reason: string;
    status: string;
    amount: string;
    timestamp: string;
  }> = [];

  for (const ord of cancelledOrders) {
    const amt = toMinorSafe(ord.total, decimals);
    cancelledTotalMinor += amt;
    events.push({
      id: `cancel-${ord.id}`,
      type: "cancellation",
      orderId: ord.id,
      reference: ord.orderNumber,
      reason: ord.cancelReason || "Cancelled / Voided",
      status: "cancelled",
      amount: fromMinorUnits(amt, decimals),
      timestamp: new Date(ord.cancelledAt || ord.createdAt).toISOString(),
    });
  }

  let refundsCount = 0;
  for (const ref of refundRows) {
    if (ref.status && !["completed", "succeeded"].includes(ref.status)) continue;
    refundsCount += 1;
    const amt = toMinorSafe(ref.amount, decimals);
    refundsTotalMinor += amt;
    events.push({
      id: `refund-${ref.id}`,
      type: "refund",
      orderId: ref.orderId,
      reference: ref.orderId.slice(0, 8),
      reason: ref.reason || "Customer refund",
      status: ref.status || "completed",
      amount: fromMinorUnits(amt, decimals),
      timestamp: new Date(ref.createdAt).toISOString(),
    });
  }

  events.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

  return {
    cancelledCount: cancelledOrders.length,
    cancelledTotal: fromMinorUnits(cancelledTotalMinor, decimals),
    refundsCount,
    refundsTotal: fromMinorUnits(refundsTotalMinor, decimals),
    events,
  };
}

export function computeWasteAdjustedFoodCost(params: {
  totalSales: string;
  theoreticalCogs: string;
  wasteRows: Array<{
    reason: string | null;
    totalCostImpact: string | null;
  }>;
  decimals: number;
}) {
  const { totalSales, theoreticalCogs, wasteRows, decimals } = params;
  const salesMinor = toMinorSafe(totalSales, decimals);
  const theoreticalCogsMinor = toMinorSafe(theoreticalCogs, decimals);

  let wasteCostMinor = BigInt(0);
  const byReason = new Map<string, bigint>();
  for (const row of wasteRows) {
    const amt = toMinorSafe(row.totalCostImpact, decimals);
    wasteCostMinor += amt;
    const reason = (row.reason || "other").toLowerCase();
    byReason.set(reason, (byReason.get(reason) ?? BigInt(0)) + amt);
  }

  const actualFoodCostMinor = theoreticalCogsMinor + wasteCostMinor;
  const wasteAdjustedMarginMinor = salesMinor - actualFoodCostMinor;

  return {
    totalSales: fromMinorUnits(salesMinor, decimals),
    theoreticalCogs: fromMinorUnits(theoreticalCogsMinor, decimals),
    wasteCost: fromMinorUnits(wasteCostMinor, decimals),
    actualFoodCost: fromMinorUnits(actualFoodCostMinor, decimals),
    wasteAdjustedMargin: fromMinorUnits(wasteAdjustedMarginMinor, decimals),
    theoreticalFoodCostPercent: formatMarginPercent(theoreticalCogsMinor, salesMinor),
    actualFoodCostPercent: formatMarginPercent(actualFoodCostMinor, salesMinor),
    wasteByReason: Array.from(byReason.entries())
      .map(([reason, amt]) => ({
        reason,
        cost: fromMinorUnits(amt, decimals),
      }))
      .sort((a, b) => a.reason.localeCompare(b.reason)),
  };
}

export function computePromotionDiscountAttribution(params: {
  redemptions: Array<{
    promotionId: string;
    promotionName: string;
    promoType: string;
    code: string | null;
    channel: string;
    discountAmount: string | null;
  }>;
  decimals: number;
}) {
  const byPromo = new Map<
    string,
    {
      promotionId: string;
      name: string;
      promoType: string;
      code: string | null;
      redemptionsCount: number;
      discountMinor: bigint;
      channels: Set<string>;
    }
  >();

  let totalPromoDiscountMinor = BigInt(0);
  for (const r of params.redemptions) {
    const discMinor = toMinorSafe(r.discountAmount, params.decimals);
    totalPromoDiscountMinor += discMinor;
    const existing = byPromo.get(r.promotionId) || {
      promotionId: r.promotionId,
      name: r.promotionName,
      promoType: r.promoType,
      code: r.code,
      redemptionsCount: 0,
      discountMinor: BigInt(0),
      channels: new Set<string>(),
    };
    existing.redemptionsCount += 1;
    existing.discountMinor += discMinor;
    existing.channels.add(r.channel);
    byPromo.set(r.promotionId, existing);
  }

  return {
    totalRedemptions: params.redemptions.length,
    totalPromoDiscount: fromMinorUnits(totalPromoDiscountMinor, params.decimals),
    byPromotion: Array.from(byPromo.values())
      .map((entry) => ({
        promotionId: entry.promotionId,
        name: entry.name,
        promoType: entry.promoType,
        code: entry.code,
        redemptionsCount: entry.redemptionsCount,
        totalDiscount: fromMinorUnits(entry.discountMinor, params.decimals),
        channels: Array.from(entry.channels).sort(),
      }))
      .sort((a, b) => b.redemptionsCount - a.redemptionsCount),
  };
}

async function buildZReportForRestaurant(params: {
  restaurantId: string;
  startDate: Date;
  endDate: Date;
  openingCashMinor: bigint;
  countedCashMinor: bigint | null;
}) {
  const { restaurantId, startDate, endDate, openingCashMinor, countedCashMinor } = params;
  const [rest] = await db
    .select({ id: restaurants.id, name: restaurants.name, currency: restaurants.currency })
    .from(restaurants)
    .where(eq(restaurants.id, restaurantId));

  if (!rest) {
    return null;
  }

  const currCheck = validateImmutableTransactionCurrency(rest.currency, "restaurant");
  const decimals = currCheck.decimals ?? 2;
  const currency = currCheck.currency || rest.currency || "USD";
  const caps = await getSchemaCapabilities();

  const ordersRows = await db
    .select({
      source: orders.source,
      status: orders.status,
      subtotal: orders.subtotal,
      taxAmount: orders.taxAmount,
      tipAmount: orders.tipAmount,
      discountAmount: orders.discountAmount,
      ...(caps.hasOrderLoyaltyColumns
        ? { loyaltyDiscountAmount: orders.loyaltyDiscountAmount }
        : {}),
      total: orders.total,
    })
    .from(orders)
    .where(
      and(
        eq(orders.restaurantId, restaurantId),
        gte(orders.createdAt, startDate),
        lte(orders.createdAt, endDate)
      )
    );

  const paymentsRows = await db
    .select({
      method: payments.method,
      amount: payments.amount,
      tipAmount: payments.tipAmount,
      status: payments.status,
    })
    .from(payments)
    .where(
      and(
        eq(payments.restaurantId, restaurantId),
        gte(payments.createdAt, startDate),
        lte(payments.createdAt, endDate)
      )
    );

  const refundsRows = caps.hasOrderRefunds
    ? await db
        .select({
          amount: orderRefunds.amount,
          status: orderRefunds.status,
        })
        .from(orderRefunds)
        .where(
          and(
            eq(orderRefunds.restaurantId, restaurantId),
            gte(orderRefunds.createdAt, startDate),
            lte(orderRefunds.createdAt, endDate)
          )
        )
    : [];

  const computed = computeZReportSummary({
    ordersRows,
    paymentsRows,
    refundsRows,
    decimals,
    openingCashMinor,
    countedCashMinor,
  });

  const promoRedemptionsRows = caps.hasPromotionTables
    ? await db
        .select({
          promotionId: promotionRedemptions.promotionId,
          promotionName: promotions.name,
          promoType: promotions.promoType,
          code: promotionRedemptions.code,
          channel: promotionRedemptions.channel,
          discountAmount: promotionRedemptions.discountAmount,
        })
        .from(promotionRedemptions)
        .innerJoin(promotions, eq(promotionRedemptions.promotionId, promotions.id))
        .where(
          and(
            eq(promotionRedemptions.restaurantId, restaurantId),
            gte(promotionRedemptions.createdAt, startDate),
            lte(promotionRedemptions.createdAt, endDate)
          )
        )
    : [];

  const discountAttribution = computePromotionDiscountAttribution({
    redemptions: promoRedemptionsRows,
    decimals,
  });

  return {
    restaurant: { id: rest.id, name: rest.name, currency },
    period: { startDate: startDate.toISOString(), endDate: endDate.toISOString() },
    decimals,
    ...computed,
    discountAttribution,
  };
}

export function registerReportingRoutes(app: Express): void {
  // End-of-day Z-Report & cash drawer reconciliation preview
  app.get(
    "/api/restaurants/:restaurantId/reports/z-report",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("reports:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const now = new Date();
        const defaultStart = new Date(now);
        defaultStart.setHours(0, 0, 0, 0);

        const startDate = req.query.startDate
          ? new Date(String(req.query.startDate))
          : defaultStart;
        const endDate = req.query.endDate ? new Date(String(req.query.endDate)) : now;
        if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
          return res.status(400).json({ error: "Invalid startDate or endDate" });
        }

        const [rest] = await db
          .select({ currency: restaurants.currency })
          .from(restaurants)
          .where(eq(restaurants.id, restaurantId));
        const currCheck = validateImmutableTransactionCurrency(rest?.currency, "restaurant");
        const decimals = currCheck.decimals ?? 2;

        const openingParsed = parseMonetaryInput(String(req.query.openingCash ?? "0.00"), {
          maxDecimals: decimals,
          allowNegative: false,
        });
        if (!openingParsed.valid || openingParsed.minorUnits === undefined) {
          return res.status(400).json({ error: "Invalid openingCash amount" });
        }

        let countedCashMinor: bigint | null = null;
        if (req.query.countedCash !== undefined && String(req.query.countedCash).trim() !== "") {
          const countedParsed = parseMonetaryInput(String(req.query.countedCash), {
            maxDecimals: decimals,
            allowNegative: false,
          });
          if (!countedParsed.valid || countedParsed.minorUnits === undefined) {
            return res.status(400).json({ error: "Invalid countedCash amount" });
          }
          countedCashMinor = countedParsed.minorUnits;
        }

        const report = await buildZReportForRestaurant({
          restaurantId,
          startDate,
          endDate,
          openingCashMinor: openingParsed.minorUnits,
          countedCashMinor,
        });

        if (!report) {
          return res.status(404).json({ error: "Restaurant not found" });
        }
        res.json(report);
      } catch (error) {
        console.error("Z-report error:", error);
        res.status(500).json({ error: "Failed to generate Z-report" });
      }
    }
  );

  // Record an immutable shift-close / Z-report reconciliation audit entry
  app.post(
    "/api/restaurants/:restaurantId/reports/shift-close",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("reports:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const schema = z.object({
          openingCash: z.union([z.string(), z.number()]),
          countedCash: z.union([z.string(), z.number()]),
          startDate: z.string().optional(),
          endDate: z.string().optional(),
          notes: z.string().optional(),
        });

        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            error: "Invalid shift close payload",
            details: z.flattenError(parsed.error).fieldErrors,
          });
        }

        const now = new Date();
        const defaultStart = new Date(now);
        defaultStart.setHours(0, 0, 0, 0);
        const startDate = parsed.data.startDate ? new Date(parsed.data.startDate) : defaultStart;
        const endDate = parsed.data.endDate ? new Date(parsed.data.endDate) : now;
        if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
          return res.status(400).json({ error: "Invalid startDate or endDate" });
        }

        const [rest] = await db
          .select({ currency: restaurants.currency })
          .from(restaurants)
          .where(eq(restaurants.id, restaurantId));
        const currCheck = validateImmutableTransactionCurrency(rest?.currency, "restaurant");
        const decimals = currCheck.decimals ?? 2;

        const openingParsed = parseMonetaryInput(String(parsed.data.openingCash), {
          maxDecimals: decimals,
          allowNegative: false,
        });
        const countedParsed = parseMonetaryInput(String(parsed.data.countedCash), {
          maxDecimals: decimals,
          allowNegative: false,
        });
        if (
          !openingParsed.valid ||
          openingParsed.minorUnits === undefined ||
          !countedParsed.valid ||
          countedParsed.minorUnits === undefined
        ) {
          return res.status(400).json({ error: "Opening and counted cash must be valid non-negative amounts" });
        }

        const report = await buildZReportForRestaurant({
          restaurantId,
          startDate,
          endDate,
          openingCashMinor: openingParsed.minorUnits,
          countedCashMinor: countedParsed.minorUnits,
        });
        if (!report) {
          return res.status(404).json({ error: "Restaurant not found" });
        }

        const [auditRow] = await db
          .insert(adminAuditLogs)
          .values({
            adminUserId: req.user!.userId,
            action: "shift.close",
            targetType: "restaurant",
            targetId: restaurantId,
            targetName: report.restaurant.name,
            newValue: report,
            metadata: {
              periodStart: report.period.startDate,
              periodEnd: report.period.endDate,
              openingCash: report.cashDrawer.openingCash,
              expectedCash: report.cashDrawer.expectedCash,
              countedCash: report.cashDrawer.countedCash,
              variance: report.cashDrawer.variance,
              currency: report.restaurant.currency,
              notes: parsed.data.notes?.trim() || null,
            },
          })
          .returning();

        res.status(201).json({
          message: "Shift close recorded",
          shiftClose: auditRow,
        });
      } catch (error) {
        console.error("Shift close error:", error);
        res.status(500).json({ error: "Failed to record shift close" });
      }
    }
  );

  // List immutable shift-close audit history for this restaurant
  app.get(
    "/api/restaurants/:restaurantId/reports/shift-closes",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("reports:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const rows = await db
          .select({
            id: adminAuditLogs.id,
            createdAt: adminAuditLogs.createdAt,
            metadata: adminAuditLogs.metadata,
            newValue: adminAuditLogs.newValue,
            closedByFirstName: users.firstName,
            closedByLastName: users.lastName,
            closedByEmail: users.email,
          })
          .from(adminAuditLogs)
          .leftJoin(users, eq(adminAuditLogs.adminUserId, users.id))
          .where(
            and(
              eq(adminAuditLogs.targetId, restaurantId),
              eq(adminAuditLogs.action, "shift.close")
            )
          )
          .orderBy(desc(adminAuditLogs.createdAt))
          .limit(30);

        res.json({ shiftCloses: rows });
      } catch (error) {
        console.error("List shift closes error:", error);
        res.status(500).json({ error: "Failed to load shift close history" });
      }
    }
  );

  const buildCogsReportData = async (params: {
    restaurantId: string;
    startDate: Date;
    endDate: Date;
    channel?: string;
    categoryId?: string;
  }) => {
    const { restaurantId, startDate, endDate, channel, categoryId } = params;
    const [rest] = await db
      .select({ id: restaurants.id, name: restaurants.name, currency: restaurants.currency })
      .from(restaurants)
      .where(eq(restaurants.id, restaurantId));
    if (!rest) return null;

    const currCheck = validateImmutableTransactionCurrency(rest.currency, "restaurant");
    const decimals = currCheck.decimals ?? 2;
    const currency = currCheck.currency || rest.currency || "USD";
    const caps = await getSchemaCapabilities();

    const orderConditions = [
      eq(orders.restaurantId, restaurantId),
      gte(orders.createdAt, startDate),
      lte(orders.createdAt, endDate),
    ];
    if (channel && ["pos", "qr", "online"].includes(channel)) {
      orderConditions.push(eq(orders.source, channel));
    }

    const periodOrders = await db
      .select({ id: orders.id, status: orders.status })
      .from(orders)
      .where(and(...orderConditions));

    const validOrderIds = periodOrders
      .filter((o) => o.status !== "cancelled")
      .map((o) => o.id);

    const rawItems =
      validOrderIds.length > 0
        ? await db
            .select({
              menuItemId: orderItems.menuItemId,
              name: orderItems.name,
              quantity: orderItems.quantity,
              totalPrice: orderItems.totalPrice,
              status: orderItems.status,
              menuCost: menuItems.cost,
              categoryId: menuItems.categoryId,
              categoryName: categories.name,
            })
            .from(orderItems)
            .leftJoin(menuItems, eq(orderItems.menuItemId, menuItems.id))
            .leftJoin(categories, eq(menuItems.categoryId, categories.id))
            .where(inArray(orderItems.orderId, validOrderIds))
        : [];

    const filteredItems = rawItems.filter((item) => {
      if (item.status === "cancelled") return false;
      if (categoryId && categoryId !== "all" && item.categoryId !== categoryId) return false;
      return true;
    });

    const menuItemIds = Array.from(
      new Set(filteredItems.map((i) => i.menuItemId).filter((id): id is string => Boolean(id)))
    );
    const recipeCostMap = new Map<string, bigint>();
    if (menuItemIds.length > 0) {
      const recipeRows = await db
        .select({
          menuItemId: menuItemRecipes.menuItemId,
          qty: menuItemRecipes.quantity,
          costPerUnit: inventoryItems.costPerUnit,
        })
        .from(menuItemRecipes)
        .innerJoin(inventoryItems, eq(menuItemRecipes.inventoryItemId, inventoryItems.id))
        .where(
          and(
            eq(menuItemRecipes.restaurantId, restaurantId),
            inArray(menuItemRecipes.menuItemId, menuItemIds)
          )
        );
      for (const r of recipeRows) {
        const unitCost = Number(r.costPerUnit || 0);
        const qtyReq = Number(r.qty || 0);
        if (Number.isFinite(unitCost) && Number.isFinite(qtyReq) && unitCost > 0 && qtyReq > 0) {
          const scale = 10 ** decimals;
          const minor = BigInt(Math.round(unitCost * qtyReq * scale));
          recipeCostMap.set(r.menuItemId, (recipeCostMap.get(r.menuItemId) ?? BigInt(0)) + minor);
        }
      }
    }

    const refundsRows = caps.hasOrderRefunds
      ? await db
          .select({ amount: orderRefunds.amount, status: orderRefunds.status })
          .from(orderRefunds)
          .where(
            and(
              eq(orderRefunds.restaurantId, restaurantId),
              gte(orderRefunds.createdAt, startDate),
              lte(orderRefunds.createdAt, endDate)
            )
          )
      : [];

    const report = computeCogsMarginReport({
      items: filteredItems.map((item) => ({
        ...item,
        recipeUnitCostMinor: item.menuItemId ? recipeCostMap.get(item.menuItemId) : undefined,
      })),
      refundsRows,
      decimals,
    });

    return {
      restaurant: { id: rest.id, name: rest.name, currency },
      period: { startDate: startDate.toISOString(), endDate: endDate.toISOString() },
      ...report,
    };
  };

  // Itemized COGS & gross margin report
  app.get(
    "/api/restaurants/:restaurantId/reports/cogs-margin",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("reports:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const now = new Date();
        const defaultStart = new Date(now);
        defaultStart.setDate(defaultStart.getDate() - 30);
        defaultStart.setHours(0, 0, 0, 0);

        const startDate = req.query.startDate
          ? new Date(String(req.query.startDate))
          : defaultStart;
        const endDate = req.query.endDate ? new Date(String(req.query.endDate)) : now;
        if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
          return res.status(400).json({ error: "Invalid startDate or endDate" });
        }

        const data = await buildCogsReportData({
          restaurantId,
          startDate,
          endDate,
          channel: typeof req.query.channel === "string" ? req.query.channel : undefined,
          categoryId: typeof req.query.categoryId === "string" ? req.query.categoryId : undefined,
        });
        if (!data) {
          return res.status(404).json({ error: "Restaurant not found" });
        }
        res.json(data);
      } catch (error) {
        console.error("COGS margin report error:", error);
        res.status(500).json({ error: "Failed to generate COGS & margin report" });
      }
    }
  );

  // Accounting CSV exports: z-report | shift-closes | tax-discounts | cogs-margin
  app.get(
    "/api/restaurants/:restaurantId/reports/export.csv",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("reports:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const exportType = String(req.query.type || "z-report");
        const now = new Date();
        const defaultStart = new Date(now);
        defaultStart.setHours(0, 0, 0, 0);

        const startDate = req.query.startDate
          ? new Date(String(req.query.startDate))
          : defaultStart;
        const endDate = req.query.endDate ? new Date(String(req.query.endDate)) : now;
        if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
          return res.status(400).json({ error: "Invalid startDate or endDate" });
        }

        let csv = "";
        let filename = `${exportType}-${restaurantId.slice(0, 8)}.csv`;

        if (exportType === "z-report") {
          const z = await buildZReportForRestaurant({
            restaurantId,
            startDate,
            endDate,
            openingCashMinor: BigInt(0),
            countedCashMinor: null,
          });
          if (!z) return res.status(404).json({ error: "Restaurant not found" });
          csv = buildCsvDocument(
            ["Section", "Metric", "Count", "Amount", "Currency"],
            [
              ["Summary", "Gross Sales", z.summary.totalOrders, z.summary.grossSales, z.restaurant.currency],
              ["Summary", "Taxes", "", z.summary.taxes, z.restaurant.currency],
              ["Summary", "Tips", "", z.summary.tips, z.restaurant.currency],
              ["Summary", "Discounts", "", z.summary.discounts, z.restaurant.currency],
              ["Summary", "Refunds", "", z.summary.refunds, z.restaurant.currency],
              ["Summary", "Net Sales", "", z.summary.netSales, z.restaurant.currency],
              ...z.channels.map((c) => [
                "Channel",
                c.channel.toUpperCase(),
                c.ordersCount,
                c.netSales,
                z.restaurant.currency,
              ]),
              ...z.paymentMethods.map((pm) => [
                "Payment Method",
                pm.method,
                pm.count,
                pm.amount,
                z.restaurant.currency,
              ]),
            ]
          );
        } else if (exportType === "shift-closes") {
          const rows = await db
            .select({
              id: adminAuditLogs.id,
              createdAt: adminAuditLogs.createdAt,
              metadata: adminAuditLogs.metadata,
              closedByEmail: users.email,
            })
            .from(adminAuditLogs)
            .leftJoin(users, eq(adminAuditLogs.adminUserId, users.id))
            .where(
              and(
                eq(adminAuditLogs.targetId, restaurantId),
                eq(adminAuditLogs.action, "shift.close")
              )
            )
            .orderBy(desc(adminAuditLogs.createdAt))
            .limit(100);

          csv = buildCsvDocument(
            [
              "Shift Close ID",
              "Closed At",
              "Closed By",
              "Opening Cash",
              "Expected Cash",
              "Counted Cash",
              "Variance",
              "Currency",
              "Notes",
            ],
            rows.map((r) => {
              const m = (r.metadata || {}) as Record<string, any>;
              return [
                r.id,
                r.createdAt.toISOString(),
                r.closedByEmail || "",
                m.openingCash || "0.00",
                m.expectedCash || "0.00",
                m.countedCash || "0.00",
                m.variance || "0.00",
                m.currency || "",
                m.notes || "",
              ];
            })
          );
        } else if (exportType === "tax-discounts") {
          const z = await buildZReportForRestaurant({
            restaurantId,
            startDate,
            endDate,
            openingCashMinor: BigInt(0),
            countedCashMinor: null,
          });
          if (!z) return res.status(404).json({ error: "Restaurant not found" });
          csv = buildCsvDocument(
            ["Period Start", "Period End", "Subtotal", "Taxes", "Tips", "Discounts", "Refunds", "Net Sales", "Currency"],
            [
              [
                z.period.startDate,
                z.period.endDate,
                z.summary.subtotal,
                z.summary.taxes,
                z.summary.tips,
                z.summary.discounts,
                z.summary.refunds,
                z.summary.netSales,
                z.restaurant.currency,
              ],
            ]
          );
        } else if (exportType === "cogs-margin") {
          const cogs = await buildCogsReportData({
            restaurantId,
            startDate,
            endDate,
            channel: typeof req.query.channel === "string" ? req.query.channel : undefined,
            categoryId: typeof req.query.categoryId === "string" ? req.query.categoryId : undefined,
          });
          if (!cogs) return res.status(404).json({ error: "Restaurant not found" });
          csv = buildCsvDocument(
            ["Item", "Category", "Units Sold", "Sales", "Unit Cost", "COGS", "Gross Margin", "Margin %", "Currency"],
            cogs.items.map((item) => [
              item.name,
              item.categoryName,
              item.unitsSold,
              item.sales,
              item.unitCost,
              item.cogs,
              item.grossMargin,
              item.marginPercent,
              cogs.restaurant.currency,
            ])
          );
        } else {
          return res.status(400).json({ error: "Unsupported CSV export type" });
        }

        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
        res.send(csv);
      } catch (error) {
        console.error("CSV export error:", error);
        res.status(500).json({ error: "Failed to export CSV" });
      }
    }
  );

  // Staff performance, void/refund exception audit & waste-adjusted food cost
  app.get(
    "/api/restaurants/:restaurantId/reports/operations-audit",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("reports:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const now = new Date();
        const defaultStart = new Date(now);
        defaultStart.setDate(defaultStart.getDate() - 30);
        defaultStart.setHours(0, 0, 0, 0);

        const startDate = req.query.startDate
          ? new Date(String(req.query.startDate))
          : defaultStart;
        const endDate = req.query.endDate ? new Date(String(req.query.endDate)) : now;
        if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
          return res.status(400).json({ error: "Invalid startDate or endDate" });
        }

        const [rest] = await db
          .select({ id: restaurants.id, name: restaurants.name, currency: restaurants.currency })
          .from(restaurants)
          .where(eq(restaurants.id, restaurantId));
        if (!rest) {
          return res.status(404).json({ error: "Restaurant not found" });
        }

        const currCheck = validateImmutableTransactionCurrency(rest.currency, "restaurant");
        const decimals = currCheck.decimals ?? 2;
        const currency = currCheck.currency || rest.currency || "USD";
        const caps = await getSchemaCapabilities();

        const periodOrders = await db
          .select({
            id: orders.id,
            orderNumber: orders.orderNumber,
            serverId: orders.serverId,
            serverFirstName: users.firstName,
            serverLastName: users.lastName,
            serverEmail: users.email,
            status: orders.status,
            total: orders.total,
            tipAmount: orders.tipAmount,
            cancelReason: orders.cancelReason,
            cancelledAt: orders.cancelledAt,
            createdAt: orders.createdAt,
          })
          .from(orders)
          .leftJoin(users, eq(orders.serverId, users.id))
          .where(
            and(
              eq(orders.restaurantId, restaurantId),
              gte(orders.createdAt, startDate),
              lte(orders.createdAt, endDate)
            )
          );

        const periodPayments = await db
          .select({
            orderId: payments.orderId,
            tipAmount: payments.tipAmount,
            status: payments.status,
          })
          .from(payments)
          .where(
            and(
              eq(payments.restaurantId, restaurantId),
              gte(payments.createdAt, startDate),
              lte(payments.createdAt, endDate)
            )
          );

        const staffPerformance = computeStaffPerformanceReport({
          ordersRows: periodOrders.map((o) => ({
            id: o.id,
            serverId: o.serverId,
            serverName:
              [o.serverFirstName, o.serverLastName].filter(Boolean).join(" ") ||
              o.serverEmail ||
              null,
            status: o.status,
            total: o.total,
            tipAmount: o.tipAmount,
          })),
          paymentsRows: periodPayments,
          decimals,
        });

        const refundRows = caps.hasOrderRefunds
          ? await db
              .select({
                id: orderRefunds.id,
                orderId: orderRefunds.orderId,
                amount: orderRefunds.amount,
                reason: orderRefunds.reason,
                status: orderRefunds.status,
                createdAt: orderRefunds.createdAt,
              })
              .from(orderRefunds)
              .where(
                and(
                  eq(orderRefunds.restaurantId, restaurantId),
                  gte(orderRefunds.createdAt, startDate),
                  lte(orderRefunds.createdAt, endDate)
                )
              )
          : [];

        const exceptions = computeExceptionsAudit({
          cancelledOrders: periodOrders.filter((o) => o.status === "cancelled"),
          refundRows,
          decimals,
        });

        const cogsData = await buildCogsReportData({
          restaurantId,
          startDate,
          endDate,
        });

        const wasteRows = caps.hasWasteTables
          ? await db
              .select({
                reason: inventoryWasteLogs.reason,
                totalCostImpact: inventoryWasteLogs.totalCostImpact,
              })
              .from(inventoryWasteLogs)
              .where(
                and(
                  eq(inventoryWasteLogs.restaurantId, restaurantId),
                  gte(inventoryWasteLogs.wastedAt, startDate),
                  lte(inventoryWasteLogs.wastedAt, endDate)
                )
              )
          : [];

        const wasteAdjustedFoodCost = computeWasteAdjustedFoodCost({
          totalSales: cogsData?.summary.totalSales || "0.00",
          theoreticalCogs: cogsData?.summary.totalCogs || "0.00",
          wasteRows,
          decimals,
        });

        res.json({
          restaurant: { id: rest.id, name: rest.name, currency },
          period: { startDate: startDate.toISOString(), endDate: endDate.toISOString() },
          staffPerformance,
          exceptions,
          wasteAdjustedFoodCost,
        });
      } catch (error) {
        console.error("Operations audit report error:", error);
        res.status(500).json({ error: "Failed to load operations audit report" });
      }
    }
  );
}
