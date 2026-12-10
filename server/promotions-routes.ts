import type { Express } from "express";
import { and, desc, eq, inArray, or } from "drizzle-orm";
import { z } from "zod";
import {
  menuItems,
  promotionRedemptions,
  promotions,
  qrTokens,
  restaurants,
} from "@shared/schema";
import { fromMinorUnits, parseMonetaryInput } from "@shared/math";
import { db } from "./db";
import {
  BASE_RESTAURANT_COLUMNS,
  getSchemaCapabilities,
  validateImmutableTransactionCurrency,
} from "./db-compat";
import { authenticate, requirePermission, requireRestaurantAccess } from "./auth/middleware";
import {
  evaluatePromotionForOrder,
  previewBestPromotionForCart,
  type PromotionChannel,
} from "./promotions-service";

const promotionInputSchema = z.object({
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(400).nullable().optional(),
  promoType: z.enum(["coupon", "happy_hour", "auto"]).default("coupon"),
  code: z
    .string()
    .trim()
    .min(2)
    .max(40)
    .regex(/^[A-Za-z0-9_-]+$/, "Coupon code may contain letters, numbers, - and _ only")
    .nullable()
    .optional(),
  discountType: z.enum(["percentage", "fixed"]),
  discountValue: z.union([z.string(), z.number()]).transform((v) => String(v).trim()),
  maxDiscountAmount: z
    .union([z.string(), z.number(), z.null()])
    .optional()
    .transform((v) => (v === null || v === undefined || v === "" ? null : String(v).trim())),
  minOrderAmount: z
    .union([z.string(), z.number()])
    .optional()
    .default("0.00")
    .transform((v) => String(v).trim()),
  scope: z.enum(["order", "item", "category"]).default("order"),
  eligibleItemIds: z.array(z.string()).optional().default([]),
  eligibleCategoryIds: z.array(z.string()).optional().default([]),
  eligibleChannels: z
    .array(z.enum(["pos", "qr", "online"]))
    .min(1)
    .optional()
    .default(["pos", "qr", "online"]),
  daysOfWeek: z.array(z.number().int().min(0).max(6)).optional().default([]),
  happyHourStart: z
    .string()
    .regex(/^\d{2}:\d{2}$/)
    .nullable()
    .optional(),
  happyHourEnd: z
    .string()
    .regex(/^\d{2}:\d{2}$/)
    .nullable()
    .optional(),
  startsAt: z.string().datetime().nullable().optional(),
  endsAt: z.string().datetime().nullable().optional(),
  maxUses: z.number().int().positive().nullable().optional(),
  isActive: z.boolean().optional().default(true),
});

async function buildCartValidationInput(
  restaurantId: string,
  items: Array<{ menuItemId: string; quantity: number }>,
  decimals: number
) {
  const ids = Array.from(new Set(items.map((i) => i.menuItemId).filter(Boolean)));
  const menuRows =
    ids.length > 0
      ? await db
          .select({
            id: menuItems.id,
            price: menuItems.price,
            categoryId: menuItems.categoryId,
          })
          .from(menuItems)
          .where(and(eq(menuItems.restaurantId, restaurantId), inArray(menuItems.id, ids)))
      : [];

  const menuMap = new Map(menuRows.map((m) => [m.id, m]));
  const cartItems = [];
  let subtotalMinor = BigInt(0);

  for (const reqItem of items) {
    const m = menuMap.get(reqItem.menuItemId);
    if (!m) continue;
    const qty = Math.max(1, Math.floor(Number(reqItem.quantity || 1)));
    const priceMinor =
      parseMonetaryInput(m.price || "0.00", { maxDecimals: decimals, allowNegative: false })
        .minorUnits ?? BigInt(0);
    const lineMinor = priceMinor * BigInt(qty);
    subtotalMinor += lineMinor;
    cartItems.push({
      menuItemId: m.id,
      categoryId: m.categoryId,
      subtotalMinor: lineMinor,
    });
  }

  return { cartItems, subtotalMinor };
}

