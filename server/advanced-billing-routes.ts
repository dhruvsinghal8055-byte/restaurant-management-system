import type { Express } from "express";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  adminAuditLogs,
  orders,
  payments,
  restaurants,
  restaurantSettings,
} from "@shared/schema";
import { fromMinorUnits, parseMonetaryInput } from "@shared/math";
import { db, withTransactionRetry } from "./db";
import {
  BASE_RESTAURANT_COLUMNS,
  getOrderColumns,
  getSchemaCapabilities,
  validateImmutableTransactionCurrency,
} from "./db-compat";
import {
  authenticate,
  requireActiveRestaurant,
  requirePermission,
  requireRestaurantAccess,
} from "./auth/middleware";
import { getRestaurantPaymentConfig } from "./routes";
import { GiftCardError, redeemGiftCardInTx } from "./gift-cards-service";

export const ADVANCED_BILLING_SETTING_KEY = "advanced_billing_config";

export interface AdvancedBillingConfig {
  serviceChargeEnabled: boolean;
  serviceChargePercent: string;
  serviceChargeLabel: string;
  autoGratuityEnabled: boolean;
  autoGratuityMinGuests: number;
  autoGratuityPercent: string;
}

export const DEFAULT_ADVANCED_BILLING_CONFIG: AdvancedBillingConfig = {
  serviceChargeEnabled: false,
  serviceChargePercent: "0.00",
  serviceChargeLabel: "Service Charge",
  autoGratuityEnabled: false,
  autoGratuityMinGuests: 6,
  autoGratuityPercent: "18.00",
};

export const advancedBillingConfigSchema = z.object({
  serviceChargeEnabled: z.boolean().default(false),
  serviceChargePercent: z
    .union([z.string(), z.number()])
    .transform((v) => String(v).trim())
    .default("0.00"),
  serviceChargeLabel: z.string().trim().min(1).max(60).default("Service Charge"),
  autoGratuityEnabled: z.boolean().default(false),
  autoGratuityMinGuests: z.number().int().min(1).max(50).default(6),
  autoGratuityPercent: z
    .union([z.string(), z.number()])
    .transform((v) => String(v).trim())
    .default("18.00"),
});

export function computeBillingCharges(params: {
  subtotalMinor: bigint;
  guestCount: number;
  config: AdvancedBillingConfig;
}): {
  serviceChargeMinor: bigint;
  autoGratuityMinor: bigint;
  totalChargeMinor: bigint;
} {
  let serviceChargeMinor = BigInt(0);
  let autoGratuityMinor = BigInt(0);

  if (params.config.serviceChargeEnabled) {
    const pctParsed = parseMonetaryInput(params.config.serviceChargePercent || "0.00", {
      maxDecimals: 2,
      allowNegative: false,
    });
    const bps = pctParsed.valid && pctParsed.minorUnits ? pctParsed.minorUnits : BigInt(0);
    if (bps > BigInt(0) && bps <= BigInt(10000)) {
      serviceChargeMinor = (params.subtotalMinor * bps) / BigInt(10000);
    }
  }

  if (
    params.config.autoGratuityEnabled &&
    params.guestCount >= Math.max(1, params.config.autoGratuityMinGuests)
  ) {
    const pctParsed = parseMonetaryInput(params.config.autoGratuityPercent || "0.00", {
      maxDecimals: 2,
      allowNegative: false,
    });
    const bps = pctParsed.valid && pctParsed.minorUnits ? pctParsed.minorUnits : BigInt(0);
    if (bps > BigInt(0) && bps <= BigInt(10000)) {
      autoGratuityMinor = (params.subtotalMinor * bps) / BigInt(10000);
    }
  }

  return {
    serviceChargeMinor,
    autoGratuityMinor,
    totalChargeMinor: serviceChargeMinor + autoGratuityMinor,
  };
}

export function validateMultiTenderSplit(params: {
  tenders: Array<{
    method: string;
    amountMinor: bigint;
    tipMinor: bigint;
  }>;
  orderRemainingMinor: bigint;
}):
  | {
      ok: true;
      totalPrincipalMinor: bigint;
      totalTipMinor: bigint;
      newRemainingMinor: bigint;
    }
  | { ok: false; error: string } {
  if (!Array.isArray(params.tenders) || params.tenders.length < 1) {
    return { ok: false, error: "At least one payment tender is required" };
  }

  let totalPrincipalMinor = BigInt(0);
  let totalTipMinor = BigInt(0);
  for (const t of params.tenders) {
    if (t.amountMinor <= BigInt(0)) {
      return { ok: false, error: `Tender '${t.method}' must have a positive amount` };
    }
    if (t.tipMinor < BigInt(0)) {
      return { ok: false, error: `Tender '${t.method}' cannot have a negative tip` };
    }
    totalPrincipalMinor += t.amountMinor;
    totalTipMinor += t.tipMinor;
  }

  if (totalPrincipalMinor > params.orderRemainingMinor) {
    return {
      ok: false,
      error: "Combined tender amounts exceed the remaining order balance",
    };
  }

  return {
    ok: true,
    totalPrincipalMinor,
    totalTipMinor,
    newRemainingMinor: params.orderRemainingMinor - totalPrincipalMinor,
  };
}

