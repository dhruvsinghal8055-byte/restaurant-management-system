import { db } from "./db";
import { orders, payments, restaurants } from "@shared/schema";
import { eq, and, gte, lte, sql } from "drizzle-orm";
import { toMinorUnits, fromMinorUnits, roundHalfUp, DEFAULT_CURRENCY_DECIMALS } from "@shared/math";

export interface RevenueReportOptions {
  period?: "today" | "7days" | "30days" | "custom";
  startDate?: string;
  endDate?: string;
}

export interface RevenueReportResponse {
  restaurant: {
    id: string;
    name: string;
    currency: string;
    timezone: string;
  };
  period: {
    key: string;
    startDate: string;
    endDate: string;
  };
  summary: {
    revenueToday: string;
    revenueThisWeek: string;
    revenueThisMonth: string;
    periodCollectedRevenue: string;
    periodGrossOrderValue: string;
    periodCompletedOrderValue: string;
    periodTotalOrders: number;
    periodCompletedOrders: number;
    periodAverageOrderValue: string;
    periodPendingOrders: number;
    periodCancelledOrders: number;
    periodUnpaidAmount: string;
    periodRefundedAmount: string;
  };
  paymentMethods: Array<{
    method: string;
    label: string;
    collectedAmount: string;
    transactionCount: number;
  }>;
  trend: Array<{
    date: string;
    label: string;
    collectedRevenue: number;
    orderTotal: number;
    orderCount: number;
  }>;
}

function getZonedDateParts(date: Date, timeZone: string) {
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    const parts = formatter.formatToParts(date);
    const map: Record<string, string> = {};
    for (const p of parts) map[p.type] = p.value;
    return {
      year: parseInt(map.year, 10),
      month: parseInt(map.month, 10),
      day: parseInt(map.day, 10),
      hour: parseInt(map.hour, 10),
      minute: parseInt(map.minute, 10),
      second: parseInt(map.second, 10),
    };
  } catch {
    // Fallback to UTC
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: date.getUTCHours(),
      minute: date.getUTCMinutes(),
      second: date.getUTCSeconds(),
    };
  }
}

function getZonedStartOfDay(date: Date, timeZone: string): Date {
  const parts = getZonedDateParts(date, timeZone);
  const pad = (n: number) => String(n).padStart(2, "0");
  const localIso = `${parts.year}-${pad(parts.month)}-${pad(parts.day)}T00:00:00.000`;
  const tempDate = new Date(`${localIso}Z`);
  const tempParts = getZonedDateParts(tempDate, timeZone);
  const offsetMs =
    tempDate.getTime() -
    Date.UTC(
      tempParts.year,
      tempParts.month - 1,
      tempParts.day,
      tempParts.hour,
      tempParts.minute,
      tempParts.second
    );
  return new Date(tempDate.getTime() + offsetMs);
}

function getZonedEndOfDay(date: Date, timeZone: string): Date {
  const startOfDay = getZonedStartOfDay(date, timeZone);
  return new Date(startOfDay.getTime() + 24 * 60 * 60 * 1000 - 1);
}