export function registerPromotionsRoutes(app: Express): void {
  // List promotions + recent redemptions for restaurant
  app.get(
    "/api/restaurants/:restaurantId/promotions",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasPromotionTables) {
          return res.status(409).json({
            error: "Promotions require migration 0021_promotions_and_coupons.sql",
          });
        }
        const { restaurantId } = req.params;
        const list = await db
          .select()
          .from(promotions)
          .where(eq(promotions.restaurantId, restaurantId))
          .orderBy(desc(promotions.createdAt));

        res.json({ promotions: list });
      } catch (error) {
        console.error("List promotions error:", error);
        res.status(500).json({ error: "Failed to load promotions" });
      }
    }
  );

  // Create promotion
  app.post(
    "/api/restaurants/:restaurantId/promotions",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:write"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasPromotionTables) {
          return res.status(409).json({
            error: "Promotions require migration 0021_promotions_and_coupons.sql",
          });
        }

        const { restaurantId } = req.params;
        const parsed = promotionInputSchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            error: "Invalid promotion data",
            details: z.flattenError(parsed.error).fieldErrors,
          });
        }
        const data = parsed.data;
        if (data.promoType === "coupon" && !data.code) {
          return res.status(400).json({ error: "Coupon promotions require a coupon code" });
        }

        const [rest] = await db
          .select({ currency: restaurants.currency })
          .from(restaurants)
          .where(eq(restaurants.id, restaurantId));
        const decimals = validateImmutableTransactionCurrency(rest?.currency, "restaurant").decimals ?? 2;

        const discountParsed = parseMonetaryInput(data.discountValue, {
          maxDecimals: 2,
          allowNegative: false,
        });
        if (!discountParsed.valid || !discountParsed.minorUnits || discountParsed.minorUnits <= BigInt(0)) {
          return res.status(400).json({ error: "Discount value must be greater than zero" });
        }
        if (data.discountType === "percentage" && discountParsed.minorUnits > BigInt(10000)) {
          return res.status(400).json({ error: "Percentage discount cannot exceed 100%" });
        }

        const [created] = await db
          .insert(promotions)
          .values({
            restaurantId,
            name: data.name,
            description: data.description ?? null,
            promoType: data.promoType,
            code: data.code ? data.code.toUpperCase() : null,
            discountType: data.discountType,
            discountValue: fromMinorUnits(discountParsed.minorUnits, decimals),
            maxDiscountAmount: data.maxDiscountAmount,
            minOrderAmount: data.minOrderAmount || "0.00",
            scope: data.scope,
            eligibleItemIds: data.eligibleItemIds,
            eligibleCategoryIds: data.eligibleCategoryIds,
            eligibleChannels: data.eligibleChannels,
            daysOfWeek: data.daysOfWeek,
            happyHourStart: data.happyHourStart ?? null,
            happyHourEnd: data.happyHourEnd ?? null,
            startsAt: data.startsAt ? new Date(data.startsAt) : null,
            endsAt: data.endsAt ? new Date(data.endsAt) : null,
            maxUses: data.maxUses ?? null,
            isActive: data.isActive,
            createdBy: req.user?.userId ?? null,
          })
          .returning();

        res.status(201).json({ promotion: created });
      } catch (error: any) {
        if (error?.code === "23505") {
          return res.status(409).json({ error: "A coupon with this code already exists" });
        }
        console.error("Create promotion error:", error);
        res.status(500).json({ error: "Failed to create promotion" });
      }
    }
  );

  // Update promotion
  app.patch(
    "/api/restaurants/:restaurantId/promotions/:promotionId",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:write"),
    async (req, res) => {
      try {
        const { restaurantId, promotionId } = req.params;
        const partialSchema = promotionInputSchema.partial();
        const parsed = partialSchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            error: "Invalid promotion update",
            details: z.flattenError(parsed.error).fieldErrors,
          });
        }
        const data = parsed.data;
        const updates: Record<string, any> = { updatedAt: new Date() };
        if (data.name !== undefined) updates.name = data.name;
        if (data.description !== undefined) updates.description = data.description;
        if (data.promoType !== undefined) updates.promoType = data.promoType;
        if (data.code !== undefined) updates.code = data.code ? data.code.toUpperCase() : null;
        if (data.discountType !== undefined) updates.discountType = data.discountType;
        if (data.discountValue !== undefined) updates.discountValue = data.discountValue;
        if (data.maxDiscountAmount !== undefined) updates.maxDiscountAmount = data.maxDiscountAmount;
        if (data.minOrderAmount !== undefined) updates.minOrderAmount = data.minOrderAmount;
        if (data.scope !== undefined) updates.scope = data.scope;
        if (data.eligibleItemIds !== undefined) updates.eligibleItemIds = data.eligibleItemIds;
        if (data.eligibleCategoryIds !== undefined) updates.eligibleCategoryIds = data.eligibleCategoryIds;
        if (data.eligibleChannels !== undefined) updates.eligibleChannels = data.eligibleChannels;
        if (data.daysOfWeek !== undefined) updates.daysOfWeek = data.daysOfWeek;
        if (data.happyHourStart !== undefined) updates.happyHourStart = data.happyHourStart;
        if (data.happyHourEnd !== undefined) updates.happyHourEnd = data.happyHourEnd;
        if (data.startsAt !== undefined) updates.startsAt = data.startsAt ? new Date(data.startsAt) : null;
        if (data.endsAt !== undefined) updates.endsAt = data.endsAt ? new Date(data.endsAt) : null;
        if (data.maxUses !== undefined) updates.maxUses = data.maxUses;
        if (data.isActive !== undefined) updates.isActive = data.isActive;

        const [updated] = await db
          .update(promotions)
          .set(updates)
          .where(and(eq(promotions.id, promotionId), eq(promotions.restaurantId, restaurantId)))
          .returning();

        if (!updated) {
          return res.status(404).json({ error: "Promotion not found" });
        }
        res.json({ promotion: updated });
      } catch (error: any) {
        if (error?.code === "23505") {
          return res.status(409).json({ error: "A coupon with this code already exists" });
        }
        console.error("Update promotion error:", error);
        res.status(500).json({ error: "Failed to update promotion" });
      }
    }
  );

  // Delete promotion
  app.delete(
    "/api/restaurants/:restaurantId/promotions/:promotionId",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:write"),
    async (req, res) => {
      try {
        const { restaurantId, promotionId } = req.params;
        const [deleted] = await db
          .delete(promotions)
          .where(and(eq(promotions.id, promotionId), eq(promotions.restaurantId, restaurantId)))
          .returning();

        if (!deleted) {
          return res.status(404).json({ error: "Promotion not found" });
        }
        res.json({ message: "Promotion deleted", promotion: deleted });
      } catch (error) {
        console.error("Delete promotion error:", error);
        res.status(500).json({ error: "Failed to delete promotion" });
      }
    }
  );

  // POS cart promotion validation
  app.post(
    "/api/restaurants/:restaurantId/promotions/validate",
    authenticate,
    requireRestaurantAccess,
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasPromotionTables) {
          return res.json({ valid: false, error: "Promotions unavailable" });
        }

        const { restaurantId } = req.params;
        const schema = z.object({
          code: z.string().optional().nullable(),
          channel: z.enum(["pos", "qr", "online"]).default("pos"),
          items: z.array(z.object({ menuItemId: z.string(), quantity: z.number().int().positive() })).default([]),
        });
        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({ valid: false, error: "Invalid validation request" });
        }

        const [rest] = await db
          .select(BASE_RESTAURANT_COLUMNS)
          .from(restaurants)
          .where(eq(restaurants.id, restaurantId));
        if (!rest) return res.status(404).json({ error: "Restaurant not found" });

        const decimals = validateImmutableTransactionCurrency(rest.currency, "restaurant").decimals ?? 2;
        const { cartItems, subtotalMinor } = await buildCartValidationInput(
          restaurantId,
          parsed.data.items,
          decimals
        );

        const preview = await previewBestPromotionForCart(db, {
          restaurantId,
          promoCode: parsed.data.code,
          channel: parsed.data.channel as PromotionChannel,
          items: cartItems,
          orderSubtotalMinor: subtotalMinor,
          timezone: rest.timezone,
          decimals,
        });

        if (!preview.valid) {
          return res.status(400).json({ valid: false, error: preview.error });
        }

        res.json({
          valid: true,
          promotion: {
            id: preview.promotion.id,
            name: preview.promotion.name,
            code: preview.promotion.code,
            promoType: preview.promotion.promoType,
            discountType: preview.promotion.discountType,
            discountValue: preview.promotion.discountValue,
          },
          discountAmount: preview.discountAmount,
        });
      } catch (error) {
        console.error("Validate POS promotion error:", error);
        res.status(500).json({ error: "Failed to validate promotion" });
      }
    }
  );

  // QR active promotions + validation
  app.get("/api/qr/:token/promotions/active", async (req, res) => {
    try {
      const caps = await getSchemaCapabilities();
      if (!caps.hasPromotionTables) return res.json({ promotions: [] });

      const [qrToken] = await db
        .select()
        .from(qrTokens)
        .where(and(eq(qrTokens.token, req.params.token), eq(qrTokens.isActive, true)));
      if (!qrToken) return res.status(404).json({ error: "QR token not found" });

      const [rest] = await db
        .select(BASE_RESTAURANT_COLUMNS)
        .from(restaurants)
        .where(eq(restaurants.id, qrToken.restaurantId));
      if (!rest) return res.status(404).json({ error: "Restaurant not found" });

      const now = new Date();
      const activeList = await db
        .select()
        .from(promotions)
        .where(
          and(
            eq(promotions.restaurantId, rest.id),
            eq(promotions.isActive, true),
            or(eq(promotions.promoType, "happy_hour"), eq(promotions.promoType, "auto"))
          )
        );

      const decimals = validateImmutableTransactionCurrency(rest.currency, "restaurant").decimals ?? 2;
      const eligible = activeList.filter((p) =>
        evaluatePromotionForOrder({
          promo: p,
          channel: "qr",
          items: [{ menuItemId: "__probe__", subtotalMinor: BigInt(100000) }],
          orderSubtotalMinor: BigInt(100000),
          timezone: rest.timezone,
          now,
          decimals,
        }).eligible
      );

      res.json({
        promotions: eligible.map((p) => ({
          id: p.id,
          name: p.name,
          description: p.description,
          promoType: p.promoType,
          discountType: p.discountType,
          discountValue: p.discountValue,
        })),
      });
    } catch (error) {
      console.error("QR active promotions error:", error);
      res.status(500).json({ error: "Failed to load active promotions" });
    }
  });

  app.post("/api/qr/:token/promotions/validate", async (req, res) => {
    try {
      const caps = await getSchemaCapabilities();
      if (!caps.hasPromotionTables) {
        return res.status(400).json({ valid: false, error: "Promotions unavailable" });
      }

      const [qrToken] = await db
        .select()
        .from(qrTokens)
        .where(and(eq(qrTokens.token, req.params.token), eq(qrTokens.isActive, true)));
      if (!qrToken) return res.status(404).json({ error: "QR token not found" });

      const [rest] = await db
        .select(BASE_RESTAURANT_COLUMNS)
        .from(restaurants)
        .where(eq(restaurants.id, qrToken.restaurantId));
      if (!rest) return res.status(404).json({ error: "Restaurant not found" });

      const decimals = validateImmutableTransactionCurrency(rest.currency, "restaurant").decimals ?? 2;
      const items = Array.isArray(req.body?.items) ? req.body.items : [];
      const { cartItems, subtotalMinor } = await buildCartValidationInput(
        rest.id,
        items,
        decimals
      );

      const preview = await previewBestPromotionForCart(db, {
        restaurantId: rest.id,
        promoCode: req.body?.code,
        channel: "qr",
        items: cartItems,
        orderSubtotalMinor: subtotalMinor,
        timezone: rest.timezone,
        decimals,
      });

      if (!preview.valid) {
        return res.status(400).json({ valid: false, error: preview.error });
      }

      res.json({
        valid: true,
        promotion: {
          id: preview.promotion.id,
          name: preview.promotion.name,
          code: preview.promotion.code,
          promoType: preview.promotion.promoType,
        },
        discountAmount: preview.discountAmount,
      });
    } catch (error) {
      console.error("QR validate promotion error:", error);
      res.status(500).json({ error: "Failed to validate promotion" });
    }
  });

  // Online storefront active promotions + validation
  app.get("/api/online/:tenantSlug/promotions/active", async (req, res) => {
    try {
      const caps = await getSchemaCapabilities();
      if (!caps.hasPromotionTables) return res.json({ promotions: [] });

      const [rest] = await db
        .select(BASE_RESTAURANT_COLUMNS)
        .from(restaurants)
        .where(eq(restaurants.slug, req.params.tenantSlug));
      if (!rest) return res.status(404).json({ error: "Restaurant not found" });

      const now = new Date();
      const activeList = await db
        .select()
        .from(promotions)
        .where(
          and(
            eq(promotions.restaurantId, rest.id),
            eq(promotions.isActive, true),
            or(eq(promotions.promoType, "happy_hour"), eq(promotions.promoType, "auto"))
          )
        );

      const decimals = validateImmutableTransactionCurrency(rest.currency, "restaurant").decimals ?? 2;
      const eligible = activeList.filter((p) =>
        evaluatePromotionForOrder({
          promo: p,
          channel: "online",
          items: [{ menuItemId: "__probe__", subtotalMinor: BigInt(100000) }],
          orderSubtotalMinor: BigInt(100000),
          timezone: rest.timezone,
          now,
          decimals,
        }).eligible
      );

      res.json({
        promotions: eligible.map((p) => ({
          id: p.id,
          name: p.name,
          description: p.description,
          promoType: p.promoType,
          discountType: p.discountType,
          discountValue: p.discountValue,
        })),
      });
    } catch (error) {
      console.error("Online active promotions error:", error);
      res.status(500).json({ error: "Failed to load active promotions" });
    }
  });

  app.post("/api/online/:tenantSlug/promotions/validate", async (req, res) => {
    try {
      const caps = await getSchemaCapabilities();
      if (!caps.hasPromotionTables) {
        return res.status(400).json({ valid: false, error: "Promotions unavailable" });
      }

      const [rest] = await db
        .select(BASE_RESTAURANT_COLUMNS)
        .from(restaurants)
        .where(eq(restaurants.slug, req.params.tenantSlug));
      if (!rest) return res.status(404).json({ error: "Restaurant not found" });

      const decimals = validateImmutableTransactionCurrency(rest.currency, "restaurant").decimals ?? 2;
      const items = Array.isArray(req.body?.items) ? req.body.items : [];
      const { cartItems, subtotalMinor } = await buildCartValidationInput(
        rest.id,
        items,
        decimals
      );

      const preview = await previewBestPromotionForCart(db, {
        restaurantId: rest.id,
        promoCode: req.body?.code,
        channel: "online",
        items: cartItems,
        orderSubtotalMinor: subtotalMinor,
        timezone: rest.timezone,
        decimals,
      });

      if (!preview.valid) {
        return res.status(400).json({ valid: false, error: preview.error });
      }

      res.json({
        valid: true,
        promotion: {
          id: preview.promotion.id,
          name: preview.promotion.name,
          code: preview.promotion.code,
          promoType: preview.promotion.promoType,
        },
        discountAmount: preview.discountAmount,
      });
    } catch (error) {
      console.error("Online validate promotion error:", error);
      res.status(500).json({ error: "Failed to validate promotion" });
    }
  });

  // Promotion discount attribution summary for reporting
  app.get(
    "/api/restaurants/:restaurantId/promotions/redemptions",
    authenticate,
    requireRestaurantAccess,
    requirePermission("reports:read"),
    async (req, res) => {
      try {
        const caps = await getSchemaCapabilities();
        if (!caps.hasPromotionTables) {
          return res.json({ redemptions: [] });
        }

        const rows = await db
          .select({
            id: promotionRedemptions.id,
            promotionId: promotionRedemptions.promotionId,
            promotionName: promotions.name,
            promoType: promotions.promoType,
            orderId: promotionRedemptions.orderId,
            code: promotionRedemptions.code,
            channel: promotionRedemptions.channel,
            discountAmount: promotionRedemptions.discountAmount,
            createdAt: promotionRedemptions.createdAt,
          })
          .from(promotionRedemptions)
          .innerJoin(promotions, eq(promotionRedemptions.promotionId, promotions.id))
          .where(eq(promotionRedemptions.restaurantId, req.params.restaurantId))
          .orderBy(desc(promotionRedemptions.createdAt))
          .limit(200);

        res.json({ redemptions: rows });
      } catch (error) {
        console.error("List promotion redemptions error:", error);
        res.status(500).json({ error: "Failed to load promotion redemptions" });
      }
    }
  );
}
