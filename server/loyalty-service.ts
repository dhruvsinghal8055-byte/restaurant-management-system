import { and, desc, eq, isNotNull, lte, sql } from "drizzle-orm";
import {
  customers,
  loyaltySettings,
  loyaltyTransactions,
  type LoyaltySettings,
} from "@shared/schema";
import { fromMinorUnits, toMinorUnits } from "@shared/math";
import { getSchemaCapabilities } from "./db-compat";

export const DEFAULT_TIER_CONFIG: Array<{ name: string; minPoints: number }> = [
  { name: "Bronze", minPoints: 0 },
  { name: "Silver", minPoints: 500 },
  { name: "Gold", minPoints: 1500 },
];

export const DEFAULT_LOYALTY_SETTINGS = {
  enabled: false,
  pointsPerUnit: "1.0000",
  minQualifyingSpend: "0.00",
  redemptionValuePerPoint: "0.1000",
  minRedeemPoints: 1,
  maxRedeemPercent: 50,
  expiryDays: null as number | null,
  tierConfig: DEFAULT_TIER_CONFIG,
};

export class LoyaltyError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "LoyaltyError";
    this.status = status;
  }
}

export function computePointsEarned(
  eligibleSpendMajor: number,
  pointsPerUnit: number,
  minQualifyingSpend: number
): number {
  if (!Number.isFinite(eligibleSpendMajor) || eligibleSpendMajor <= 0) return 0;
  if (!Number.isFinite(pointsPerUnit) || pointsPerUnit <= 0) return 0;
  if (Number.isFinite(minQualifyingSpend) && eligibleSpendMajor < minQualifyingSpend) {
    return 0;
  }
  return Math.max(0, Math.floor(eligibleSpendMajor * pointsPerUnit));
}

export function resolveCustomerTier(
  lifetimePointsEarned: number,
  tierConfig?: Array<{ name: string; minPoints: number }> | null
): {
  tier: string;
  nextTier: string | null;
  pointsToNextTier: number;
} {
  const tiers = [...(tierConfig && tierConfig.length > 0 ? tierConfig : DEFAULT_TIER_CONFIG)].sort(
    (a, b) => a.minPoints - b.minPoints
  );
  let current = tiers[0]?.name || "Bronze";
  let nextTier: string | null = null;
  let pointsToNextTier = 0;

  for (let i = 0; i < tiers.length; i++) {
    if (lifetimePointsEarned >= tiers[i].minPoints) {
      current = tiers[i].name;
      if (i + 1 < tiers.length) {
        nextTier = tiers[i + 1].name;
        pointsToNextTier = Math.max(0, tiers[i + 1].minPoints - lifetimePointsEarned);
      } else {
        nextTier = null;
        pointsToNextTier = 0;
      }
    }
  }
  return { tier: current, nextTier, pointsToNextTier };
}

export function computeRedemptionPreview(params: {
  enabled: boolean;
  availableBalance: number;
  requestedPoints: number;
  orderTotalMinor: bigint;
  decimals: number;
  redemptionValuePerPoint: number;
  minRedeemPoints: number;
  maxRedeemPercent: number;
}):
  | {
      valid: true;
      pointsToRedeem: number;
      discountMinor: bigint;
      discountFormatted: string;
      finalTotalMinor: bigint;
      finalTotalFormatted: string;
    }
  | { valid: false; error: string } {
  if (!params.enabled) {
    return { valid: false, error: "Loyalty program is disabled for this restaurant" };
  }
  if (!Number.isInteger(params.requestedPoints) || params.requestedPoints <= 0) {
    return { valid: false, error: "requestedPoints must be a positive integer" };
  }
  if (params.requestedPoints < params.minRedeemPoints) {
    return {
      valid: false,
      error: `Minimum ${params.minRedeemPoints} points required for redemption`,
    };
  }
  if (params.requestedPoints > params.availableBalance) {
    return {
      valid: false,
      error: `Insufficient loyalty points (available: ${params.availableBalance})`,
    };
  }
  if (params.orderTotalMinor <= BigInt(0)) {
    return { valid: false, error: "Order total must be greater than zero to redeem points" };
  }

  const maxPercent = Math.min(100, Math.max(1, params.maxRedeemPercent));
  const maxDiscountMinor = (params.orderTotalMinor * BigInt(maxPercent)) / BigInt(100);
  const scale = 10 ** params.decimals;
  const valuePerPointMinor = Math.round(params.redemptionValuePerPoint * scale);

  if (valuePerPointMinor <= 0) {
    return { valid: false, error: "Loyalty redemption value is not configured" };
  }

  const rawDiscountMinor = BigInt(params.requestedPoints) * BigInt(valuePerPointMinor);
  let pointsToRedeem = params.requestedPoints;
  let discountMinor = rawDiscountMinor;

  if (discountMinor > maxDiscountMinor) {
    pointsToRedeem = Number(maxDiscountMinor / BigInt(valuePerPointMinor));
    if (pointsToRedeem < params.minRedeemPoints) {
      return {
        valid: false,
        error: `Order total too small for minimum redemption of ${params.minRedeemPoints} points`,
      };
    }
    discountMinor = BigInt(pointsToRedeem) * BigInt(valuePerPointMinor);
  }

  if (discountMinor > params.orderTotalMinor) {
    discountMinor = params.orderTotalMinor;
  }

  const finalTotalMinor = params.orderTotalMinor - discountMinor;
  return {
    valid: true,
    pointsToRedeem,
    discountMinor,
    discountFormatted: fromMinorUnits(discountMinor, params.decimals),
    finalTotalMinor,
    finalTotalFormatted: fromMinorUnits(finalTotalMinor, params.decimals),
  };
}

