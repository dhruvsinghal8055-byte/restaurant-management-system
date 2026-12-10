import type { Express, RequestHandler } from "express";
import { and, eq, gte, inArray } from "drizzle-orm";
import { Server as SocketIOServer } from "socket.io";
import { z } from "zod";
import {
  categories,
  menuItemModifierGroups,
  menuItems,
  menus,
  modifierGroups,
  modifiers,
  orderItems,
  orders,
  orderStatusHistory,
  payments,
  restaurants,
  restaurantSettings,
} from "@shared/schema";
import {
  computeTaxAmount,
  fromMinorUnits,
  parseMonetaryInput,
  resolveTaxRateBasis,
  toMinorUnits,
} from "@shared/math";
import { db, withTransactionRetry } from "./db";
import {
  getOrderColumns,
  getSchemaCapabilities,
  validateImmutableTransactionCurrency,
} from "./db-compat";
import {
  authenticate,
  requireActiveRestaurant,
  requirePermission,
  requireRestaurantAccess,
  resolveTenantBySlug,
} from "./auth/middleware";
import { requireFeature } from "./auth/feature-gating";
import { getKitchenRoom, getOrderRoom, getTenantRoom } from "./auth/socket-auth";
import { resolveOrderCustomerLink } from "./crm-routes";
import { applyOrderPromotionInTx, PromoOrderError } from "./promotions-service";
import { GiftCardError, redeemGiftCardInTx } from "./gift-cards-service";
import { validateOrderStockInTx } from "./inventory/controls-and-analytics";

export interface OnlineOrderingConfig {
  enabled: boolean;
  pickupEnabled: boolean;
  deliveryEnabled: boolean;
  deliveryFee: string;
  minDeliveryOrder: string;
  estimatedPrepMinutes: number;
  operatingHoursEnabled?: boolean;
  openTime?: string;
  closeTime?: string;
  cutoffMinutesBeforeClose?: number;
  schedulingEnabled?: boolean;
}

export const DEFAULT_ONLINE_ORDERING_CONFIG: OnlineOrderingConfig = {
  enabled: true,
  pickupEnabled: true,
  deliveryEnabled: true,
  deliveryFee: "0.00",
  minDeliveryOrder: "0.00",
  estimatedPrepMinutes: 20,
  operatingHoursEnabled: false,
  openTime: "09:00",
  closeTime: "22:00",
  cutoffMinutesBeforeClose: 15,
  schedulingEnabled: true,
};

function parseHHMMToMinutes(hhmm?: string | null, fallbackMinutes = 0): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec((hhmm || "").trim());
  if (!m) return fallbackMinutes;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) {
    return fallbackMinutes;
  }
  return h * 60 + min;
}