export async function resolveAdvancedBillingConfig(
  restaurantId: string
): Promise<AdvancedBillingConfig> {
  const [row] = await db
    .select()
    .from(restaurantSettings)
    .where(
      and(
        eq(restaurantSettings.restaurantId, restaurantId),
        eq(restaurantSettings.settingKey, ADVANCED_BILLING_SETTING_KEY)
      )
    );

  if (!row?.settingValue || typeof row.settingValue !== "object") {
    return { ...DEFAULT_ADVANCED_BILLING_CONFIG };
  }
  return {
    ...DEFAULT_ADVANCED_BILLING_CONFIG,
    ...(row.settingValue as Partial<AdvancedBillingConfig>),
  };
}

export function registerAdvancedBillingRoutes(app: Express): void {
  // Get service charge & auto-gratuity billing settings
  app.get(
    "/api/restaurants/:restaurantId/billing/settings",
    authenticate,
    requireRestaurantAccess,
    requirePermission("settings:read"),
    async (req, res) => {
      try {
        const config = await resolveAdvancedBillingConfig(req.params.restaurantId);
        res.json({ config });
      } catch (error) {
        console.error("Get advanced billing settings error:", error);
        res.status(500).json({ error: "Failed to load billing settings" });
      }
    }
  );

  // Update service charge & auto-gratuity billing settings
  app.put(
    "/api/restaurants/:restaurantId/billing/settings",
    authenticate,
    requireRestaurantAccess,
    requirePermission("settings:write"),
    async (req, res) => {
      try {
        const parsed = advancedBillingConfigSchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            error: "Invalid billing configuration",
            details: z.flattenError(parsed.error).fieldErrors,
          });
        }
        const { restaurantId } = req.params;
        const cfg = parsed.data;

        for (const [label, val] of [
          ["serviceChargePercent", cfg.serviceChargePercent],
          ["autoGratuityPercent", cfg.autoGratuityPercent],
        ] as const) {
          const p = parseMonetaryInput(val, { maxDecimals: 2, allowNegative: false });
          if (!p.valid || p.minorUnits === undefined || p.minorUnits > BigInt(10000)) {
            return res.status(400).json({ error: `${label} must be between 0.00 and 100.00` });
          }
        }

        await db
          .insert(restaurantSettings)
          .values({
            restaurantId,
            settingKey: ADVANCED_BILLING_SETTING_KEY,
            settingValue: cfg,
          })
          .onConflictDoUpdate({
            target: [restaurantSettings.restaurantId, restaurantSettings.settingKey],
            set: { settingValue: cfg, updatedAt: new Date() },
          });

        res.json({ config: cfg });
      } catch (error) {
        console.error("Update advanced billing settings error:", error);
        res.status(500).json({ error: "Failed to save billing settings" });
      }
    }
  );

  // Apply configured service charge / auto-gratuity to an open order
  app.post(
    "/api/restaurants/:restaurantId/orders/:orderId/billing/apply-charges",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("orders:write"),
    async (req, res) => {
      try {
        const { restaurantId, orderId } = req.params;
        const config = await resolveAdvancedBillingConfig(restaurantId);
        const caps = await getSchemaCapabilities();

        const result = await withTransactionRetry(async (tx) => {
          const [order] = await tx
            .select(getOrderColumns(caps))
            .from(orders)
            .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)));

          if (!order) {
            return { status: 404 as const, error: "Order not found" };
          }
          if (order.status === "completed" || order.status === "cancelled") {
            return { status: 400 as const, error: `Cannot modify charges on ${order.status} order` };
          }

          const currCheck = validateImmutableTransactionCurrency((order as any).currency, "order");
          const decimals = currCheck.decimals ?? 2;

          const subtotalMinor =
            parseMonetaryInput(order.subtotal || "0.00", { maxDecimals: decimals, allowNegative: false })
              .minorUnits ?? BigInt(0);
          const taxMinor =
            parseMonetaryInput(order.taxAmount || "0.00", { maxDecimals: decimals, allowNegative: false })
              .minorUnits ?? BigInt(0);
          const discountMinor =
            parseMonetaryInput(order.discountAmount || "0.00", { maxDecimals: decimals, allowNegative: false })
              .minorUnits ?? BigInt(0);

          const charges = computeBillingCharges({
            subtotalMinor,
            guestCount: Number(order.guestCount || 1),
            config,
          });

          const newTipMinor = charges.totalChargeMinor;
          const rawTotal = subtotalMinor + taxMinor + newTipMinor;
          const newTotalMinor = rawTotal > discountMinor ? rawTotal - discountMinor : BigInt(0);

          const [updated] = await tx
            .update(orders)
            .set({
              tipAmount: fromMinorUnits(newTipMinor, decimals),
              total: fromMinorUnits(newTotalMinor, decimals),
              updatedAt: new Date(),
            })
            .where(eq(orders.id, orderId))
            .returning(getOrderColumns(caps));

          await tx.insert(adminAuditLogs).values({
            adminUserId: req.user?.userId || "system",
            action: "billing.charges_applied",
            targetType: "order",
            targetId: orderId,
            newValue: {
              serviceCharge: fromMinorUnits(charges.serviceChargeMinor, decimals),
              autoGratuity: fromMinorUnits(charges.autoGratuityMinor, decimals),
              newTotal: fromMinorUnits(newTotalMinor, decimals),
            },
            metadata: { restaurantId },
          });

          return {
            status: 200 as const,
            order: updated,
            serviceCharge: fromMinorUnits(charges.serviceChargeMinor, decimals),
            autoGratuity: fromMinorUnits(charges.autoGratuityMinor, decimals),
          };
        });

        if ("error" in result) {
          return res.status(result.status).json({ error: result.error });
        }
        res.json(result);
      } catch (error) {
        console.error("Apply billing charges error:", error);
        res.status(500).json({ error: "Failed to apply billing charges" });
      }
    }
  );

  // Audited manager comp / manual bill adjustment
  app.post(
    "/api/restaurants/:restaurantId/orders/:orderId/billing/adjustment",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("payments:refund"),
    async (req, res) => {
      try {
        const { restaurantId, orderId } = req.params;
        const schema = z.object({
          amount: z.union([z.string(), z.number()]).transform((v) => String(v).trim()),
          reason: z.string().trim().min(3).max(200),
        });
        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            error: "Adjustment amount and reason (min 3 chars) are required",
          });
        }

        const caps = await getSchemaCapabilities();
        const result = await withTransactionRetry(async (tx) => {
          const [order] = await tx
            .select(getOrderColumns(caps))
            .from(orders)
            .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)));

          if (!order) return { status: 404 as const, error: "Order not found" };
          if (order.status === "cancelled") {
            return { status: 400 as const, error: "Cannot adjust a cancelled order" };
          }

          const currCheck = validateImmutableTransactionCurrency((order as any).currency, "order");
          const decimals = currCheck.decimals ?? 2;

          const adjParsed = parseMonetaryInput(parsed.data.amount, {
            maxDecimals: decimals,
            allowNegative: false,
          });
          if (!adjParsed.valid || !adjParsed.minorUnits || adjParsed.minorUnits <= BigInt(0)) {
            return { status: 400 as const, error: "Adjustment amount must be positive" };
          }

          const subtotalMinor =
            parseMonetaryInput(order.subtotal || "0.00", { maxDecimals: decimals, allowNegative: false })
              .minorUnits ?? BigInt(0);
          const taxMinor =
            parseMonetaryInput(order.taxAmount || "0.00", { maxDecimals: decimals, allowNegative: false })
              .minorUnits ?? BigInt(0);
          const tipMinor =
            parseMonetaryInput(order.tipAmount || "0.00", { maxDecimals: decimals, allowNegative: false })
              .minorUnits ?? BigInt(0);
          const currentDiscountMinor =
            parseMonetaryInput(order.discountAmount || "0.00", { maxDecimals: decimals, allowNegative: false })
              .minorUnits ?? BigInt(0);

          const grossMinor = subtotalMinor + taxMinor + tipMinor;
          const newDiscountMinor = currentDiscountMinor + adjParsed.minorUnits;
          if (newDiscountMinor > grossMinor) {
            return {
              status: 400 as const,
              error: "Total discount/comp cannot exceed order gross total",
            };
          }

          const newTotalMinor = grossMinor - newDiscountMinor;
          const [updated] = await tx
            .update(orders)
            .set({
              discountAmount: fromMinorUnits(newDiscountMinor, decimals),
              total: fromMinorUnits(newTotalMinor, decimals),
              updatedAt: new Date(),
            })
            .where(eq(orders.id, orderId))
            .returning(getOrderColumns(caps));

          await tx.insert(adminAuditLogs).values({
            adminUserId: req.user?.userId || "system",
            action: "billing.adjustment",
            targetType: "order",
            targetId: orderId,
            newValue: {
              adjustmentAmount: fromMinorUnits(adjParsed.minorUnits, decimals),
              reason: parsed.data.reason,
              newTotal: fromMinorUnits(newTotalMinor, decimals),
            },
            metadata: { restaurantId },
          });

          return { status: 200 as const, order: updated };
        });

        if ("error" in result) {
          return res.status(result.status).json({ error: result.error });
        }
        res.json(result);
      } catch (error) {
        console.error("Billing adjustment error:", error);
        res.status(500).json({ error: "Failed to apply billing adjustment" });
      }
    }
  );

  // Atomic multi-tender split payment (cash + manual_card + gift_card, etc.)
  app.post(
    "/api/restaurants/:restaurantId/orders/:orderId/payments/multi-tender",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("payments:create"),
    async (req, res) => {
      try {
        const { restaurantId, orderId } = req.params;
        const tenderSchema = z.object({
          method: z.enum(["cash", "counter", "manual_card", "card", "mobile", "gift_card", "other"]),
          amount: z.union([z.string(), z.number()]).transform((v) => String(v).trim()),
          tipAmount: z
            .union([z.string(), z.number()])
            .optional()
            .default("0.00")
            .transform((v) => String(v).trim()),
          giftCardCode: z.string().optional(),
          transactionId: z.string().optional(),
          cardLastFour: z.string().optional(),
          cardBrand: z.string().optional(),
          notes: z.string().optional(),
        });
        const bodySchema = z.object({
          tenders: z.array(tenderSchema).min(1).max(10),
          autoConfirm: z.boolean().optional().default(true),
        });

        const parsed = bodySchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            error: "Invalid multi-tender payment payload",
            details: z.flattenError(parsed.error).fieldErrors,
          });
        }

        const paymentConfig = await getRestaurantPaymentConfig(restaurantId);
        for (const t of parsed.data.tenders) {
          if ((t.method === "cash" || t.method === "counter") && !paymentConfig.cashPaymentsEnabled) {
            return res.status(403).json({ error: "Cash payment collection is currently disabled" });
          }
          if (t.method === "card") {
            if (!paymentConfig.onlinePaymentsEnabled || !paymentConfig.stripeEnabled) {
              return res.status(403).json({
                error: "Card / Online payments are currently disabled for this restaurant",
              });
            }
            if (!t.transactionId) {
              return res.status(400).json({
                error: "Card transaction reference is required for card tender",
              });
            }
          }
          if (t.method === "gift_card" && !t.giftCardCode?.trim()) {
            return res.status(400).json({
              error: "giftCardCode is required for gift_card tender",
            });
          }
        }

        const caps = await getSchemaCapabilities();

        const result = await withTransactionRetry(async (tx) => {
          const [order] = await tx
            .select(getOrderColumns(caps))
            .from(orders)
            .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)));

          if (!order) return { status: 404 as const, error: "Order not found" };
          if (order.status === "cancelled") {
            return { status: 400 as const, error: "Cannot pay a cancelled order" };
          }

          const currCheck = validateImmutableTransactionCurrency((order as any).currency, "order");
          if (!currCheck.valid || !currCheck.currency || currCheck.decimals === undefined) {
            return { status: 400 as const, error: currCheck.error || "Invalid order currency" };
          }
          const currency = currCheck.currency;
          const decimals = currCheck.decimals;

          const totalMinor =
            parseMonetaryInput(order.total || "0.00", { maxDecimals: decimals, allowNegative: false })
              .minorUnits ?? BigInt(0);
          const paidMinor =
            parseMonetaryInput(order.paidAmount || "0.00", { maxDecimals: decimals, allowNegative: false })
              .minorUnits ?? BigInt(0);
          const remainingMinor = totalMinor > paidMinor ? totalMinor - paidMinor : BigInt(0);

          const parsedTenders = [];
          for (const t of parsed.data.tenders) {
            const amtParsed = parseMonetaryInput(t.amount, { maxDecimals: decimals, allowNegative: false });
            const tipParsed = parseMonetaryInput(t.tipAmount, { maxDecimals: decimals, allowNegative: false });
            if (!amtParsed.valid || amtParsed.minorUnits === undefined) {
              return { status: 400 as const, error: `Invalid amount for tender '${t.method}'` };
            }
            if (!tipParsed.valid || tipParsed.minorUnits === undefined) {
              return { status: 400 as const, error: `Invalid tipAmount for tender '${t.method}'` };
            }
            parsedTenders.push({
              raw: t,
              method: t.method,
              amountMinor: amtParsed.minorUnits,
              tipMinor: tipParsed.minorUnits,
            });
          }

          const splitCheck = validateMultiTenderSplit({
            tenders: parsedTenders.map((p) => ({
              method: p.method,
              amountMinor: p.amountMinor,
              tipMinor: p.tipMinor,
            })),
            orderRemainingMinor: remainingMinor,
          });
          if (!splitCheck.ok) {
            return { status: 400 as const, error: splitCheck.error };
          }

          const recordedPayments = [];
          for (let i = 0; i < parsedTenders.length; i++) {
            const item = parsedTenders[i];
            if (item.method === "gift_card") {
              if (!caps.hasGiftCardTables) {
                return { status: 409 as const, error: "Gift cards require migration 0022" };
              }
              const gcRes = await redeemGiftCardInTx(tx, {
                restaurantId,
                code: item.raw.giftCardCode!,
                orderId,
                orderRemainingMinor: item.amountMinor,
                requestedAmountMinor: item.amountMinor,
                currency,
                decimals,
                channel: "pos",
                userId: req.user?.userId ?? null,
                idempotencyKey: `multi-gc-${orderId}-${i}-${item.raw.giftCardCode!.trim().toUpperCase()}`,
                recordPaymentRow: false,
              });
              recordedPayments.push(
                (
                  await tx
                    .insert(payments)
                    .values({
                      orderId,
                      restaurantId,
                      ...(caps.hasPaymentCurrency ? { currency } : {}),
                      amount: gcRes.redeemedAmount,
                      tipAmount: fromMinorUnits(item.tipMinor, decimals),
                      method: "gift_card",
                      status: "completed",
                      processedAt: new Date(),
                      metadata: {
                        source: "pos_multi_tender",
                        giftCardId: gcRes.giftCardId,
                        giftCardCode: gcRes.code,
                        currency,
                      },
                    } as any)
                    .returning()
                )[0]
              );
            } else {
              const effectiveMethod = item.method === "counter" ? "cash" : item.method;
              const [payRow] = await tx
                .insert(payments)
                .values({
                  orderId,
                  restaurantId,
                  ...(caps.hasPaymentCurrency ? { currency } : {}),
                  amount: fromMinorUnits(item.amountMinor, decimals),
                  tipAmount: fromMinorUnits(item.tipMinor, decimals),
                  method: effectiveMethod,
                  status: "completed",
                  transactionId: item.raw.transactionId ?? null,
                  cardLastFour: item.raw.cardLastFour ?? null,
                  cardBrand: item.raw.cardBrand ?? null,
                  processedAt: new Date(),
                  metadata: {
                    source: "pos_multi_tender",
                    notes: item.raw.notes,
                    currency,
                  },
                } as any)
                .returning();
              recordedPayments.push(payRow);
            }
          }

          const newPaidMinor = paidMinor + splitCheck.totalPrincipalMinor;
          const existingTipMinor =
            parseMonetaryInput(order.tipAmount || "0.00", { maxDecimals: decimals, allowNegative: false })
              .minorUnits ?? BigInt(0);
          const newTipMinor = existingTipMinor + splitCheck.totalTipMinor;
          const nextStatus =
            parsed.data.autoConfirm && splitCheck.newRemainingMinor === BigInt(0)
              ? "completed"
              : order.status;

          const [updatedOrder] = await tx
            .update(orders)
            .set({
              paidAmount: fromMinorUnits(newPaidMinor, decimals),
              tipAmount: fromMinorUnits(newTipMinor, decimals),
              status: nextStatus,
              ...(nextStatus === "completed" ? { completedAt: new Date() } : {}),
              updatedAt: new Date(),
            })
            .where(eq(orders.id, orderId))
            .returning(getOrderColumns(caps));

          return {
            status: 201 as const,
            order: updatedOrder,
            payments: recordedPayments,
            remainingBalance: fromMinorUnits(splitCheck.newRemainingMinor, decimals),
          };
        });

        if ("error" in result) {
          return res.status(result.status).json({ error: result.error });
        }
        res.status(201).json(result);
      } catch (error) {
        if (error instanceof GiftCardError) {
          return res.status(error.status).json({ error: error.message });
        }
        console.error("Multi-tender payment error:", error);
        res.status(500).json({ error: "Failed to process multi-tender payment" });
      }
    }
  );
}