export async function getEffectiveLoyaltySettings(
  executor: any,
  restaurantId: string
): Promise<typeof DEFAULT_LOYALTY_SETTINGS & { id?: string; restaurantId: string }> {
  const caps = await getSchemaCapabilities(executor);
  if (!caps.hasLoyaltyTables) {
    return { ...DEFAULT_LOYALTY_SETTINGS, restaurantId };
  }
  const [row] = await executor
    .select()
    .from(loyaltySettings)
    .where(eq(loyaltySettings.restaurantId, restaurantId))
    .limit(1);

  if (!row) {
    return { ...DEFAULT_LOYALTY_SETTINGS, restaurantId };
  }
  return row as LoyaltySettings;
}

export async function expireStalePointsForCustomer(
  tx: any,
  restaurantId: string,
  customerId: string
): Promise<number> {
  const caps = await getSchemaCapabilities(tx);
  if (!caps.hasLoyaltyTables || !caps.hasCustomerLoyaltyColumns) return 0;

  const now = new Date();
  const expiredEarned = await tx
    .select()
    .from(loyaltyTransactions)
    .where(
      and(
        eq(loyaltyTransactions.restaurantId, restaurantId),
        eq(loyaltyTransactions.customerId, customerId),
        eq(loyaltyTransactions.type, "earned"),
        isNotNull(loyaltyTransactions.expiresAt),
        lte(loyaltyTransactions.expiresAt, now)
      )
    );

  if (expiredEarned.length === 0) return 0;

  const custRes = await tx.execute(sql`
    SELECT "loyalty_points_balance"
    FROM "customers"
    WHERE "id" = ${customerId} AND "restaurant_id" = ${restaurantId}
    FOR UPDATE
  `);
  const custRow = (custRes.rows as Array<{ loyalty_points_balance: number }>)[0];
  if (!custRow) return 0;

  let balance = Number(custRow.loyalty_points_balance) || 0;
  let totalExpired = 0;

  for (const earned of expiredEarned) {
    if (balance <= 0) break;
    const idemKey = `expire:${earned.id}`;
    const [already] = await tx
      .select({ id: loyaltyTransactions.id })
      .from(loyaltyTransactions)
      .where(
        and(
          eq(loyaltyTransactions.restaurantId, restaurantId),
          eq(loyaltyTransactions.idempotencyKey, idemKey)
        )
      )
      .limit(1);

    if (already) continue;

    const toExpire = Math.min(balance, Math.max(0, earned.pointsDelta));
    if (toExpire <= 0) continue;

    balance -= toExpire;
    totalExpired += toExpire;

    await tx
      .update(customers)
      .set({ loyaltyPointsBalance: balance, updatedAt: now })
      .where(and(eq(customers.id, customerId), eq(customers.restaurantId, restaurantId)));

    await tx.insert(loyaltyTransactions).values({
      restaurantId,
      customerId,
      orderId: earned.orderId,
      type: "expired",
      pointsDelta: -toExpire,
      balanceAfter: balance,
      idempotencyKey: idemKey,
      notes: `Expired points from transaction ${earned.id}`,
    });
  }

  return totalExpired;
}

