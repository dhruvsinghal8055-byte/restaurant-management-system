import crypto from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { giftCards, giftCardTransactions, payments } from "@shared/schema";
import { fromMinorUnits, parseMonetaryInput } from "@shared/math";

export class GiftCardError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function generateGiftCardCode(): string {
  const raw = crypto.randomBytes(4).toString("hex").toUpperCase();
  return `GC-${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

export function computeGiftCardRedemption(params: {
  currentBalanceMinor: bigint;
  orderRemainingMinor: bigint;
  requestedAmountMinor?: bigint | null;
  status: string;
  expiresAt?: Date | string | null;
  now?: Date;
}):
  | {
      ok: true;
      redeemedMinor: bigint;
      newBalanceMinor: bigint;
      newStatus: "active" | "depleted";
    }
  | {
      ok: false;
      status: number;
      error: string;
    } {
  const now = params.now ?? new Date();
  if (params.status !== "active") {
    return {
      ok: false,
      status: 400,
      error:
        params.status === "issued"
          ? "Gift card must be activated before redemption"
          : `Gift card is ${params.status}`,
    };
  }
  if (params.expiresAt) {
    const exp = new Date(params.expiresAt);
    if (!Number.isNaN(exp.getTime()) && now > exp) {
      return { ok: false, status: 400, error: "Gift card has expired" };
    }
  }
  if (params.currentBalanceMinor <= BigInt(0)) {
    return { ok: false, status: 400, error: "Gift card has zero balance" };
  }
  if (params.orderRemainingMinor <= BigInt(0)) {
    return { ok: false, status: 400, error: "Order remaining balance is zero" };
  }

  let redeemedMinor: bigint;
  if (params.requestedAmountMinor !== undefined && params.requestedAmountMinor !== null) {
    if (params.requestedAmountMinor <= BigInt(0)) {
      return { ok: false, status: 400, error: "Requested gift card amount must be positive" };
    }
    if (params.requestedAmountMinor > params.currentBalanceMinor) {
      return { ok: false, status: 400, error: "Insufficient gift card balance" };
    }
    redeemedMinor =
      params.requestedAmountMinor > params.orderRemainingMinor
        ? params.orderRemainingMinor
        : params.requestedAmountMinor;
  } else {
    redeemedMinor =
      params.currentBalanceMinor > params.orderRemainingMinor
        ? params.orderRemainingMinor
        : params.currentBalanceMinor;
  }

  const newBalanceMinor = params.currentBalanceMinor - redeemedMinor;
  return {
    ok: true,
    redeemedMinor,
    newBalanceMinor,
    newStatus: newBalanceMinor === BigInt(0) ? "depleted" : "active",
  };
}

export function computeGiftCardRefund(params: {
  currentBalanceMinor: bigint;
  initialBalanceMinor: bigint;
  refundMinor: bigint;
  status: string;
}):
  | {
      ok: true;
      newBalanceMinor: bigint;
      newStatus: "active" | "issued";
    }
  | {
      ok: false;
      status: number;
      error: string;
    } {
  if (params.status === "cancelled") {
    return { ok: false, status: 400, error: "Cannot refund to a cancelled gift card" };
  }
  if (params.refundMinor <= BigInt(0)) {
    return { ok: false, status: 400, error: "Refund amount must be positive" };
  }
  const newBalanceMinor = params.currentBalanceMinor + params.refundMinor;
  if (newBalanceMinor > params.initialBalanceMinor) {
    return {
      ok: false,
      status: 400,
      error: "Refund exceeds original gift card issued balance",
    };
  }
  return {
    ok: true,
    newBalanceMinor,
    newStatus: params.status === "issued" ? "issued" : "active",
  };
}

export async function issueGiftCardInTx(
  tx: any,
  params: {
    restaurantId: string;
    currency: string;
    decimals: number;
    amountMinor: bigint;
    code?: string | null;
    customerId?: string | null;
    activateImmediately?: boolean;
    expiresAt?: Date | null;
    notes?: string | null;
    userId?: string | null;
    idempotencyKey?: string | null;
  }
) {
  if (params.amountMinor <= BigInt(0)) {
    throw new GiftCardError(400, "Gift card initial balance must be positive");
  }

  if (params.idempotencyKey) {
    const [existingTx] = await tx
      .select()
      .from(giftCardTransactions)
      .where(
        and(
          eq(giftCardTransactions.restaurantId, params.restaurantId),
          eq(giftCardTransactions.idempotencyKey, params.idempotencyKey)
        )
      );
    if (existingTx) {
      const [existingCard] = await tx
        .select()
        .from(giftCards)
        .where(eq(giftCards.id, existingTx.giftCardId));
      return { card: existingCard, idempotentReplay: true };
    }
  }

  const normalizedCode = (params.code?.trim() || generateGiftCardCode()).toUpperCase();
  const amountStr = fromMinorUnits(params.amountMinor, params.decimals);
  const activateNow = Boolean(params.activateImmediately);
  const now = new Date();

  const [card] = await tx
    .insert(giftCards)
    .values({
      restaurantId: params.restaurantId,
      code: normalizedCode,
      currency: params.currency,
      initialBalance: amountStr,
      currentBalance: amountStr,
      status: activateNow ? "active" : "issued",
      customerId: params.customerId ?? null,
      issuedBy: params.userId ?? null,
      activatedAt: activateNow ? now : null,
      expiresAt: params.expiresAt ?? null,
      notes: params.notes ?? null,
    })
    .returning();

  await tx.insert(giftCardTransactions).values({
    restaurantId: params.restaurantId,
    giftCardId: card.id,
    txType: "issue",
    amount: amountStr,
    balanceAfter: amountStr,
    idempotencyKey: params.idempotencyKey ?? null,
    createdBy: params.userId ?? null,
    notes: params.notes ?? "Gift card issued",
  });

  if (activateNow) {
    await tx.insert(giftCardTransactions).values({
      restaurantId: params.restaurantId,
      giftCardId: card.id,
      txType: "activate",
      amount: "0.00",
      balanceAfter: amountStr,
      createdBy: params.userId ?? null,
      notes: "Activated on issuance",
    });
  }

  return { card, idempotentReplay: false };
}

export async function activateGiftCardInTx(
  tx: any,
  params: {
    restaurantId: string;
    cardId: string;
    userId?: string | null;
  }
) {
  const [card] = await tx
    .select()
    .from(giftCards)
    .where(and(eq(giftCards.id, params.cardId), eq(giftCards.restaurantId, params.restaurantId)));

  if (!card) {
    throw new GiftCardError(404, "Gift card not found");
  }
  if (card.status === "active") {
    return card;
  }
  if (card.status !== "issued") {
    throw new GiftCardError(400, `Cannot activate gift card with status '${card.status}'`);
  }

  const [updated] = await tx
    .update(giftCards)
    .set({
      status: "active",
      activatedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(giftCards.id, card.id),
        eq(giftCards.restaurantId, params.restaurantId),
        eq(giftCards.status, "issued")
      )
    )
    .returning();

  if (!updated) {
    throw new GiftCardError(409, "Gift card activation conflict");
  }

  await tx.insert(giftCardTransactions).values({
    restaurantId: params.restaurantId,
    giftCardId: updated.id,
    txType: "activate",
    amount: "0.00",
    balanceAfter: updated.currentBalance,
    createdBy: params.userId ?? null,
    notes: "Gift card activated",
  });

  return updated;
}

export async function redeemGiftCardInTx(
  tx: any,
  params: {
    restaurantId: string;
    code: string;
    orderId: string;
    orderRemainingMinor: bigint;
    requestedAmountMinor?: bigint | null;
    currency: string;
    decimals: number;
    channel: "pos" | "qr" | "online";
    userId?: string | null;
    idempotencyKey?: string | null;
    recordPaymentRow?: boolean;
  }
) {
  const normalizedCode = params.code.trim().toUpperCase();
  if (!normalizedCode) {
    throw new GiftCardError(400, "Gift card code is required");
  }

  if (params.idempotencyKey) {
    const [existingTx] = await tx
      .select()
      .from(giftCardTransactions)
      .where(
        and(
          eq(giftCardTransactions.restaurantId, params.restaurantId),
          eq(giftCardTransactions.idempotencyKey, params.idempotencyKey)
        )
      );
    if (existingTx) {
      const redeemedMinor =
        parseMonetaryInput(existingTx.amount, { maxDecimals: params.decimals, allowNegative: false })
          .minorUnits ?? BigInt(0);
      return {
        giftCardId: existingTx.giftCardId,
        code: normalizedCode,
        redeemedMinor,
        redeemedAmount: existingTx.amount,
        balanceAfter: existingTx.balanceAfter,
        idempotentReplay: true,
      };
    }
  }

  const [card] = await tx
    .select()
    .from(giftCards)
    .where(
      and(
        eq(giftCards.restaurantId, params.restaurantId),
        sql`upper(${giftCards.code}) = ${normalizedCode}`
      )
    );

  if (!card) {
    throw new GiftCardError(404, "Gift card not found for this restaurant");
  }
  if (card.currency !== params.currency) {
    throw new GiftCardError(400, "Gift card currency does not match restaurant currency");
  }

  const currentMinor =
    parseMonetaryInput(card.currentBalance, { maxDecimals: params.decimals, allowNegative: false })
      .minorUnits ?? BigInt(0);

  const calc = computeGiftCardRedemption({
    currentBalanceMinor: currentMinor,
    orderRemainingMinor: params.orderRemainingMinor,
    requestedAmountMinor: params.requestedAmountMinor,
    status: card.status,
    expiresAt: card.expiresAt,
  });

  if (!calc.ok) {
    throw new GiftCardError(calc.status, calc.error);
  }

  const redeemedStr = fromMinorUnits(calc.redeemedMinor, params.decimals);
  const balanceAfterStr = fromMinorUnits(calc.newBalanceMinor, params.decimals);

  // Atomic conditional update prevents concurrent overspending
  const [updated] = await tx
    .update(giftCards)
    .set({
      currentBalance: balanceAfterStr,
      status: calc.newStatus,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(giftCards.id, card.id),
        eq(giftCards.restaurantId, params.restaurantId),
        eq(giftCards.status, "active"),
        sql`${giftCards.currentBalance} >= ${redeemedStr}::decimal`
      )
    )
    .returning();

  if (!updated) {
    throw new GiftCardError(409, "Concurrent gift card balance conflict or insufficient funds");
  }

  await tx.insert(giftCardTransactions).values({
    restaurantId: params.restaurantId,
    giftCardId: updated.id,
    orderId: params.orderId,
    txType: "redeem",
    amount: redeemedStr,
    balanceAfter: balanceAfterStr,
    idempotencyKey: params.idempotencyKey ?? null,
    createdBy: params.userId ?? null,
    notes: `Redeemed on ${params.channel} order`,
  });

  if (params.recordPaymentRow !== false) {
    await tx.insert(payments).values({
      orderId: params.orderId,
      restaurantId: params.restaurantId,
      currency: params.currency,
      amount: redeemedStr,
      tipAmount: "0.00",
      method: "gift_card",
      status: "completed",
      processedAt: new Date(),
      metadata: {
        source: `${params.channel}_gift_card`,
        giftCardId: updated.id,
        giftCardCode: updated.code,
        currency: params.currency,
      },
    } as any);
  }

  return {
    giftCardId: updated.id,
    code: updated.code,
    redeemedMinor: calc.redeemedMinor,
    redeemedAmount: redeemedStr,
    balanceAfter: balanceAfterStr,
    idempotentReplay: false,
  };
}

export async function refundGiftCardInTx(
  tx: any,
  params: {
    restaurantId: string;
    cardId: string;
    refundMinor: bigint;
    decimals: number;
    orderId?: string | null;
    notes?: string | null;
    userId?: string | null;
    idempotencyKey?: string | null;
  }
) {
  if (params.idempotencyKey) {
    const [existingTx] = await tx
      .select()
      .from(giftCardTransactions)
      .where(
        and(
          eq(giftCardTransactions.restaurantId, params.restaurantId),
          eq(giftCardTransactions.idempotencyKey, params.idempotencyKey)
        )
      );
    if (existingTx) {
      const [card] = await tx.select().from(giftCards).where(eq(giftCards.id, existingTx.giftCardId));
      return { card, idempotentReplay: true };
    }
  }

  const [card] = await tx
    .select()
    .from(giftCards)
    .where(and(eq(giftCards.id, params.cardId), eq(giftCards.restaurantId, params.restaurantId)));

  if (!card) {
    throw new GiftCardError(404, "Gift card not found");
  }

  const currentMinor =
    parseMonetaryInput(card.currentBalance, { maxDecimals: params.decimals, allowNegative: false })
      .minorUnits ?? BigInt(0);
  const initialMinor =
    parseMonetaryInput(card.initialBalance, { maxDecimals: params.decimals, allowNegative: false })
      .minorUnits ?? BigInt(0);

  const calc = computeGiftCardRefund({
    currentBalanceMinor: currentMinor,
    initialBalanceMinor: initialMinor,
    refundMinor: params.refundMinor,
    status: card.status,
  });

  if (!calc.ok) {
    throw new GiftCardError(calc.status, calc.error);
  }

  const refundStr = fromMinorUnits(params.refundMinor, params.decimals);
  const balanceAfterStr = fromMinorUnits(calc.newBalanceMinor, params.decimals);

  const [updated] = await tx
    .update(giftCards)
    .set({
      currentBalance: balanceAfterStr,
      status: calc.newStatus,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(giftCards.id, card.id),
        eq(giftCards.restaurantId, params.restaurantId),
        sql`${giftCards.currentBalance} + ${refundStr}::decimal <= ${giftCards.initialBalance}`
      )
    )
    .returning();

  if (!updated) {
    throw new GiftCardError(409, "Concurrent gift card refund conflict or limit exceeded");
  }

  await tx.insert(giftCardTransactions).values({
    restaurantId: params.restaurantId,
    giftCardId: updated.id,
    orderId: params.orderId ?? null,
    txType: "refund",
    amount: refundStr,
    balanceAfter: balanceAfterStr,
    idempotencyKey: params.idempotencyKey ?? null,
    createdBy: params.userId ?? null,
    notes: params.notes ?? "Gift card refund",
  });

  return { card: updated, idempotentReplay: false };
}