export function getLocalMinutesInTimezone(date: Date, timezone?: string | null): number {
  const tz = timezone?.trim() || "UTC";
  try {
    const formatted = new Intl.DateTimeFormat("en-GB", {
      timeZone: tz,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(date);
    const [hStr, mStr] = formatted.split(":");
    const h = Number(hStr) % 24;
    const m = Number(mStr);
    if (Number.isFinite(h) && Number.isFinite(m)) {
      return h * 60 + m;
    }
  } catch {
    // Fallback to UTC if invalid timezone
  }
  return date.getUTCHours() * 60 + date.getUTCMinutes();
}

export function isStorefrontOpenAt(
  config: OnlineOrderingConfig,
  targetDate: Date,
  timezone?: string | null
): { open: boolean; reason?: string } {
  if (!config.operatingHoursEnabled) {
    return { open: true };
  }

  const openMinutes = parseHHMMToMinutes(config.openTime, 9 * 60);
  const closeMinutes = parseHHMMToMinutes(config.closeTime, 22 * 60);
  const cutoff = Math.max(0, Math.min(180, Number(config.cutoffMinutesBeforeClose ?? 15)));
  const effectiveClose = (closeMinutes - cutoff + 1440) % 1440;
  const currentMinutes = getLocalMinutesInTimezone(targetDate, timezone);

  const isWithin =
    openMinutes <= effectiveClose
      ? currentMinutes >= openMinutes && currentMinutes <= effectiveClose
      : currentMinutes >= openMinutes || currentMinutes <= effectiveClose;

  if (!isWithin) {
    return {
      open: false,
      reason: `Storefront accepts orders between ${config.openTime || "09:00"} and ${config.closeTime || "22:00"} (cutoff ${cutoff}m before close)`,
    };
  }
  return { open: true };
}

export function resolveOnlineEstimatedReadyAt(params: {
  scheduledFor?: string | null;
  config: OnlineOrderingConfig;
  timezone?: string | null;
  now?: Date;
}):
  | { ok: true; estimatedReadyAt: Date; isScheduled: boolean }
  | { ok: false; status: number; error: string } {
  const now = params.now ?? new Date();
  const prepMs = Math.max(5, params.config.estimatedPrepMinutes || 20) * 60 * 1000;

  if (!params.scheduledFor || !params.scheduledFor.trim()) {
    const storeCheck = isStorefrontOpenAt(params.config, now, params.timezone);
    if (!storeCheck.open) {
      return {
        ok: false,
        status: 400,
        error: storeCheck.reason || "Storefront is currently closed for immediate orders",
      };
    }
    return {
      ok: true,
      estimatedReadyAt: new Date(now.getTime() + prepMs),
      isScheduled: false,
    };
  }

  if (params.config.schedulingEnabled === false) {
    return {
      ok: false,
      status: 400,
      error: "Scheduled ordering is not enabled for this restaurant",
    };
  }

  const scheduledDate = new Date(params.scheduledFor);
  if (Number.isNaN(scheduledDate.getTime())) {
    return { ok: false, status: 400, error: "Invalid scheduled time format" };
  }

  if (scheduledDate.getTime() < now.getTime() + prepMs) {
    return {
      ok: false,
      status: 400,
      error: `Scheduled time must be at least ${params.config.estimatedPrepMinutes} minutes from now`,
    };
  }

  const maxFutureMs = now.getTime() + 7 * 24 * 60 * 60 * 1000;
  if (scheduledDate.getTime() > maxFutureMs) {
    return {
      ok: false,
      status: 400,
      error: "Scheduled time cannot be more than 7 days in advance",
    };
  }

  const slotStoreCheck = isStorefrontOpenAt(params.config, scheduledDate, params.timezone);
  if (!slotStoreCheck.open) {
    return {
      ok: false,
      status: 400,
      error: slotStoreCheck.reason || "Selected scheduled time is outside operating hours",
    };
  }

  return {
    ok: true,
    estimatedReadyAt: scheduledDate,
    isScheduled: true,
  };
}

export function computeOnlineOrderingAnalytics(
  orderRows: Array<{
    orderType: string | null;
    status: string | null;
    total: string | null;
    notes?: string | null;
  }>,
  decimals: number
) {
  let pickupOrders = 0;
  let deliveryOrders = 0;
  let cancelledOrders = 0;
  let completedOrders = 0;
  let scheduledOrders = 0;
  let pickupRevenueMinor = BigInt(0);
  let deliveryRevenueMinor = BigInt(0);

  for (const row of orderRows) {
    if (row.notes && row.notes.includes("Scheduled:")) {
      scheduledOrders += 1;
    }
    if (row.status === "cancelled") {
      cancelledOrders += 1;
      continue;
    }
    if (["served", "completed"].includes(row.status || "")) {
      completedOrders += 1;
    }
    const parsed = parseMonetaryInput(row.total || "0.00", {
      maxDecimals: decimals,
      allowNegative: false,
    });
    const amtMinor = parsed.valid && parsed.minorUnits !== undefined ? parsed.minorUnits : BigInt(0);
    if (row.orderType === "delivery") {
      deliveryOrders += 1;
      deliveryRevenueMinor += amtMinor;
    } else {
      pickupOrders += 1;
      pickupRevenueMinor += amtMinor;
    }
  }

  return {
    totalOrders: pickupOrders + deliveryOrders,
    pickupOrders,
    deliveryOrders,
    completedOrders,
    cancelledOrders,
    scheduledOrders,
    pickupRevenue: fromMinorUnits(pickupRevenueMinor, decimals),
    deliveryRevenue: fromMinorUnits(deliveryRevenueMinor, decimals),
    totalRevenue: fromMinorUnits(pickupRevenueMinor + deliveryRevenueMinor, decimals),
  };
}

export interface DeliveryAddressInput {
  street?: string;
  apartment?: string;
  city?: string;
  postalCode?: string;
  instructions?: string;
}

export function validateDeliveryAndComputeFee(params: {
  orderType: "pickup" | "delivery";
  subtotalMinor: bigint;
  taxAmountMinor: bigint;
  decimals: number;
  config: OnlineOrderingConfig;
  deliveryAddress?: DeliveryAddressInput | null;
}):
  | {
      ok: true;
      deliveryFeeMinor: bigint;
      deliveryFee: string;
      totalMinor: bigint;
      formattedAddress: string | null;
    }
  | { ok: false; status: number; error: string } {
  const { orderType, subtotalMinor, taxAmountMinor, decimals, config, deliveryAddress } = params;

  if (!config.enabled) {
    return { ok: false, status: 403, error: "Online ordering is disabled for this restaurant" };
  }

  if (orderType === "pickup") {
    if (!config.pickupEnabled) {
      return { ok: false, status: 400, error: "Pickup ordering is not enabled for this restaurant" };
    }
    return {
      ok: true,
      deliveryFeeMinor: BigInt(0),
      deliveryFee: fromMinorUnits(BigInt(0), decimals),
      totalMinor: subtotalMinor + taxAmountMinor,
      formattedAddress: null,
    };
  }

  if (!config.deliveryEnabled) {
    return { ok: false, status: 400, error: "Delivery ordering is not enabled for this restaurant" };
  }

  const street = (deliveryAddress?.street || "").trim();
  const city = (deliveryAddress?.city || "").trim();
  const postalCode = (deliveryAddress?.postalCode || "").trim();

  if (!street || !city || !postalCode) {
    return {
      ok: false,
      status: 400,
      error: "Delivery street, city, and postal code are required for delivery orders",
    };
  }

  const minDeliveryMinor = toMinorUnits(config.minDeliveryOrder || "0.00", {
    maxDecimals: decimals,
    allowNegative: false,
  });
  if (subtotalMinor < minDeliveryMinor) {
    return {
      ok: false,
      status: 400,
      error: `Minimum order subtotal for delivery is ${fromMinorUnits(minDeliveryMinor, decimals)}`,
    };
  }

  const deliveryFeeMinor = toMinorUnits(config.deliveryFee || "0.00", {
    maxDecimals: decimals,
    allowNegative: false,
  });

  const parts = [street];
  if (deliveryAddress?.apartment?.trim()) {
    parts.push(deliveryAddress.apartment.trim());
  }
  parts.push(`${city} ${postalCode}`);
  if (deliveryAddress?.instructions?.trim()) {
    parts.push(`(${deliveryAddress.instructions.trim()})`);
  }

  return {
    ok: true,
    deliveryFeeMinor,
    deliveryFee: fromMinorUnits(deliveryFeeMinor, decimals),
    totalMinor: subtotalMinor + taxAmountMinor + deliveryFeeMinor,
    formattedAddress: parts.join(", "),
  };
}

export async function resolveOnlineOrderingConfig(
  restaurantId: string
): Promise<OnlineOrderingConfig> {
  const [row] = await db
    .select({ value: restaurantSettings.settingValue })
    .from(restaurantSettings)
    .where(
      and(
        eq(restaurantSettings.restaurantId, restaurantId),
        eq(restaurantSettings.settingKey, "online_ordering_config")
      )
    );

  if (!row?.value) {
    return { ...DEFAULT_ONLINE_ORDERING_CONFIG };
  }

  try {
    const parsed =
      typeof row.value === "string" ? JSON.parse(row.value) : (row.value as Record<string, any>);
    return {
      enabled: parsed.enabled ?? true,
      pickupEnabled: parsed.pickupEnabled ?? true,
      deliveryEnabled: parsed.deliveryEnabled ?? true,
      deliveryFee:
        typeof parsed.deliveryFee === "string" || typeof parsed.deliveryFee === "number"
          ? String(parsed.deliveryFee)
          : "0.00",
      minDeliveryOrder:
        typeof parsed.minDeliveryOrder === "string" || typeof parsed.minDeliveryOrder === "number"
          ? String(parsed.minDeliveryOrder)
          : "0.00",
      estimatedPrepMinutes:
        Number.isFinite(Number(parsed.estimatedPrepMinutes)) && Number(parsed.estimatedPrepMinutes) > 0
          ? Number(parsed.estimatedPrepMinutes)
          : 20,
      operatingHoursEnabled: parsed.operatingHoursEnabled ?? false,
      openTime: typeof parsed.openTime === "string" ? parsed.openTime : "09:00",
      closeTime: typeof parsed.closeTime === "string" ? parsed.closeTime : "22:00",
      cutoffMinutesBeforeClose: Number.isFinite(Number(parsed.cutoffMinutesBeforeClose))
        ? Number(parsed.cutoffMinutesBeforeClose)
        : 15,
      schedulingEnabled: parsed.schedulingEnabled ?? true,
    };
  } catch {
    return { ...DEFAULT_ONLINE_ORDERING_CONFIG };
  }
}

const onlineOrderSchema = z.object({
  orderType: z.enum(["pickup", "delivery"]),
  customerName: z.string().trim().min(1, "Customer name is required"),
  customerPhone: z.string().trim().optional(),
  customerEmail: z.string().trim().email().optional().or(z.literal("")),
  customerId: z.string().optional(),
  paymentMethod: z.string().optional(),
  scheduledFor: z.string().optional(),
  notes: z.string().optional(),
  promoCode: z.string().optional(),
  giftCardCode: z.string().optional(),
  giftCardAmount: z.union([z.string(), z.number()]).optional(),
  deliveryAddress: z
    .object({
      street: z.string().optional(),
      apartment: z.string().optional(),
      city: z.string().optional(),
      postalCode: z.string().optional(),
      instructions: z.string().optional(),
    })
    .optional(),
  items: z
    .array(
      z.object({
        menuItemId: z.string().min(1),
        name: z.string().optional(),
        quantity: z.number().int().min(1).max(99),
        modifiers: z
          .array(
            z.object({
              id: z.string(),
              name: z.string(),
              price: z.string(),
            })
          )
          .optional()
          .default([]),
        notes: z.string().optional(),
      })
    )
    .min(1, "At least one item is required"),
});

export function registerOnlineOrderingRoutes(
  app: Express,
  deps: {
    publicRateLimiter: RequestHandler;
    resolvePaymentMethods: (restaurantId: string) => Promise<Record<string, boolean>>;
    generateOrderNumber: () => string;
    generateDisplayNumber: (restaurantId: string) => Promise<number>;
  }
): void {
  // Public storefront menu by restaurant slug (no QR token required)
  app.get(
    "/api/online/:tenantSlug/menu",
    deps.publicRateLimiter,
    resolveTenantBySlug,
    async (req, res) => {
      try {
        const restaurant = req.restaurant;
        if (!restaurant || !restaurant.isActive) {
          return res.status(404).json({ error: "Restaurant not found or inactive" });
        }

        const restaurantId = restaurant.id;
        const onlineConfig = await resolveOnlineOrderingConfig(restaurantId);
        if (!onlineConfig.enabled) {
          return res.status(403).json({ error: "Online ordering is not enabled for this restaurant" });
        }

        const paymentMethods = await deps.resolvePaymentMethods(restaurantId);
        const activeMenus = await db
          .select()
          .from(menus)
          .where(and(eq(menus.restaurantId, restaurantId), eq(menus.isActive, true)))
          .orderBy(menus.sortOrder);

        const menuData = [];
        for (const menu of activeMenus) {
          const menuCategories = await db
            .select()
            .from(categories)
            .where(and(eq(categories.menuId, menu.id), eq(categories.isActive, true)))
            .orderBy(categories.sortOrder);

          const categoriesWithItems = [];
          for (const category of menuCategories) {
            const items = await db
              .select({
                id: menuItems.id,
                name: menuItems.name,
                description: menuItems.description,
                price: menuItems.price,
                imageUrl: menuItems.imageUrl,
                preparationTime: menuItems.preparationTime,
                allergens: menuItems.allergens,
                tags: menuItems.tags,
              })
              .from(menuItems)
              .where(
                and(
                  eq(menuItems.categoryId, category.id),
                  eq(menuItems.restaurantId, restaurantId),
                  eq(menuItems.isAvailable, true)
                )
              )
              .orderBy(menuItems.sortOrder);

            const itemsWithModifiers = await Promise.all(
              items.map(async (item) => {
                const links = await db
                  .select({ groupId: menuItemModifierGroups.modifierGroupId })
                  .from(menuItemModifierGroups)
                  .where(eq(menuItemModifierGroups.menuItemId, item.id));

                const groups =
                  links.length > 0
                    ? await db
                        .select()
                        .from(modifierGroups)
                        .where(
                          inArray(
                            modifierGroups.id,
                            links.map((l) => l.groupId)
                          )
                        )
                    : [];

                const groupsWithOptions = await Promise.all(
                  groups.map(async (group) => {
                    const options = await db
                      .select()
                      .from(modifiers)
                      .where(eq(modifiers.modifierGroupId, group.id));
                    return { ...group, options };
                  })
                );

                return { ...item, modifierGroups: groupsWithOptions };
              })
            );

            if (itemsWithModifiers.length > 0) {
              categoriesWithItems.push({ ...category, items: itemsWithModifiers });
            }
          }

          if (categoriesWithItems.length > 0) {
            menuData.push({ ...menu, categories: categoriesWithItems });
          }
        }

        res.json({
          restaurant: {
            id: restaurant.id,
            name: restaurant.name,
            slug: restaurant.slug,
            currency: restaurant.currency,
            taxRate: restaurant.taxRate,
            taxRateBasis: (restaurant as any).taxRateBasis,
            phone: restaurant.phone,
            address: restaurant.address,
          },
          onlineConfig,
          storeStatus: isStorefrontOpenAt(onlineConfig, new Date(), restaurant.timezone),
          paymentMethods,
          menus: menuData,
        });
      } catch (error) {
        console.error("Online storefront menu error:", error);
        res.status(500).json({ error: "Failed to load online storefront menu" });
      }
    }
  );

  // Public pickup/delivery checkout by restaurant slug
  app.post(
    "/api/online/:tenantSlug/orders",
    deps.publicRateLimiter,
    resolveTenantBySlug,
    async (req, res) => {
      try {
        const restaurant = req.restaurant;
        if (!restaurant || !restaurant.isActive) {
          return res.status(404).json({ error: "Restaurant not found or inactive" });
        }

        const parsed = onlineOrderSchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            error: "Invalid online order data",
            details: z.flattenError(parsed.error).fieldErrors,
          });
        }

        const orderData = parsed.data;
        const restaurantId = restaurant.id;
        const currencyCheck = validateImmutableTransactionCurrency(restaurant.currency, "restaurant");
        if (!currencyCheck.valid || !currencyCheck.currency || currencyCheck.decimals === undefined) {
          return res.status(400).json({
            error: currencyCheck.error || "Restaurant currency is invalid",
          });
        }
        const restCurrency = currencyCheck.currency;
        const decimals = currencyCheck.decimals;

        const onlineConfig = await resolveOnlineOrderingConfig(restaurantId);
        const caps = await getSchemaCapabilities();

        const itemIds = Array.from(new Set(orderData.items.map((i) => i.menuItemId)));
        const dbItems = await db
          .select()
          .from(menuItems)
          .where(and(eq(menuItems.restaurantId, restaurantId), inArray(menuItems.id, itemIds)));

        const dbItemMap = new Map(dbItems.map((i) => [i.id, i]));
        let subtotalMinor = BigInt(0);
        const processedItems: Array<Record<string, any>> = [];

        for (const item of orderData.items) {
          const dbItem = dbItemMap.get(item.menuItemId);
          if (!dbItem || !dbItem.isAvailable) {
            return res.status(400).json({
              error: `Menu item '${item.name || item.menuItemId}' is unavailable`,
            });
          }

          const parsedPrice = parseMonetaryInput(dbItem.price, {
            maxDecimals: decimals,
            allowNegative: false,
          });
          if (!parsedPrice.valid || parsedPrice.minorUnits === undefined) {
            return res.status(400).json({ error: `Invalid item price for ${dbItem.name}` });
          }

          let modifiersTotalMinor = BigInt(0);
          for (const mod of item.modifiers || []) {
            const parsedMod = parseMonetaryInput(mod.price || "0.00", {
              maxDecimals: decimals,
              allowNegative: false,
            });
            if (!parsedMod.valid || parsedMod.minorUnits === undefined) {
              return res.status(400).json({ error: `Invalid modifier price for ${mod.name}` });
            }
            modifiersTotalMinor += parsedMod.minorUnits;
          }

          const itemTotalMinor = (parsedPrice.minorUnits + modifiersTotalMinor) * BigInt(item.quantity);
          subtotalMinor += itemTotalMinor;

          processedItems.push({
            menuItemId: dbItem.id,
            name: dbItem.name,
            quantity: item.quantity,
            unitPrice: fromMinorUnits(parsedPrice.minorUnits, decimals),
            modifiersPrice: fromMinorUnits(modifiersTotalMinor, decimals),
            totalPrice: fromMinorUnits(itemTotalMinor, decimals),
            modifiers: item.modifiers || [],
            notes: item.notes,
            status: "pending",
          });
        }

        const taxBasis = resolveTaxRateBasis(restaurant);
        const taxAmountMinor = computeTaxAmount(subtotalMinor, restaurant.taxRate, taxBasis);

        const deliveryCheck = validateDeliveryAndComputeFee({
          orderType: orderData.orderType,
          subtotalMinor,
          taxAmountMinor,
          decimals,
          config: onlineConfig,
          deliveryAddress: orderData.deliveryAddress,
        });
        if (!deliveryCheck.ok) {
          return res.status(deliveryCheck.status).json({ error: deliveryCheck.error });
        }

        const payMethods = await deps.resolvePaymentMethods(restaurantId);
        const hasPaymentMethods = Object.values(payMethods).some(Boolean);
        if (hasPaymentMethods && !orderData.paymentMethod) {
          return res.status(400).json({ error: "Payment method selection is required" });
        }
        if (orderData.paymentMethod === "manual_card") {
          return res.status(400).json({
            error: "Manual terminal card payments cannot be submitted via online ordering",
          });
        }
        if (orderData.paymentMethod) {
          const methodMap: Record<string, boolean> = {
            cash: payMethods.cash || payMethods.counter,
            counter: payMethods.cash || payMethods.counter,
            card: payMethods.card || payMethods.stripe,
            stripe: payMethods.stripe || payMethods.card,
            paypal: payMethods.paypal,
            upi: payMethods.upi,
            razorpay: payMethods.razorpay,
          };
          if (!methodMap[orderData.paymentMethod]) {
            return res.status(400).json({
              error: `Payment method '${orderData.paymentMethod}' is not available for this restaurant`,
            });
          }
        }

        let linkedCustomerId: string | null = null;
        let linkedCustomerName: string | null = orderData.customerName;
        let linkedCustomerPhone: string | null = orderData.customerPhone || null;
        let linkedCustomerEmail: string | null = orderData.customerEmail || null;

        if (caps.hasOrderCustomerId && caps.hasCustomersTable) {
          const link = await resolveOrderCustomerLink(db, restaurantId, {
            customerId: orderData.customerId ?? null,
            customerName: orderData.customerName,
            customerPhone: orderData.customerPhone,
            customerEmail: orderData.customerEmail || null,
          });
          if (!link.ok) {
            return res.status(link.status).json({ error: link.error });
          }
          linkedCustomerId = link.customerId;
          linkedCustomerName = link.customerName;
          linkedCustomerPhone = link.customerPhone;
          linkedCustomerEmail = link.customerEmail;
        }

        const stockCheck = await withTransactionRetry((tx) =>
          validateOrderStockInTx(tx, { restaurantId, items: processedItems as any[] })
        );
        if (!stockCheck.allowed) {
          return res.status(409).json({
            error: "Some ordered items are currently out of stock",
            blockedItems: stockCheck.blockedItems,
          });
        }

        const orderNumber = deps.generateOrderNumber();
        const displayNumber = await deps.generateDisplayNumber(restaurantId);
        const timingCheck = resolveOnlineEstimatedReadyAt({
          scheduledFor: orderData.scheduledFor,
          config: onlineConfig,
          timezone: restaurant.timezone,
        });
        if (!timingCheck.ok) {
          return res.status(timingCheck.status).json({ error: timingCheck.error });
        }
        const estimatedReadyAt = timingCheck.estimatedReadyAt;

        const noteParts: string[] = [];
        if (orderData.notes?.trim()) noteParts.push(orderData.notes.trim());
        if (timingCheck.isScheduled) {
          noteParts.push(`Scheduled: ${estimatedReadyAt.toISOString()}`);
        }
        if (orderData.orderType === "delivery" && deliveryCheck.formattedAddress) {
          noteParts.push(
            `Delivery: ${deliveryCheck.formattedAddress} (Fee: ${deliveryCheck.deliveryFee})`
          );
        } else if (orderData.orderType === "pickup") {
          noteParts.push("Online Pickup");
        }

        const { order, appliedPromo } = await withTransactionRetry(async (tx) => {
          const [createdOrder] = await tx
            .insert(orders)
            .values({
              restaurantId,
              ...(caps.hasOrderCurrency ? { currency: restCurrency } : {}),
              ...(caps.hasOrderCustomerId ? { customerId: linkedCustomerId } : {}),
              tableId: null,
              qrTokenId: null,
              orderNumber,
              displayNumber,
              status: "pending",
              orderType: orderData.orderType,
              source: "online",
              subtotal: fromMinorUnits(subtotalMinor, decimals),
              taxAmount: fromMinorUnits(taxAmountMinor, decimals),
              total: fromMinorUnits(deliveryCheck.totalMinor, decimals),
              paidAmount: "0.00",
              customerName: linkedCustomerName,
              customerPhone: linkedCustomerPhone,
              customerEmail: linkedCustomerEmail,
              guestCount: 1,
              estimatedReadyAt,
              notes: noteParts.length > 0 ? noteParts.join(" | ") : null,
            } as any)
            .returning(getOrderColumns(caps));

          let finalOrder = createdOrder;
          let promoResult: { applied: boolean; name?: string; code?: string | null } = {
            applied: false,
          };

          if (caps.hasPromotionTables) {
            const resPromo = await applyOrderPromotionInTx(tx, {
              restaurantId,
              orderId: createdOrder.id,
              promoCode: orderData.promoCode,
              channel: "online",
              items: processedItems.map((i) => ({
                menuItemId: i.menuItemId,
                totalPrice: i.totalPrice,
              })),
              orderSubtotalMinor: subtotalMinor,
              maxOrderRedeemableMinor: deliveryCheck.totalMinor,
              timezone: restaurant.timezone,
              decimals,
            });
            if (resPromo.applied) {
              promoResult = resPromo;
              const newTotalMinor =
                deliveryCheck.totalMinor > resPromo.discountMinor
                  ? deliveryCheck.totalMinor - resPromo.discountMinor
                  : BigInt(0);
              const [discounted] = await tx
                .update(orders)
                .set({
                  discountAmount: fromMinorUnits(resPromo.discountMinor, decimals),
                  total: fromMinorUnits(newTotalMinor, decimals),
                  updatedAt: new Date(),
                })
                .where(eq(orders.id, createdOrder.id))
                .returning(getOrderColumns(caps));
              finalOrder = discounted;
            }
          }

          for (const item of processedItems) {
            await tx.insert(orderItems).values({
              orderId: finalOrder.id,
              ...item,
            } as any);
          }

          await tx.insert(orderStatusHistory).values({
            orderId: finalOrder.id,
            fromStatus: null,
            toStatus: "pending",
            notes: `Online ${orderData.orderType} order placed`,
          });

          if (orderData.paymentMethod) {
            const effectiveMethod =
              orderData.paymentMethod === "counter" ? "cash" : orderData.paymentMethod;
            const orderTotalAfterPromoMinor =
              parseMonetaryInput(finalOrder.total || "0.00", { maxDecimals: decimals, allowNegative: false })
                .minorUnits ?? BigInt(0);
            let remainingMinor = orderTotalAfterPromoMinor;

            if (orderData.giftCardCode && caps.hasGiftCardTables) {
              const reqGcMinor =
                orderData.giftCardAmount !== undefined && String(orderData.giftCardAmount).trim() !== ""
                  ? parseMonetaryInput(String(orderData.giftCardAmount), {
                      maxDecimals: decimals,
                      allowNegative: false,
                    }).minorUnits ?? null
                  : null;
              const gcRes = await redeemGiftCardInTx(tx, {
                restaurantId,
                code: orderData.giftCardCode,
                orderId: finalOrder.id,
                orderRemainingMinor: remainingMinor,
                requestedAmountMinor: reqGcMinor,
                currency: restCurrency,
                decimals,
                channel: "online",
                idempotencyKey: `order-gc-${finalOrder.id}`,
              });
              remainingMinor =
                remainingMinor > gcRes.redeemedMinor ? remainingMinor - gcRes.redeemedMinor : BigInt(0);
              const [paidOrder] = await tx
                .update(orders)
                .set({ paidAmount: gcRes.redeemedAmount, updatedAt: new Date() })
                .where(eq(orders.id, finalOrder.id))
                .returning(getOrderColumns(caps));
              finalOrder = paidOrder;
            }

            if (remainingMinor > BigInt(0)) {
              await tx.insert(payments).values({
                orderId: finalOrder.id,
                restaurantId,
                ...(caps.hasPaymentCurrency ? { currency: restCurrency } : {}),
                amount: fromMinorUnits(remainingMinor, decimals),
                method: effectiveMethod,
                status: "pending",
                processedAt: null,
                metadata: {
                  source: "online_order",
                  orderType: orderData.orderType,
                  deliveryFee: deliveryCheck.deliveryFee,
                  currency: restCurrency,
                },
              } as any);
            }
          } else if (orderData.giftCardCode && caps.hasGiftCardTables) {
            const orderTotalAfterPromoMinor =
              parseMonetaryInput(finalOrder.total || "0.00", { maxDecimals: decimals, allowNegative: false })
                .minorUnits ?? BigInt(0);
            const reqGcMinor =
              orderData.giftCardAmount !== undefined && String(orderData.giftCardAmount).trim() !== ""
                ? parseMonetaryInput(String(orderData.giftCardAmount), {
                    maxDecimals: decimals,
                    allowNegative: false,
                  }).minorUnits ?? null
                : null;
            const gcRes = await redeemGiftCardInTx(tx, {
              restaurantId,
              code: orderData.giftCardCode,
              orderId: finalOrder.id,
              orderRemainingMinor: orderTotalAfterPromoMinor,
              requestedAmountMinor: reqGcMinor,
              currency: restCurrency,
              decimals,
              channel: "online",
              idempotencyKey: `order-gc-${finalOrder.id}`,
            });
            const [paidOrder] = await tx
              .update(orders)
              .set({ paidAmount: gcRes.redeemedAmount, updatedAt: new Date() })
              .where(eq(orders.id, finalOrder.id))
              .returning(getOrderColumns(caps));
            finalOrder = paidOrder;
          }

          return { order: finalOrder, appliedPromo: promoResult };
        });

        const io = req.app.get("io") as SocketIOServer | undefined;
        if (io) {
          const label = orderData.orderType === "delivery" ? "Delivery" : "Pickup";
          io.to(getTenantRoom(restaurantId)).emit("order:created", {
            orderId: order.id,
            orderNumber: order.orderNumber,
            displayNumber: order.displayNumber,
            tableLabel: label,
            source: "online",
          });
          io.to(getKitchenRoom(restaurantId)).emit("order:new", {
            orderId: order.id,
            orderNumber: order.orderNumber,
            displayNumber: order.displayNumber,
            tableLabel: label,
            itemCount: processedItems.length,
          });
        }

        res.status(201).json({
          message: "Online order placed successfully",
          order,
          deliveryFee: deliveryCheck.deliveryFee,
          estimatedReadyAt,
          ...(appliedPromo?.applied ? { appliedPromotion: { name: appliedPromo.name, code: appliedPromo.code } } : {}),
        });
      } catch (error) {
        if (error instanceof PromoOrderError) {
          return res.status(error.status).json({ error: error.message });
        }
        if (error instanceof GiftCardError) {
          return res.status(error.status).json({ error: error.message });
        }
        console.error("Create online order error:", error);
        res.status(500).json({ error: "Failed to place online order" });
      }
    }
  );

  // Manager: get online ordering settings
  app.get(
    "/api/restaurants/:restaurantId/online-ordering/settings",
    authenticate,
    requireRestaurantAccess,
    requirePermission("settings:read"),
    async (req, res) => {
      try {
        const config = await resolveOnlineOrderingConfig(req.params.restaurantId);
        res.json({ config });
      } catch (error) {
        console.error("Get online ordering settings error:", error);
        res.status(500).json({ error: "Failed to load online ordering settings" });
      }
    }
  );

  // Manager: update online ordering settings
  app.put(
    "/api/restaurants/:restaurantId/online-ordering/settings",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("settings:update"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const schema = z.object({
          enabled: z.boolean(),
          pickupEnabled: z.boolean(),
          deliveryEnabled: z.boolean(),
          deliveryFee: z.union([z.string(), z.number()]),
          minDeliveryOrder: z.union([z.string(), z.number()]),
          estimatedPrepMinutes: z.coerce.number().int().min(5).max(180),
          operatingHoursEnabled: z.boolean().optional().default(false),
          openTime: z.string().regex(/^\d{1,2}:\d{2}$/).optional().default("09:00"),
          closeTime: z.string().regex(/^\d{1,2}:\d{2}$/).optional().default("22:00"),
          cutoffMinutesBeforeClose: z.coerce.number().int().min(0).max(180).optional().default(15),
          schedulingEnabled: z.boolean().optional().default(true),
        });

        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            error: "Invalid online ordering settings",
            details: z.flattenError(parsed.error).fieldErrors,
          });
        }

        const [rest] = await db
          .select({ currency: restaurants.currency })
          .from(restaurants)
          .where(eq(restaurants.id, restaurantId));
        const currCheck = validateImmutableTransactionCurrency(rest?.currency, "restaurant");
        const decimals = currCheck.decimals ?? 2;

        const feeParsed = parseMonetaryInput(String(parsed.data.deliveryFee), {
          maxDecimals: decimals,
          allowNegative: false,
        });
        const minParsed = parseMonetaryInput(String(parsed.data.minDeliveryOrder), {
          maxDecimals: decimals,
          allowNegative: false,
        });
        if (
          !feeParsed.valid ||
          feeParsed.minorUnits === undefined ||
          !minParsed.valid ||
          minParsed.minorUnits === undefined
        ) {
          return res.status(400).json({ error: "Delivery fee and minimum order must be valid non-negative amounts" });
        }

        const normalizedConfig: OnlineOrderingConfig = {
          enabled: parsed.data.enabled,
          pickupEnabled: parsed.data.pickupEnabled,
          deliveryEnabled: parsed.data.deliveryEnabled,
          deliveryFee: fromMinorUnits(feeParsed.minorUnits, decimals),
          minDeliveryOrder: fromMinorUnits(minParsed.minorUnits, decimals),
          estimatedPrepMinutes: parsed.data.estimatedPrepMinutes,
          operatingHoursEnabled: parsed.data.operatingHoursEnabled,
          openTime: parsed.data.openTime,
          closeTime: parsed.data.closeTime,
          cutoffMinutesBeforeClose: parsed.data.cutoffMinutesBeforeClose,
          schedulingEnabled: parsed.data.schedulingEnabled,
        };

        const [existing] = await db
          .select({ id: restaurantSettings.id })
          .from(restaurantSettings)
          .where(
            and(
              eq(restaurantSettings.restaurantId, restaurantId),
              eq(restaurantSettings.settingKey, "online_ordering_config")
            )
          );

        if (existing) {
          await db
            .update(restaurantSettings)
            .set({ settingValue: normalizedConfig, updatedAt: new Date() })
            .where(eq(restaurantSettings.id, existing.id));
        } else {
          await db.insert(restaurantSettings).values({
            restaurantId,
            settingKey: "online_ordering_config",
            settingValue: normalizedConfig,
          });
        }

        res.json({ message: "Online ordering settings updated", config: normalizedConfig });
      } catch (error) {
        console.error("Update online ordering settings error:", error);
        res.status(500).json({ error: "Failed to update online ordering settings" });
      }
    }
  );

  // Staff: pickup handoff or delivery dispatch for online orders (ready -> served)
  app.post(
    "/api/restaurants/:restaurantId/orders/:orderId/dispatch",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requireFeature("pos"),
    requirePermission("orders:update", "orders:update:status"),
    async (req, res) => {
      try {
        const { restaurantId, orderId } = req.params;
        const userId = req.user!.userId;
        const driverNote = typeof req.body?.notes === "string" ? req.body.notes.trim() : "";

        const result = await db.transaction(async (tx) => {
          const txCaps = await getSchemaCapabilities(tx);
          const orderCols = getOrderColumns(txCaps);

          const [order] = await tx
            .select(orderCols)
            .from(orders)
            .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)))
            .for("update");

          if (!order) {
            return { errorStatus: 404 as const, errorBody: { error: "Order not found" } };
          }

          if (!["pickup", "delivery"].includes(order.orderType || "") && order.source !== "online") {
            return {
              errorStatus: 400 as const,
              errorBody: { error: "Only pickup or delivery orders can be dispatched" },
            };
          }

          if (order.status === "served") {
            return { updatedOrder: order, alreadyDispatched: true };
          }

          if (order.status !== "ready") {
            return {
              errorStatus: 400 as const,
              errorBody: { error: `Order must be ready before dispatch/handoff (current: ${order.status})` },
            };
          }

          const now = new Date();
          const existingItems = await tx
            .select({ id: orderItems.id, status: orderItems.status })
            .from(orderItems)
            .where(eq(orderItems.orderId, orderId));

          const servableIds = existingItems
            .filter((i) => !["cancelled", "served"].includes(i.status || ""))
            .map((i) => i.id);

          if (servableIds.length > 0) {
            await tx
              .update(orderItems)
              .set({ status: "served", servedAt: now, updatedAt: now })
              .where(and(eq(orderItems.orderId, orderId), inArray(orderItems.id, servableIds)));
          }

          const [updatedOrder] = await tx
            .update(orders)
            .set({ status: "served", updatedAt: now })
            .where(eq(orders.id, orderId))
            .returning(orderCols);

          const defaultNote =
            order.orderType === "delivery"
              ? "Dispatched for delivery"
              : "Handed off for pickup";
          await tx.insert(orderStatusHistory).values({
            orderId,
            userId,
            fromStatus: "ready",
            toStatus: "served",
            notes: driverNote ? `${defaultNote}: ${driverNote}` : defaultNote,
          });

          return { updatedOrder, alreadyDispatched: false };
        });

        if ("errorStatus" in result && result.errorStatus) {
          return res.status(result.errorStatus).json(result.errorBody);
        }

        const io = app.get("io") as SocketIOServer | undefined;
        if (io && result.updatedOrder && !result.alreadyDispatched) {
          const payload = {
            orderId,
            fromStatus: "ready",
            toStatus: "served",
            displayNumber: result.updatedOrder.displayNumber,
          };
          io.to(getTenantRoom(restaurantId)).emit("order:status-changed", payload);
          io.to(getKitchenRoom(restaurantId)).emit("order:status-changed", payload);
          io.to(getOrderRoom(orderId)).emit("order:status-changed", payload);
        }

        res.json({
          message:
            result.updatedOrder?.orderType === "delivery"
              ? "Order dispatched for delivery"
              : "Order handed off for pickup",
          order: result.updatedOrder,
        });
      } catch (error) {
        console.error("Online order dispatch error:", error);
        res.status(500).json({ error: "Failed to dispatch order" });
      }
    }
  );

  // Manager/staff: online pickup vs delivery analytics
  app.get(
    "/api/restaurants/:restaurantId/online-ordering/analytics",
    authenticate,
    requireRestaurantAccess,
    requirePermission("orders:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const parsedDays = Number(req.query.days);
        const days =
          Number.isFinite(parsedDays) && parsedDays >= 1 && parsedDays <= 365
            ? Math.floor(parsedDays)
            : 30;
        const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

        const [rest] = await db
          .select({ currency: restaurants.currency })
          .from(restaurants)
          .where(eq(restaurants.id, restaurantId));
        const currCheck = validateImmutableTransactionCurrency(rest?.currency, "restaurant");
        const decimals = currCheck.decimals ?? 2;

        const rows = await db
          .select({
            orderType: orders.orderType,
            status: orders.status,
            total: orders.total,
            notes: orders.notes,
          })
          .from(orders)
          .where(
            and(
              eq(orders.restaurantId, restaurantId),
              eq(orders.source, "online"),
              gte(orders.createdAt, since)
            )
          );

        const analytics = computeOnlineOrderingAnalytics(rows, decimals);
        res.json({ days, currency: currCheck.currency || rest?.currency || "USD", analytics });
      } catch (error) {
        console.error("Online ordering analytics error:", error);
        res.status(500).json({ error: "Failed to load online ordering analytics" });
      }
    }
  );
}