export async function redeemPointsForOrder(
  tx: any,
  params: {
    restaurantId: string;
    customerId: string;
    orderId: string;
    requestedPoints: number;
    orderTotalMinor: bigint;
    decimals: number;
    userId?: string | null;
  }
): Promise<{
  pointsRedeemed: number;
  discountMinor: bigint;
  finalTotalMinor: bigint;
  balanceAfter: number;
}> {
  const caps = await getSchemaCapabilities(tx);
  if (!caps.hasLoyaltyTables || !caps.hasCustomerLoyaltyColumns) {
    throw new LoyaltyError("Loyalty program is not enabled", 400);
  }

  const settings = await getEffectiveLoyaltySettings(tx, params.restaurantId);
  if (!settings.enabled) {
    throw new LoyaltyError("Loyalty program is disabled for this restaurant", 400);
  }

  // Expire any stale points before locking balance for redemption
  await expireStalePointsForCustomer(tx, params.restaurantId, params.customerId);

  const custRes = await tx.execute(sql`
    SELECT "id", "loyalty_points_balance"
    FROM "customers"
    WHERE "id" = ${params.customerId} AND "restaurant_id" = ${params.restaurantId}
    FOR UPDATE
  `);
  const custRow = (custRes.rows as Array<{ id: string; loyalty_points_balance: number }>)[0];
  if (!custRow) {
    throw new LoyaltyError("Customer not found in this restaurant", 404);
  }

  const availableBalance = Number(custRow.loyalty_points_balance) || 0;
  const preview = computeRedemptionPreview({
    enabled: settings.enabled,
    availableBalance,
    requestedPoints: params.requestedPoints,
    orderTotalMinor: params.orderTotalMinor,
    decimals: params.decimals,
    redemptionValuePerPoint: Number.parseFloat(String(settings.redemptionValuePerPoint)),
    minRedeemPoints: Number(settings.minRedeemPoints) || 1,
    maxRedeemPercent: Number(settings.maxRedeemPercent) || 50,
  });

  if (!preview.valid) {
    throw new LoyaltyError(preview.error, 400);
  }

  const newBalance = availableBalance - preview.pointsToRedeem;
  if (newBalance < 0) {
    throw new LoyaltyError("Insufficient loyalty points balance", 400);
  }

  await tx
    .update(customers)
    .set({ loyaltyPointsBalance: newBalance, updatedAt: new Date() })
    .where(and(eq(customers.id, params.customerId), eq(customers.restaurantId, params.restaurantId)));

  await tx.insert(loyaltyTransactions).values({
    restaurantId: params.restaurantId,
    customerId: params.customerId,
    orderId: params.orderId,
    type: "redeemed",
    pointsDelta: -preview.pointsToRedeem,
    balanceAfter: newBalance,
    currencyAmount: preview.discountFormatted,
    idempotencyKey: `redeem:${params.orderId}`,
    notes: `Redeemed ${preview.pointsToRedeem} points on order`,
    createdBy: params.userId ?? null,
  });

  return {
    pointsRedeemed: preview.pointsToRedeem,
    discountMinor: preview.discountMinor,
    finalTotalMinor: preview.finalTotalMinor,
    balanceAfter: newBalance,
  };
}

