import { and, desc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { menuItems, promotionRedemptions, promotions, restaurants } from "@shared/schema";
import { fromMinorUnits, parseMonetaryInput } from "@shared/math";

export type PromotionChannel = "pos" | "qr" | "online";

export interface PromotionRuleInput {
  id: string;
  restaurantId: string;
  name: string;
  promoType: string; // coupon | happy_hour | auto
  code: string | null;
  discountType: string; // percentage | fixed
  discountValue: string;
  maxDiscountAmount: string | null;
  minOrderAmount: string;
  scope: string; // order | item | category
  eligibleItemIds: string[];
  eligibleCategoryIds: string[];
  eligibleChannels: string[];
  daysOfWeek: number[];
  happyHourStart: string | null;
  happyHourEnd: string | null;
  startsAt: Date | string | null;
  endsAt: Date | string | null;
  maxUses: number | null;
  usedCount: number;
  isActive: boolean;
}

export interface PromotionCartItemInput {
  menuItemId: string;
  categoryId?: string | null;
  subtotalMinor: bigint;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function parseTimeMinutes(hhmm: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

export function getZonedDayAndMinutes(
  now: Date,
  timezone?: string | null
): { dayOfWeek: number; minutesOfDay: number } {
  const tz = timezone?.trim() || "UTC";
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(now);
    const weekdayStr = parts.find((p) => p.type === "weekday")?.value || "Sun";
    const hourStr = parts.find((p) => p.type === "hour")?.value || "00";
    const minStr = parts.find((p) => p.type === "minute")?.value || "00";
    const hour = Number(hourStr) === 24 ? 0 : Number(hourStr);
    const minute = Number(minStr);
    return {
      dayOfWeek: WEEKDAY_MAP[weekdayStr] ?? now.getUTCDay(),
      minutesOfDay: hour * 60 + minute,
    };
  } catch {
    return {
      dayOfWeek: now.getUTCDay(),
      minutesOfDay: now.getUTCHours() * 60 + now.getUTCMinutes(),
    };
  }
}

export function isHappyHourScheduleActive(params: {
  daysOfWeek: number[];
  happyHourStart: string | null;
  happyHourEnd: string | null;
  now: Date;
  timezone?: string | null;
}): boolean {
  const { daysOfWeek, happyHourStart, happyHourEnd, now, timezone } = params;
  const hasDays = Array.isArray(daysOfWeek) && daysOfWeek.length > 0;
  const hasWindow = Boolean(happyHourStart && happyHourEnd);
  if (!hasDays && !hasWindow) return true;

  const { dayOfWeek, minutesOfDay } = getZonedDayAndMinutes(now, timezone);
  if (hasDays && !daysOfWeek.includes(dayOfWeek)) {
    return false;
  }

  if (hasWindow && happyHourStart && happyHourEnd) {
    const startMin = parseTimeMinutes(happyHourStart);
    const endMin = parseTimeMinutes(happyHourEnd);
    if (startMin === null || endMin === null) return false;
    if (startMin <= endMin) {
      return minutesOfDay >= startMin && minutesOfDay <= endMin;
    }
    // Overnight happy hour (e.g. 22:00 - 02:00)
    return minutesOfDay >= startMin || minutesOfDay <= endMin;
  }

  return true;
}

export function parsePercentageBps(value: string): bigint | null {
  const parsed = parseMonetaryInput(value, { maxDecimals: 2, allowNegative: false });
  if (!parsed.valid || parsed.minorUnits === undefined) return null;
  // 10.50% -> minorUnits = 1050 bps (out of 10000)
  if (parsed.minorUnits <= BigInt(0) || parsed.minorUnits > BigInt(10000)) return null;
  return parsed.minorUnits;
}

export function evaluatePromotionForOrder(params: {
  promo: PromotionRuleInput;
  channel: PromotionChannel;
  items: PromotionCartItemInput[];
  orderSubtotalMinor: bigint;
  existingDiscountMinor?: bigint;
  maxOrderRedeemableMinor?: bigint;
  timezone?: string | null;
  now?: Date;
  decimals: number;
}):
  | {
      eligible: true;
      discountMinor: bigint;
      eligibleBaseMinor: bigint;
    }
  | {
      eligible: false;
      reason: string;
    } {
  const { promo, channel, items, orderSubtotalMinor, decimals } = params;
  const now = params.now ?? new Date();

  if (!promo.isActive) {
    return { eligible: false, reason: "Promotion is inactive" };
  }

  if (promo.startsAt) {
    const starts = new Date(promo.startsAt);
    if (!Number.isNaN(starts.getTime()) && now < starts) {
      return { eligible: false, reason: "Promotion has not started yet" };
    }
  }
  if (promo.endsAt) {
    const ends = new Date(promo.endsAt);
    if (!Number.isNaN(ends.getTime()) && now > ends) {
      return { eligible: false, reason: "Promotion has expired" };
    }
  }

  if (promo.maxUses !== null && promo.usedCount >= promo.maxUses) {
    return { eligible: false, reason: "Promotion usage limit reached" };
  }

  const channels = Array.isArray(promo.eligibleChannels) ? promo.eligibleChannels : [];
  if (channels.length > 0 && !channels.includes(channel)) {
    return { eligible: false, reason: `Promotion is not valid for ${channel} orders` };
  }

  if (
    promo.promoType === "happy_hour" ||
    (Array.isArray(promo.daysOfWeek) && promo.daysOfWeek.length > 0) ||
    (promo.happyHourStart && promo.happyHourEnd)
  ) {
    const activeWindow = isHappyHourScheduleActive({
      daysOfWeek: promo.daysOfWeek || [],
      happyHourStart: promo.happyHourStart,
      happyHourEnd: promo.happyHourEnd,
      now,
      timezone: params.timezone,
    });
    if (!activeWindow) {
      return { eligible: false, reason: "Promotion is outside scheduled happy-hour window" };
    }
  }

  const minOrderParsed = parseMonetaryInput(promo.minOrderAmount || "0.00", {
    maxDecimals: decimals,
    allowNegative: false,
  });
  const minOrderMinor = minOrderParsed.minorUnits ?? BigInt(0);
  if (orderSubtotalMinor < minOrderMinor) {
    return {
      eligible: false,
      reason: `Minimum order subtotal of ${fromMinorUnits(minOrderMinor, decimals)} is required`,
    };
  }

  let eligibleBaseMinor = BigInt(0);
  if (promo.scope === "item") {
    const allowedItems = new Set(promo.eligibleItemIds || []);
    for (const item of items) {
      if (allowedItems.has(item.menuItemId)) {
        eligibleBaseMinor += item.subtotalMinor > BigInt(0) ? item.subtotalMinor : BigInt(0);
      }
    }
    if (eligibleBaseMinor <= BigInt(0)) {
      return { eligible: false, reason: "No eligible items in order for this promotion" };
    }
  } else if (promo.scope === "category") {
    const allowedCats = new Set(promo.eligibleCategoryIds || []);
    for (const item of items) {
      if (item.categoryId && allowedCats.has(item.categoryId)) {
        eligibleBaseMinor += item.subtotalMinor > BigInt(0) ? item.subtotalMinor : BigInt(0);
      }
    }
    if (eligibleBaseMinor <= BigInt(0)) {
      return { eligible: false, reason: "No eligible category items in order for this promotion" };
    }
  } else {
    eligibleBaseMinor = orderSubtotalMinor > BigInt(0) ? orderSubtotalMinor : BigInt(0);
  }

  if (eligibleBaseMinor <= BigInt(0)) {
    return { eligible: false, reason: "Order subtotal must be greater than zero" };
  }

  let discountMinor = BigInt(0);
  if (promo.discountType === "percentage") {
    const bps = parsePercentageBps(promo.discountValue);
    if (bps === null) {
      return { eligible: false, reason: "Invalid percentage discount configuration" };
    }
    discountMinor = (eligibleBaseMinor * bps) / BigInt(10000);
    if (promo.maxDiscountAmount) {
      const maxCap = parseMonetaryInput(promo.maxDiscountAmount, {
        maxDecimals: decimals,
        allowNegative: false,
      }).minorUnits;
      if (maxCap !== undefined && discountMinor > maxCap) {
        discountMinor = maxCap;
      }
    }
  } else {
    const fixedParsed = parseMonetaryInput(promo.discountValue, {
      maxDecimals: decimals,
      allowNegative: false,
    });
    if (!fixedParsed.valid || fixedParsed.minorUnits === undefined || fixedParsed.minorUnits <= BigInt(0)) {
      return { eligible: false, reason: "Invalid fixed discount configuration" };
    }
    discountMinor = fixedParsed.minorUnits;
  }

  // Never discount more than eligible base
  if (discountMinor > eligibleBaseMinor) {
    discountMinor = eligibleBaseMinor;
  }

  // Prevent over-discounting across order total / existing discounts
  const existingDiscount = params.existingDiscountMinor ?? BigInt(0);
  const maxOrderCap = params.maxOrderRedeemableMinor ?? orderSubtotalMinor;
  const remainingDiscountRoom =
    maxOrderCap > existingDiscount ? maxOrderCap - existingDiscount : BigInt(0);
  if (discountMinor > remainingDiscountRoom) {
    discountMinor = remainingDiscountRoom;
  }

  if (discountMinor <= BigInt(0)) {
    return { eligible: false, reason: "Calculated discount is zero" };
  }

  return {
    eligible: true,
    discountMinor,
    eligibleBaseMinor,
  };
}

export async function previewBestPromotionForCart(
  dbClient: any,
  params: {
    restaurantId: string;
    promoCode?: string | null;
    channel: PromotionChannel;
    items: PromotionCartItemInput[];
    orderSubtotalMinor: bigint;
    existingDiscountMinor?: bigint;
    maxOrderRedeemableMinor?: bigint;
    timezone?: string | null;
    decimals: number;
    now?: Date;
  }
) {
  const now = params.now ?? new Date();
  const normalizedCode = params.promoCode?.trim().toUpperCase() || "";

  if (normalizedCode) {
    const [promo] = await dbClient
      .select()
      .from(promotions)
      .where(
        and(
          eq(promotions.restaurantId, params.restaurantId),
          sql`upper(${promotions.code}) = ${normalizedCode}`
        )
      );

    if (!promo) {
      return { valid: false as const, error: "Invalid promotion code" };
    }

    const evalRes = evaluatePromotionForOrder({
      promo,
      channel: params.channel,
      items: params.items,
      orderSubtotalMinor: params.orderSubtotalMinor,
      existingDiscountMinor: params.existingDiscountMinor,
      maxOrderRedeemableMinor: params.maxOrderRedeemableMinor,
      timezone: params.timezone,
      now,
      decimals: params.decimals,
    });

    if (!evalRes.eligible) {
      return { valid: false as const, error: evalRes.reason };
    }

    return {
      valid: true as const,
      promotion: promo,
      discountMinor: evalRes.discountMinor,
      discountAmount: fromMinorUnits(evalRes.discountMinor, params.decimals),
    };
  }

  // Auto-evaluate active happy_hour / auto promotions (pick single best, never stack)
  const autoPromos = await dbClient
    .select()
    .from(promotions)
    .where(
      and(
        eq(promotions.restaurantId, params.restaurantId),
        eq(promotions.isActive, true),
        or(eq(promotions.promoType, "happy_hour"), eq(promotions.promoType, "auto")),
        or(isNull(promotions.startsAt), lte(promotions.startsAt, now))
      )
    )
    .orderBy(desc(promotions.createdAt));

  let best: { promotion: any; discountMinor: bigint } | null = null;
  for (const promo of autoPromos) {
    const evalRes = evaluatePromotionForOrder({
      promo,
      channel: params.channel,
      items: params.items,
      orderSubtotalMinor: params.orderSubtotalMinor,
      existingDiscountMinor: params.existingDiscountMinor,
      maxOrderRedeemableMinor: params.maxOrderRedeemableMinor,
      timezone: params.timezone,
      now,
      decimals: params.decimals,
    });
    if (evalRes.eligible) {
      if (!best || evalRes.discountMinor > best.discountMinor) {
        best = { promotion: promo, discountMinor: evalRes.discountMinor };
      }
    }
  }

  if (!best) {
    return { valid: false as const, error: "No automatic promotion applies" };
  }

  return {
    valid: true as const,
    promotion: best.promotion,
    discountMinor: best.discountMinor,
    discountAmount: fromMinorUnits(best.discountMinor, params.decimals),
  };
}

export async function applyPromotionInTx(
  tx: any,
  params: {
    restaurantId: string;
    orderId: string;
    promoCode?: string | null;
    channel: PromotionChannel;
    items: PromotionCartItemInput[];
    orderSubtotalMinor: bigint;
    existingDiscountMinor?: bigint;
    maxOrderRedeemableMinor?: bigint;
    timezone?: string | null;
    decimals: number;
    now?: Date;
  }
): Promise<
  | {
      applied: true;
      promotionId: string;
      name: string;
      code: string | null;
      promoType: string;
      discountMinor: bigint;
    }
  | {
      applied: false;
      explicitCodeError?: string;
    }
> {
  const normalizedCode = params.promoCode?.trim().toUpperCase() || "";

  // Prevent stacking: check if order already has a promotion redemption
  const [existingOrderRedemption] = await tx
    .select({ id: promotionRedemptions.id })
    .from(promotionRedemptions)
    .where(eq(promotionRedemptions.orderId, params.orderId));
  if (existingOrderRedemption) {
    return normalizedCode
      ? { applied: false, explicitCodeError: "Only one promotion can be applied per order" }
      : { applied: false };
  }

  const preview = await previewBestPromotionForCart(tx, {
    restaurantId: params.restaurantId,
    promoCode: normalizedCode || null,
    channel: params.channel,
    items: params.items,
    orderSubtotalMinor: params.orderSubtotalMinor,
    existingDiscountMinor: params.existingDiscountMinor,
    maxOrderRedeemableMinor: params.maxOrderRedeemableMinor,
    timezone: params.timezone,
    decimals: params.decimals,
    now: params.now,
  });

  if (!preview.valid) {
    return normalizedCode
      ? { applied: false, explicitCodeError: preview.error }
      : { applied: false };
  }

  // Atomically increment used_count respecting max_uses and tenant boundary
  const [incremented] = await tx
    .update(promotions)
    .set({
      usedCount: sql`${promotions.usedCount} + 1`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(promotions.id, preview.promotion.id),
        eq(promotions.restaurantId, params.restaurantId),
        eq(promotions.isActive, true),
        or(
          isNull(promotions.maxUses),
          sql`${promotions.usedCount} < ${promotions.maxUses}`
        )
      )
    )
    .returning();

  if (!incremented) {
    return normalizedCode
      ? { applied: false, explicitCodeError: "Promotion usage limit reached or inactive" }
      : { applied: false };
  }

  await tx.insert(promotionRedemptions).values({
    restaurantId: params.restaurantId,
    promotionId: incremented.id,
    orderId: params.orderId,
    code: incremented.code,
    channel: params.channel,
    discountAmount: fromMinorUnits(preview.discountMinor, params.decimals),
  });

  return {
    applied: true,
    promotionId: incremented.id,
    name: incremented.name,
    code: incremented.code,
    promoType: incremented.promoType,
    discountMinor: preview.discountMinor,
  };
}

export class PromoOrderError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function applyOrderPromotionInTx(
  tx: any,
  params: {
    restaurantId: string;
    orderId: string;
    promoCode?: string | null;
    channel: PromotionChannel;
    items: Array<{ menuItemId?: string | null; categoryId?: string | null; totalPrice: string }>;
    orderSubtotalMinor: bigint;
    existingDiscountMinor?: bigint;
    maxOrderRedeemableMinor?: bigint;
    timezone?: string | null;
    decimals: number;
  }
) {
  const menuIds = Array.from(
    new Set(
      params.items
        .filter((i) => i.menuItemId && i.categoryId === undefined)
        .map((i) => i.menuItemId as string)
    )
  );
  const categoryMap = new Map<string, string | null>();
  if (menuIds.length > 0) {
    const rows = await tx
      .select({ id: menuItems.id, categoryId: menuItems.categoryId })
      .from(menuItems)
      .where(and(eq(menuItems.restaurantId, params.restaurantId), inArray(menuItems.id, menuIds)));
    for (const r of rows) {
      categoryMap.set(r.id, r.categoryId);
    }
  }

  const cartItems: PromotionCartItemInput[] = params.items
    .filter((i) => Boolean(i.menuItemId))
    .map((i) => ({
      menuItemId: i.menuItemId as string,
      categoryId: i.categoryId !== undefined ? i.categoryId : categoryMap.get(i.menuItemId as string) ?? null,
      subtotalMinor:
        parseMonetaryInput(i.totalPrice || "0.00", {
          maxDecimals: params.decimals,
          allowNegative: false,
        }).minorUnits ?? BigInt(0),
    }));

  let resolvedTimezone = params.timezone;
  if (resolvedTimezone === undefined) {
    const [restRow] = await tx
      .select({ timezone: restaurants.timezone })
      .from(restaurants)
      .where(eq(restaurants.id, params.restaurantId));
    resolvedTimezone = restRow?.timezone ?? null;
  }

  const res = await applyPromotionInTx(tx, {
    restaurantId: params.restaurantId,
    orderId: params.orderId,
    promoCode: params.promoCode,
    channel: params.channel,
    items: cartItems,
    orderSubtotalMinor: params.orderSubtotalMinor,
    existingDiscountMinor: params.existingDiscountMinor,
    maxOrderRedeemableMinor: params.maxOrderRedeemableMinor,
    timezone: resolvedTimezone,
    decimals: params.decimals,
  });

  if (!res.applied && res.explicitCodeError) {
    throw new PromoOrderError(400, res.explicitCodeError);
  }
  return res;
}
