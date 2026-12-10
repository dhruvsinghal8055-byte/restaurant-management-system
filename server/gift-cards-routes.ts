import type { Express } from "express";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { giftCards, giftCardTransactions, qrTokens, restaurants } from "@shared/schema";
import { parseMonetaryInput } from "@shared/math";
import { db, withTransactionRetry } from "./db";
import {
  BASE_RESTAURANT_COLUMNS,
  getSchemaCapabilities,
  validateImmutableTransactionCurrency,
} from "./db-compat";
import { authenticate, requirePermission, requireRestaurantAccess } from "./auth/middleware";
import {
  activateGiftCardInTx,
  GiftCardError,
  issueGiftCardInTx,
  refundGiftCardInTx,
} from "./gift-cards-service";

export function registerGiftCardRoutes(app: Express): void {
  // List gift cards for restaurant
  app.get(
    "/api/restaurants/:restaurantId/gift-cards",
    authenticate,
    requireRestaurantAccess,
    requirePermission("orders:read"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasGiftCardTables) {
          return res.status(409).json({
            error: "Gift cards require migration 0022_gift_cards_and_ledger.sql",
          });
        }
        const rows = await db
          .select()
          .from(giftCards)
          .where(eq(giftCards.restaurantId, req.params.restaurantId))
          .orderBy(desc(giftCards.createdAt));

        res.json({ giftCards: rows });
      } catch (error) {
        console.error("List gift cards error:", error);
        res.status(500).json({ error: "Failed to load gift cards" });
      }
    }
  );

  // Issue a new gift card
  app.post(
    "/api/restaurants/:restaurantId/gift-cards",
    authenticate,
    requireRestaurantAccess,
    requirePermission("payments:write"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasGiftCardTables) {
          return res.status(409).json({
            error: "Gift cards require migration 0022_gift_cards_and_ledger.sql",
          });
        }
        const { restaurantId } = req.params;
        const schema = z.object({
          amount: z.union([z.string(), z.number()]).transform((v) => String(v).trim()),
          code: z
            .string()
            .trim()
            .min(4)
            .max(40)
            .regex(/^[A-Za-z0-9-]+$/)
            .optional(),
          customerId: z.string().optional().nullable(),
          activateImmediately: z.boolean().optional().default(true),
          expiresAt: z.string().datetime().optional().nullable(),
          notes: z.string().max(300).optional().nullable(),
          idempotencyKey: z.string().max(120).optional().nullable(),
        });
        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            error: "Invalid gift card payload",
            details: z.flattenError(parsed.error).fieldErrors,
          });
        }

        const [rest] = await db
          .select(BASE_RESTAURANT_COLUMNS)
          .from(restaurants)
          .where(eq(restaurants.id, restaurantId));
        if (!rest) return res.status(404).json({ error: "Restaurant not found" });

        const currCheck = validateImmutableTransactionCurrency(rest.currency, "restaurant");
        const decimals = currCheck.decimals ?? 2;
        const currency = currCheck.currency || rest.currency || "USD";

        const amountParsed = parseMonetaryInput(parsed.data.amount, {
          maxDecimals: decimals,
          allowNegative: false,
        });
        if (!amountParsed.valid || !amountParsed.minorUnits || amountParsed.minorUnits <= BigInt(0)) {
          return res.status(400).json({ error: "Gift card amount must be positive" });
        }

        const result = await withTransactionRetry((tx) =>
          issueGiftCardInTx(tx, {
            restaurantId,
            currency,
            decimals,
            amountMinor: amountParsed.minorUnits!,
            code: parsed.data.code,
            customerId: parsed.data.customerId ?? null,
            activateImmediately: parsed.data.activateImmediately,
            expiresAt: parsed.data.expiresAt ? new Date(parsed.data.expiresAt) : null,
            notes: parsed.data.notes ?? null,
            userId: req.user?.userId ?? null,
            idempotencyKey: parsed.data.idempotencyKey ?? null,
          })
        );

        res.status(result.idempotentReplay ? 200 : 201).json({
          giftCard: result.card,
          idempotentReplay: result.idempotentReplay,
        });
      } catch (error: any) {
        if (error instanceof GiftCardError) {
          return res.status(error.status).json({ error: error.message });
        }
        if (error?.code === "23505") {
          return res.status(409).json({ error: "A gift card with this code already exists" });
        }
        console.error("Issue gift card error:", error);
        res.status(500).json({ error: "Failed to issue gift card" });
      }
    }
  );

  // Activate an issued gift card
  app.post(
    "/api/restaurants/:restaurantId/gift-cards/:cardId/activate",
    authenticate,
    requireRestaurantAccess,
    requirePermission("payments:write"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasGiftCardTables) {
          return res.status(409).json({
            error: "Gift cards require migration 0022_gift_cards_and_ledger.sql",
          });
        }
        const card = await withTransactionRetry((tx) =>
          activateGiftCardInTx(tx, {
            restaurantId: req.params.restaurantId,
            cardId: req.params.cardId,
            userId: req.user?.userId ?? null,
          })
        );
        res.json({ giftCard: card });
      } catch (error) {
        if (error instanceof GiftCardError) {
          return res.status(error.status).json({ error: error.message });
        }
        console.error("Activate gift card error:", error);
        res.status(500).json({ error: "Failed to activate gift card" });
      }
    }
  );

  // Staff balance lookup by code
  app.get(
    "/api/restaurants/:restaurantId/gift-cards/lookup",
    authenticate,
    requireRestaurantAccess,
    requirePermission("orders:read"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasGiftCardTables) {
          return res.status(409).json({ error: "Gift cards require migration 0022" });
        }
        const code = String(req.query.code || "").trim().toUpperCase();
        if (!code) return res.status(400).json({ error: "code query parameter is required" });

        const [card] = await db
          .select()
          .from(giftCards)
          .where(
            and(
              eq(giftCards.restaurantId, req.params.restaurantId),
              sql`upper(${giftCards.code}) = ${code}`
            )
          );
        if (!card) return res.status(404).json({ error: "Gift card not found" });
        res.json({ giftCard: card });
      } catch (error) {
        console.error("Gift card lookup error:", error);
        res.status(500).json({ error: "Failed to look up gift card" });
      }
    }
  );

  // Immutable ledger transaction history
  app.get(
    "/api/restaurants/:restaurantId/gift-cards/:cardId/transactions",
    authenticate,
    requireRestaurantAccess,
    requirePermission("payments:read"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasGiftCardTables) {
          return res.status(409).json({ error: "Gift cards require migration 0022" });
        }
        const [card] = await db
          .select()
          .from(giftCards)
          .where(
            and(
              eq(giftCards.id, req.params.cardId),
              eq(giftCards.restaurantId, req.params.restaurantId)
            )
          );
        if (!card) return res.status(404).json({ error: "Gift card not found" });

        const txs = await db
          .select()
          .from(giftCardTransactions)
          .where(
            and(
              eq(giftCardTransactions.giftCardId, card.id),
              eq(giftCardTransactions.restaurantId, req.params.restaurantId)
            )
          )
          .orderBy(desc(giftCardTransactions.createdAt));

        res.json({ giftCard: card, transactions: txs });
      } catch (error) {
        console.error("Gift card transactions error:", error);
        res.status(500).json({ error: "Failed to load gift card transactions" });
      }
    }
  );

  // Refund balance back to gift card
  app.post(
    "/api/restaurants/:restaurantId/gift-cards/:cardId/refund",
    authenticate,
    requireRestaurantAccess,
    requirePermission("payments:refund"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasGiftCardTables) {
          return res.status(409).json({ error: "Gift cards require migration 0022" });
        }
        const { restaurantId, cardId } = req.params;
        const schema = z.object({
          amount: z.union([z.string(), z.number()]).transform((v) => String(v).trim()),
          orderId: z.string().optional().nullable(),
          notes: z.string().max(300).optional().nullable(),
          idempotencyKey: z.string().max(120).optional().nullable(),
        });
        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({ error: "Invalid refund payload" });
        }

        const [rest] = await db
          .select(BASE_RESTAURANT_COLUMNS)
          .from(restaurants)
          .where(eq(restaurants.id, restaurantId));
        if (!rest) return res.status(404).json({ error: "Restaurant not found" });

        const decimals = validateImmutableTransactionCurrency(rest.currency, "restaurant").decimals ?? 2;
        const amountParsed = parseMonetaryInput(parsed.data.amount, {
          maxDecimals: decimals,
          allowNegative: false,
        });
        if (!amountParsed.valid || !amountParsed.minorUnits || amountParsed.minorUnits <= BigInt(0)) {
          return res.status(400).json({ error: "Refund amount must be positive" });
        }

        const result = await withTransactionRetry((tx) =>
          refundGiftCardInTx(tx, {
            restaurantId,
            cardId,
            refundMinor: amountParsed.minorUnits!,
            decimals,
            orderId: parsed.data.orderId ?? null,
            notes: parsed.data.notes ?? null,
            userId: req.user?.userId ?? null,
            idempotencyKey: parsed.data.idempotencyKey ?? null,
          })
        );

        res.json({ giftCard: result.card, idempotentReplay: result.idempotentReplay });
      } catch (error) {
        if (error instanceof GiftCardError) {
          return res.status(error.status).json({ error: error.message });
        }
        console.error("Refund gift card error:", error);
        res.status(500).json({ error: "Failed to refund gift card" });
      }
    }
  );

  // Public tenant-scoped gift card balance lookup (QR)
  app.get("/api/qr/:token/gift-cards/lookup", async (req, res) => {
    try {
      const caps = await getSchemaCapabilities();
      if (!caps.hasGiftCardTables) return res.status(404).json({ error: "Gift cards unavailable" });
      const code = String(req.query.code || "").trim().toUpperCase();
      if (!code) return res.status(400).json({ error: "code is required" });

      const [qrToken] = await db
        .select()
        .from(qrTokens)
        .where(and(eq(qrTokens.token, req.params.token), eq(qrTokens.isActive, true)));
      if (!qrToken) return res.status(404).json({ error: "QR token not found" });

      const [card] = await db
        .select({
          code: giftCards.code,
          currency: giftCards.currency,
          currentBalance: giftCards.currentBalance,
          status: giftCards.status,
          expiresAt: giftCards.expiresAt,
        })
        .from(giftCards)
        .where(
          and(
            eq(giftCards.restaurantId, qrToken.restaurantId),
            sql`upper(${giftCards.code}) = ${code}`
          )
        );
      if (!card) return res.status(404).json({ error: "Gift card not found" });
      res.json({ giftCard: card });
    } catch (error) {
      console.error("QR gift card lookup error:", error);
      res.status(500).json({ error: "Failed to look up gift card" });
    }
  });

  // Public tenant-scoped gift card balance lookup (Online Ordering)
  app.get("/api/online/:tenantSlug/gift-cards/lookup", async (req, res) => {
    try {
      const caps = await getSchemaCapabilities();
      if (!caps.hasGiftCardTables) return res.status(404).json({ error: "Gift cards unavailable" });
      const code = String(req.query.code || "").trim().toUpperCase();
      if (!code) return res.status(400).json({ error: "code is required" });

      const [rest] = await db
        .select({ id: restaurants.id })
        .from(restaurants)
        .where(eq(restaurants.slug, req.params.tenantSlug));
      if (!rest) return res.status(404).json({ error: "Restaurant not found" });

      const [card] = await db
        .select({
          code: giftCards.code,
          currency: giftCards.currency,
          currentBalance: giftCards.currentBalance,
          status: giftCards.status,
          expiresAt: giftCards.expiresAt,
        })
        .from(giftCards)
        .where(
          and(
            eq(giftCards.restaurantId, rest.id),
            sql`upper(${giftCards.code}) = ${code}`
          )
        );
      if (!card) return res.status(404).json({ error: "Gift card not found" });
      res.json({ giftCard: card });
    } catch (error) {
      console.error("Online gift card lookup error:", error);
      res.status(500).json({ error: "Failed to look up gift card" });
    }
  });
}
