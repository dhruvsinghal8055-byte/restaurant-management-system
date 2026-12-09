import type { Express } from "express";
import { and, desc, eq } from "drizzle-orm";
import { db, withTransactionRetry } from "./db";
import { customers, loyaltySettings, loyaltyTransactions, restaurants } from "@shared/schema";
import {
  authenticate,
  requireActiveRestaurant,
  requirePermission,
  requireRestaurantAccess,
} from "./auth/middleware";
import { getCustomerColumns, getSchemaCapabilities } from "./db-compat";
import { getCurrencyMinorUnitDecimals } from "@shared/currency";
import { parseMonetaryInput } from "@shared/math";
import {
  computeRedemptionPreview,
  DEFAULT_LOYALTY_SETTINGS,
  DEFAULT_TIER_CONFIG,
  expireStalePointsForCustomer,
  getEffectiveLoyaltySettings,
  resolveCustomerTier,
} from "./loyalty-service";

export function registerLoyaltyRoutes(app: Express): void {
  // 1. Get restaurant loyalty settings (defaults to enabled: false)
  app.get(
    "/api/restaurants/:restaurantId/loyalty/settings",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("customers:read", "settings:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const settings = await getEffectiveLoyaltySettings(db, restaurantId);
        res.json({ settings });
      } catch (error) {
        console.error("Get loyalty settings error:", error);
        res.status(500).json({ error: "Failed to load loyalty settings" });
      }
    }
  );

  // 2. Configure restaurant loyalty settings (manager / admin)
  app.put(
    "/api/restaurants/:restaurantId/loyalty/settings",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("settings:update"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const caps = await getSchemaCapabilities();
        if (!caps.hasLoyaltyTables) {
          return res.status(503).json({
            error: "Loyalty database migration has not been applied yet",
          });
        }

        const {
          enabled,
          pointsPerUnit,
          minQualifyingSpend,
          redemptionValuePerPoint,
          minRedeemPoints,
          maxRedeemPercent,
          expiryDays,
          tierConfig,
        } = req.body ?? {};

        if (enabled !== undefined && typeof enabled !== "boolean") {
          return res.status(400).json({ error: "enabled must be a boolean" });
        }
        const ppu = pointsPerUnit !== undefined ? Number(pointsPerUnit) : Number(DEFAULT_LOYALTY_SETTINGS.pointsPerUnit);
        const minSpend = minQualifyingSpend !== undefined ? Number(minQualifyingSpend) : Number(DEFAULT_LOYALTY_SETTINGS.minQualifyingSpend);
        const valPerPt = redemptionValuePerPoint !== undefined ? Number(redemptionValuePerPoint) : Number(DEFAULT_LOYALTY_SETTINGS.redemptionValuePerPoint);
        const minRedeem = minRedeemPoints !== undefined ? Number(minRedeemPoints) : DEFAULT_LOYALTY_SETTINGS.minRedeemPoints;
        const maxPct = maxRedeemPercent !== undefined ? Number(maxRedeemPercent) : DEFAULT_LOYALTY_SETTINGS.maxRedeemPercent;
        const expDays = expiryDays === null || expiryDays === "" || expiryDays === undefined ? null : Number(expiryDays);

        if (!Number.isFinite(ppu) || ppu < 0) {
          return res.status(400).json({ error: "pointsPerUnit must be >= 0" });
        }
        if (!Number.isFinite(minSpend) || minSpend < 0) {
          return res.status(400).json({ error: "minQualifyingSpend must be >= 0" });
        }
        if (!Number.isFinite(valPerPt) || valPerPt < 0) {
          return res.status(400).json({ error: "redemptionValuePerPoint must be >= 0" });
        }
        if (!Number.isInteger(minRedeem) || minRedeem < 1) {
          return res.status(400).json({ error: "minRedeemPoints must be an integer >= 1" });
        }
        if (!Number.isInteger(maxPct) || maxPct < 1 || maxPct > 100) {
          return res.status(400).json({ error: "maxRedeemPercent must be an integer between 1 and 100" });
        }
        if (expDays !== null && (!Number.isInteger(expDays) || expDays < 1)) {
          return res.status(400).json({ error: "expiryDays must be null or an integer >= 1" });
        }

        const tiers = Array.isArray(tierConfig) && tierConfig.length > 0 ? tierConfig : DEFAULT_TIER_CONFIG;

        const [existing] = await db
          .select()
          .from(loyaltySettings)
          .where(eq(loyaltySettings.restaurantId, restaurantId))
          .limit(1);

        const payload = {
          enabled: enabled ?? existing?.enabled ?? false,
          pointsPerUnit: ppu.toFixed(4),
          minQualifyingSpend: minSpend.toFixed(2),
          redemptionValuePerPoint: valPerPt.toFixed(4),
          minRedeemPoints: minRedeem,
          maxRedeemPercent: maxPct,
          expiryDays: expDays,
          tierConfig: tiers,
          updatedAt: new Date(),
        };

        const [saved] = existing
          ? await db
              .update(loyaltySettings)
              .set(payload)
              .where(eq(loyaltySettings.restaurantId, restaurantId))
              .returning()
          : await db
              .insert(loyaltySettings)
              .values({ restaurantId, ...payload })
              .returning();

        res.json({ settings: saved });
      } catch (error) {
        console.error("Update loyalty settings error:", error);
        res.status(500).json({ error: "Failed to save loyalty settings" });
      }
    }
  );

  // 3. Get customer loyalty balance, tier summary, and immutable transaction ledger
  app.get(
    "/api/restaurants/:restaurantId/customers/:customerId/loyalty",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("customers:read"),
    async (req, res) => {
      try {
        const { restaurantId, customerId } = req.params;
        const caps = await getSchemaCapabilities();
        const custCols = getCustomerColumns(caps);

        const [customer] = await db
          .select(custCols)
          .from(customers)
          .where(and(eq(customers.id, customerId), eq(customers.restaurantId, restaurantId)))
          .limit(1);

        if (!customer) {
          return res.status(404).json({ error: "Customer not found" });
        }

        const settings = await getEffectiveLoyaltySettings(db, restaurantId);

        if (!caps.hasLoyaltyTables || !caps.hasCustomerLoyaltyColumns) {
          return res.json({
            enabled: false,
            settings,
            summary: {
              balance: 0,
              lifetimeEarned: 0,
              tier: "Bronze",
              nextTier: "Silver",
              pointsToNextTier: 500,
            },
            transactions: [],
          });
        }

        if (settings.enabled && settings.expiryDays) {
          await withTransactionRetry(async (tx) => {
            await expireStalePointsForCustomer(tx, restaurantId, customerId);
          });
        }

        const [refreshedCustomer] = await db
          .select(custCols)
          .from(customers)
          .where(and(eq(customers.id, customerId), eq(customers.restaurantId, restaurantId)))
          .limit(1);

        const transactions = await db
          .select()
          .from(loyaltyTransactions)
          .where(
            and(
              eq(loyaltyTransactions.restaurantId, restaurantId),
              eq(loyaltyTransactions.customerId, customerId)
            )
          )
          .orderBy(desc(loyaltyTransactions.createdAt))
          .limit(100);

        const balance = Number((refreshedCustomer as any)?.loyaltyPointsBalance ?? 0);
        const lifetimeEarned = Number((refreshedCustomer as any)?.lifetimePointsEarned ?? 0);
        const tierInfo = resolveCustomerTier(lifetimeEarned, settings.tierConfig);

        res.json({
          enabled: Boolean(settings.enabled),
          settings,
          summary: {
            balance,
            lifetimeEarned,
            tier: tierInfo.tier,
            nextTier: tierInfo.nextTier,
            pointsToNextTier: tierInfo.pointsToNextTier,
          },
          transactions,
        });
      } catch (error) {
        console.error("Get customer loyalty error:", error);
        res.status(500).json({ error: "Failed to load customer loyalty history" });
      }
    }
  );

  // 4. Preview loyalty redemption discount before order confirmation
  app.post(
    "/api/restaurants/:restaurantId/customers/:customerId/loyalty/preview",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("customers:read", "orders:create"),
    async (req, res) => {
      try {
        const { restaurantId, customerId } = req.params;
        const { requestedPoints, orderTotal } = req.body ?? {};
        const caps = await getSchemaCapabilities();

        if (!caps.hasLoyaltyTables || !caps.hasCustomerLoyaltyColumns) {
          return res.status(400).json({ error: "Loyalty program is disabled for this restaurant" });
        }

        const [restaurant] = await db
          .select({ currency: restaurants.currency })
          .from(restaurants)
          .where(eq(restaurants.id, restaurantId))
          .limit(1);

        const decimals = getCurrencyMinorUnitDecimals(restaurant?.currency || "INR");
        const parsedTotal = parseMonetaryInput(orderTotal ?? "0", {
          maxDecimals: decimals,
          allowNegative: false,
          rounding: "roundHalfUp",
        });
        if (!parsedTotal.valid || parsedTotal.minorUnits === undefined) {
          return res.status(400).json({ error: "Invalid orderTotal" });
        }

        const [customer] = await db
          .select(getCustomerColumns(caps))
          .from(customers)
          .where(and(eq(customers.id, customerId), eq(customers.restaurantId, restaurantId)))
          .limit(1);

        if (!customer) {
          return res.status(404).json({ error: "Customer not found" });
        }

        const settings = await getEffectiveLoyaltySettings(db, restaurantId);
        const preview = computeRedemptionPreview({
          enabled: Boolean(settings.enabled),
          availableBalance: Number((customer as any).loyaltyPointsBalance ?? 0),
          requestedPoints: Number(requestedPoints),
          orderTotalMinor: parsedTotal.minorUnits,
          decimals,
          redemptionValuePerPoint: Number.parseFloat(String(settings.redemptionValuePerPoint)),
          minRedeemPoints: Number(settings.minRedeemPoints) || 1,
          maxRedeemPercent: Number(settings.maxRedeemPercent) || 50,
        });

        if (!preview.valid) {
          return res.status(400).json({ error: preview.error });
        }

        res.json({
          pointsToRedeem: preview.pointsToRedeem,
          discountAmount: preview.discountFormatted,
          finalTotal: preview.finalTotalFormatted,
        });
      } catch (error) {
        console.error("Preview loyalty redemption error:", error);
        res.status(500).json({ error: "Failed to preview loyalty redemption" });
      }
    }
  );
}