export async function awardPointsForCompletedOrder(
  tx: any,
  params: {
    restaurantId: string;
    orderId: string;
    customerId: string | null | undefined;
    orderTotal: string | null | undefined;
    paidAmount: string | null | undefined;
    decimals: number;
    userId?: string | null;
  }
): Promise<{ awarded: number }> {
  if (!params.customerId) return { awarded: 0 };
  const caps = await getSchemaCapabilities(tx);
  if (!caps.hasLoyaltyTables || !caps.hasCustomerLoyaltyColumns) return { awarded: 0 };

  const settings = await getEffectiveLoyaltySettings(tx, params.restaurantId);
  if (!settings.enabled) return { awarded: 0 };

  const totalMinor = toMinorUnits(params.orderTotal || "0.00", {
    maxDecimals: params.decimals,
    allowNegative: false,
  });
  const paidMinor = toMinorUnits(params.paidAmount || "0.00", {
    maxDecimals: params.decimals,
    allowNegative: false,
  });
  if (totalMinor <= BigInt(0) || paidMinor < totalMinor) {
    return { awarded: 0 };
  }

  const idemKey = `earn:${params.orderId}`;
  const [existingTx] = await tx
    .select({ id: loyaltyTransactions.id })
    .from(loyaltyTransactions)
    .where(
      and(
        eq(loyaltyTransactions.restaurantId, params.restaurantId),
        eq(loyaltyTransactions.idempotencyKey, idemKey)
      )
    )
    .limit(1);

  if (existingTx) return { awarded: 0 };

  const eligibleSpendMajor = Number.parseFloat(String(params.orderTotal || "0"));
  const points = computePointsEarned(
    eligibleSpendMajor,
    Number.parseFloat(String(settings.pointsPerUnit)),
    Number.parseFloat(String(settings.minQualifyingSpend))
  );
  if (points <= 0) return { awarded: 0 };

  const custRes = await tx.execute(sql`
    SELECT "id", "loyalty_points_balance", "lifetime_points_earned"
    FROM "customers"
    WHERE "id" = ${params.customerId} AND "restaurant_id" = ${params.restaurantId}
    FOR UPDATE
  `);
  const custRow = (
    custRes.rows as Array<{
      id: string;
      loyalty_points_balance: number;
      lifetime_points_earned: number;
    }>
  )[0];
  if (!custRow) return { awarded: 0 };

  const newBalance = (Number(custRow.loyalty_points_balance) || 0) + points;
  const newLifetime = (Number(custRow.lifetime_points_earned) || 0) + points;
  const tierInfo = resolveCustomerTier(newLifetime, settings.tierConfig);
  const expiresAt =
    settings.expiryDays && settings.expiryDays > 0
      ? new Date(Date.now() + settings.expiryDays * 24 * 60 * 60 * 1000)
      : null;

  await tx
    .update(customers)
    .set({
      loyaltyPointsBalance: newBalance,
      lifetimePointsEarned: newLifetime,
      loyaltyTier: tierInfo.tier,
      updatedAt: new Date(),
    })
    .where(and(eq(customers.id, params.customerId), eq(customers.restaurantId, params.restaurantId)));

  await tx.insert(loyaltyTransactions).values({
    restaurantId: params.restaurantId,
    customerId: params.customerId,
    orderId: params.orderId,
    type: "earned",
    pointsDelta: points,
    balanceAfter: newBalance,
    currencyAmount: params.orderTotal || "0.00",
    idempotencyKey: idemKey,
    expiresAt,
    notes: `Earned ${points} points for completed order`,
    createdBy: params.userId ?? null,
  });

  return { awarded: points };
}

export async function reversePointsForCancellation(
  tx: any,
  params: {
    restaurantId: string;
    orderId: string;
    customerId: string | null | undefined;
    userId?: string | null;
  }
): Promise<void> {
  if (!params.customerId) return;
  const caps = await getSchemaCapabilities(tx);
  if (!caps.hasLoyaltyTables || !caps.hasCustomerLoyaltyColumns) return;

  const orderTxs = await tx
    .select()
    .from(loyaltyTransactions)
    .where(
      and(
        eq(loyaltyTransactions.restaurantId, params.restaurantId),
        eq(loyaltyTransactions.orderId, params.orderId),
        eq(loyaltyTransactions.customerId, params.customerId)
      )
    );

  if (orderTxs.length === 0) return;

  const custRes = await tx.execute(sql`
    SELECT "loyalty_points_balance"
    FROM "customers"
    WHERE "id" = ${params.customerId} AND "restaurant_id" = ${params.restaurantId}
    FOR UPDATE
  `);
  const custRow = (custRes.rows as Array<{ loyalty_points_balance: number }>)[0];
  if (!custRow) return;

  let balance = Number(custRow.loyalty_points_balance) || 0;

  // 1. Restore redeemed points if not already restored
  const redeemedTx = orderTxs.find((t: any) => t.type === "redeemed");
  const restoreKey = `cancel-restore:${params.orderId}`;
  if (redeemedTx && !orderTxs.some((t: any) => t.idempotencyKey === restoreKey)) {
    const restorePoints = Math.abs(redeemedTx.pointsDelta);
    if (restorePoints > 0) {
      balance += restorePoints;
      await tx
        .update(customers)
        .set({ loyaltyPointsBalance: balance, updatedAt: new Date() })
        .where(and(eq(customers.id, params.customerId), eq(customers.restaurantId, params.restaurantId)));

      await tx.insert(loyaltyTransactions).values({
        restaurantId: params.restaurantId,
        customerId: params.customerId,
        orderId: params.orderId,
        type: "reversed",
        pointsDelta: restorePoints,
        balanceAfter: balance,
        idempotencyKey: restoreKey,
        notes: `Restored ${restorePoints} redeemed points after order cancellation`,
        createdBy: params.userId ?? null,
      });
    }
  }

  // 2. Reverse any remaining earned points if not already reversed (clamped at 0, excluding prior refund reversals)
  const earnedTx = orderTxs.find((t: any) => t.type === "earned");
  const clawbackKey = `cancel-clawback:${params.orderId}`;
  if (earnedTx && !orderTxs.some((t: any) => t.idempotencyKey === clawbackKey)) {
    const alreadyReversed = orderTxs
      .filter((t: any) => t.type === "reversed" && t.pointsDelta < 0)
      .reduce((sum: number, t: any) => sum + Math.abs(t.pointsDelta), 0);
    const remainingEarned = Math.max(0, Math.max(0, earnedTx.pointsDelta) - alreadyReversed);
    const clawback = Math.min(balance, remainingEarned);
    if (clawback > 0) {
      balance -= clawback;
      await tx
        .update(customers)
        .set({ loyaltyPointsBalance: balance, updatedAt: new Date() })
        .where(and(eq(customers.id, params.customerId), eq(customers.restaurantId, params.restaurantId)));

      await tx.insert(loyaltyTransactions).values({
        restaurantId: params.restaurantId,
        customerId: params.customerId,
        orderId: params.orderId,
        type: "reversed",
        pointsDelta: -clawback,
        balanceAfter: balance,
        idempotencyKey: clawbackKey,
        notes: `Reversed ${clawback} earned points after order cancellation`,
        createdBy: params.userId ?? null,
      });
    }
  }
}