export async function getRevenueReport(
  restaurantId: string,
  options: RevenueReportOptions = {}
): Promise<RevenueReportResponse> {
  const [restaurant] = await db
    .select({
      id: restaurants.id,
      name: restaurants.name,
      currency: restaurants.currency,
      timezone: restaurants.timezone,
    })
    .from(restaurants)
    .where(eq(restaurants.id, restaurantId))
    .limit(1);

  if (!restaurant) {
    throw new Error("Restaurant not found");
  }

  const timeZone = restaurant.timezone || "Asia/Kolkata";
  const currency = restaurant.currency || "INR";
  const now = new Date();

  // 1. Calculate Summary Windows in Restaurant Timezone
  const todayStart = getZonedStartOfDay(now, timeZone);
  const todayEnd = getZonedEndOfDay(now, timeZone);

  // Week start: 7 days ago at local midnight
  const weekStart = new Date(todayStart.getTime() - 6 * 24 * 60 * 60 * 1000);

  // Month start: 1st of current month at local midnight
  const nowParts = getZonedDateParts(now, timeZone);
  const monthStart = getZonedStartOfDay(
    new Date(Date.UTC(nowParts.year, nowParts.month - 1, 1, 12, 0, 0)),
    timeZone
  );

  // 2. Determine Filtered Range
  let rangeStart: Date;
  let rangeEnd: Date;
  const periodKey = options.period || "today";

  if (periodKey === "custom" && options.startDate && options.endDate) {
    const parsedStart = new Date(options.startDate);
    const parsedEnd = new Date(options.endDate);
    rangeStart = isNaN(parsedStart.getTime()) ? todayStart : getZonedStartOfDay(parsedStart, timeZone);
    rangeEnd = isNaN(parsedEnd.getTime()) ? todayEnd : getZonedEndOfDay(parsedEnd, timeZone);
  } else if (periodKey === "30days") {
    rangeStart = new Date(todayStart.getTime() - 29 * 24 * 60 * 60 * 1000);
    rangeEnd = todayEnd;
  } else if (periodKey === "7days") {
    rangeStart = new Date(todayStart.getTime() - 6 * 24 * 60 * 60 * 1000);
    rangeEnd = todayEnd;
  } else {
    // default: today
    rangeStart = todayStart;
    rangeEnd = todayEnd;
  }

  // 3. Fetch Orders in Period (using explicit pre/post-0004 compatible projections)
  const { getSchemaCapabilities, getOrderColumns, getPaymentColumns } = await import("./db-compat");
  const caps = await getSchemaCapabilities();

  const periodOrders = await db
    .select(getOrderColumns(caps))
    .from(orders)
    .where(
      and(
        eq(orders.restaurantId, restaurantId),
        gte(orders.createdAt, rangeStart),
        lte(orders.createdAt, rangeEnd)
      )
    )
    .orderBy(orders.createdAt);

  // 4. Fetch Payments in Period (using explicit pre/post-0004 compatible projections)
  const periodPayments = await db
    .select(getPaymentColumns(caps))
    .from(payments)
    .where(
      and(
        eq(payments.restaurantId, restaurantId),
        gte(payments.createdAt, rangeStart),
        lte(payments.createdAt, rangeEnd)
      )
    )
    .orderBy(payments.createdAt);

  // 5. Fetch Summary Card Metrics for Today, This Week, and This Month
  // Use exact minor unit sums of non-cancelled order totals to match the dashboard definition
  const [summaryTodayRow] = await db
    .select({
      orderSum: sql<string>`COALESCE(SUM(CASE WHEN ${orders.createdAt} >= ${todayStart} AND ${orders.status} NOT IN ('cancelled') THEN ${orders.total}::numeric ELSE 0 END), 0)::text`,
    })
    .from(orders)
    .where(eq(orders.restaurantId, restaurantId));

  const [summaryWeekRow] = await db
    .select({
      orderSum: sql<string>`COALESCE(SUM(CASE WHEN ${orders.createdAt} >= ${weekStart} AND ${orders.status} NOT IN ('cancelled') THEN ${orders.total}::numeric ELSE 0 END), 0)::text`,
    })
    .from(orders)
    .where(eq(orders.restaurantId, restaurantId));

  const [summaryMonthRow] = await db
    .select({
      orderSum: sql<string>`COALESCE(SUM(CASE WHEN ${orders.createdAt} >= ${monthStart} AND ${orders.status} NOT IN ('cancelled') THEN ${orders.total}::numeric ELSE 0 END), 0)::text`,
    })
    .from(orders)
    .where(eq(orders.restaurantId, restaurantId));

  const revenueTodayStr = summaryTodayRow?.orderSum ? fromMinorUnits(toMinorUnits(summaryTodayRow.orderSum, { maxDecimals: 2, allowNegative: false }), DEFAULT_CURRENCY_DECIMALS) : "0.00";
  const revenueThisWeekStr = summaryWeekRow?.orderSum ? fromMinorUnits(toMinorUnits(summaryWeekRow.orderSum, { maxDecimals: 2, allowNegative: false }), DEFAULT_CURRENCY_DECIMALS) : "0.00";
  const revenueThisMonthStr = summaryMonthRow?.orderSum ? fromMinorUnits(toMinorUnits(summaryMonthRow.orderSum, { maxDecimals: 2, allowNegative: false }), DEFAULT_CURRENCY_DECIMALS) : "0.00";

  // 6. Calculate Detailed Period Metrics using Exact Minor Units (BigInt)
  let collectedPaise = BigInt(0);
  let refundedPaise = BigInt(0);
  let grossOrderPaise = BigInt(0);
  let completedOrderPaise = BigInt(0);
  let unpaidPaise = BigInt(0);

  let totalOrdersCount = 0;
  let completedOrdersCount = 0;
  let pendingOrdersCount = 0;
  let cancelledOrdersCount = 0;

  // Process Orders
  for (const o of periodOrders) {
    totalOrdersCount++;
    const orderTotalPaise = toMinorUnits(o.total || "0.00");
    const orderPaidPaise = toMinorUnits(o.paidAmount || "0.00");

    if (o.status === "cancelled") {
      cancelledOrdersCount++;
    } else {
      grossOrderPaise += orderTotalPaise;

      if (o.status === "completed") {
        completedOrdersCount++;
        completedOrderPaise += orderTotalPaise;
      } else {
        pendingOrdersCount++;
      }

      // Unpaid portion on non-cancelled orders
      if (orderPaidPaise < orderTotalPaise) {
        unpaidPaise += orderTotalPaise - orderPaidPaise;
      }
    }
  }

  // Process Payments
  const paymentMethodMap: Record<
    string,
    { label: string; collectedPaise: bigint; count: number }
  > = {};

  const METHOD_LABELS: Record<string, string> = {
    cash: "Cash",
    card: "Card (Gateway Verified)",
    manual_card: "External Terminal Card (Unverified Manual)",
    counter: "Cash / Counter",
    stripe: "Stripe",
    paypal: "PayPal",
    mobile: "Mobile Payment",
    gift_card: "Gift Card",
    other: "Other",
  };

  for (const p of periodPayments) {
    const amountPaise = toMinorUnits(p.amount || "0.00");
    const tipPaise = toMinorUnits(p.tipAmount || "0.00");
    const refPaise = toMinorUnits(p.refundedAmount || "0.00");

    refundedPaise += refPaise;

    // Only count completed or partially refunded payments toward collected revenue
    if (p.status === "completed" || p.status === "partially_refunded") {
      const netPaise = amountPaise + tipPaise - refPaise;
      if (netPaise > BigInt(0)) {
        collectedPaise += netPaise;

        const mKey = p.method || "other";
        if (!paymentMethodMap[mKey]) {
          paymentMethodMap[mKey] = {
            label: METHOD_LABELS[mKey] || mKey.toUpperCase(),
            collectedPaise: BigInt(0),
            count: 0,
          };
        }
        paymentMethodMap[mKey].collectedPaise += netPaise;
        paymentMethodMap[mKey].count += 1;
      }
    }
  }

  const paymentMethodsList = Object.entries(paymentMethodMap).map(([method, val]) => ({
    method,
    label: val.label,
    collectedAmount: fromMinorUnits(val.collectedPaise, DEFAULT_CURRENCY_DECIMALS),
    transactionCount: val.count,
  }));

  // Average Order Value for Completed Orders
  const avgOrderValueStr =
    completedOrdersCount > 0
      ? fromMinorUnits(
          roundHalfUp(completedOrderPaise, BigInt(completedOrdersCount)),
          DEFAULT_CURRENCY_DECIMALS
        )
      : "0.00";

  // 7. Calculate Time-Series Trend
  // Group by local date string (YYYY-MM-DD) across the selected date range
  const dailyBuckets: Map<
    string,
    { label: string; collectedPaise: bigint; orderPaise: bigint; orderCount: number }
  > = new Map();

  // Initialize day buckets
  const curDay = new Date(rangeStart.getTime());
  while (curDay <= rangeEnd) {
    const parts = getZonedDateParts(curDay, timeZone);
    const pad = (n: number) => String(n).padStart(2, "0");
    const dateKey = `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
    const monthNames = [
      "Jan", "Feb", "Mar", "Apr", "May", "Jun",
      "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"
    ];
    const label = `${monthNames[parts.month - 1]} ${parts.day}`;

    if (!dailyBuckets.has(dateKey)) {
      dailyBuckets.set(dateKey, {
        label,
        collectedPaise: BigInt(0),
        orderPaise: BigInt(0),
        orderCount: 0,
      });
    }

    curDay.setDate(curDay.getDate() + 1);
  }

  // Fill orders into day buckets
  for (const o of periodOrders) {
    const oDate = new Date(o.createdAt);
    const parts = getZonedDateParts(oDate, timeZone);
    const pad = (n: number) => String(n).padStart(2, "0");
    const dateKey = `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
    const bucket = dailyBuckets.get(dateKey);
    if (bucket) {
      if (o.status !== "cancelled") {
        bucket.orderPaise += toMinorUnits(o.total || "0.00");
      }
      bucket.orderCount += 1;
    }
  }

  // Fill payments into day buckets
  for (const p of periodPayments) {
    if (p.status === "completed" || p.status === "partially_refunded") {
      const pDate = new Date(p.createdAt);
      const parts = getZonedDateParts(pDate, timeZone);
      const pad = (n: number) => String(n).padStart(2, "0");
      const dateKey = `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
      const bucket = dailyBuckets.get(dateKey);
      if (bucket) {
        const netPaise =
          toMinorUnits(p.amount || "0.00") +
          toMinorUnits(p.tipAmount || "0.00") -
          toMinorUnits(p.refundedAmount || "0.00");
        if (netPaise > BigInt(0)) {
          bucket.collectedPaise += netPaise;
        }
      }
    }
  }

  const trend = Array.from(dailyBuckets.entries()).map(([date, data]) => ({
    date,
    label: data.label,
    collectedRevenue: parseFloat(fromMinorUnits(data.collectedPaise, DEFAULT_CURRENCY_DECIMALS)),
    orderTotal: parseFloat(fromMinorUnits(data.orderPaise, DEFAULT_CURRENCY_DECIMALS)),
    orderCount: data.orderCount,
  }));

  return {
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      currency,
      timezone: timeZone,
    },
    period: {
      key: periodKey,
      startDate: rangeStart.toISOString(),
      endDate: rangeEnd.toISOString(),
    },
    summary: {
      revenueToday: revenueTodayStr,
      revenueThisWeek: revenueThisWeekStr,
      revenueThisMonth: revenueThisMonthStr,
      periodCollectedRevenue: fromMinorUnits(collectedPaise, DEFAULT_CURRENCY_DECIMALS),
      periodGrossOrderValue: fromMinorUnits(grossOrderPaise, DEFAULT_CURRENCY_DECIMALS),
      periodCompletedOrderValue: fromMinorUnits(completedOrderPaise, DEFAULT_CURRENCY_DECIMALS),
      periodTotalOrders: totalOrdersCount,
      periodCompletedOrders: completedOrdersCount,
      periodAverageOrderValue: avgOrderValueStr,
      periodPendingOrders: pendingOrdersCount,
      periodCancelledOrders: cancelledOrdersCount,
      periodUnpaidAmount: fromMinorUnits(unpaidPaise, DEFAULT_CURRENCY_DECIMALS),
      periodRefundedAmount: fromMinorUnits(refundedPaise, DEFAULT_CURRENCY_DECIMALS),
    },
    paymentMethods: paymentMethodsList,
    trend,
  };
}