export async function reversePointsForRefund(
  tx: any,
  params: {
    restaurantId: string;
    orderId: string;
    customerId: string | null | undefined;
    refundId?: string | null;
    refundKey: string;
    refundAmountMinor: bigint;
    orderTotalMinor: bigint;
    decimals: number;
    userId?: string | null;
  }
): Promise<{ reversed: number }> {
  if (!params.customerId || params.orderTotalMinor <= BigInt(0) || params.refundAmountMinor <= BigInt(0)) {
    return { reversed: 0 };
  }
  const caps = await getSchemaCapabilities(tx);
  if (!caps.hasLoyaltyTables || !caps.hasCustomerLoyaltyColumns) return { reversed: 0 };

  const idemKey = `refund:${params.refundKey}`;
  const orderTxs = await tx
    .select()
    .from(loyaltyTransactions)
    .where(
      and(
        eq(loyaltyTransactions.restaurantId, params.restaurantId),
        eq(loyaltyTransactions.orderId, params.orderId),
        eq(loyaltyTransactions.customerId, params.customerId)
      )
    );

  if (orderTxs.some((t: any) => t.idempotencyKey === idemKey)) {
    return { reversed: 0 };
  }

  const totalEarnedOnOrder = orderTxs
    .filter((t: any) => t.type === "earned")
    .reduce((sum: number, t: any) => sum + Math.max(0, t.pointsDelta), 0);

  if (totalEarnedOnOrder <= 0) return { reversed: 0 };

  const alreadyReversedOnOrder = orderTxs
    .filter((t: any) => t.type === "reversed" && t.pointsDelta < 0)
    .reduce((sum: number, t: any) => sum + Math.abs(t.pointsDelta), 0);

  const remainingEarned = Math.max(0, totalEarnedOnOrder - alreadyReversedOnOrder);
  if (remainingEarned <= 0) return { reversed: 0 };

  // Proportional reversal (full refund reverses all remaining earned points)
  const rawProportional = Number(
    (BigInt(totalEarnedOnOrder) * params.refundAmountMinor) / params.orderTotalMinor
  );
  const targetReversal = Math.min(remainingEarned, Math.max(1, rawProportional));

  const custRes = await tx.execute(sql`
    SELECT "loyalty_points_balance"
    FROM "customers"
    WHERE "id" = ${params.customerId} AND "restaurant_id" = ${params.restaurantId}
    FOR UPDATE
  `);
  const custRow = (custRes.rows as Array<{ loyalty_points_balance: number }>)[0];
  if (!custRow) return { reversed: 0 };

  const balance = Number(custRow.loyalty_points_balance) || 0;
  const actualReversal = Math.min(balance, targetReversal);
  if (actualReversal <= 0) return { reversed: 0 };

  const newBalance = balance - actualReversal;
  await tx
    .update(customers)
    .set({ loyaltyPointsBalance: newBalance, updatedAt: new Date() })
    .where(and(eq(customers.id, params.customerId), eq(customers.restaurantId, params.restaurantId)));

  await tx.insert(loyaltyTransactions).values({
    restaurantId: params.restaurantId,
    customerId: params.customerId,
    orderId: params.orderId,
    refundId: params.refundId ?? null,
    type: "reversed",
    pointsDelta: -actualReversal,
    balanceAfter: newBalance,
    currencyAmount: fromMinorUnits(params.refundAmountMinor, params.decimals),
    idempotencyKey: idemKey,
    notes: `Reversed ${actualReversal} points for refund`,
    createdBy: params.userId ?? null,
  });

  return { reversed: actualReversal };
}
