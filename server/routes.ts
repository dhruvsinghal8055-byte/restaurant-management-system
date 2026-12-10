import express, { type Express } from "express";
import os from "node:os";
import { type Server } from "http";
import { Server as SocketIOServer } from "socket.io";
import { db, pool, testConnection, withTransactionRetry } from "./db";
import {
  canManageTableAssignments,
  emitTenantEvent,
  registerWaiterRoutes,
  validateRestaurantStaffMember,
} from "./waiter-routes";
import { registerKdsRoutes, userHasFullOrderUpdatePermission } from "./kds-routes";
import { registerOnlineOrderingRoutes } from "./online-ordering-routes";
import { registerReportingRoutes } from "./reporting-routes";
import { registerReservationRoutes } from "./reservation-routes";
import { registerStaffSchedulingRoutes } from "./staff-scheduling-routes";
import { registerOrganizationRoutes } from "./organization-routes";
import { registerPromotionsRoutes } from "./promotions-routes";
import { applyOrderPromotionInTx, PromoOrderError } from "./promotions-service";
import { registerGiftCardRoutes } from "./gift-cards-routes";
import { GiftCardError, redeemGiftCardInTx } from "./gift-cards-service";
import { registerAdvancedBillingRoutes } from "./advanced-billing-routes";
import { inferItemCourse, ITEM_PREP_STATUSES, normalizeKitchenStation, type ItemPrepStatus } from "@shared/kds";
import { registerCrmRoutes, resolveOrderCustomerLink } from "./crm-routes";
import { registerLoyaltyRoutes } from "./loyalty-routes";
import { registerEngagementRoutes } from "./engagement-routes";
import { registerReorderingRoutes } from "./inventory/reordering-routes";
import { registerBatchRoutes } from "./inventory/batch-routes";
import { registerPrepRoutes } from "./inventory/prep-routes";
import { registerInventoryM4Routes } from "./inventory/m4-routes";
import { StockGuardError, validateOrderStockInTx } from "./inventory/controls-and-analytics";
import { syncExpiryAlertsInTx } from "./inventory/batches";
import {
  awardPointsForCompletedOrder,
  LoyaltyError,
  redeemPointsForOrder,
  reversePointsForCancellation,
  reversePointsForRefund,
} from "./loyalty-service";
import {
  getSchemaCapabilities,
  getRestaurantColumns,
  getRestaurantTaxColumns,
  getOrderColumns,
  getPaymentColumns,
  getInventoryItemColumns,
  getInventoryTransactionColumns,
  validateImmutableTransactionCurrency,
  extractAndValidateIdempotencyKey,
} from "./db-compat";
import { log } from "./log";
import bcrypt from "bcryptjs";
import rateLimit from "express-rate-limit";
import { eq, and, isNull, gt, gte, sql, or, notInArray, inArray } from "drizzle-orm";
import {
  users,
  restaurants,
  restaurantUsers,
  roles,
  refreshTokens,
  loginSchema,
  restaurantDomains,
  restaurantFeatureAllowlist,
  restaurantSettings,
  adminAuditLogs,
  menus,
  categories,
  menuItems,
  modifierGroups,
  modifiers,
  menuItemModifierGroups,
  diningTables,
  qrTokens,
  orders,
  orderItems,
  orderStatusHistory,
  payments,
  orderRefunds,
  splitSessions,
  splitShares,
  splitSharePayments,
  inventoryItems,
  inventoryTransactions,
  inventoryAlerts,
  menuItemRecipes,
  suppliers,
  purchaseOrders,
  purchaseOrderItems,
  purchaseOrderReceipts,
  stocktakeSessions,
  stocktakeItems,
} from "@shared/schema";
import {
  generateAccessToken,
  generateRefreshToken,
  verifyRefreshToken,
  generateTokenPair,
  AccessTokenPayload,
} from "./auth/jwt";
import {
  authenticate,
  optionalAuth,
  requireSuperAdmin,
  requireRestaurantAccess,
  requireActiveRestaurant,
  requirePermission,
  requireRole,
  resolveTenantBySlug,
  resolveTenantByDomain,
  resolveTenantFromToken,
  loadFullUser,
} from "./auth/middleware";
import {
  requireFeature,
  requireSoftToggle,
  requirePaymentMethodEnabled,
  requireFeatureAndSoftToggle,
  getRestaurantFeatures,
  clearFeatureCache,
  checkFeature,
} from "./auth/feature-gating";
import { createAuditLog, AUDIT_ACTIONS } from "./auth/audit";
import { resolveEffectivePermissions } from "./auth/roles";
import { getRevenueReport, type RevenueReportOptions } from "./reports";
import {
  authenticateSocket,
  canJoinTenantRoom,
  canJoinKitchenRoom,
  canJoinOrderRoom,
  getOrderRoom,
  getTenantRoom,
  getKitchenRoom,
  getCustomerRoom,
  generateCustomerTrackingToken,
  SocketData,
} from "./auth/socket-auth";
import { z } from "zod";
import { desc } from "drizzle-orm";
import multer from "multer";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import {
  verifyStripeWebhookSignature,
  verifyStripePaymentIntent,
  verifyPayPalCapture,
  validateManualTerminalPayment,
  registerMockPaymentIntent,
  registerMockPayPalCapture,
  getMockStripeCredentials,
  getMockPayPalCredentials,
  setMockStripeCredentials,
  setMockPayPalCredentials,
  getMockRazorpayCredentials,
  setMockRazorpayCredentials,
  clearMockGateways,
} from "./payments/gateway-verification";
import {
  encryptProviderCredentials,
  decryptProviderCredentials,
  maskProviderCredentials,
} from "./payments/credentials-crypto";
import {
  isConfirmedInventoryStatus,
  parseStockUnits,
  insertInventoryTransactionCompat,
  syncInventoryAlertsInTx,
  deductInventoryForOrder,
  deductAddedOrderItems,
  syncUpdatedOrderItemInventory,
  restoreDeletedOrderItemInventory,
  restoreInventoryForOrder,
} from "./inventory/deduction";
import {
  PurchasingError,
  buildPurchaseOrderLines,
  generatePoNumber,
  receivePurchaseOrderInTx,
} from "./inventory/purchasing";
import {
  WasteError,
  queryWasteLogsAndSummary,
  recordWasteInTx,
} from "./inventory/waste";
import {
  StocktakeError,
  approveStocktakeInTx,
  cancelStocktakeInTx,
  generateStocktakeNumber,
  hasStocktakeApprovalAuthority,
  recordStocktakeCountsInTx,
  submitStocktakeInTx,
} from "./inventory/stocktake";
import {
  InventoryReportError,
  REPORT_CSV_SECTIONS,
  buildValuationCsv,
  getInventoryValuationReport,
  type ReportCsvSection,
} from "./inventory/valuation-reporting";
import {
  parseMonetaryInput,
  fromMinorUnits,
  toMinorUnits,
  computeTaxAmount,
  calculateEqualSplit,
  roundHalfUp,
  resolveTaxRateBasis,
} from "../shared/math";
import {
  getCurrencyConfig,
  formatCurrency,
  getCurrencySymbol,
  getCurrencyMinorUnitDecimals,
} from "../shared/currency";


export type ProviderConfigStatus = "not_configured" | "credentials_configured" | "verification_required" | "active" | "disabled";

export interface RestaurantPaymentConfig {
  cashPaymentsEnabled: boolean;
  onlinePaymentsEnabled: boolean;
  stripeEnabled: boolean;
  razorpayEnabled: boolean;
  paypalEnabled: boolean;
  upiEnabled: boolean;
  providers: {
    stripe: {
      status: ProviderConfigStatus;
      configured: boolean;
      enabled: boolean;
      mode?: string;
      publishableKey?: string;
    };
    razorpay: {
      status: ProviderConfigStatus;
      configured: boolean;
      enabled: boolean;
      keyId?: string;
    };
    paypal: {
      status: ProviderConfigStatus;
      configured: boolean;
      enabled: boolean;
      mode?: string;
    };
    upi: {
      status: ProviderConfigStatus;
      configured: boolean;
      enabled: boolean;
      supportedProvider?: "razorpay" | "stripe";
    };
    cash: {
      status: "active" | "disabled";
      configured: boolean;
      enabled: boolean;
    };
  };
}

async function getRestaurantPaymentCredentials(
  restaurantId: string,
  provider: "stripe" | "paypal" | "razorpay"
): Promise<any | null> {
  if (provider === "stripe") {
    const mock = getMockStripeCredentials(restaurantId);
    if (mock) {
      return {
        ...mock,
        mode: mock.mode || (mock.secretKey?.startsWith("sk_live_") ? "live" : "test"),
      };
    }
  }
  if (provider === "paypal") {
    const mock = getMockPayPalCredentials(restaurantId);
    if (mock) return mock;
  }
  if (provider === "razorpay") {
    const mock = getMockRazorpayCredentials(restaurantId);
    if (mock) return mock;
  }

  const settingKey = `${provider}_credentials`;
  const [setting] = await db
    .select()
    .from(restaurantSettings)
    .where(
      and(
        eq(restaurantSettings.restaurantId, restaurantId),
        eq(restaurantSettings.settingKey, settingKey)
      )
    );

  if (setting?.settingValue && typeof setting.settingValue === "object") {
    const decrypted = decryptProviderCredentials(setting.settingValue, { restaurantId, provider });
    if (!decrypted) return null;
    const creds = { ...decrypted };
    if (!creds.mode && provider === "stripe") {
      if (creds.secretKey?.startsWith("sk_live_")) creds.mode = "live";
      else if (creds.secretKey?.startsWith("sk_test_")) creds.mode = "test";
    }
    return creds;
  }
  if (provider === "stripe" && process.env.STRIPE_SECRET_KEY) {
    const key = process.env.STRIPE_SECRET_KEY;
    const mode = process.env.STRIPE_MODE || (key.startsWith("sk_live_") ? "live" : key.startsWith("sk_test_") ? "test" : undefined);
    return {
      secretKey: key,
      publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || "",
      webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || "",
      mode,
    };
  }
  if (provider === "paypal" && process.env.PAYPAL_CLIENT_ID && process.env.PAYPAL_CLIENT_SECRET) {
    return {
      clientId: process.env.PAYPAL_CLIENT_ID,
      clientSecret: process.env.PAYPAL_CLIENT_SECRET,
      mode: process.env.PAYPAL_MODE || "sandbox",
    };
  }
  if (provider === "razorpay" && process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) {
    return {
      keyId: process.env.RAZORPAY_KEY_ID,
      keySecret: process.env.RAZORPAY_KEY_SECRET,
    };
  }
  return null;
}

export async function getRestaurantPaymentConfig(restaurantId: string): Promise<RestaurantPaymentConfig> {
  const settings = await db
    .select()
    .from(restaurantSettings)
    .where(eq(restaurantSettings.restaurantId, restaurantId));

  const settingsMap: Record<string, unknown> = {};
  for (const s of settings) {
    settingsMap[s.settingKey] = s.settingValue;
  }

  const featureRows = await db
    .select()
    .from(restaurantFeatureAllowlist)
    .where(eq(restaurantFeatureAllowlist.restaurantId, restaurantId));
  const features: Record<string, boolean> = {};
  for (const f of featureRows) {
    const isExpired = f.expiresAt && f.expiresAt < new Date();
    features[f.featureKey] = (f.isEnabled ?? false) && !isExpired;
  }

  const stripeCreds = await getRestaurantPaymentCredentials(restaurantId, "stripe");
  const paypalCreds = await getRestaurantPaymentCredentials(restaurantId, "paypal");
  const razorpayCreds = await getRestaurantPaymentCredentials(restaurantId, "razorpay");

  const stripeConfigured = Boolean(stripeCreds?.secretKey && (stripeCreds?.publishableKey || stripeCreds?.secretKey));
  const paypalConfigured = Boolean(paypalCreds?.clientId && paypalCreds?.clientSecret);
  const razorpayConfigured = Boolean(razorpayCreds?.keyId && razorpayCreds?.keySecret);
  const upiConfigured = Boolean(razorpayConfigured || stripeConfigured);

  // Cash Payments: default to true unless explicitly toggled off
  const cashPaymentsEnabled = settingsMap.cash_payments_enabled !== undefined
    ? (settingsMap.cash_payments_enabled === "true" || settingsMap.cash_payments_enabled === true)
    : (settingsMap.counter_payments_enabled !== undefined
        ? (settingsMap.counter_payments_enabled === "true" || settingsMap.counter_payments_enabled === true)
        : true);

  // Online Payments Master Toggle:
  // For new restaurants: defaults to false (CASH-ONLY mode by default!)
  // For existing Flying Fork: if legacy payment_methods had card/paypal, preserve true
  let defaultOnline = false;
  const legacyMethods = (settingsMap.payment_methods as any)?.enabled_methods;
  if (Array.isArray(legacyMethods) && (legacyMethods.includes("card") || legacyMethods.includes("paypal"))) {
    defaultOnline = true; // Preserves Flying Fork's legacy seeded setting
  }

  const onlinePaymentsEnabled = settingsMap.online_payments_enabled !== undefined
    ? (settingsMap.online_payments_enabled === "true" || settingsMap.online_payments_enabled === true)
    : defaultOnline;

  // Individual provider toggles: default to false unless explicitly configured & enabled
  // For legacy Flying Fork with payment_methods containing card/paypal, default enabled=true
  const stripeEnabled = settingsMap.stripe_enabled !== undefined
    ? (settingsMap.stripe_enabled === "true" || settingsMap.stripe_enabled === true)
    : (Array.isArray(legacyMethods) && legacyMethods.includes("card"));

  const paypalEnabled = settingsMap.paypal_enabled !== undefined
    ? (settingsMap.paypal_enabled === "true" || settingsMap.paypal_enabled === true)
    : (Array.isArray(legacyMethods) && legacyMethods.includes("paypal"));

  const razorpayEnabled = settingsMap.razorpay_enabled !== undefined
    ? (settingsMap.razorpay_enabled === "true" || settingsMap.razorpay_enabled === true)
    : false;

  const upiEnabled = settingsMap.upi_enabled !== undefined
    ? (settingsMap.upi_enabled === "true" || settingsMap.upi_enabled === true)
    : false;

  const calcStatus = (
    configured: boolean,
    enabled: boolean,
    masterOnline: boolean,
    platformAllowed: boolean
  ): ProviderConfigStatus => {
    if (!configured) return "not_configured";
    if (!platformAllowed) return "disabled";
    if (masterOnline && enabled) return "active";
    if (enabled && !masterOnline) return "disabled";
    return "disabled";
  };

  return {
    cashPaymentsEnabled,
    onlinePaymentsEnabled,
    stripeEnabled,
    razorpayEnabled,
    paypalEnabled,
    upiEnabled,
    providers: {
      stripe: {
        status: calcStatus(stripeConfigured, stripeEnabled, onlinePaymentsEnabled, features.stripe_payments !== false),
        configured: stripeConfigured,
        enabled: stripeEnabled,
        mode: stripeCreds?.mode,
        publishableKey: stripeCreds?.publishableKey ? "••••" + stripeCreds.publishableKey.slice(-4) : undefined,
      },
      paypal: {
        status: calcStatus(paypalConfigured, paypalEnabled, onlinePaymentsEnabled, features.paypal_payments !== false),
        configured: paypalConfigured,
        enabled: paypalEnabled,
        mode: paypalCreds?.mode,
      },
      razorpay: {
        status: calcStatus(razorpayConfigured, razorpayEnabled, onlinePaymentsEnabled, features.razorpay_payments !== false),
        configured: razorpayConfigured,
        enabled: razorpayEnabled,
        keyId: razorpayCreds?.keyId ? "••••" + razorpayCreds.keyId.slice(-4) : undefined,
      },
      upi: {
        status: calcStatus(upiConfigured, upiEnabled, onlinePaymentsEnabled, true),
        configured: upiConfigured,
        enabled: upiEnabled,
        supportedProvider: razorpayConfigured ? "razorpay" : stripeConfigured ? "stripe" : undefined,
      },
      cash: {
        status: cashPaymentsEnabled ? "active" : "disabled",
        configured: true,
        enabled: cashPaymentsEnabled,
      },
    },
  };
}

async function buildPaymentMethods(
  restaurantId: string,
  _features?: Record<string, boolean>
): Promise<Record<string, boolean>> {
  const config = await getRestaurantPaymentConfig(restaurantId);
  const isOnline = config.onlinePaymentsEnabled;

  return {
    cash: config.cashPaymentsEnabled,
    counter: config.cashPaymentsEnabled,
    card: isOnline && config.stripeEnabled && config.providers.stripe.configured,
    stripe: isOnline && config.stripeEnabled && config.providers.stripe.configured,
    paypal: isOnline && config.paypalEnabled && config.providers.paypal.configured,
    razorpay: isOnline && config.razorpayEnabled && config.providers.razorpay.configured,
    upi: isOnline && config.upiEnabled && config.providers.upi.configured,
  };
}

async function resolvePaymentMethods(restaurantId: string): Promise<Record<string, boolean>> {
  return buildPaymentMethods(restaurantId);
}

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {

  // ============================================================================
  // File Upload Setup
  // ============================================================================
  const uploadsDir = process.env.VERCEL
    ? path.join(os.tmpdir(), "uploads")
    : path.resolve(process.cwd(), "uploads");
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadsDir),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname);
      const uniqueName = `${Date.now()}-${crypto.randomBytes(8).toString("hex")}${ext}`;
      cb(null, uniqueName);
    },
  });

  const upload = multer({
    storage,
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      const allowed = ["image/jpeg", "image/png", "image/webp", "image/gif"];
      if (allowed.includes(file.mimetype)) {
        cb(null, true);
      } else {
        cb(new Error("Only JPEG, PNG, WebP, and GIF images are allowed"));
      }
    },
  });

  app.use("/uploads", (req, res, next) => {
    const ext = path.extname(req.path).toLowerCase();
    const allowedExts = [".jpg", ".jpeg", ".png", ".webp", ".gif"];
    if (!allowedExts.includes(ext)) {
      return res.status(403).json({ error: "Forbidden" });
    }
    res.setHeader("X-Content-Type-Options", "nosniff");
    next();
  }, express.static(uploadsDir));

  app.post(
    "/api/upload",
    authenticate,
    upload.single("image"),
    (req, res) => {
      if (!req.file) {
        return res.status(400).json({ error: "No image file provided" });
      }
      const imageUrl = `/uploads/${req.file.filename}`;
      res.json({ imageUrl });
    }
  );

  // ============================================================================
  // Socket.IO Setup
  // ============================================================================
  const io = new SocketIOServer(httpServer, {
    cors: {
      origin: process.env.CORS_ORIGIN
        ? process.env.CORS_ORIGIN.split(",").map((s) => s.trim()).filter(Boolean)
        : "*",
      methods: ["GET", "POST"]
    },
    path: "/socket.io"
  });

  io.on("connection", async (socket) => {
    log(`Socket connected: ${socket.id}`, "socket.io");

    const socketData = await authenticateSocket(socket);
    if (socketData) {
      (socket as any).data = socketData;
      log(`Socket ${socket.id} authenticated as ${socketData.type}`, "socket.io");

      if (socketData.type === "customer") {
        socket.join(getOrderRoom(socketData.orderId));
        socket.join(getCustomerRoom(socketData.restaurantId));
        log(`Customer socket ${socket.id} joined order:${socketData.orderId}`, "socket.io");
      }
    }

    socket.on("join-tenant", (tenantId: string) => {
      const data = (socket as any).data as SocketData | undefined;
      if (!data) {
        socket.emit("error", { message: "Authentication required for tenant room" });
        return;
      }
      if (!canJoinTenantRoom(data, tenantId)) {
        socket.emit("error", { message: "Not authorized for this restaurant" });
        return;
      }
      socket.join(getTenantRoom(tenantId));
      log(`Socket ${socket.id} joined tenant: ${tenantId}`, "socket.io");
    });

    socket.on("join-kitchen", (tenantId: string) => {
      const data = (socket as any).data as SocketData | undefined;
      if (!data) {
        socket.emit("error", { message: "Authentication required for kitchen room" });
        return;
      }
      if (!canJoinKitchenRoom(data, tenantId)) {
        socket.emit("error", { message: "Not authorized for kitchen access" });
        return;
      }
      socket.join(getKitchenRoom(tenantId));
      log(`Socket ${socket.id} joined kitchen: ${tenantId}`, "socket.io");
    });

    socket.on("join-order", async (orderId: string) => {
      const data = (socket as any).data as SocketData | undefined;
      const order = await db
        .select({ restaurantId: orders.restaurantId })
        .from(orders)
        .where(eq(orders.id, orderId))
        .limit(1);

      if (order.length === 0) {
        socket.emit("error", { message: "Order not found" });
        return;
      }

      if (data && canJoinOrderRoom(data, orderId, order[0].restaurantId)) {
        socket.join(getOrderRoom(orderId));
        log(`Socket ${socket.id} joined order: ${orderId}`, "socket.io");
      } else {
        socket.emit("error", { message: "Not authorized for this order" });
      }
    });

    socket.on("disconnect", () => {
      log(`Socket disconnected: ${socket.id}`, "socket.io");
    });
  });

  app.set("io", io);

  // Apply domain-based tenant resolution globally
  app.use(resolveTenantByDomain);

  // ============================================================================
  // Health & Status Endpoints
  // ============================================================================

  app.get("/api/health", async (_req, res) => {
    const uptime = process.uptime();
    const memoryUsage = process.memoryUsage();

    res.json({
      status: "healthy",
      timestamp: new Date().toISOString(),
      uptime: `${Math.floor(uptime / 60)} minutes, ${Math.floor(uptime % 60)} seconds`,
      memory: {
        heapUsed: `${Math.round(memoryUsage.heapUsed / 1024 / 1024)} MB`,
        heapTotal: `${Math.round(memoryUsage.heapTotal / 1024 / 1024)} MB`,
        rss: `${Math.round(memoryUsage.rss / 1024 / 1024)} MB`,
      },
      environment: process.env.NODE_ENV || "development",
    });
  });

  app.get("/api/health/db", async (_req, res) => {
    const result = await testConnection();

    if (result.success) {
      res.json({
        status: "connected",
        message: result.message,
        timestamp: new Date().toISOString(),
      });
    } else {
      res.status(503).json({
        status: "disconnected",
        message: result.message,
        timestamp: new Date().toISOString(),
      });
    }
  });

  app.get("/api", (_req, res) => {
    res.json({
      name: "Restaurant POS + QR Ordering API",
      version: "1.0.0",
      description: "Multi-tenant restaurant management SaaS",
      endpoints: {
        health: "/api/health",
        healthDb: "/api/health/db",
        auth: {
          login: "POST /api/auth/login",
          logout: "POST /api/auth/logout",
          refresh: "POST /api/auth/refresh",
          me: "GET /api/auth/me",
        },
        admin: {
          restaurants: "GET /api/admin/restaurants",
          users: "GET /api/admin/users",
        },
        restaurant: {
          staff: "GET /api/restaurants/:restaurantId/staff",
          menu: "GET /api/:tenantSlug/menu",
          orders: "GET /api/:tenantSlug/orders",
          tables: "GET /api/:tenantSlug/tables",
        },
      },
      documentation: "See README.md for API documentation",
    });
  });

  // ============================================================================
  // Authentication Endpoints
  // ============================================================================

  // Login - returns access + refresh tokens
  app.post("/api/auth/login", async (req, res) => {
    try {
      const validation = loginSchema.safeParse(req.body);
      if (!validation.success) {
        return res.status(400).json({
          error: "Validation Error",
          message: validation.error.issues[0]?.message || "Invalid input"
        });
      }

      const { email, password } = validation.data;

      // Find user
      const [user] = await db
        .select()
        .from(users)
        .where(eq(users.email, email.toLowerCase()))
        .limit(1);

      if (!user) {
        return res.status(401).json({
          error: "Unauthorized",
          message: "Invalid email or password"
        });
      }

      if (!user.isActive) {
        return res.status(403).json({
          error: "Forbidden",
          message: "Account is deactivated"
        });
      }

      // Verify password
      const isValidPassword = await bcrypt.compare(password, user.password);
      if (!isValidPassword) {
        return res.status(401).json({
          error: "Unauthorized",
          message: "Invalid email or password"
        });
      }

      // Get user's restaurant association (if any)
      let restaurantContext: {
        restaurantId?: string;
        restaurantName?: string;
        roleId?: string;
        roleName?: string;
        permissions?: string[];
        features?: Record<string, boolean>;
      } = {};

      if (!user.isSuperAdmin) {
        const [restaurantUser] = await db
          .select({
            restaurantUser: restaurantUsers,
            role: roles,
            restaurant: restaurants,
          })
          .from(restaurantUsers)
          .innerJoin(roles, eq(restaurantUsers.roleId, roles.id))
          .innerJoin(restaurants, eq(restaurantUsers.restaurantId, restaurants.id))
          .where(and(
            eq(restaurantUsers.userId, user.id),
            eq(restaurantUsers.isActive, true),
            eq(restaurants.isActive, true)
          ))
          .limit(1);

        if (restaurantUser) {
          // Check if restaurant is suspended
          if (restaurantUser.restaurant.isSuspended) {
            return res.status(403).json({
              error: "Restaurant Suspended",
              message: "This restaurant has been suspended. Please contact support.",
              status: "suspended",
            });
          }

          // Check if restaurant subscription has expired
          if (restaurantUser.restaurant.subscriptionEndAt &&
            new Date(restaurantUser.restaurant.subscriptionEndAt) < new Date()) {
            return res.status(403).json({
              error: "Subscription Expired",
              message: "Your restaurant subscription has expired. Please contact your administrator to renew.",
              status: "expired",
            });
          }

          // Get features for this restaurant
          const featureList = await db
            .select()
            .from(restaurantFeatureAllowlist)
            .where(eq(restaurantFeatureAllowlist.restaurantId, restaurantUser.restaurant.id));

          const features = featureList.reduce((acc, f) => ({
            ...acc,
            [f.featureKey]: f.isEnabled ?? false
          }), {} as Record<string, boolean>);

          restaurantContext = {
            restaurantId: restaurantUser.restaurant.id,
            restaurantName: restaurantUser.restaurant.name,
            roleId: restaurantUser.role.id,
            roleName: restaurantUser.role.name,
            permissions: resolveEffectivePermissions(
              restaurantUser.role.name,
              restaurantUser.role.permissions as string[]
            ),
            features,
          };
        }
      }

      // Revoke all existing refresh tokens for this user (single active session)
      await db
        .update(refreshTokens)
        .set({ revokedAt: new Date() })
        .where(and(
          eq(refreshTokens.userId, user.id),
          isNull(refreshTokens.revokedAt)
        ));

      // Generate tokens
      const accessPayload: AccessTokenPayload = {
        userId: user.id,
        email: user.email,
        isSuperAdmin: user.isSuperAdmin || false,
        ...restaurantContext,
      };

      const { token: accessToken, expiresAt: accessExpiresAt } = generateAccessToken(accessPayload);
      const { token: refreshToken, tokenId, expiresAt: refreshExpiresAt } = generateRefreshToken(user.id);

      // Store refresh token
      await db.insert(refreshTokens).values({
        tokenId,
        userId: user.id,
        restaurantId: restaurantContext.restaurantId || null,
        expiresAt: refreshExpiresAt,
      });

      // Update last login
      await db
        .update(users)
        .set({ lastLoginAt: new Date() })
        .where(eq(users.id, user.id));

      // Set refresh token as HTTP-only cookie for security
      res.cookie("refreshToken", refreshToken, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
        path: "/",
      });

      // Set non-httpOnly session indicator cookie so frontend distinguishes logged-in vs clean load
      res.cookie("has_session", "1", {
        httpOnly: false,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
        path: "/",
      });

      const paymentMethods = restaurantContext.restaurantId
        ? await buildPaymentMethods(restaurantContext.restaurantId, restaurantContext.features || {})
        : { cash: false, counter: false, card: false, stripe: false, paypal: false };

      res.json({
        accessToken,
        accessTokenExpiresAt: accessExpiresAt.toISOString(),
        user: {
          id: user.id,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          isSuperAdmin: user.isSuperAdmin,
          ...restaurantContext,
          paymentMethods,
        },
      });
    } catch (error) {
      console.error("Login error:", error);
      res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to process login"
      });
    }
  });

  // Refresh token - exchange refresh token for new access token with rotation
  app.post("/api/auth/refresh", async (req, res) => {
    try {
      // Try to get refresh token from cookie first, then from body
      const token = req.cookies?.refreshToken || req.body?.refreshToken;

      if (!token) {
        res.clearCookie("refreshToken", { path: "/" });
        res.clearCookie("has_session", { path: "/" });
        return res.status(401).json({
          error: "Unauthorized",
          message: "No refresh token provided"
        });
      }

      const payload = verifyRefreshToken(token);
      if (!payload) {
        res.clearCookie("refreshToken", { path: "/" });
        res.clearCookie("has_session", { path: "/" });
        return res.status(401).json({
          error: "Unauthorized",
          message: "Invalid refresh token"
        });
      }

      // Find token in database
      const [storedToken] = await db
        .select()
        .from(refreshTokens)
        .where(and(
          eq(refreshTokens.tokenId, payload.tokenId),
          eq(refreshTokens.userId, payload.userId)
        ))
        .limit(1);

      if (!storedToken) {
        res.clearCookie("refreshToken", { path: "/" });
        res.clearCookie("has_session", { path: "/" });
        return res.status(401).json({
          error: "Unauthorized",
          message: "Refresh token expired or revoked"
        });
      }

      // Check if expired
      if (new Date(storedToken.expiresAt) <= new Date()) {
        res.clearCookie("refreshToken", { path: "/" });
        res.clearCookie("has_session", { path: "/" });
        return res.status(401).json({
          error: "Unauthorized",
          message: "Refresh token expired"
        });
      }

      // Concurrent request tolerance: 30-second grace window for recently rotated tokens
      const isAlreadyRevoked = storedToken.revokedAt !== null;
      if (isAlreadyRevoked) {
        const revokedDurationMs = Date.now() - new Date(storedToken.revokedAt!).getTime();
        const CONCURRENT_GRACE_MS = 30 * 1000;
        if (revokedDurationMs > CONCURRENT_GRACE_MS) {
          res.clearCookie("refreshToken", { path: "/" });
          res.clearCookie("has_session", { path: "/" });
          return res.status(401).json({
            error: "Unauthorized",
            message: "Refresh token expired or revoked"
          });
        }
      }

      // Get user
      const [user] = await db
        .select()
        .from(users)
        .where(eq(users.id, payload.userId))
        .limit(1);

      if (!user || !user.isActive) {
        res.clearCookie("refreshToken", { path: "/" });
        res.clearCookie("has_session", { path: "/" });
        return res.status(401).json({
          error: "Unauthorized",
          message: "User not found or deactivated"
        });
      }

      // Get restaurant context if applicable
      let restaurantContext: {
        restaurantId?: string;
        roleId?: string;
        roleName?: string;
        permissions?: string[];
      } = {};

      if (!user.isSuperAdmin && storedToken.restaurantId) {
        const [restaurantUser] = await db
          .select({
            restaurantUser: restaurantUsers,
            role: roles,
          })
          .from(restaurantUsers)
          .innerJoin(roles, eq(restaurantUsers.roleId, roles.id))
          .where(and(
            eq(restaurantUsers.userId, user.id),
            eq(restaurantUsers.restaurantId, storedToken.restaurantId),
            eq(restaurantUsers.isActive, true)
          ))
          .limit(1);

        if (restaurantUser) {
          restaurantContext = {
            restaurantId: storedToken.restaurantId,
            roleId: restaurantUser.role.id,
            roleName: restaurantUser.role.name,
            permissions: resolveEffectivePermissions(
              restaurantUser.role.name,
              restaurantUser.role.permissions as string[]
            ),
          };
        }
      }

      // Refresh Token Rotation (Case B): Rotate if this token was active
      if (!isAlreadyRevoked) {
        await db
          .update(refreshTokens)
          .set({ revokedAt: new Date() })
          .where(eq(refreshTokens.id, storedToken.id));

        const { token: newRefreshToken, tokenId: newRefreshTokenId, expiresAt: newRefreshExpiresAt } = generateRefreshToken(user.id);
        await db.insert(refreshTokens).values({
          tokenId: newRefreshTokenId,
          userId: user.id,
          restaurantId: storedToken.restaurantId,
          expiresAt: newRefreshExpiresAt,
        });

        res.cookie("refreshToken", newRefreshToken, {
          httpOnly: true,
          secure: process.env.NODE_ENV === "production",
          sameSite: "lax",
          maxAge: 7 * 24 * 60 * 60 * 1000,
          path: "/",
        });
      }

      res.cookie("has_session", "1", {
        httpOnly: false,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 7 * 24 * 60 * 60 * 1000,
        path: "/",
      });

      // Generate new access token
      const accessPayload: AccessTokenPayload = {
        userId: user.id,
        email: user.email,
        isSuperAdmin: user.isSuperAdmin || false,
        ...restaurantContext,
      };

      const { token: accessToken, expiresAt } = generateAccessToken(accessPayload);

      res.json({
        accessToken,
        accessTokenExpiresAt: expiresAt.toISOString(),
      });
    } catch (error) {
      console.error("Token refresh error:", error);
      res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to refresh token"
      });
    }
  });

  // Logout - revoke refresh token (does not require authenticate - uses refresh token from cookie)
  app.post("/api/auth/logout", async (req, res) => {
    try {
      // Try to get refresh token from cookie first, then from body
      const token = req.cookies?.refreshToken || req.body?.refreshToken;

      if (token) {
        const payload = verifyRefreshToken(token);
        if (payload) {
          await db
            .update(refreshTokens)
            .set({
              revokedAt: new Date(),
              expiresAt: new Date(0), // Immediate expiration prevents grace period reuse on logout
            })
            .where(eq(refreshTokens.tokenId, payload.tokenId));
        }
      }

      // Clear both the refresh token and session cookies
      res.clearCookie("refreshToken", {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        path: "/",
      });
      res.clearCookie("has_session", {
        path: "/",
      });

      res.json({ message: "Logged out successfully" });
    } catch (error) {
      console.error("Logout error:", error);
      res.clearCookie("refreshToken", { path: "/" });
      res.clearCookie("has_session", { path: "/" });
      res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to process logout"
      });
    }
  });

  // Get current user
  app.get("/api/auth/me", authenticate, loadFullUser, async (req, res) => {
    try {
      const user = req.user!;

      // Get all restaurant associations for this user
      const restaurantAssociations = await db
        .select({
          restaurantUser: restaurantUsers,
          role: roles,
          restaurant: restaurants,
        })
        .from(restaurantUsers)
        .innerJoin(roles, eq(restaurantUsers.roleId, roles.id))
        .innerJoin(restaurants, eq(restaurantUsers.restaurantId, restaurants.id))
        .where(and(
          eq(restaurantUsers.userId, user.userId),
          eq(restaurantUsers.isActive, true)
        ));

      // Get features for each restaurant (for feature gating in dashboard)
      const restaurantsWithFeatures = await Promise.all(
        restaurantAssociations.map(async (ra) => {
          const features = await db
            .select()
            .from(restaurantFeatureAllowlist)
            .where(eq(restaurantFeatureAllowlist.restaurantId, ra.restaurant.id));

          const featureFlags = features.reduce((acc, f) => ({
            ...acc,
            [f.featureKey]: f.isEnabled ?? false
          }), {} as Record<string, boolean>);

          return {
            id: ra.restaurant.id,
            name: ra.restaurant.name,
            slug: ra.restaurant.slug,
            currency: ra.restaurant.currency || "INR",
            roleId: ra.role.id,
            roleName: ra.role.name,
            permissions: resolveEffectivePermissions(ra.role.name, ra.role.permissions as string[]),
            features: featureFlags,
          };
        })
      );

      // Get features for current restaurant context
      let currentRestaurantFeatures: Record<string, boolean> = {};
      if (user.restaurantId) {
        const currentFeatures = await db
          .select()
          .from(restaurantFeatureAllowlist)
          .where(eq(restaurantFeatureAllowlist.restaurantId, user.restaurantId));
        currentRestaurantFeatures = currentFeatures.reduce((acc, f) => ({
          ...acc,
          [f.featureKey]: f.isEnabled ?? false
        }), {} as Record<string, boolean>);
      }

      const paymentMethods = user.restaurantId
        ? await buildPaymentMethods(user.restaurantId, currentRestaurantFeatures)
        : { cash: false, counter: false, card: false, stripe: false, paypal: false };

      const currentRestaurantAssoc = restaurantAssociations.find(
        ra => ra.restaurant.id === user.restaurantId
      );

      res.json({
        id: user.userId,
        email: user.email,
        firstName: user.dbUser?.firstName,
        lastName: user.dbUser?.lastName,
        phone: user.dbUser?.phone,
        avatarUrl: user.dbUser?.avatarUrl,
        isSuperAdmin: user.isSuperAdmin,
        currentRestaurant: user.restaurantId ? {
          restaurantId: user.restaurantId,
          restaurantName: currentRestaurantAssoc?.restaurant.name || "",
          currency: currentRestaurantAssoc?.restaurant.currency || "INR",
          roleId: user.roleId,
          roleName: user.roleName,
          permissions: resolveEffectivePermissions(user.roleName, user.permissions),
          features: currentRestaurantFeatures,
          paymentMethods,
        } : null,
        restaurants: restaurantsWithFeatures,
      });
    } catch (error) {
      console.error("Get user error:", error);
      res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to get user data"
      });
    }
  });

  // Switch restaurant context - get new token for different restaurant
  app.post("/api/auth/switch-restaurant", authenticate, async (req, res) => {
    try {
      const { restaurantId } = req.body;
      const user = req.user!;

      if (!restaurantId) {
        return res.status(400).json({
          error: "Bad Request",
          message: "Restaurant ID required"
        });
      }

      // Verify user has access to this restaurant
      const [restaurantUser] = await db
        .select({
          restaurantUser: restaurantUsers,
          role: roles,
          restaurant: restaurants,
        })
        .from(restaurantUsers)
        .innerJoin(roles, eq(restaurantUsers.roleId, roles.id))
        .innerJoin(restaurants, eq(restaurantUsers.restaurantId, restaurants.id))
        .where(and(
          eq(restaurantUsers.userId, user.userId),
          eq(restaurantUsers.restaurantId, restaurantId),
          eq(restaurantUsers.isActive, true),
          eq(restaurants.isActive, true)
        ))
        .limit(1);

      if (!restaurantUser && !user.isSuperAdmin) {
        return res.status(403).json({
          error: "Forbidden",
          message: "No access to this restaurant"
        });
      }

      // Generate new access token with new restaurant context
      const accessPayload: AccessTokenPayload = {
        userId: user.userId,
        email: user.email,
        isSuperAdmin: user.isSuperAdmin,
        restaurantId,
        roleId: restaurantUser?.role.id,
        roleName: restaurantUser?.role.name,
        permissions: resolveEffectivePermissions(restaurantUser?.role.name, restaurantUser?.role.permissions as string[]),
      };

      const { token: accessToken, expiresAt } = generateAccessToken(accessPayload);

      res.json({
        accessToken,
        accessTokenExpiresAt: expiresAt.toISOString(),
        restaurant: restaurantUser ? {
          id: restaurantUser.restaurant.id,
          name: restaurantUser.restaurant.name,
          slug: restaurantUser.restaurant.slug,
        } : null,
      });
    } catch (error) {
      console.error("Switch restaurant error:", error);
      res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to switch restaurant"
      });
    }
  });

  // ============================================================================
  // Super Admin Endpoints
  // ============================================================================

  // Helper function to compute restaurant status
  const computeRestaurantStatus = (restaurant: any) => {
    const now = new Date();

    // Check manual suspension first
    if (restaurant.isSuspended) {
      return "suspended";
    }

    // Check subscription expiry
    if (restaurant.subscriptionEndAt && new Date(restaurant.subscriptionEndAt) < now) {
      return "expired";
    }

    // Check if active
    if (!restaurant.isActive) {
      return "inactive";
    }

    return "active";
  };

  // Super admin profile update (name, email, password)
  app.patch("/api/admin/profile", authenticate, requireSuperAdmin, async (req, res) => {
    try {
      const { firstName, lastName, email, currentPassword, newPassword } = req.body;
      const userId = req.user!.userId;

      const [currentUser] = await db.select().from(users).where(eq(users.id, userId));
      if (!currentUser) return res.status(404).json({ error: "User not found" });

      const updates: Partial<typeof users.$inferInsert> = {};

      if (firstName !== undefined) updates.firstName = firstName;
      if (lastName !== undefined) updates.lastName = lastName;

      if (email && email !== currentUser.email) {
        const [existing] = await db.select().from(users).where(eq(users.email, email));
        if (existing) return res.status(400).json({ error: "Email already in use" });
        updates.email = email;
      }

      if (newPassword) {
        if (!currentPassword) return res.status(400).json({ error: "Current password is required" });
        const valid = await bcrypt.compare(currentPassword, currentUser.password);
        if (!valid) return res.status(400).json({ error: "Current password is incorrect" });
        updates.password = await bcrypt.hash(newPassword, 10);
      }

      updates.updatedAt = new Date();
      await db.update(users).set(updates).where(eq(users.id, userId));

      res.json({ success: true });
    } catch (err) {
      console.error("Error updating admin profile:", err);
      res.status(500).json({ error: "Failed to update profile" });
    }
  });

  // Super admin dashboard stats
  app.get("/api/admin/stats", authenticate, requireSuperAdmin, async (req, res) => {
    try {
      const caps = await getSchemaCapabilities();
      const allRestaurants = await db.select(getRestaurantColumns(caps)).from(restaurants);

      const now = Date.now();
      const thirtyDays = 30 * 24 * 60 * 60 * 1000;

      let active = 0, suspended = 0, expired = 0, expiringSoon = 0;
      for (const r of allRestaurants) {
        const status = computeRestaurantStatus(r);
        if (status === "active") active++;
        else if (status === "suspended") suspended++;
        else if (status === "expired") expired++;
        if (r.subscriptionEndAt && status === "active") {
          const ms = new Date(r.subscriptionEndAt).getTime() - now;
          if (ms > 0 && ms <= thirtyDays) expiringSoon++;
        }
      }

      const totalStaff = await db.select({ count: sql<number>`count(*)` }).from(restaurantUsers);
      const recentLogs = await db
        .select({
          id: adminAuditLogs.id,
          action: adminAuditLogs.action,
          targetName: adminAuditLogs.targetName,
          targetType: adminAuditLogs.targetType,
          createdAt: adminAuditLogs.createdAt,
        })
        .from(adminAuditLogs)
        .orderBy(desc(adminAuditLogs.createdAt))
        .limit(5);

      res.json({
        totalRestaurants: allRestaurants.length,
        active,
        suspended,
        expired,
        expiringSoon,
        totalStaff: Number(totalStaff[0]?.count ?? 0),
        recentActivity: recentLogs,
      });
    } catch (err) {
      console.error("Admin stats error:", err);
      res.status(500).json({ error: "Failed to fetch stats" });
    }
  });

  // List all restaurants (super admin only)
  app.get("/api/admin/restaurants", authenticate, requireSuperAdmin, async (req, res) => {
    try {
      const caps = await getSchemaCapabilities();
      const allRestaurants = await db
        .select(getRestaurantColumns(caps))
        .from(restaurants)
        .orderBy(restaurants.name);

      // Add computed status to each restaurant
      const restaurantsWithStatus = allRestaurants.map((r) => ({
        ...r,
        status: computeRestaurantStatus(r),
        daysRemaining: r.subscriptionEndAt
          ? Math.max(0, Math.ceil((new Date(r.subscriptionEndAt).getTime() - Date.now()) / (1000 * 60 * 60 * 24)))
          : null,
      }));

      res.json({ restaurants: restaurantsWithStatus });
    } catch (error) {
      console.error("List restaurants error:", error);
      res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to list restaurants"
      });
    }
  });

  // List all users (super admin only)
  app.get("/api/admin/users", authenticate, requireSuperAdmin, async (req, res) => {
    try {
      const allUsers = await db
        .select({
          id: users.id,
          email: users.email,
          firstName: users.firstName,
          lastName: users.lastName,
          phone: users.phone,
          isSuperAdmin: users.isSuperAdmin,
          isActive: users.isActive,
          emailVerifiedAt: users.emailVerifiedAt,
          lastLoginAt: users.lastLoginAt,
          createdAt: users.createdAt,
        })
        .from(users)
        .orderBy(users.email);

      res.json({ users: allUsers });
    } catch (error) {
      console.error("List users error:", error);
      res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to list users"
      });
    }
  });

  // Create restaurant (super admin only)
  app.post("/api/admin/restaurants", authenticate, requireSuperAdmin, async (req, res) => {
    try {
      // ✅ These will now come from the frontend form
      const {
        name,
        slug,
        timezone,
        adminEmail,        // ← From frontend
        adminPassword,     // ← From frontend
        adminFirstName,    // ← From frontend
        adminLastName,     // ← From frontend
        subscriptionDuration, // ← Subscription duration in months
        subscriptionEndDate,  // ← Custom end date (optional)
        ...rest
      } = req.body;

      if (!name || !slug) {
        return res.status(400).json({
          error: "Bad Request",
          message: "Name and slug are required"
        });
      }

      // ✅ Check if admin email is provided
      if (!adminEmail || !adminPassword) {
        return res.status(400).json({ error: "Bad Request", message: "Admin email and password are required" });
      }
      // Check slug uniqueness
      const caps = await getSchemaCapabilities();
      const [existing] = await db
        .select(getRestaurantColumns(caps))
        .from(restaurants)
        .where(eq(restaurants.slug, slug))
        .limit(1);

      if (existing) {
        return res.status(409).json({
          error: "Conflict",
          message: "Restaurant with this slug already exists"
        });
      }

      // Calculate subscription end date
      const subscriptionStartAt = new Date();
      let subscriptionEndAt: Date | null = null;

      if (subscriptionEndDate) {
        subscriptionEndAt = new Date(subscriptionEndDate);
      } else if (subscriptionDuration) {
        subscriptionEndAt = new Date(subscriptionStartAt);
        subscriptionEndAt.setMonth(subscriptionEndAt.getMonth() + parseInt(subscriptionDuration));
      }

      const restaurantValues: Record<string, any> = {
        name,
        slug,
        timezone: timezone || "Asia/Kolkata",
        currency: rest.currency || "INR",
        country: rest.country || "IN",
        email: adminEmail,  // ← Store admin email here
        subscriptionStartAt,
        subscriptionEndAt,
        isSuspended: false,
        ...rest,
      };
      if (!caps.hasTaxRateBasis) {
        delete restaurantValues.taxRateBasis;
      }

      // ✅ Step 1: Create restaurant (with email and subscription)
      const [restaurant] = await db
        .insert(restaurants)
        .values(restaurantValues as any)
        .returning(getRestaurantColumns(caps));

      console.log("Restaurant created:", restaurant.id);

      // ✅ Step 2: Check if user already exists
      let [adminUser] = await db
        .select()
        .from(users)
        .where(eq(users.email, adminEmail.toLowerCase()))
        .limit(1);

      if (!adminUser) {
        // Create new admin user
        console.log("Creating admin user:", adminEmail);
        const hashedPassword = await bcrypt.hash(adminPassword, 10);
        [adminUser] = await db
          .insert(users)
          .values({
            email: adminEmail.toLowerCase(),
            password: hashedPassword,
            firstName: adminFirstName,
            lastName: adminLastName,
            isActive: true,
            emailVerifiedAt: new Date(), // Auto-verify admin
          })
          .returning();
        console.log("Admin user created:", adminUser.id);
      }
      else {
        console.log("Admin user already exists:", adminUser.id);
      }

      // ✅ Step 3: Create admin role for this restaurant
      let [adminRole] = await db
        .select()
        .from(roles)
        .where(and(
          eq(roles.restaurantId, restaurant.id),
          eq(roles.name, "admin")
        ))
        .limit(1);

      if (!adminRole) {
        console.log("Creating admin role for restaurant");
        [adminRole] = await db
          .insert(roles)
          .values({
            restaurantId: restaurant.id,
            name: "admin",
            description: "Restaurant Administrator",
            permissions: ["*"],  // Full access
            isSystemRole: true,
          })
          .returning();
        console.log("Admin role created:", adminRole.id);
      }

      // Seed default staff roles
      const defaultStaffRoles = [
        { name: "manager", description: "Manage staff and settings", permissions: ["staff:read", "staff:create", "staff:update", "orders:read", "orders:create", "orders:update", "orders:delete", "menu:read", "menu:create", "menu:update", "menu:delete", "tables:read", "tables:create", "tables:update", "tables:delete", "settings:read", "settings:update", "payments:read", "payments:create"] },
        { name: "server", description: "Take orders and manage tables", permissions: ["orders:read", "orders:create", "orders:update", "tables:read", "tables:update", "menu:read", "payments:read"] },
        { name: "kitchen", description: "View and manage kitchen orders", permissions: ["orders:read", "orders:update", "menu:read"] },
        { name: "cashier", description: "Process payments", permissions: ["orders:read", "payments:read", "payments:create", "tables:read"] },
      ];
      for (const r of defaultStaffRoles) {
        await db.insert(roles).values({
          restaurantId: restaurant.id,
          name: r.name,
          description: r.description,
          permissions: r.permissions,
          isSystemRole: true,
        }).onConflictDoNothing();
      }

      // Seed default payment settings: CASH-ONLY by default
      const defaultPaymentSettings = [
        { settingKey: "cash_payments_enabled", settingValue: true },
        { settingKey: "counter_payments_enabled", settingValue: true },
        { settingKey: "online_payments_enabled", settingValue: false }, // Online payments disabled by default
        { settingKey: "stripe_enabled", settingValue: false },
        { settingKey: "razorpay_enabled", settingValue: false },
        { settingKey: "paypal_enabled", settingValue: false },
        { settingKey: "upi_enabled", settingValue: false },
      ];
      for (const s of defaultPaymentSettings) {
        await db.insert(restaurantSettings).values({
          restaurantId: restaurant.id,
          settingKey: s.settingKey,
          settingValue: s.settingValue,
        }).onConflictDoNothing();
      }

      // Seed default allowed features
      const defaultFeatures = [
        { featureKey: "pos", isEnabled: true },
        { featureKey: "counter_payments", isEnabled: true },
        { featureKey: "online_ordering", isEnabled: true },
        { featureKey: "qr_ordering", isEnabled: true },
        { featureKey: "stripe_payments", isEnabled: true },
        { featureKey: "paypal_payments", isEnabled: true },
        { featureKey: "razorpay_payments", isEnabled: true },
      ];
      for (const f of defaultFeatures) {
        await db.insert(restaurantFeatureAllowlist).values({
          restaurantId: restaurant.id,
          featureKey: f.featureKey,
          isEnabled: f.isEnabled,
        }).onConflictDoNothing();
      }

      // ✅ Step 4: Link admin user to restaurant
      const [restaurantUser] = await db
        .insert(restaurantUsers)
        .values({
          restaurantId: restaurant.id,
          userId: adminUser.id,
          roleId: adminRole.id,
          isActive: true,
          hiredAt: new Date(),
        })
        .returning();

      console.log("Admin linked to restaurant:", restaurantUser.id);

      await createAuditLog({
        adminUserId: req.user!.userId,
        action: AUDIT_ACTIONS.RESTAURANT_CREATE,
        targetType: "restaurant",
        targetId: restaurant.id,
        targetName: restaurant.name,
        newValue: restaurant,
        req,
      });

      res.status(201).json({
        restaurant,
        adminUser: {
          id: adminUser.id,
          email: adminUser.email,
          firstName: adminUser.firstName,
          lastName: adminUser.lastName,
        }
      });
    } catch (error) {
      console.error("Create restaurant error:", error);
      res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to create restaurant"
      });
    }
  });

  // Get restaurant details with features, settings, domains (super admin only)
  app.get("/api/admin/restaurants/:restaurantId", authenticate, requireSuperAdmin, async (req, res) => {
    try {
      const { restaurantId } = req.params;
      const caps = await getSchemaCapabilities();

      const [restaurant] = await db
        .select(getRestaurantColumns(caps))
        .from(restaurants)
        .where(eq(restaurants.id, restaurantId))
        .limit(1);

      if (!restaurant) {
        return res.status(404).json({
          error: "Not Found",
          message: "Restaurant not found"
        });
      }

      const [domains, features, settings, staffCount] = await Promise.all([
        db.select().from(restaurantDomains).where(eq(restaurantDomains.restaurantId, restaurantId)),
        db.select().from(restaurantFeatureAllowlist).where(eq(restaurantFeatureAllowlist.restaurantId, restaurantId)),
        db.select().from(restaurantSettings).where(eq(restaurantSettings.restaurantId, restaurantId)),
        db.select({ id: restaurantUsers.id }).from(restaurantUsers).where(eq(restaurantUsers.restaurantId, restaurantId)),
      ]);

      // Compute status and days remaining
      const status = computeRestaurantStatus(restaurant);
      const daysRemaining = restaurant.subscriptionEndAt
        ? Math.max(0, Math.ceil((new Date(restaurant.subscriptionEndAt).getTime() - Date.now()) / (1000 * 60 * 60 * 24)))
        : null;

      res.json({
        restaurant: {
          ...restaurant,
          status,
          daysRemaining,
        },
        domains,
        features: features.reduce((acc, f) => ({ ...acc, [f.featureKey]: { isEnabled: f.isEnabled, expiresAt: f.expiresAt } }), {}),
        settings: settings.reduce((acc, s) => ({ ...acc, [s.settingKey]: s.settingValue }), {}),
        staffCount: staffCount.length,
      });
    } catch (error) {
      console.error("Get restaurant details error:", error);
      res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to get restaurant details"
      });
    }
  });

  // Update restaurant (super admin only)
  app.patch("/api/admin/restaurants/:restaurantId", authenticate, requireSuperAdmin, async (req, res) => {
    try {
      const { restaurantId } = req.params;
      const updates = req.body;
      const caps = await getSchemaCapabilities();

      const [existing] = await db
        .select(getRestaurantColumns(caps))
        .from(restaurants)
        .where(eq(restaurants.id, restaurantId))
        .limit(1);

      if (!existing) {
        return res.status(404).json({
          error: "Not Found",
          message: "Restaurant not found"
        });
      }

      // Don't allow updating id or certain fields
      delete updates.id;
      delete updates.createdAt;
      delete updates.suspendedAt;
      delete updates.suspendedReason;
      if (!caps.hasTaxRateBasis) {
        delete updates.taxRateBasis;
      }
      updates.updatedAt = new Date();

      const [restaurant] = await db
        .update(restaurants)
        .set(updates)
        .where(eq(restaurants.id, restaurantId))
        .returning(getRestaurantColumns(caps));

      await createAuditLog({
        adminUserId: req.user!.userId,
        action: AUDIT_ACTIONS.RESTAURANT_UPDATE,
        targetType: "restaurant",
        targetId: restaurant.id,
        targetName: restaurant.name,
        previousValue: existing,
        newValue: restaurant,
        req,
      });

      res.json({ restaurant });
    } catch (error) {
      console.error("Update restaurant error:", error);
      res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to update restaurant"
      });
    }
  });

  // Add domain to restaurant (super admin only)
  app.post("/api/admin/restaurants/:restaurantId/domains", authenticate, requireSuperAdmin, async (req, res) => {
    try {
      const { restaurantId } = req.params;
      const { domain, isPrimary = false } = req.body;

      if (!domain) {
        return res.status(400).json({
          error: "Bad Request",
          message: "Domain is required"
        });
      }

      const caps = await getSchemaCapabilities();
      const [restaurant] = await db
        .select(getRestaurantColumns(caps))
        .from(restaurants)
        .where(eq(restaurants.id, restaurantId))
        .limit(1);

      if (!restaurant) {
        return res.status(404).json({
          error: "Not Found",
          message: "Restaurant not found"
        });
      }

      // Check domain uniqueness
      const [existingDomain] = await db
        .select()
        .from(restaurantDomains)
        .where(eq(restaurantDomains.domain, domain))
        .limit(1);

      if (existingDomain) {
        return res.status(409).json({
          error: "Conflict",
          message: "Domain is already in use"
        });
      }

      const [newDomain] = await db
        .insert(restaurantDomains)
        .values({ restaurantId, domain, isPrimary })
        .returning();

      await createAuditLog({
        adminUserId: req.user!.userId,
        action: AUDIT_ACTIONS.DOMAIN_CREATE,
        targetType: "domain",
        targetId: newDomain.id,
        targetName: domain,
        newValue: newDomain,
        metadata: { restaurantId, restaurantName: restaurant.name },
        req,
      });

      res.status(201).json({ domain: newDomain });
    } catch (error) {
      console.error("Add domain error:", error);
      res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to add domain"
      });
    }
  });

  // Remove domain from restaurant (super admin only)
  app.delete("/api/admin/restaurants/:restaurantId/domains/:domainId", authenticate, requireSuperAdmin, async (req, res) => {
    try {
      const { restaurantId, domainId } = req.params;

      const [existingDomain] = await db
        .select()
        .from(restaurantDomains)
        .where(and(
          eq(restaurantDomains.id, domainId),
          eq(restaurantDomains.restaurantId, restaurantId)
        ))
        .limit(1);

      if (!existingDomain) {
        return res.status(404).json({
          error: "Not Found",
          message: "Domain not found"
        });
      }

      await db
        .delete(restaurantDomains)
        .where(eq(restaurantDomains.id, domainId));

      await createAuditLog({
        adminUserId: req.user!.userId,
        action: AUDIT_ACTIONS.DOMAIN_DELETE,
        targetType: "domain",
        targetId: domainId,
        targetName: existingDomain.domain,
        previousValue: existingDomain,
        metadata: { restaurantId },
        req,
      });

      res.json({ message: "Domain removed successfully" });
    } catch (error) {
      console.error("Remove domain error:", error);
      res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to remove domain"
      });
    }
  });

  // Set/update restaurant features (super admin only)
  app.post("/api/admin/restaurants/:restaurantId/features", authenticate, requireSuperAdmin, async (req, res) => {
    try {
      const { restaurantId } = req.params;
      const { features } = req.body; // { featureKey: { isEnabled: boolean, expiresAt?: string } }

      if (!features || typeof features !== 'object') {
        return res.status(400).json({
          error: "Bad Request",
          message: "Features object is required"
        });
      }

      const caps = await getSchemaCapabilities();
      const [restaurant] = await db
        .select(getRestaurantColumns(caps))
        .from(restaurants)
        .where(eq(restaurants.id, restaurantId))
        .limit(1);

      if (!restaurant) {
        return res.status(404).json({
          error: "Not Found",
          message: "Restaurant not found"
        });
      }

      const existingFeatures = await db
        .select()
        .from(restaurantFeatureAllowlist)
        .where(eq(restaurantFeatureAllowlist.restaurantId, restaurantId));

      const existingMap = new Map(existingFeatures.map(f => [f.featureKey, f]));
      const results: Record<string, unknown> = {};

      for (const [featureKey, config] of Object.entries(features)) {
        const { isEnabled, expiresAt } = config as { isEnabled: boolean; expiresAt?: string };
        const existing = existingMap.get(featureKey);

        if (existing) {
          const [updated] = await db
            .update(restaurantFeatureAllowlist)
            .set({
              isEnabled,
              expiresAt: expiresAt ? new Date(expiresAt) : null,
              updatedAt: new Date()
            })
            .where(eq(restaurantFeatureAllowlist.id, existing.id))
            .returning();
          results[featureKey] = updated;

          await createAuditLog({
            adminUserId: req.user!.userId,
            action: AUDIT_ACTIONS.FEATURE_UPDATE,
            targetType: "feature",
            targetId: existing.id,
            targetName: featureKey,
            previousValue: existing,
            newValue: updated,
            metadata: { restaurantId, restaurantName: restaurant.name },
            req,
          });
        } else {
          const [created] = await db
            .insert(restaurantFeatureAllowlist)
            .values({
              restaurantId,
              featureKey,
              isEnabled,
              expiresAt: expiresAt ? new Date(expiresAt) : null
            })
            .returning();
          results[featureKey] = created;

          await createAuditLog({
            adminUserId: req.user!.userId,
            action: AUDIT_ACTIONS.FEATURE_CREATE,
            targetType: "feature",
            targetId: created.id,
            targetName: featureKey,
            newValue: created,
            metadata: { restaurantId, restaurantName: restaurant.name },
            req,
          });
        }
      }

      clearFeatureCache(restaurantId);

      res.json({ features: results });
    } catch (error) {
      console.error("Set features error:", error);
      res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to set features"
      });
    }
  });

  // Set/update restaurant settings including payment methods (super admin only)
  app.post("/api/admin/restaurants/:restaurantId/settings", authenticate, requireSuperAdmin, async (req, res) => {
    try {
      const { restaurantId } = req.params;
      const { settings } = req.body; // { settingKey: settingValue }

      if (!settings || typeof settings !== 'object') {
        return res.status(400).json({
          error: "Bad Request",
          message: "Settings object is required"
        });
      }

      const caps = await getSchemaCapabilities();
      const [restaurant] = await db
        .select(getRestaurantColumns(caps))
        .from(restaurants)
        .where(eq(restaurants.id, restaurantId))
        .limit(1);

      if (!restaurant) {
        return res.status(404).json({
          error: "Not Found",
          message: "Restaurant not found"
        });
      }

      const existingSettings = await db
        .select()
        .from(restaurantSettings)
        .where(eq(restaurantSettings.restaurantId, restaurantId));

      const existingMap = new Map(existingSettings.map(s => [s.settingKey, s]));
      const results: Record<string, unknown> = {};

      for (const [settingKey, settingValue] of Object.entries(settings)) {
        const existing = existingMap.get(settingKey);

        if (existing) {
          const [updated] = await db
            .update(restaurantSettings)
            .set({
              settingValue,
              updatedAt: new Date()
            })
            .where(eq(restaurantSettings.id, existing.id))
            .returning();
          results[settingKey] = updated.settingValue;

          await createAuditLog({
            adminUserId: req.user!.userId,
            action: AUDIT_ACTIONS.SETTING_UPDATE,
            targetType: "setting",
            targetId: existing.id,
            targetName: settingKey,
            previousValue: existing.settingValue,
            newValue: settingValue,
            metadata: { restaurantId, restaurantName: restaurant.name },
            req,
          });
        } else {
          const [created] = await db
            .insert(restaurantSettings)
            .values({ restaurantId, settingKey, settingValue })
            .returning();
          results[settingKey] = created.settingValue;

          await createAuditLog({
            adminUserId: req.user!.userId,
            action: AUDIT_ACTIONS.SETTING_CREATE,
            targetType: "setting",
            targetId: created.id,
            targetName: settingKey,
            newValue: settingValue,
            metadata: { restaurantId, restaurantName: restaurant.name },
            req,
          });
        }
      }

      clearFeatureCache(restaurantId);

      res.json({ settings: results });
    } catch (error) {
      console.error("Set settings error:", error);
      res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to set settings"
      });
    }
  });

  // Suspend restaurant (super admin only)
  app.post("/api/admin/restaurants/:restaurantId/suspend", authenticate, requireSuperAdmin, async (req, res) => {
    try {
      const { restaurantId } = req.params;
      const { reason } = req.body;
      const caps = await getSchemaCapabilities();

      const [existing] = await db
        .select(getRestaurantColumns(caps))
        .from(restaurants)
        .where(eq(restaurants.id, restaurantId))
        .limit(1);

      if (!existing) {
        return res.status(404).json({
          error: "Not Found",
          message: "Restaurant not found"
        });
      }

      if (existing.isSuspended) {
        return res.status(400).json({
          error: "Bad Request",
          message: "Restaurant is already suspended"
        });
      }

      const [restaurant] = await db
        .update(restaurants)
        .set({
          isSuspended: true,
          suspendedAt: new Date(),
          suspendedReason: reason || "Suspended by administrator",
          updatedAt: new Date()
        })
        .where(eq(restaurants.id, restaurantId))
        .returning(getRestaurantColumns(caps));

      await createAuditLog({
        adminUserId: req.user!.userId,
        action: AUDIT_ACTIONS.RESTAURANT_SUSPEND,
        targetType: "restaurant",
        targetId: restaurant.id,
        targetName: restaurant.name,
        previousValue: { suspendedAt: null, suspendedReason: null },
        newValue: { suspendedAt: restaurant.suspendedAt, suspendedReason: restaurant.suspendedReason },
        metadata: { reason },
        req,
      });

      res.json({ restaurant, message: "Restaurant suspended successfully" });
    } catch (error) {
      console.error("Suspend restaurant error:", error);
      res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to suspend restaurant"
      });
    }
  });

  // Restore restaurant (super admin only)
  app.post("/api/admin/restaurants/:restaurantId/restore", authenticate, requireSuperAdmin, async (req, res) => {
    try {
      const { restaurantId } = req.params;
      const caps = await getSchemaCapabilities();

      const [existing] = await db
        .select(getRestaurantColumns(caps))
        .from(restaurants)
        .where(eq(restaurants.id, restaurantId))
        .limit(1);

      if (!existing) {
        return res.status(404).json({
          error: "Not Found",
          message: "Restaurant not found"
        });
      }

      // Check if restaurant is manually suspended (not just expired)
      if (!existing.isSuspended) {
        // If not manually suspended, check if it's expired and can be restored
        const isExpired = existing.subscriptionEndAt && new Date(existing.subscriptionEndAt) < new Date();
        if (isExpired) {
          return res.status(400).json({
            error: "Bad Request",
            message: "Restaurant subscription has expired. Please extend the subscription first."
          });
        }
        return res.status(400).json({
          error: "Bad Request",
          message: "Restaurant is not suspended"
        });
      }

      const [restaurant] = await db
        .update(restaurants)
        .set({
          isSuspended: false,
          suspendedAt: null,
          suspendedReason: null,
          updatedAt: new Date()
        })
        .where(eq(restaurants.id, restaurantId))
        .returning(getRestaurantColumns(caps));

      await createAuditLog({
        adminUserId: req.user!.userId,
        action: AUDIT_ACTIONS.RESTAURANT_RESTORE,
        targetType: "restaurant",
        targetId: restaurant.id,
        targetName: restaurant.name,
        previousValue: { suspendedAt: existing.suspendedAt, suspendedReason: existing.suspendedReason },
        newValue: { suspendedAt: null, suspendedReason: null },
        req,
      });

      res.json({ restaurant, message: "Restaurant restored successfully" });
    } catch (error) {
      console.error("Restore restaurant error:", error);
      res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to restore restaurant"
      });
    }
  });

  // Extend subscription (super admin only)
  app.post("/api/admin/restaurants/:restaurantId/extend", authenticate, requireSuperAdmin, async (req, res) => {
    try {
      const { restaurantId } = req.params;
      const { months, endDate } = req.body;
      const caps = await getSchemaCapabilities();

      const [existing] = await db
        .select(getRestaurantColumns(caps))
        .from(restaurants)
        .where(eq(restaurants.id, restaurantId))
        .limit(1);

      if (!existing) {
        return res.status(404).json({
          error: "Not Found",
          message: "Restaurant not found"
        });
      }

      let newEndDate: Date;

      if (endDate) {
        newEndDate = new Date(endDate);
      } else if (months) {
        // Extend from current end date or from now if expired
        const baseDate = existing.subscriptionEndAt && new Date(existing.subscriptionEndAt) > new Date()
          ? new Date(existing.subscriptionEndAt)
          : new Date();
        newEndDate = new Date(baseDate);
        newEndDate.setMonth(newEndDate.getMonth() + parseInt(months));
      } else {
        return res.status(400).json({
          error: "Bad Request",
          message: "Either months or endDate is required"
        });
      }

      const [restaurant] = await db
        .update(restaurants)
        .set({
          subscriptionEndAt: newEndDate,
          updatedAt: new Date()
        })
        .where(eq(restaurants.id, restaurantId))
        .returning(getRestaurantColumns(caps));

      await createAuditLog({
        adminUserId: req.user!.userId,
        action: "SUBSCRIPTION_EXTEND" as any,
        targetType: "restaurant",
        targetId: restaurant.id,
        targetName: restaurant.name,
        previousValue: { subscriptionEndAt: existing.subscriptionEndAt },
        newValue: { subscriptionEndAt: restaurant.subscriptionEndAt },
        metadata: { months, endDate },
        req,
      });

      res.json({
        restaurant,
        message: `Subscription extended to ${newEndDate.toLocaleDateString()}`
      });
    } catch (error) {
      console.error("Extend subscription error:", error);
      res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to extend subscription"
      });
    }
  });

  // Delete restaurant (super admin only) - PERMANENT deletion
  app.delete("/api/admin/restaurants/:restaurantId", authenticate, requireSuperAdmin, async (req, res) => {
    try {
      const { restaurantId } = req.params;

      // Get restaurant details before deletion
      const caps = await getSchemaCapabilities();
      const [restaurant] = await db
        .select(getRestaurantColumns(caps))
        .from(restaurants)
        .where(eq(restaurants.id, restaurantId))
        .limit(1);

      if (!restaurant) {
        return res.status(404).json({
          error: "Not Found",
          message: "Restaurant not found"
        });
      }

      console.log(`⚠️ DELETING RESTAURANT: ${restaurant.name} (${restaurantId})`);
      console.log("This will permanently delete all associated data!");

      // Delete the restaurant (cascading deletes will handle related data)
      await db
        .delete(restaurants)
        .where(eq(restaurants.id, restaurantId));

      // Create audit log
      await createAuditLog({
        adminUserId: req.user!.userId,
        action: AUDIT_ACTIONS.RESTAURANT_DELETE,
        targetType: "restaurant",
        targetId: restaurantId,
        targetName: restaurant.name,
        previousValue: restaurant,
        metadata: {
          deletedAt: new Date().toISOString(),
          reason: "Permanent deletion by super admin"
        },
        req,
      });

      console.log(`✅ Restaurant deleted: ${restaurant.name}`);

      res.json({
        message: "Restaurant deleted permanently",
        restaurantName: restaurant.name
      });
    } catch (error) {
      console.error("Delete restaurant error:", error);
      res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to delete restaurant"
      });
    }
  });

  // Create restaurant admin user (super admin only)
  app.post("/api/admin/restaurants/:restaurantId/admin", authenticate, requireSuperAdmin, async (req, res) => {
    try {
      const { restaurantId } = req.params;
      const { email, password, firstName, lastName, phone } = req.body;

      if (!email || !password) {
        return res.status(400).json({
          error: "Bad Request",
          message: "Email and password are required"
        });
      }

      const caps = await getSchemaCapabilities();
      const [restaurant] = await db
        .select(getRestaurantColumns(caps))
        .from(restaurants)
        .where(eq(restaurants.id, restaurantId))
        .limit(1);

      if (!restaurant) {
        return res.status(404).json({
          error: "Not Found",
          message: "Restaurant not found"
        });
      }

      // Check if user already exists
      const [existingUser] = await db
        .select()
        .from(users)
        .where(eq(users.email, email.toLowerCase()))
        .limit(1);

      let user;
      if (existingUser) {
        // Check if already associated with this restaurant
        const [existingAssoc] = await db
          .select()
          .from(restaurantUsers)
          .where(and(
            eq(restaurantUsers.userId, existingUser.id),
            eq(restaurantUsers.restaurantId, restaurantId)
          ))
          .limit(1);

        if (existingAssoc) {
          return res.status(409).json({
            error: "Conflict",
            message: "User is already associated with this restaurant"
          });
        }
        user = existingUser;
      } else {
        // Create new user
        const hashedPassword = await bcrypt.hash(password, 10);
        const [newUser] = await db
          .insert(users)
          .values({
            email: email.toLowerCase(),
            password: hashedPassword,
            firstName,
            lastName,
            phone,
          })
          .returning();
        user = newUser;

        await createAuditLog({
          adminUserId: req.user!.userId,
          action: AUDIT_ACTIONS.USER_CREATE,
          targetType: "user",
          targetId: user.id,
          targetName: user.email,
          newValue: { email: user.email, firstName, lastName },
          metadata: { restaurantId, restaurantName: restaurant.name },
          req,
        });
      }

      // Find or create admin role for this restaurant
      let [adminRole] = await db
        .select()
        .from(roles)
        .where(and(
          eq(roles.restaurantId, restaurantId),
          eq(roles.name, "admin")
        ))
        .limit(1);

      if (!adminRole) {
        // Create admin role
        [adminRole] = await db
          .insert(roles)
          .values({
            restaurantId,
            name: "admin",
            description: "Restaurant Administrator",
            permissions: [
              "menu:read", "menu:create", "menu:update", "menu:delete",
              "orders:read", "orders:create", "orders:update", "orders:delete",
              "tables:read", "tables:create", "tables:update", "tables:delete",
              "staff:read", "staff:create", "staff:update", "staff:delete",
              "reports:read", "settings:read", "settings:update"
            ],
            isSystemRole: true,
          })
          .returning();
      }

      // Create restaurant user association
      const [restaurantUser] = await db
        .insert(restaurantUsers)
        .values({
          restaurantId,
          userId: user.id,
          roleId: adminRole.id,
        })
        .returning();

      await createAuditLog({
        adminUserId: req.user!.userId,
        action: AUDIT_ACTIONS.ADMIN_CREATE,
        targetType: "user",
        targetId: user.id,
        targetName: user.email,
        newValue: { restaurantUser, role: "admin" },
        metadata: { restaurantId, restaurantName: restaurant.name },
        req,
      });

      res.status(201).json({
        user: {
          id: user.id,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
        },
        restaurantUser: {
          id: restaurantUser.id,
          roleId: adminRole.id,
          roleName: adminRole.name,
        },
        message: "Restaurant admin created successfully"
      });
    } catch (error) {
      console.error("Create restaurant admin error:", error);
      res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to create restaurant admin"
      });
    }
  });

  // Get restaurant staff/admin users (super admin only)
  app.get("/api/admin/restaurants/:restaurantId/staff", authenticate, requireSuperAdmin, async (req, res) => {
    try {
      const { restaurantId } = req.params;
      const staffList = await db
        .select({
          id: restaurantUsers.id,
          userId: users.id,
          email: users.email,
          firstName: users.firstName,
          lastName: users.lastName,
          roleName: roles.name,
          isActive: restaurantUsers.isActive,
        })
        .from(restaurantUsers)
        .innerJoin(users, eq(restaurantUsers.userId, users.id))
        .innerJoin(roles, eq(restaurantUsers.roleId, roles.id))
        .where(eq(restaurantUsers.restaurantId, restaurantId))
        .orderBy(restaurantUsers.createdAt);
      res.json({ staff: staffList });
    } catch (error) {
      console.error('Get restaurant staff error:', error);
      res.status(500).json({ error: 'Internal Server Error', message: 'Failed to get staff' });
    }
  });

  // Update restaurant admin user credentials (super admin only)
  app.patch("/api/admin/restaurants/:restaurantId/admin/:userId", authenticate, requireSuperAdmin, async (req, res) => {
    try {
      const { restaurantId, userId } = req.params;
      const { email, password, firstName, lastName } = req.body;

      const [member] = await db
        .select()
        .from(restaurantUsers)
        .where(and(eq(restaurantUsers.userId, userId), eq(restaurantUsers.restaurantId, restaurantId)))
        .limit(1);

      if (!member) {
        return res.status(404).json({ error: 'Not Found', message: 'User not found in this restaurant' });
      }

      const updates: Record<string, any> = {};
      if (email) updates.email = email.toLowerCase();
      if (firstName) updates.firstName = firstName;
      if (lastName) updates.lastName = lastName;
      if (password) updates.password = await bcrypt.hash(password, 10);

      if (Object.keys(updates).length === 0) {
        return res.status(400).json({ error: 'Bad Request', message: 'No fields to update' });
      }

      const [updatedUser] = await db
        .update(users)
        .set(updates)
        .where(eq(users.id, userId))
        .returning({ id: users.id, email: users.email, firstName: users.firstName, lastName: users.lastName });

      res.json({ user: updatedUser });
    } catch (error) {
      console.error('Update admin credentials error:', error);
      res.status(500).json({ error: 'Internal Server Error', message: 'Failed to update credentials' });
    }
  });

    // Get audit logs (super admin only)
  app.get("/api/admin/audit-logs", authenticate, requireSuperAdmin, async (req, res) => {
    try {
      const limit = Math.min(parseInt(req.query.limit as string) || 50, 100);
      const offset = parseInt(req.query.offset as string) || 0;
      const targetType = req.query.targetType as string;
      const targetId = req.query.targetId as string;

      // Build conditions array for filtering
      const conditions = [];
      if (targetType) {
        conditions.push(eq(adminAuditLogs.targetType, targetType));
      }
      if (targetId) {
        conditions.push(eq(adminAuditLogs.targetId, targetId));
      }

      const baseQuery = db
        .select({
          id: adminAuditLogs.id,
          adminUserId: adminAuditLogs.adminUserId,
          adminEmail: users.email,
          action: adminAuditLogs.action,
          targetType: adminAuditLogs.targetType,
          targetId: adminAuditLogs.targetId,
          targetName: adminAuditLogs.targetName,
          previousValue: adminAuditLogs.previousValue,
          newValue: adminAuditLogs.newValue,
          metadata: adminAuditLogs.metadata,
          ipAddress: adminAuditLogs.ipAddress,
          createdAt: adminAuditLogs.createdAt,
        })
        .from(adminAuditLogs)
        .leftJoin(users, eq(adminAuditLogs.adminUserId, users.id));

      const logs = conditions.length > 0
        ? await baseQuery.where(and(...conditions)).orderBy(desc(adminAuditLogs.createdAt)).limit(limit).offset(offset)
        : await baseQuery.orderBy(desc(adminAuditLogs.createdAt)).limit(limit).offset(offset);

      res.json({ logs, limit, offset });
    } catch (error) {
      console.error("Get audit logs error:", error);
      res.status(500).json({
        error: "Internal Server Error",
        message: "Failed to get audit logs"
      });
    }
  });

  // ============================================================================
  // Restaurant Dashboard Stats
  // ============================================================================

  app.get(
    "/api/restaurants/:restaurantId/stats",
    authenticate,
    resolveTenantFromToken,
    requireRestaurantAccess, requireActiveRestaurant,
    async (req, res) => {
      try {
        const { restaurantId } = req.params;

        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);

        const [orderStats] = await db
          .select({
            ordersToday: sql<number>`COUNT(CASE WHEN ${orders.createdAt} >= ${todayStart} THEN 1 END)::int`,
            revenueToday: sql<number>`COALESCE(SUM(CASE WHEN ${orders.createdAt} >= ${todayStart} AND ${orders.status} NOT IN ('cancelled') THEN ${orders.total}::numeric ELSE 0 END), 0)`,
            activeOrders: sql<number>`COUNT(CASE WHEN ${orders.status} IN ('pending', 'confirmed', 'preparing', 'ready') THEN 1 END)::int`,
          })
          .from(orders)
          .where(eq(orders.restaurantId, restaurantId));

        const [tableStats] = await db
          .select({
            tablesOccupied: sql<number>`COUNT(CASE WHEN ${diningTables.status} = 'occupied' THEN 1 END)::int`,
          })
          .from(diningTables)
          .where(eq(diningTables.restaurantId, restaurantId));

        const recentOrders = await db
          .select({
            id: orders.id,
            orderNumber: orders.orderNumber,
            displayNumber: orders.displayNumber,
            status: orders.status,
            total: orders.total,
            source: orders.source,
            orderType: orders.orderType,
            customerName: orders.customerName,
            createdAt: orders.createdAt,
          })
          .from(orders)
          .where(eq(orders.restaurantId, restaurantId))
          .orderBy(sql`${orders.createdAt} DESC`)
          .limit(5);

        res.json({
          ordersToday: orderStats?.ordersToday ?? 0,
          revenueToday: parseFloat(String(orderStats?.revenueToday ?? 0)),
          activeOrders: orderStats?.activeOrders ?? 0,
          tablesOccupied: tableStats?.tablesOccupied ?? 0,
          recentOrders,
        });
      } catch (error) {
        console.error("Dashboard stats error:", error);
        res.status(500).json({ error: "Failed to fetch dashboard stats" });
      }
    }
  );

  // ============================================================================
  // Restaurant Revenue & Analytics Reports
  // ============================================================================
  app.get(
    "/api/restaurants/:restaurantId/reports/revenue",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("reports:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const { period, startDate, endDate } = req.query;

        const report = await getRevenueReport(restaurantId, {
          period: period as RevenueReportOptions["period"],
          startDate: startDate as string,
          endDate: endDate as string,
        });

        res.json(report);
      } catch (error) {
        console.error("Revenue report error:", error);
        res.status(500).json({
          error: "Internal Server Error",
          message: error instanceof Error ? error.message : "Failed to generate revenue report",
        });
      }
    }
  );

  // ============================================================================
  // Restaurant Staff Management Endpoints
  // ============================================================================

  // List restaurant staff
  app.get(
    "/api/restaurants/:restaurantId/staff",
    authenticate,
    resolveTenantFromToken,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("staff:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;

        const staffList = await db
          .select({
            id: restaurantUsers.id,
            userId: users.id,
            email: users.email,
            firstName: users.firstName,
            lastName: users.lastName,
            phone: users.phone,
            avatarUrl: users.avatarUrl,
            roleId: roles.id,
            roleName: roles.name,
            pin: restaurantUsers.pin,
            isActive: restaurantUsers.isActive,
            hiredAt: restaurantUsers.hiredAt,
            createdAt: restaurantUsers.createdAt,
          })
          .from(restaurantUsers)
          .innerJoin(users, eq(restaurantUsers.userId, users.id))
          .innerJoin(roles, eq(restaurantUsers.roleId, roles.id))
          .where(eq(restaurantUsers.restaurantId, restaurantId))
          .orderBy(restaurantUsers.createdAt);

        const defaultMemberId = staffList.length > 0 ? staffList[0].id : null;

        const staff = staffList.map(s => ({
          ...s,
          isDefault: s.id === defaultMemberId,
        }));

        res.json({ staff });
      } catch (error) {
        console.error("List staff error:", error);
        res.status(500).json({
          error: "Internal Server Error",
          message: "Failed to list staff"
        });
      }
    }
  );

  // Add staff member to restaurant
  app.post(
    "/api/restaurants/:restaurantId/staff",
    authenticate,
    resolveTenantFromToken,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("staff:create"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const { email, password, firstName, lastName, phone, roleId, pin } = req.body;

        if (!email || !password || !roleId) {
          return res.status(400).json({
            error: "Bad Request",
            message: "Email, password, and roleId are required"
          });
        }

        // Verify role belongs to this restaurant
        const [role] = await db
          .select()
          .from(roles)
          .where(and(
            eq(roles.id, roleId),
            eq(roles.restaurantId, restaurantId)
          ))
          .limit(1);

        if (!role) {
          return res.status(400).json({
            error: "Bad Request",
            message: "Invalid role for this restaurant"
          });
        }

        // Check if user already exists
        let [user] = await db
          .select()
          .from(users)
          .where(eq(users.email, email.toLowerCase()))
          .limit(1);

        if (!user) {
          // Create new user
          const hashedPassword = await bcrypt.hash(password, 10);
          [user] = await db
            .insert(users)
            .values({
              email: email.toLowerCase(),
              password: hashedPassword,
              firstName,
              lastName,
              phone,
              isActive: true,
            })
            .returning();
        }

        // Check if already a member of this restaurant
        const [existingMembership] = await db
          .select()
          .from(restaurantUsers)
          .where(and(
            eq(restaurantUsers.userId, user.id),
            eq(restaurantUsers.restaurantId, restaurantId)
          ))
          .limit(1);

        if (existingMembership) {
          return res.status(409).json({
            error: "Conflict",
            message: "User is already a staff member of this restaurant"
          });
        }

        // Add to restaurant
        const [restaurantUser] = await db
          .insert(restaurantUsers)
          .values({
            restaurantId,
            userId: user.id,
            roleId,
            pin,
            isActive: true,
            hiredAt: new Date(),
          })
          .returning();

        res.status(201).json({
          staff: {
            id: restaurantUser.id,
            userId: user.id,
            email: user.email,
            firstName: user.firstName,
            lastName: user.lastName,
            roleId: role.id,
            roleName: role.name,
            isActive: restaurantUser.isActive,
          },
        });
      } catch (error) {
        console.error("Add staff error:", error);
        res.status(500).json({
          error: "Internal Server Error",
          message: "Failed to add staff member"
        });
      }
    }
  );

  // Delete staff member
  app.delete(
    "/api/restaurants/:restaurantId/staff/:staffId",
    authenticate,
    resolveTenantFromToken,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("staff:delete"),
    async (req, res) => {
      try {
        const { restaurantId, staffId } = req.params;

        // Get the staff member
        const [member] = await db
          .select({
            id: restaurantUsers.id,
            userId: restaurantUsers.userId,
            roleId: restaurantUsers.roleId,
            createdAt: restaurantUsers.createdAt,
          })
          .from(restaurantUsers)
          .where(and(
            eq(restaurantUsers.id, staffId),
            eq(restaurantUsers.restaurantId, restaurantId)
          ))
          .limit(1);

        if (!member) {
          return res.status(404).json({ error: "Staff member not found" });
        }

        // Prevent self-deletion
        const currentUserId = (req as any).user?.id;
        if (member.userId === currentUserId) {
          return res.status(403).json({
            error: "Forbidden",
            message: "You cannot delete your own account"
          });
        }

        const [earliestMember] = await db
          .select({ id: restaurantUsers.id })
          .from(restaurantUsers)
          .where(eq(restaurantUsers.restaurantId, restaurantId))
          .orderBy(restaurantUsers.createdAt)
          .limit(1);

        if (earliestMember && earliestMember.id === staffId) {
          return res.status(403).json({
            error: "Forbidden",
            message: "Cannot delete the default restaurant admin"
          });
        }

        // Delete the restaurant_users record (not the user account itself)
        await withTransactionRetry(async (tx) => {
          await tx
            .delete(restaurantUsers)
            .where(and(
              eq(restaurantUsers.id, staffId),
              eq(restaurantUsers.restaurantId, restaurantId)
            ));
        });

        res.json({ message: "Staff member removed successfully" });
      } catch (error) {
        console.error("Delete staff error:", error);
        res.status(500).json({
          error: "Internal Server Error",
          message: "Failed to delete staff member"
        });
      }
    }
  );

  // Update staff member
  app.patch(
    "/api/restaurants/:restaurantId/staff/:staffId",
    authenticate,
    resolveTenantFromToken,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("staff:update"),
    async (req, res) => {
      try {
        const { restaurantId, staffId } = req.params;
        const { roleId, pin, isActive, firstName, lastName, email, password } = req.body;

        const [existingStaff] = await db
          .select()
          .from(restaurantUsers)
          .where(and(
            eq(restaurantUsers.id, staffId),
            eq(restaurantUsers.restaurantId, restaurantId)
          ))
          .limit(1);

        if (!existingStaff) {
          return res.status(404).json({
            error: "Not Found",
            message: "Staff member not found"
          });
        }

        const hasUserLevelChanges = firstName !== undefined || lastName !== undefined || email !== undefined || password !== undefined;

        if (hasUserLevelChanges) {
          const currentUserId = req.user?.userId;
          const [earliestMember] = await db
            .select({ id: restaurantUsers.id, userId: restaurantUsers.userId })
            .from(restaurantUsers)
            .where(eq(restaurantUsers.restaurantId, restaurantId))
            .orderBy(restaurantUsers.createdAt)
            .limit(1);

          if (!earliestMember || earliestMember.userId !== currentUserId) {
            return res.status(403).json({
              error: "Forbidden",
              message: "Only the default admin can edit staff account details"
            });
          }
        }

        if (roleId) {
          const [role] = await db
            .select()
            .from(roles)
            .where(and(
              eq(roles.id, roleId),
              eq(roles.restaurantId, restaurantId)
            ))
            .limit(1);

          if (!role) {
            return res.status(400).json({
              error: "Bad Request",
              message: "Invalid role for this restaurant"
            });
          }
        }

        if (email) {
          const [existingUser] = await db
            .select({ id: users.id })
            .from(users)
            .where(and(
              eq(users.email, email.toLowerCase()),
              sql`${users.id} != ${existingStaff.userId}`
            ))
            .limit(1);

          if (existingUser) {
            return res.status(409).json({
              error: "Conflict",
              message: "Email is already in use by another account"
            });
          }
        }

        const restaurantUserUpdates: Partial<typeof existingStaff> = {};
        if (roleId !== undefined) restaurantUserUpdates.roleId = roleId;
        if (pin !== undefined) restaurantUserUpdates.pin = pin;
        if (isActive !== undefined) restaurantUserUpdates.isActive = isActive;

        const userUpdates: Record<string, any> = {};
        if (hasUserLevelChanges) {
          if (firstName !== undefined) userUpdates.firstName = firstName;
          if (lastName !== undefined) userUpdates.lastName = lastName;
          if (email !== undefined) userUpdates.email = email.toLowerCase();
          if (password) {
            userUpdates.password = await bcrypt.hash(password, 10);
          }
        }

        if (Object.keys(userUpdates).length > 0 || Object.keys(restaurantUserUpdates).length > 0) {
          await withTransactionRetry(async (tx) => {
            // Canonical lock order: users -> restaurant_users -> service_requests -> dining_tables
            if (Object.keys(userUpdates).length > 0) {
              await tx
                .update(users)
                .set(userUpdates)
                .where(eq(users.id, existingStaff.userId));
            }

            if (Object.keys(restaurantUserUpdates).length > 0) {
              await tx
                .update(restaurantUsers)
                .set({ ...restaurantUserUpdates, updatedAt: new Date() })
                .where(and(
                  eq(restaurantUsers.id, staffId),
                  eq(restaurantUsers.restaurantId, restaurantId)
                ));
            }
          });
        }

        res.json({ message: "Staff member updated successfully" });
      } catch (error) {
        console.error("Update staff error:", error);
        res.status(500).json({
          error: "Internal Server Error",
          message: "Failed to update staff member"
        });
      }
    }
  );

  // Remove staff member
  app.delete(
    "/api/restaurants/:restaurantId/staff/:staffId",
    authenticate,
    resolveTenantFromToken,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("staff:delete"),
    async (req, res) => {
      try {
        const { restaurantId, staffId } = req.params;

        const [deleted] = await withTransactionRetry(async (tx) => {
          return tx
            .delete(restaurantUsers)
            .where(and(
              eq(restaurantUsers.id, staffId),
              eq(restaurantUsers.restaurantId, restaurantId)
            ))
            .returning();
        });

        if (!deleted) {
          return res.status(404).json({
            error: "Not Found",
            message: "Staff member not found"
          });
        }

        res.json({ message: "Staff member removed" });
      } catch (error) {
        console.error("Remove staff error:", error);
        res.status(500).json({
          error: "Internal Server Error",
          message: "Failed to remove staff member"
        });
      }
    }
  );

  // ============================================================================
  // Restaurant Roles Endpoints
  // ============================================================================

  // List roles for a restaurant
  app.get(
    "/api/restaurants/:restaurantId/roles",
    authenticate,
    resolveTenantFromToken,
    requireRestaurantAccess, requireActiveRestaurant,
    async (req, res) => {
      try {
        const { restaurantId } = req.params;

        const rolesList = await db
          .select()
          .from(roles)
          .where(eq(roles.restaurantId, restaurantId))
          .orderBy(roles.name);

        res.json({ roles: rolesList });
      } catch (error) {
        console.error("List roles error:", error);
        res.status(500).json({
          error: "Internal Server Error",
          message: "Failed to list roles"
        });
      }
    }
  );

  // ============================================================================
  // Public Tenant Endpoints (for QR ordering)
  // ============================================================================

  // Get restaurant by slug (public)
  app.get("/api/restaurants/:tenantSlug", resolveTenantBySlug, async (req, res) => {
    if (!req.restaurant) {
      return res.status(404).json({
        error: "Not Found",
        message: "Restaurant not found"
      });
    }

    res.json({
      id: req.restaurant.id,
      name: req.restaurant.name,
      slug: req.restaurant.slug,
      logoUrl: req.restaurant.logoUrl,
      address: req.restaurant.address,
      city: req.restaurant.city,
      state: req.restaurant.state,
      country: req.restaurant.country,
      phone: req.restaurant.phone,
      email: req.restaurant.email,
      timezone: req.restaurant.timezone,
      currency: req.restaurant.currency,
    });
  });

  // ============================================================================
  // Feature Gating Test Endpoints
  // ============================================================================

  app.get(
    "/api/restaurants/:restaurantId/features",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    async (req, res) => {
      try {
        const { features, settings } = await getRestaurantFeatures(req.params.restaurantId);
        res.json({ features, settings });
      } catch (error) {
        console.error("Get features error:", error);
        res.status(500).json({ error: "Internal Server Error" });
      }
    }
  );

  app.post(
    "/api/restaurants/:restaurantId/features/cache/clear",
    authenticate,
    requireSuperAdmin,
    async (req, res) => {
      clearFeatureCache(req.params.restaurantId);
      res.json({ message: "Feature cache cleared" });
    }
  );

  app.get(
    "/api/test/feature/pos",
    authenticate,
    resolveTenantFromToken,
    requireFeature("pos"),
    async (req, res) => {
      res.json({
        success: true,
        message: "POS feature is enabled for this restaurant",
        restaurantId: req.tenantId,
      });
    }
  );

  app.get(
    "/api/test/feature/qr",
    authenticate,
    resolveTenantFromToken,
    requireFeature("qr_ordering"),
    async (req, res) => {
      res.json({
        success: true,
        message: "QR feature is enabled for this restaurant",
        restaurantId: req.tenantId,
      });
    }
  );

  app.get(
    "/api/test/feature/reservations",
    authenticate,
    resolveTenantFromToken,
    requireFeature("table_reservations"),
    async (req, res) => {
      res.json({
        success: true,
        message: "Table reservations feature is enabled",
        restaurantId: req.tenantId,
      });
    }
  );

  app.get(
    "/api/test/soft-toggle/split-billing",
    authenticate,
    resolveTenantFromToken,
    requireSoftToggle("split_billing"),
    async (req, res) => {
      res.json({
        success: true,
        message: "Split billing is enabled for this restaurant",
        restaurantId: req.tenantId,
      });
    }
  );

  app.get(
    "/api/test/soft-toggle/tips",
    authenticate,
    resolveTenantFromToken,
    requireSoftToggle("enable_tips"),
    async (req, res) => {
      res.json({
        success: true,
        message: "Tips are enabled for this restaurant",
        restaurantId: req.tenantId,
      });
    }
  );

  app.get(
    "/api/test/soft-toggle/kitchen-printer",
    authenticate,
    resolveTenantFromToken,
    requireSoftToggle("kitchen_printer"),
    async (req, res) => {
      res.json({
        success: true,
        message: "Kitchen printer is enabled",
        restaurantId: req.tenantId,
      });
    }
  );

  app.get(
    "/api/test/payment-method/apple-pay",
    authenticate,
    resolveTenantFromToken,
    requirePaymentMethodEnabled("apple_pay"),
    async (req, res) => {
      res.json({
        success: true,
        message: "Apple Pay is enabled for this restaurant",
        restaurantId: req.tenantId,
      });
    }
  );

  app.get(
    "/api/test/payment-method/crypto",
    authenticate,
    resolveTenantFromToken,
    requirePaymentMethodEnabled("crypto"),
    async (req, res) => {
      res.json({
        success: true,
        message: "Crypto payments are enabled",
        restaurantId: req.tenantId,
      });
    }
  );

  app.get(
    "/api/test/combined/split-payments",
    authenticate,
    resolveTenantFromToken,
    requireFeatureAndSoftToggle("split_payments", "split_billing"),
    async (req, res) => {
      res.json({
        success: true,
        message: "Split payments feature AND split billing toggle are both enabled",
        restaurantId: req.tenantId,
      });
    }
  );

  // Dedicated mock endpoints active only in test environment for gateway verification testing
  if (process.env.NODE_ENV === "test") {
    app.post("/api/test/mock-payment-intent", (req, res) => {
      registerMockPaymentIntent(req.body);
      res.json({ ok: true });
    });
    app.post("/api/test/mock-paypal-capture", (req, res) => {
      registerMockPayPalCapture(req.body);
      res.json({ ok: true });
    });
    app.post("/api/test/set-credentials", (req, res) => {
      const { provider, credentials } = req.body;
      if (provider === "stripe") setMockStripeCredentials(credentials);
      if (provider === "paypal") setMockPayPalCredentials(credentials);
      if (provider === "razorpay") setMockRazorpayCredentials(credentials);
      res.json({ ok: true });
    });
    app.post("/api/test/clear-mocks", (_req, res) => {
      clearMockGateways();
      res.json({ ok: true });
    });
  }

  // ============================================================================
  // PHASE 5: RESTAURANT DASHBOARD APIs (Admin)
  // ============================================================================

  // ----------------------------------------------------------------------------
  // MENUS CRUD
  // ----------------------------------------------------------------------------

  // List all menus for a restaurant
  app.get(
    "/api/restaurants/:restaurantId/menus",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const menuList = await db
          .select()
          .from(menus)
          .where(eq(menus.restaurantId, restaurantId))
          .orderBy(menus.sortOrder);
        res.json(menuList);
      } catch (error) {
        console.error("List menus error:", error);
        res.status(500).json({ error: "Failed to list menus" });
      }
    }
  );

  // Create a menu
  app.post(
    "/api/restaurants/:restaurantId/menus",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("menu:create"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const { name, description, isActive, isDefault, availableFrom, availableTo, availableDays, sortOrder } = req.body;

        if (!name) {
          return res.status(400).json({ error: "Menu name is required" });
        }

        const [menu] = await db
          .insert(menus)
          .values({
            restaurantId,
            name,
            description,
            isActive: isActive ?? true,
            isDefault: isDefault ?? false,
            availableFrom,
            availableTo,
            availableDays: availableDays ?? [0, 1, 2, 3, 4, 5, 6],
            sortOrder: sortOrder ?? 0,
          })
          .returning();

        res.status(201).json(menu);
      } catch (error) {
        console.error("Create menu error:", error);
        res.status(500).json({ error: "Failed to create menu" });
      }
    }
  );

  // Update a menu
  app.patch(
    "/api/restaurants/:restaurantId/menus/:menuId",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, menuId } = req.params;
        const updates = req.body;

        const [existing] = await db
          .select()
          .from(menus)
          .where(and(eq(menus.id, menuId), eq(menus.restaurantId, restaurantId)));

        if (!existing) {
          return res.status(404).json({ error: "Menu not found" });
        }

        const [updated] = await db
          .update(menus)
          .set({ ...updates, updatedAt: new Date() })
          .where(eq(menus.id, menuId))
          .returning();

        res.json(updated);
      } catch (error) {
        console.error("Update menu error:", error);
        res.status(500).json({ error: "Failed to update menu" });
      }
    }
  );

  // Delete a menu
  app.delete(
    "/api/restaurants/:restaurantId/menus/:menuId",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("menu:delete"),
    async (req, res) => {
      try {
        const { restaurantId, menuId } = req.params;

        const [existing] = await db
          .select()
          .from(menus)
          .where(and(eq(menus.id, menuId), eq(menus.restaurantId, restaurantId)));

        if (!existing) {
          return res.status(404).json({ error: "Menu not found" });
        }

        await db.delete(menus).where(eq(menus.id, menuId));
        res.json({ message: "Menu deleted successfully" });
      } catch (error) {
        console.error("Delete menu error:", error);
        res.status(500).json({ error: "Failed to delete menu" });
      }
    }
  );

  // ----------------------------------------------------------------------------
  // CATEGORIES CRUD
  // ----------------------------------------------------------------------------

  // List all categories for a restaurant
  app.get(
    "/api/restaurants/:restaurantId/categories",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const { menuId } = req.query;

        const conditions = [eq(categories.restaurantId, restaurantId)];
        if (menuId) {
          conditions.push(eq(categories.menuId, menuId as string));
        }

        const categoryList = await db
          .select()
          .from(categories)
          .where(and(...conditions))
          .orderBy(categories.sortOrder);

        res.json(categoryList);
      } catch (error) {
        console.error("List categories error:", error);
        res.status(500).json({ error: "Failed to list categories" });
      }
    }
  );

  // Create a category
  app.post(
    "/api/restaurants/:restaurantId/categories",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("menu:create"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        let { menuId, name, description, imageUrl, isActive, sortOrder } = req.body;

        if (!name) {
          return res.status(400).json({ error: "Category name is required" });
        }

        if (!menuId) {
          const [defaultMenu] = await db
            .select({ id: menus.id })
            .from(menus)
            .where(and(eq(menus.restaurantId, restaurantId), eq(menus.isActive, true)))
            .orderBy(menus.createdAt)
            .limit(1);

          if (defaultMenu) {
            menuId = defaultMenu.id;
          } else {
            const [newMenu] = await db.insert(menus).values({
              restaurantId,
              name: "Main Menu",
              isActive: true,
            }).returning();
            menuId = newMenu.id;
          }
        }

        const [category] = await db
          .insert(categories)
          .values({
            restaurantId,
            menuId,
            name,
            description,
            imageUrl,
            isActive: isActive ?? true,
            sortOrder: sortOrder ?? 0,
          })
          .returning();

        res.status(201).json(category);
      } catch (error) {
        console.error("Create category error:", error);
        res.status(500).json({ error: "Failed to create category" });
      }
    }
  );

  // Update a category
  app.patch(
    "/api/restaurants/:restaurantId/categories/:categoryId",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, categoryId } = req.params;
        const updates = req.body;

        const [existing] = await db
          .select()
          .from(categories)
          .where(and(eq(categories.id, categoryId), eq(categories.restaurantId, restaurantId)));

        if (!existing) {
          return res.status(404).json({ error: "Category not found" });
        }

        const [updated] = await db
          .update(categories)
          .set({ ...updates, updatedAt: new Date() })
          .where(eq(categories.id, categoryId))
          .returning();

        res.json(updated);
      } catch (error) {
        console.error("Update category error:", error);
        res.status(500).json({ error: "Failed to update category" });
      }
    }
  );

  // Delete a category
  app.delete(
    "/api/restaurants/:restaurantId/categories/:categoryId",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("menu:delete"),
    async (req, res) => {
      try {
        const { restaurantId, categoryId } = req.params;

        const [existing] = await db
          .select()
          .from(categories)
          .where(and(eq(categories.id, categoryId), eq(categories.restaurantId, restaurantId)));

        if (!existing) {
          return res.status(404).json({ error: "Category not found" });
        }

        await db.delete(categories).where(eq(categories.id, categoryId));
        res.json({ message: "Category deleted successfully" });
      } catch (error) {
        console.error("Delete category error:", error);
        res.status(500).json({ error: "Failed to delete category" });
      }
    }
  );

  // ----------------------------------------------------------------------------
  // MENU ITEMS CRUD
  // ----------------------------------------------------------------------------

  // List all menu items for a restaurant
  app.get(
    "/api/restaurants/:restaurantId/menu-items",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const { categoryId } = req.query;
        const caps = await getSchemaCapabilities();

        const conditions = [eq(menuItems.restaurantId, restaurantId)];
        if (categoryId) {
          conditions.push(eq(menuItems.categoryId, categoryId as string));
        }

        const items =
          caps.hasMenuItemAuto86Column && caps.hasMenuItemKitchenStation
            ? await db
                .select()
                .from(menuItems)
                .where(and(...conditions))
                .orderBy(menuItems.sortOrder)
            : (
                await db
                  .select({
                    id: menuItems.id,
                    restaurantId: menuItems.restaurantId,
                    categoryId: menuItems.categoryId,
                    name: menuItems.name,
                    description: menuItems.description,
                    price: menuItems.price,
                    compareAtPrice: menuItems.compareAtPrice,
                    cost: menuItems.cost,
                    imageUrl: menuItems.imageUrl,
                    sku: menuItems.sku,
                    barcode: menuItems.barcode,
                    isAvailable: menuItems.isAvailable,
                    isPopular: menuItems.isPopular,
                    isNew: menuItems.isNew,
                    preparationTime: menuItems.preparationTime,
                    calories: menuItems.calories,
                    allergens: menuItems.allergens,
                    tags: menuItems.tags,
                    sortOrder: menuItems.sortOrder,
                    createdAt: menuItems.createdAt,
                    updatedAt: menuItems.updatedAt,
                  })
                  .from(menuItems)
                  .where(and(...conditions))
                  .orderBy(menuItems.sortOrder)
              ).map((item) => ({
                ...item,
                autoDisabledByStock: false,
                kitchenStation: "main",
              }));

        res.json(items);
      } catch (error) {
        console.error("List menu items error:", error);
        res.status(500).json({ error: "Failed to list menu items" });
      }
    }
  );

  // Create a menu item
  app.post(
    "/api/restaurants/:restaurantId/menu-items",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("menu:create"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const {
          categoryId, name, description, price, compareAtPrice, cost,
          imageUrl, sku, barcode, isAvailable, isPopular, isNew,
          preparationTime, kitchenStation, calories, allergens, tags, sortOrder
        } = req.body;

        if (!name || price === undefined) {
          return res.status(400).json({ error: "Name and price are required" });
        }

        const caps = await getSchemaCapabilities();
        const [item] = await db
          .insert(menuItems)
          .values({
            restaurantId,
            categoryId,
            name,
            description,
            price: price.toString(),
            compareAtPrice: compareAtPrice?.toString(),
            cost: cost?.toString(),
            imageUrl,
            sku,
            barcode,
            isAvailable: isAvailable ?? true,
            isPopular: isPopular ?? false,
            isNew: isNew ?? false,
            preparationTime,
            ...(caps.hasMenuItemKitchenStation && kitchenStation !== undefined
              ? { kitchenStation: normalizeKitchenStation(kitchenStation) }
              : {}),
            calories,
            allergens: allergens ?? [],
            tags: tags ?? [],
            sortOrder: sortOrder ?? 0,
          })
          .returning();

        res.status(201).json(item);
      } catch (error) {
        console.error("Create menu item error:", error);
        res.status(500).json({ error: "Failed to create menu item" });
      }
    }
  );

  // Get a single menu item with its modifier groups
  app.get(
    "/api/restaurants/:restaurantId/menu-items/:itemId",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId, itemId } = req.params;

        const [item] = await db
          .select()
          .from(menuItems)
          .where(and(eq(menuItems.id, itemId), eq(menuItems.restaurantId, restaurantId)));

        if (!item) {
          return res.status(404).json({ error: "Menu item not found" });
        }

        // Get linked modifier groups
        const linkedGroups = await db
          .select({
            linkId: menuItemModifierGroups.id,
            sortOrder: menuItemModifierGroups.sortOrder,
            group: modifierGroups,
          })
          .from(menuItemModifierGroups)
          .innerJoin(modifierGroups, eq(menuItemModifierGroups.modifierGroupId, modifierGroups.id))
          .where(eq(menuItemModifierGroups.menuItemId, itemId))
          .orderBy(menuItemModifierGroups.sortOrder);

        // Get modifiers for each group
        const groupIds = linkedGroups.map(lg => lg.group.id);
        const modifierList = groupIds.length > 0
          ? await db
            .select()
            .from(modifiers)
            .where(sql`${modifiers.modifierGroupId} IN (${sql.raw(groupIds.map(id => `'${id}'`).join(","))})`)
            .orderBy(modifiers.sortOrder)
          : [];

        const modifiersByGroup = modifierList.reduce((acc, mod) => {
          if (!acc[mod.modifierGroupId]) acc[mod.modifierGroupId] = [];
          acc[mod.modifierGroupId].push(mod);
          return acc;
        }, {} as Record<string, typeof modifierList>);

        res.json({
          ...item,
          modifierGroups: linkedGroups.map(lg => ({
            ...lg.group,
            linkSortOrder: lg.sortOrder,
            modifiers: modifiersByGroup[lg.group.id] || [],
          })),
        });
      } catch (error) {
        console.error("Get menu item error:", error);
        res.status(500).json({ error: "Failed to get menu item" });
      }
    }
  );

  // Update a menu item
  app.patch(
    "/api/restaurants/:restaurantId/menu-items/:itemId",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, itemId } = req.params;
        const updates = { ...req.body };

        // Convert price fields to strings if provided
        if (updates.price !== undefined) updates.price = updates.price.toString();
        if (updates.compareAtPrice !== undefined) updates.compareAtPrice = updates.compareAtPrice.toString();
        if (updates.cost !== undefined) updates.cost = updates.cost.toString();
        if (updates.kitchenStation !== undefined) {
          const caps = await getSchemaCapabilities();
          if (caps.hasMenuItemKitchenStation) {
            updates.kitchenStation = normalizeKitchenStation(updates.kitchenStation);
          } else {
            delete updates.kitchenStation;
          }
        }
        if (updates.isAvailable !== undefined) {
          const caps = await getSchemaCapabilities();
          if (caps.hasMenuItemAuto86Column) {
            updates.autoDisabledByStock = false;
          }
        }

        const [existing] = await db
          .select()
          .from(menuItems)
          .where(and(eq(menuItems.id, itemId), eq(menuItems.restaurantId, restaurantId)));

        if (!existing) {
          return res.status(404).json({ error: "Menu item not found" });
        }

        const [updated] = await db
          .update(menuItems)
          .set({ ...updates, updatedAt: new Date() })
          .where(eq(menuItems.id, itemId))
          .returning();

        res.json(updated);
      } catch (error) {
        console.error("Update menu item error:", error);
        res.status(500).json({ error: "Failed to update menu item" });
      }
    }
  );

  // Delete a menu item
  app.delete(
    "/api/restaurants/:restaurantId/menu-items/:itemId",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("menu:delete"),
    async (req, res) => {
      try {
        const { restaurantId, itemId } = req.params;

        const [existing] = await db
          .select()
          .from(menuItems)
          .where(and(eq(menuItems.id, itemId), eq(menuItems.restaurantId, restaurantId)));

        if (!existing) {
          return res.status(404).json({ error: "Menu item not found" });
        }

        await db.delete(menuItems).where(eq(menuItems.id, itemId));
        res.json({ message: "Menu item deleted successfully" });
      } catch (error) {
        console.error("Delete menu item error:", error);
        res.status(500).json({ error: "Failed to delete menu item" });
      }
    }
  );

  // ----------------------------------------------------------------------------
  // MODIFIER GROUPS CRUD
  // ----------------------------------------------------------------------------

  // List all modifier groups for a restaurant
  app.get(
    "/api/restaurants/:restaurantId/modifier-groups",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;

        const groups = await db
          .select()
          .from(modifierGroups)
          .where(eq(modifierGroups.restaurantId, restaurantId))
          .orderBy(modifierGroups.sortOrder);

        res.json(groups);
      } catch (error) {
        console.error("List modifier groups error:", error);
        res.status(500).json({ error: "Failed to list modifier groups" });
      }
    }
  );

  // Create a modifier group
  app.post(
    "/api/restaurants/:restaurantId/modifier-groups",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("menu:create"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const { name, description, isRequired, minSelections, maxSelections, sortOrder } = req.body;

        if (!name) {
          return res.status(400).json({ error: "Modifier group name is required" });
        }

        const [group] = await db
          .insert(modifierGroups)
          .values({
            restaurantId,
            name,
            description,
            isRequired: isRequired ?? false,
            minSelections: minSelections ?? 0,
            maxSelections: maxSelections ?? 1,
            sortOrder: sortOrder ?? 0,
          })
          .returning();

        res.status(201).json(group);
      } catch (error) {
        console.error("Create modifier group error:", error);
        res.status(500).json({ error: "Failed to create modifier group" });
      }
    }
  );

  // Update a modifier group
  app.patch(
    "/api/restaurants/:restaurantId/modifier-groups/:groupId",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, groupId } = req.params;
        const updates = req.body;

        const [existing] = await db
          .select()
          .from(modifierGroups)
          .where(and(eq(modifierGroups.id, groupId), eq(modifierGroups.restaurantId, restaurantId)));

        if (!existing) {
          return res.status(404).json({ error: "Modifier group not found" });
        }

        const [updated] = await db
          .update(modifierGroups)
          .set({ ...updates, updatedAt: new Date() })
          .where(eq(modifierGroups.id, groupId))
          .returning();

        res.json(updated);
      } catch (error) {
        console.error("Update modifier group error:", error);
        res.status(500).json({ error: "Failed to update modifier group" });
      }
    }
  );

  // Delete a modifier group
  app.delete(
    "/api/restaurants/:restaurantId/modifier-groups/:groupId",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("menu:delete"),
    async (req, res) => {
      try {
        const { restaurantId, groupId } = req.params;

        const [existing] = await db
          .select()
          .from(modifierGroups)
          .where(and(eq(modifierGroups.id, groupId), eq(modifierGroups.restaurantId, restaurantId)));

        if (!existing) {
          return res.status(404).json({ error: "Modifier group not found" });
        }

        await db.delete(modifierGroups).where(eq(modifierGroups.id, groupId));
        res.json({ message: "Modifier group deleted successfully" });
      } catch (error) {
        console.error("Delete modifier group error:", error);
        res.status(500).json({ error: "Failed to delete modifier group" });
      }
    }
  );

  // ----------------------------------------------------------------------------
  // MODIFIERS CRUD (within a modifier group)
  // ----------------------------------------------------------------------------

  // List modifiers in a group
  app.get(
    "/api/restaurants/:restaurantId/modifier-groups/:groupId/modifiers",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId, groupId } = req.params;

        // Verify group belongs to restaurant
        const [group] = await db
          .select()
          .from(modifierGroups)
          .where(and(eq(modifierGroups.id, groupId), eq(modifierGroups.restaurantId, restaurantId)));

        if (!group) {
          return res.status(404).json({ error: "Modifier group not found" });
        }

        const modifierList = await db
          .select()
          .from(modifiers)
          .where(eq(modifiers.modifierGroupId, groupId))
          .orderBy(modifiers.sortOrder);

        res.json(modifierList);
      } catch (error) {
        console.error("List modifiers error:", error);
        res.status(500).json({ error: "Failed to list modifiers" });
      }
    }
  );

  // Create a modifier
  app.post(
    "/api/restaurants/:restaurantId/modifier-groups/:groupId/modifiers",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("menu:create"),
    async (req, res) => {
      try {
        const { restaurantId, groupId } = req.params;
        const { name, price, isDefault, isAvailable, sortOrder } = req.body;

        // Verify group belongs to restaurant
        const [group] = await db
          .select()
          .from(modifierGroups)
          .where(and(eq(modifierGroups.id, groupId), eq(modifierGroups.restaurantId, restaurantId)));

        if (!group) {
          return res.status(404).json({ error: "Modifier group not found" });
        }

        if (!name) {
          return res.status(400).json({ error: "Modifier name is required" });
        }

        const [modifier] = await db
          .insert(modifiers)
          .values({
            modifierGroupId: groupId,
            name,
            price: price?.toString() ?? "0.00",
            isDefault: isDefault ?? false,
            isAvailable: isAvailable ?? true,
            sortOrder: sortOrder ?? 0,
          })
          .returning();

        res.status(201).json(modifier);
      } catch (error) {
        console.error("Create modifier error:", error);
        res.status(500).json({ error: "Failed to create modifier" });
      }
    }
  );

  // Update a modifier
  app.patch(
    "/api/restaurants/:restaurantId/modifier-groups/:groupId/modifiers/:modifierId",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, groupId, modifierId } = req.params;
        const updates = { ...req.body };

        if (updates.price !== undefined) updates.price = updates.price.toString();

        // Verify group belongs to restaurant
        const [group] = await db
          .select()
          .from(modifierGroups)
          .where(and(eq(modifierGroups.id, groupId), eq(modifierGroups.restaurantId, restaurantId)));

        if (!group) {
          return res.status(404).json({ error: "Modifier group not found" });
        }

        const [existing] = await db
          .select()
          .from(modifiers)
          .where(and(eq(modifiers.id, modifierId), eq(modifiers.modifierGroupId, groupId)));

        if (!existing) {
          return res.status(404).json({ error: "Modifier not found" });
        }

        const [updated] = await db
          .update(modifiers)
          .set({ ...updates, updatedAt: new Date() })
          .where(eq(modifiers.id, modifierId))
          .returning();

        res.json(updated);
      } catch (error) {
        console.error("Update modifier error:", error);
        res.status(500).json({ error: "Failed to update modifier" });
      }
    }
  );

  // Delete a modifier
  app.delete(
    "/api/restaurants/:restaurantId/modifier-groups/:groupId/modifiers/:modifierId",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("menu:delete"),
    async (req, res) => {
      try {
        const { restaurantId, groupId, modifierId } = req.params;

        // Verify group belongs to restaurant
        const [group] = await db
          .select()
          .from(modifierGroups)
          .where(and(eq(modifierGroups.id, groupId), eq(modifierGroups.restaurantId, restaurantId)));

        if (!group) {
          return res.status(404).json({ error: "Modifier group not found" });
        }

        const [existing] = await db
          .select()
          .from(modifiers)
          .where(and(eq(modifiers.id, modifierId), eq(modifiers.modifierGroupId, groupId)));

        if (!existing) {
          return res.status(404).json({ error: "Modifier not found" });
        }

        await db.delete(modifiers).where(eq(modifiers.id, modifierId));
        res.json({ message: "Modifier deleted successfully" });
      } catch (error) {
        console.error("Delete modifier error:", error);
        res.status(500).json({ error: "Failed to delete modifier" });
      }
    }
  );

  // ----------------------------------------------------------------------------
  // MENU ITEM <-> MODIFIER GROUP LINKING
  // ----------------------------------------------------------------------------

  // Link a modifier group to a menu item
  app.post(
    "/api/restaurants/:restaurantId/menu-items/:itemId/modifier-groups",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, itemId } = req.params;
        const { modifierGroupId, sortOrder } = req.body;

        // Verify item belongs to restaurant
        const [item] = await db
          .select()
          .from(menuItems)
          .where(and(eq(menuItems.id, itemId), eq(menuItems.restaurantId, restaurantId)));

        if (!item) {
          return res.status(404).json({ error: "Menu item not found" });
        }

        // Verify group belongs to restaurant
        const [group] = await db
          .select()
          .from(modifierGroups)
          .where(and(eq(modifierGroups.id, modifierGroupId), eq(modifierGroups.restaurantId, restaurantId)));

        if (!group) {
          return res.status(404).json({ error: "Modifier group not found" });
        }

        const [link] = await db
          .insert(menuItemModifierGroups)
          .values({
            menuItemId: itemId,
            modifierGroupId,
            sortOrder: sortOrder ?? 0,
          })
          .returning();

        res.status(201).json(link);
      } catch (error: any) {
        if (error.code === "23505") {
          return res.status(409).json({ error: "Modifier group already linked to this item" });
        }
        console.error("Link modifier group error:", error);
        res.status(500).json({ error: "Failed to link modifier group" });
      }
    }
  );

  // Unlink a modifier group from a menu item
  app.delete(
    "/api/restaurants/:restaurantId/menu-items/:itemId/modifier-groups/:groupId",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, itemId, groupId } = req.params;

        // Verify item belongs to restaurant
        const [item] = await db
          .select()
          .from(menuItems)
          .where(and(eq(menuItems.id, itemId), eq(menuItems.restaurantId, restaurantId)));

        if (!item) {
          return res.status(404).json({ error: "Menu item not found" });
        }

        const [existing] = await db
          .select()
          .from(menuItemModifierGroups)
          .where(and(
            eq(menuItemModifierGroups.menuItemId, itemId),
            eq(menuItemModifierGroups.modifierGroupId, groupId)
          ));

        if (!existing) {
          return res.status(404).json({ error: "Link not found" });
        }

        await db
          .delete(menuItemModifierGroups)
          .where(and(
            eq(menuItemModifierGroups.menuItemId, itemId),
            eq(menuItemModifierGroups.modifierGroupId, groupId)
          ));

        res.json({ message: "Modifier group unlinked successfully" });
      } catch (error) {
        console.error("Unlink modifier group error:", error);
        res.status(500).json({ error: "Failed to unlink modifier group" });
      }
    }
  );

  // ----------------------------------------------------------------------------
  // DINING TABLES CRUD
  // ----------------------------------------------------------------------------

  // List all dining tables for a restaurant
  app.get(
    "/api/restaurants/:restaurantId/tables",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("tables:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const caps = await getSchemaCapabilities();

        const tableList = caps.hasWaiterTableColumns
          ? await db
              .select({
                table: diningTables,
                serverFirstName: users.firstName,
                serverLastName: users.lastName,
                serverEmail: users.email,
              })
              .from(diningTables)
              .leftJoin(users, eq(diningTables.assignedServerId, users.id))
              .where(eq(diningTables.restaurantId, restaurantId))
              .orderBy(diningTables.number)
          : (
              await db
                .select({
                  id: diningTables.id,
                  restaurantId: diningTables.restaurantId,
                  number: diningTables.number,
                  name: diningTables.name,
                  capacity: diningTables.capacity,
                  section: diningTables.section,
                  status: diningTables.status,
                  isActive: diningTables.isActive,
                  positionX: diningTables.positionX,
                  positionY: diningTables.positionY,
                  createdAt: diningTables.createdAt,
                  updatedAt: diningTables.updatedAt,
                })
                .from(diningTables)
                .where(eq(diningTables.restaurantId, restaurantId))
                .orderBy(diningTables.number)
            ).map((row) => ({
              table: { ...row, assignedServerId: null },
              serverFirstName: null,
              serverLastName: null,
              serverEmail: null,
            }));

        // Get active QR tokens for all tables
        const activeTokens = await db
          .select()
          .from(qrTokens)
          .where(and(eq(qrTokens.restaurantId, restaurantId), eq(qrTokens.isActive, true)));

        // Map tokens by tableId for quick lookup
        const tokensByTable = new Map(
          activeTokens.map((token) => [token.tableId, token.token])
        );

        // Add qrToken and assignedServerName to each table
        const tablesWithQr = tableList.map(({ table, serverFirstName, serverLastName, serverEmail }) => {
          const fullName = [serverFirstName, serverLastName].filter(Boolean).join(" ").trim();
          return {
            ...table,
            assignedServerName: fullName || serverEmail || null,
            qrToken: tokensByTable.get(table.id) || null,
          };
        });

        res.json(tablesWithQr);
      } catch (error) {
        console.error("List tables error:", error);
        res.status(500).json({ error: "Failed to list tables" });
      }
    }
  );

  // Create a dining table
  app.post(
    "/api/restaurants/:restaurantId/tables",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("tables:create"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const { number, name, capacity, section, status, isActive, positionX, positionY } = req.body;

        if (!number) {
          return res.status(400).json({ error: "Table number is required" });
        }

        const [table] = await db
          .insert(diningTables)
          .values({
            restaurantId,
            number,
            name,
            capacity: capacity ?? 4,
            section,
            status: status ?? "available",
            isActive: isActive ?? true,
            positionX,
            positionY,
          })
          .returning();

        res.status(201).json(table);
      } catch (error: any) {
        if (error.code === "23505") {
          return res.status(409).json({ error: "Table number already exists" });
        }
        console.error("Create table error:", error);
        res.status(500).json({ error: "Failed to create table" });
      }
    }
  );

  // Update a dining table
  app.patch(
    "/api/restaurants/:restaurantId/tables/:tableId",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("tables:update"),
    async (req, res) => {
      try {
        const { restaurantId, tableId } = req.params;
        const updates = req.body;

        if ("assignedServerId" in updates && !canManageTableAssignments(req.user)) {
          return res.status(403).json({
            error: "Forbidden",
            message: "Manager or admin permissions required to assign tables",
          });
        }

        const txResult = await withTransactionRetry(async (tx) => {
          // Canonical lock order when assigning a server: users -> restaurant_users -> roles -> dining_tables
          if (updates.assignedServerId) {
            const check = await validateRestaurantStaffMember(
              tx,
              restaurantId,
              updates.assignedServerId,
              { requireFloorRole: true }
            );
            if (!check.valid) {
              return { status: 400 as const, body: { error: check.error } };
            }
          }

          const [existing] = await tx
            .select()
            .from(diningTables)
            .where(and(eq(diningTables.id, tableId), eq(diningTables.restaurantId, restaurantId)));

          if (!existing) {
            return { status: 404 as const, body: { error: "Table not found" } };
          }

          // Prevent marking table available if active orders exist
          if (updates.status === 'available' && !req.body.force) {
            const activeOrders = await tx
              .select({ id: orders.id, orderNumber: orders.orderNumber })
              .from(orders)
              .where(and(
                eq(orders.tableId, tableId),
                eq(orders.restaurantId, restaurantId),
                notInArray(orders.status, ['completed', 'cancelled'])
              ));
            if (activeOrders.length > 0) {
              return {
                status: 400 as const,
                body: {
                  error: `Cannot release table: active orders still exist for this table`,
                  activeOrdersCount: activeOrders.length,
                  activeOrderNumbers: activeOrders.map(o => o.orderNumber),
                },
              };
            }
          }

          const [updated] = await tx
            .update(diningTables)
            .set({ ...updates, updatedAt: new Date() })
            .where(and(eq(diningTables.id, tableId), eq(diningTables.restaurantId, restaurantId)))
            .returning();

          return {
            status: 200 as const,
            assignmentChanged: existing.assignedServerId !== updated.assignedServerId,
            previousServerId: existing.assignedServerId ?? null,
            body: updated,
          };
        });

        if (txResult.status === 200) {
          emitTenantEvent(app, restaurantId, "table:updated", txResult.body);
          if (txResult.assignmentChanged) {
            emitTenantEvent(app, restaurantId, "table:assigned", {
              tableId,
              restaurantId,
              assignedServerId: txResult.body.assignedServerId,
              previousServerId: txResult.previousServerId,
              table: txResult.body,
            });
          }
        }

        res.status(txResult.status).json(txResult.body);
      } catch (error: any) {
        if (error.code === "23505") {
          return res.status(409).json({ error: "Table number already exists" });
        }
        console.error("Update table error:", error);
        res.status(500).json({ error: "Failed to update table" });
      }
    }
  );

  // Explicit Table Clearing / Release (Staff confirms table is vacant & cleaned)
  app.post(
    ["/api/restaurants/:restaurantId/tables/:tableId/release", "/api/restaurants/:restaurantId/tables/:tableId/clear"],
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("tables:update", "tables:*", "orders:update"),
    async (req, res) => {
      try {
        const { restaurantId, tableId } = req.params;

        const [table] = await db
          .select()
          .from(diningTables)
          .where(and(eq(diningTables.id, tableId), eq(diningTables.restaurantId, restaurantId)));

        if (!table) {
          return res.status(404).json({ error: "Table not found" });
        }

        // Check for active orders associated with this table
        const activeOrders = await db
          .select({ id: orders.id, orderNumber: orders.orderNumber, status: orders.status })
          .from(orders)
          .where(and(
            eq(orders.tableId, tableId),
            eq(orders.restaurantId, restaurantId),
            notInArray(orders.status, ['completed', 'cancelled'])
          ));

        if (activeOrders.length > 0) {
          return res.status(400).json({
            error: `Cannot release table: ${activeOrders.length} active order(s) still exist for this table`,
            activeOrdersCount: activeOrders.length,
            activeOrders: activeOrders.map(o => ({ id: o.id, orderNumber: o.orderNumber, status: o.status })),
          });
        }

        const [updatedTable] = await db
          .update(diningTables)
          .set({ status: 'available', updatedAt: new Date() })
          .where(eq(diningTables.id, tableId))
          .returning();

        const io = app.get("io") as SocketIOServer;
        io.to(getTenantRoom(restaurantId)).emit("table:updated", updatedTable);

        res.json({
          message: "Table confirmed vacant and cleaned. Marked available.",
          table: updatedTable,
        });
      } catch (error) {
        console.error("Release table error:", error);
        res.status(500).json({ error: "Failed to release table" });
      }
    }
  );

  // Delete a dining table
  app.delete(
    "/api/restaurants/:restaurantId/tables/:tableId",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("tables:delete"),
    async (req, res) => {
      try {
        const { restaurantId, tableId } = req.params;

        const [existing] = await db
          .select()
          .from(diningTables)
          .where(and(eq(diningTables.id, tableId), eq(diningTables.restaurantId, restaurantId)));

        if (!existing) {
          return res.status(404).json({ error: "Table not found" });
        }

        const activeOrders = await db
          .select({ id: orders.id })
          .from(orders)
          .where(and(
            eq(orders.tableId, tableId),
            notInArray(orders.status, ['completed', 'cancelled'])
          ));

        if (activeOrders.length > 0) {
          return res.status(400).json({ error: "Cannot delete table with active orders. Complete or cancel all orders first." });
        }

        await db.delete(diningTables).where(eq(diningTables.id, tableId));
        res.json({ message: "Table deleted successfully" });
      } catch (error) {
        console.error("Delete table error:", error);
        res.status(500).json({ error: "Failed to delete table" });
      }
    }
  );

  // ----------------------------------------------------------------------------
  // QR TOKENS MANAGEMENT
  // ----------------------------------------------------------------------------

  // List all QR tokens for a restaurant
  app.get(
    "/api/restaurants/:restaurantId/qr-tokens",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("qr_ordering"),
    requirePermission("tables:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;

        const tokens = await db
          .select({
            id: qrTokens.id,
            restaurantId: qrTokens.restaurantId,
            tableId: qrTokens.tableId,
            tableNumber: diningTables.number,
            token: qrTokens.token,
            qrCodeUrl: qrTokens.qrCodeUrl,
            tokenType: qrTokens.tokenType,
            isActive: qrTokens.isActive,
            scansCount: qrTokens.scansCount,
            lastScannedAt: qrTokens.lastScannedAt,
            expiresAt: qrTokens.expiresAt,
            createdAt: qrTokens.createdAt,
          })
          .from(qrTokens)
          .leftJoin(diningTables, eq(qrTokens.tableId, diningTables.id))
          .where(eq(qrTokens.restaurantId, restaurantId))
          .orderBy(diningTables.number);

        res.json(tokens);
      } catch (error) {
        console.error("List QR tokens error:", error);
        res.status(500).json({ error: "Failed to list QR tokens" });
      }
    }
  );

  // Generate QR token for a table
  app.post(
    "/api/restaurants/:restaurantId/tables/:tableId/qr-token",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("qr_ordering"),
    requirePermission("tables:update"),
    async (req, res) => {
      try {
        const { restaurantId, tableId } = req.params;
        const { expiresAt, tokenType } = req.body;

        // Verify table belongs to restaurant
        const [table] = await db
          .select()
          .from(diningTables)
          .where(and(eq(diningTables.id, tableId), eq(diningTables.restaurantId, restaurantId)));

        if (!table) {
          return res.status(404).json({ error: "Table not found" });
        }

        // Generate unique 4-character token
        const token = await generateUniqueQrToken();

        // Deactivate any existing tokens for this table
        await db
          .update(qrTokens)
          .set({ isActive: false, updatedAt: new Date() })
          .where(and(eq(qrTokens.tableId, tableId), eq(qrTokens.isActive, true)));

        const [qrToken] = await db
          .insert(qrTokens)
          .values({
            restaurantId,
            tableId,
            token,
            tokenType: tokenType ?? "table",
            isActive: true,
            expiresAt: expiresAt ? new Date(expiresAt) : undefined,
          })
          .returning();

        res.status(201).json({
          ...qrToken,
          tableNumber: table.number,
          qrUrl: `/order/${token}`, // Frontend will use this to generate QR code
        });
      } catch (error) {
        console.error("Generate QR token error:", error);
        res.status(500).json({ error: "Failed to generate QR token" });
      }
    }
  );

  // Generate QR tokens for all tables (bulk)
  app.post(
    "/api/restaurants/:restaurantId/qr-tokens/bulk",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("qr_ordering"),
    requirePermission("tables:update"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;

        // Get all active tables without active QR tokens
        const tables = await db
          .select()
          .from(diningTables)
          .where(and(eq(diningTables.restaurantId, restaurantId), eq(diningTables.isActive, true)));

        const createdTokens = [];

        for (const table of tables) {
          // Deactivate existing tokens
          await db
            .update(qrTokens)
            .set({ isActive: false, updatedAt: new Date() })
            .where(and(eq(qrTokens.tableId, table.id), eq(qrTokens.isActive, true)));

          const token = await generateUniqueQrToken();

          const [qrToken] = await db
            .insert(qrTokens)
            .values({
              restaurantId,
              tableId: table.id,
              token,
              tokenType: "table",
              isActive: true,
            })
            .returning();

          createdTokens.push({
            ...qrToken,
            tableNumber: table.number,
            qrUrl: `/order/${token}`,
          });
        }

        res.status(201).json({
          message: `Generated ${createdTokens.length} QR tokens`,
          tokens: createdTokens,
        });
      } catch (error) {
        console.error("Bulk generate QR tokens error:", error);
        res.status(500).json({ error: "Failed to generate QR tokens" });
      }
    }
  );

  // Deactivate a QR token
  app.delete(
    "/api/restaurants/:restaurantId/qr-tokens/:tokenId",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("qr_ordering"),
    requirePermission("tables:update"),
    async (req, res) => {
      try {
        const { restaurantId, tokenId } = req.params;

        const [existing] = await db
          .select()
          .from(qrTokens)
          .where(and(eq(qrTokens.id, tokenId), eq(qrTokens.restaurantId, restaurantId)));

        if (!existing) {
          return res.status(404).json({ error: "QR token not found" });
        }

        await db
          .update(qrTokens)
          .set({ isActive: false, updatedAt: new Date() })
          .where(eq(qrTokens.id, tokenId));

        res.json({ message: "QR token deactivated successfully" });
      } catch (error) {
        console.error("Deactivate QR token error:", error);
        res.status(500).json({ error: "Failed to deactivate QR token" });
      }
    }
  );

  // ----------------------------------------------------------------------------
  // RESTAURANT SETTINGS (Soft Toggles) - Admin controlled
  // ----------------------------------------------------------------------------

  // Get restaurant info (owner-level)
  app.get(
    "/api/restaurants/:restaurantId/info",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("settings:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const [restaurant] = await db
          .select({
            name: restaurants.name,
            address: restaurants.address,
            city: restaurants.city,
            phone: restaurants.phone,
            email: restaurants.email,
            description: restaurants.description,
            openingHours: restaurants.openingHours,
          })
          .from(restaurants)
          .where(eq(restaurants.id, restaurantId));

        if (!restaurant) return res.status(404).json({ message: "Restaurant not found" });
        res.json({ restaurant });
      } catch (error) {
        console.error("Get restaurant info error:", error);
        res.status(500).json({ error: "Internal Server Error", message: "Failed to get restaurant info" });
      }
    }
  );

  // Update restaurant info (owner-level: address, phone, email, description, openingHours)
  app.patch(
    "/api/restaurants/:restaurantId/info",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("settings:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const { address, city, phone, email, description, openingHours } = req.body;

        const updates: Record<string, unknown> = { updatedAt: new Date() };
        if (address !== undefined) updates.address = address;
        if (city !== undefined) updates.city = city;
        if (phone !== undefined) updates.phone = phone;
        if (email !== undefined) updates.email = email;
        if (description !== undefined) updates.description = description;
        if (openingHours !== undefined) updates.openingHours = openingHours;

        const caps = await getSchemaCapabilities();
        const [restaurant] = await db
          .update(restaurants)
          .set(updates)
          .where(eq(restaurants.id, restaurantId))
          .returning(getRestaurantColumns(caps));

        res.json({ restaurant });
      } catch (error) {
        console.error("Update restaurant info error:", error);
        res.status(500).json({ error: "Internal Server Error", message: "Failed to update restaurant info" });
      }
    }
  );

  // Get restaurant settings
  app.get(
    "/api/restaurants/:restaurantId/settings",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("settings:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;

        // Get all settings
        const settings = await db
          .select()
          .from(restaurantSettings)
          .where(eq(restaurantSettings.restaurantId, restaurantId));

        // Get features to show what's allowed
        const features = await db
          .select()
          .from(restaurantFeatureAllowlist)
          .where(eq(restaurantFeatureAllowlist.restaurantId, restaurantId));

        const settingsMap: Record<string, unknown> = {};
        const credentialKeys = ["stripe_credentials", "paypal_credentials", "razorpay_credentials"];
        for (const s of settings) {
          if (credentialKeys.includes(s.settingKey)) {
            const provider = s.settingKey.replace("_credentials", "");
            const cred = decryptProviderCredentials(s.settingValue, { restaurantId, provider });
            settingsMap[s.settingKey] = maskProviderCredentials(cred);
          } else {
            settingsMap[s.settingKey] = s.settingValue;
          }
        }

        const featuresMap: Record<string, boolean> = {};
        for (const f of features) {
          const isExpired = f.expiresAt && f.expiresAt < new Date();
          featuresMap[f.featureKey] = (f.isEnabled ?? false) && !isExpired;
        }

        const paymentConfig = await getRestaurantPaymentConfig(restaurantId);

        res.json({ settings: settingsMap, features: featuresMap, paymentConfig });
      } catch (error) {
        console.error("Get settings error:", error);
        res.status(500).json({ error: "Failed to get settings" });
      }
    }
  );

  // Update a restaurant setting (with feature gating validation)
  app.patch(
    "/api/restaurants/:restaurantId/settings/:settingKey",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("settings:update"),
    async (req, res) => {
      try {
        const { restaurantId, settingKey } = req.params;
        const { value } = req.body;

        // Feature gating: validate that the setting change doesn't enable something not allowed
        const featureRequirements: Record<string, string> = {
          split_billing: "split_billing",
          split_billing_enabled: "split_billing",
          qr_ordering: "qr_ordering",
          payment_methods: "pos",
        };

        const requiredFeature = featureRequirements[settingKey];
        if (requiredFeature) {
          const isAllowed = await checkFeature(restaurantId, requiredFeature);
          if (!isAllowed) {
            return res.status(403).json({
              error: "Feature Not Allowed",
              message: `Cannot update "${settingKey}" because the "${requiredFeature}" feature is not enabled for this restaurant`,
            });
          }
        }

        // Validate provider enablement: unconfigured providers cannot be enabled
        if (value === "true" || value === true) {
          if (settingKey === "stripe_enabled") {
            const creds = await getRestaurantPaymentCredentials(restaurantId, "stripe");
            if (!creds?.secretKey || !creds?.publishableKey) {
              return res.status(400).json({
                error: "Configuration Required",
                message: "Cannot enable Stripe without valid Secret Key and Publishable Key configured",
              });
            }
          } else if (settingKey === "paypal_enabled") {
            const creds = await getRestaurantPaymentCredentials(restaurantId, "paypal");
            if (!creds?.clientId || !creds?.clientSecret) {
              return res.status(400).json({
                error: "Configuration Required",
                message: "Cannot enable PayPal without valid Client ID and Client Secret configured",
              });
            }
          } else if (settingKey === "razorpay_enabled") {
            const creds = await getRestaurantPaymentCredentials(restaurantId, "razorpay");
            if (!creds?.keyId || !creds?.keySecret) {
              return res.status(400).json({
                error: "Configuration Required",
                message: "Cannot enable Razorpay without valid Key ID and Key Secret configured",
              });
            }
          } else if (settingKey === "upi_enabled") {
            const razorpayCreds = await getRestaurantPaymentCredentials(restaurantId, "razorpay");
            const stripeCreds = await getRestaurantPaymentCredentials(restaurantId, "stripe");
            const hasUpiProvider = (razorpayCreds?.keyId && razorpayCreds?.keySecret) || (stripeCreds?.secretKey && stripeCreds?.publishableKey);
            if (!hasUpiProvider) {
              return res.status(400).json({
                error: "Configuration Required",
                message: "Cannot enable UPI without a configured payment provider (Razorpay or Stripe)",
              });
            }
          }
        }

        // For QR ordering settings, validate mode
        if (settingKey === "qr_ordering" && value) {
          const mode = value.mode;
          if (mode && !["auto", "manual"].includes(mode)) {
            return res.status(400).json({ error: "QR mode must be 'auto' or 'manual'" });
          }
          if (mode === "manual" && value.manualInputType) {
            if (!["dropdown", "text"].includes(value.manualInputType)) {
              return res.status(400).json({ error: "Manual input type must be 'dropdown' or 'text'" });
            }
          }
        }

        // Upsert the setting
        const [existing] = await db
          .select()
          .from(restaurantSettings)
          .where(and(
            eq(restaurantSettings.restaurantId, restaurantId),
            eq(restaurantSettings.settingKey, settingKey)
          ));

        let setting;
        if (existing) {
          [setting] = await db
            .update(restaurantSettings)
            .set({ settingValue: value, updatedAt: new Date() })
            .where(eq(restaurantSettings.id, existing.id))
            .returning();
        } else {
          [setting] = await db
            .insert(restaurantSettings)
            .values({
              restaurantId,
              settingKey,
              settingValue: value,
            })
            .returning();
        }

        // Maintain audit history of setting changes
        await createAuditLog({
          adminUserId: req.user!.userId,
          action: AUDIT_ACTIONS.SETTING_UPDATE,
          targetType: "setting",
          targetId: settingKey,
          targetName: `Setting ${settingKey}`,
          previousValue: existing?.settingValue,
          newValue: value,
          metadata: { restaurantId },
          req,
        });

        // Clear feature cache
        clearFeatureCache(restaurantId);

        res.json(setting);
      } catch (error) {
        console.error("Update setting error:", error);
        res.status(500).json({ error: "Failed to update setting" });
      }
    }
  );

  // Bulk update restaurant settings
  app.put(
    "/api/restaurants/:restaurantId/settings",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("settings:update"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const { settings } = req.body;

        if (!settings || typeof settings !== "object") {
          return res.status(400).json({ error: "Settings object is required" });
        }

        // Get features for validation
        const features = await db
          .select()
          .from(restaurantFeatureAllowlist)
          .where(eq(restaurantFeatureAllowlist.restaurantId, restaurantId));

        const enabledFeatures = new Set<string>();
        for (const f of features) {
          const isExpired = f.expiresAt && f.expiresAt < new Date();
          if (f.isEnabled && !isExpired) {
            enabledFeatures.add(f.featureKey);
          }
        }

        // Feature gating validation
        const featureRequirements: Record<string, string> = {
          split_billing: "split_billing",
          split_billing_enabled: "split_billing",
          qr_ordering: "qr_ordering",
          payment_methods: "pos",
        };

        for (const [key, value] of Object.entries(settings)) {
          const requiredFeature = featureRequirements[key];
          if (requiredFeature && !enabledFeatures.has(requiredFeature)) {
            return res.status(403).json({
              error: "Feature Not Allowed",
              message: `Cannot update "${key}" because the "${requiredFeature}" feature is not enabled`,
            });
          }

          // Validate QR ordering settings
          if (key === "qr_ordering" && value) {
            const qrSettings = value as { mode?: string; manualInputType?: string };
            if (qrSettings.mode && !["auto", "manual"].includes(qrSettings.mode)) {
              return res.status(400).json({ error: "QR mode must be 'auto' or 'manual'" });
            }
            if (qrSettings.mode === "manual" && qrSettings.manualInputType) {
              if (!["dropdown", "text"].includes(qrSettings.manualInputType)) {
                return res.status(400).json({ error: "Manual input type must be 'dropdown' or 'text'" });
              }
            }
          }
        }

        // Upsert all settings
        const results = [];
        for (const [key, value] of Object.entries(settings)) {
          const [existing] = await db
            .select()
            .from(restaurantSettings)
            .where(and(
              eq(restaurantSettings.restaurantId, restaurantId),
              eq(restaurantSettings.settingKey, key)
            ));

          let setting;
          if (existing) {
            [setting] = await db
              .update(restaurantSettings)
              .set({ settingValue: value, updatedAt: new Date() })
              .where(eq(restaurantSettings.id, existing.id))
              .returning();
          } else {
            [setting] = await db
              .insert(restaurantSettings)
              .values({
                restaurantId,
                settingKey: key,
                settingValue: value,
              })
              .returning();
          }
          results.push(setting);
        }

        // Clear feature cache
        clearFeatureCache(restaurantId);

        res.json({ updated: results.length, settings: results });
      } catch (error) {
        console.error("Bulk update settings error:", error);
        res.status(500).json({ error: "Failed to update settings" });
      }
    }
  );

  // Save payment credentials for a restaurant
  app.put(
    "/api/restaurants/:restaurantId/payment-credentials/:provider",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("settings:update"),
    async (req, res) => {
      try {
        const { restaurantId, provider } = req.params;

        if (!["stripe", "paypal", "razorpay"].includes(provider)) {
          return res.status(400).json({ error: "Provider must be 'stripe', 'paypal', or 'razorpay'" });
        }

        const featureKey = provider === "stripe" ? "stripe_payments" : provider === "paypal" ? "paypal_payments" : "razorpay_payments";
        const isAllowed = await checkFeature(restaurantId, featureKey);
        if (!isAllowed) {
          return res.status(403).json({
            error: "Feature Not Allowed",
            message: `${provider} payments feature is not enabled for this restaurant by the platform admin`,
          });
        }

        const settingKey = `${provider}_credentials`;
        let credentials: Record<string, string>;

        if (provider === "stripe") {
          const { secretKey, publishableKey, webhookSecret } = req.body;
          if (!secretKey || !publishableKey) {
            return res.status(400).json({ error: "Secret Key and Publishable Key are required" });
          }
          credentials = { secretKey, publishableKey };
          if (webhookSecret) credentials.webhookSecret = webhookSecret;
        } else if (provider === "paypal") {
          const { clientId, clientSecret, mode } = req.body;
          if (!clientId || !clientSecret) {
            return res.status(400).json({ error: "Client ID and Client Secret are required" });
          }
          if (mode && !["sandbox", "live"].includes(mode)) {
            return res.status(400).json({ error: "Mode must be 'sandbox' or 'live'" });
          }
          credentials = { clientId, clientSecret, mode: mode || "sandbox" };
        } else {
          // razorpay
          const { keyId, keySecret } = req.body;
          if (!keyId || !keySecret) {
            return res.status(400).json({ error: "Key ID and Key Secret are required" });
          }
          credentials = { keyId, keySecret };
        }

        // Check for existing credentials - decrypt and merge to preserve fields not being updated
        const [existing] = await db
          .select()
          .from(restaurantSettings)
          .where(and(
            eq(restaurantSettings.restaurantId, restaurantId),
            eq(restaurantSettings.settingKey, settingKey)
          ));

        const existingDecrypted = existing
          ? decryptProviderCredentials(existing.settingValue, { restaurantId, provider })
          : null;

        const mergedCredentials: Record<string, string> = {
          ...(existingDecrypted || {}),
          ...credentials,
        };

        const encryptedEnvelope = encryptProviderCredentials(mergedCredentials, {
          restaurantId,
          provider,
        });

        let setting;
        if (existing) {
          [setting] = await db
            .update(restaurantSettings)
            .set({ settingValue: encryptedEnvelope, updatedAt: new Date() })
            .where(eq(restaurantSettings.id, existing.id))
            .returning();
        } else {
          [setting] = await db
            .insert(restaurantSettings)
            .values({
              restaurantId,
              settingKey,
              settingValue: encryptedEnvelope,
            })
            .returning();
        }

        clearFeatureCache(restaurantId);

        const masked = maskProviderCredentials(mergedCredentials);

        await createAuditLog({
          adminUserId: req.user!.userId,
          action: AUDIT_ACTIONS.SETTING_UPDATE,
          targetType: "setting",
          targetId: settingKey,
          targetName: `Payment credentials ${provider} configured`,
          metadata: { restaurantId, provider, masked },
          req,
        });

        res.json({ message: `${provider} credentials saved successfully`, credentials: masked });
      } catch (error) {
        console.error("Save payment credentials error:", error);
        res.status(500).json({ error: "Failed to save payment credentials" });
      }
    }
  );

  // Delete payment credentials for a restaurant
  app.delete(
    "/api/restaurants/:restaurantId/payment-credentials/:provider",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requirePermission("settings:update"),
    async (req, res) => {
      try {
        const { restaurantId, provider } = req.params;

        if (!["stripe", "paypal", "razorpay"].includes(provider)) {
          return res.status(400).json({ error: "Provider must be 'stripe', 'paypal', or 'razorpay'" });
        }

        const settingKey = `${provider}_credentials`;
        await db
          .delete(restaurantSettings)
          .where(and(
            eq(restaurantSettings.restaurantId, restaurantId),
            eq(restaurantSettings.settingKey, settingKey)
          ));

        // When credentials are removed, automatically disable provider toggle
        const toggleKey = `${provider}_enabled`;
        await db
          .delete(restaurantSettings)
          .where(and(
            eq(restaurantSettings.restaurantId, restaurantId),
            eq(restaurantSettings.settingKey, toggleKey)
          ));

        clearFeatureCache(restaurantId);

        await createAuditLog({
          adminUserId: req.user!.userId,
          action: AUDIT_ACTIONS.SETTING_DELETE,
          targetType: "setting",
          targetId: settingKey,
          targetName: `Payment credentials ${provider} deleted`,
          metadata: { restaurantId, provider },
          req,
        });

        res.json({ message: `${provider} credentials removed successfully` });
      } catch (error) {
        console.error("Delete payment credentials error:", error);
        res.status(500).json({ error: "Failed to remove payment credentials" });
      }
    }
  );

  // ============================================================================
  // PUBLIC QR ORDERING ENDPOINTS (Phase 6)
  // No authentication required - rate limited
  // ============================================================================

  // Helper to strictly control rate limit bypass
  const shouldSkipRateLimit = (req: express.Request): boolean => {
    // Under no circumstances can rate limits be bypassed in production or development.
    if (process.env.NODE_ENV === "production" || process.env.NODE_ENV === "development") {
      return false;
    }
    // Only an explicit automated test environment (NODE_ENV === "test") with test header may bypass.
    return process.env.NODE_ENV === "test" && req.headers["x-test-client"] === "true";
  };

  // Rate limiter for public endpoints (more restrictive)
  const publicRateLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 minute
    max: process.env.NODE_ENV === "test" ? 1000 : 30, // 30 requests per minute per IP
    skip: shouldSkipRateLimit,
    message: { error: "Too many requests, please try again later" },
    standardHeaders: true,
    legacyHeaders: false,
  });

  // Rate limiter for order creation (more restrictive)
  const orderCreationRateLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 minute
    max: process.env.NODE_ENV === "test" ? 1000 : 10, // 10 order attempts per minute per IP
    skip: shouldSkipRateLimit,
    message: { error: "Too many order attempts, please try again later" },
    standardHeaders: true,
    legacyHeaders: false,
  });

  // Helper function to get QR ordering settings for a restaurant
  async function getQrOrderingSettings(restaurantId: string): Promise<{
    enabled: boolean;
    mode: "auto" | "manual";
    manualInputType: "dropdown" | "text";
  }> {
    const [setting] = await db
      .select()
      .from(restaurantSettings)
      .where(and(
        eq(restaurantSettings.restaurantId, restaurantId),
        eq(restaurantSettings.settingKey, "qr_ordering")
      ));

    if (setting?.settingValue) {
      const value = setting.settingValue as any;
      return {
        enabled: value.enabled ?? true,
        mode: value.mode ?? "auto",
        manualInputType: value.manualInputType ?? "dropdown",
      };
    }

    // Default settings
    return {
      enabled: true,
      mode: "auto",
      manualInputType: "dropdown",
    };
  }

  // Helper to generate a unique 4-character QR token
  async function generateUniqueQrToken(): Promise<string> {
    const chars = "abcdefghjkmnpqrstuvwxyz23456789";
    for (let attempt = 0; attempt < 30; attempt++) {
      let token = "";
      for (let i = 0; i < 4; i++) {
        token += chars.charAt(Math.floor(Math.random() * chars.length));
      }
      const [existing] = await db
        .select({ token: qrTokens.token })
        .from(qrTokens)
        .where(and(eq(qrTokens.token, token), eq(qrTokens.isActive, true)));
      if (!existing) return token;
    }
    throw new Error("Could not generate a unique QR token");
  }

  // Helper to generate unique order number
  function generateOrderNumber(): string {
    const timestamp = Date.now().toString(36).toUpperCase();
    const random = Math.random().toString(36).substring(2, 6).toUpperCase();
    return `QR-${timestamp}-${random}`;
  }

  // Helper to generate short display number for kitchen
  async function generateDisplayNumber(restaurantId: string): Promise<number> {
    // Get the max display number for today and increment
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const [result] = await db
      .select({ maxDisplay: sql<number>`COALESCE(MAX(${orders.displayNumber}), 0)` })
      .from(orders)
      .where(and(
        eq(orders.restaurantId, restaurantId),
        gt(orders.createdAt, today)
      ));

    return (result?.maxDisplay ?? 0) + 1;
  }

  // ============================================================================
  // QR Token Resolution - Scan QR code to get restaurant + table context
  // ============================================================================
  app.get(
    "/api/order/:token",
    publicRateLimiter,
    async (req, res) => {
      try {
        const { token } = req.params;

        // Find the QR token
        const [qrToken] = await db
          .select({
            id: qrTokens.id,
            restaurantId: qrTokens.restaurantId,
            tableId: qrTokens.tableId,
            token: qrTokens.token,
            tokenType: qrTokens.tokenType,
            isActive: qrTokens.isActive,
            expiresAt: qrTokens.expiresAt,
          })
          .from(qrTokens)
          .where(eq(qrTokens.token, token));

        if (!qrToken) {
          return res.status(404).json({
            error: "Invalid QR Code",
            message: "This QR code is not valid or has been removed"
          });
        }

        if (!qrToken.isActive) {
          return res.status(410).json({
            error: "QR Code Expired",
            message: "This QR code is no longer active. Please ask staff for assistance."
          });
        }

        if (qrToken.expiresAt && new Date(qrToken.expiresAt) < new Date()) {
          return res.status(410).json({
            error: "QR Code Expired",
            message: "This QR code has expired. Please ask staff for assistance."
          });
        }

        // Update scan count
        await db
          .update(qrTokens)
          .set({
            scansCount: sql`${qrTokens.scansCount} + 1`,
            lastScannedAt: new Date(),
            updatedAt: new Date()
          })
          .where(eq(qrTokens.id, qrToken.id));

        // Get restaurant info
        const [restaurant] = await db
          .select({
            id: restaurants.id,
            name: restaurants.name,
            slug: restaurants.slug,
            logoUrl: restaurants.logoUrl,
            currency: restaurants.currency,
            taxRate: restaurants.taxRate,
            suspendedAt: restaurants.suspendedAt,
            address: restaurants.address,
            city: restaurants.city,
            phone: restaurants.phone,
            email: restaurants.email,
            description: restaurants.description,
            openingHours: restaurants.openingHours,
          })
          .from(restaurants)
          .where(eq(restaurants.id, qrToken.restaurantId));

        if (!restaurant) {
          return res.status(404).json({
            error: "Restaurant Not Found",
            message: "The restaurant associated with this QR code was not found"
          });
        }

        if (restaurant.suspendedAt) {
          return res.status(403).json({
            error: "Restaurant Unavailable",
            message: "This restaurant is currently not accepting orders"
          });
        }

        // Check if QR ordering feature is enabled
        const hasQrFeature = await checkFeature(qrToken.restaurantId, "qr_ordering");
        if (!hasQrFeature) {
          return res.status(403).json({
            error: "QR Ordering Unavailable",
            message: "QR ordering is not available for this restaurant"
          });
        }

        // Get QR ordering settings
        const qrSettings = await getQrOrderingSettings(qrToken.restaurantId);

        if (!qrSettings.enabled) {
          return res.status(403).json({
            error: "QR Ordering Disabled",
            message: "QR ordering is currently disabled for this restaurant"
          });
        }

        // Get table info if this is a table-specific QR (AUTO mode)
        let tableInfo = null;
        if (qrToken.tableId) {
          const [table] = await db
            .select({
              id: diningTables.id,
              number: diningTables.number,
              name: diningTables.name,
              capacity: diningTables.capacity,
              isActive: diningTables.isActive,
            })
            .from(diningTables)
            .where(eq(diningTables.id, qrToken.tableId));

          if (table && table.isActive) {
            tableInfo = {
              ...table,
              label: table.name || `Table ${table.number}`,
            };
          }
        }

        const payMethods = await resolvePaymentMethods(qrToken.restaurantId);

        // ── Read all restaurant settings in one query ─────────────────────────────
        const allRestaurantSettings = await db
          .select()
          .from(restaurantSettings)
          .where(eq(restaurantSettings.restaurantId, qrToken.restaurantId));

        const settingsMap: Record<string, any> = {};
        for (const s of allRestaurantSettings) {
          settingsMap[s.settingKey] = s.settingValue;
        }

        const qrTemplate = (settingsMap["qr_template"] as string) || "luxe-dark";
   const rawColors = settingsMap["qr_theme_colors"];
const qrThemeColors = rawColors
  ? (typeof rawColors === "string" ? JSON.parse(rawColors) : rawColors)
  : null;

        // ── Build response based on mode ──────────────────────────────────────────
        const response: any = {
          restaurant: {
            id: restaurant.id,
            name: restaurant.name,
            slug: restaurant.slug,
            logoUrl: restaurant.logoUrl,
            currency: restaurant.currency,
            taxRate: restaurant.taxRate,
            address: restaurant.address ?? null,
            city: restaurant.city ?? null,
            phone: restaurant.phone ?? null,
            email: restaurant.email ?? null,
            description: restaurant.description ?? null,
            openingHours: restaurant.openingHours ?? null,
          },
          qrToken: {
            id: qrToken.id,
            type: qrToken.tokenType,
          },
          orderingMode: qrSettings.mode,
          qrTemplate,
          qrThemeColors,
          paymentMethods: payMethods,
        };

        if (qrSettings.mode === "auto" && tableInfo) {
          response.table = tableInfo;
          response.requiresTableSelection = false;
        } else {
          response.requiresTableSelection = true;
          response.tableInputType = qrSettings.manualInputType;
        }

        res.json(response);
      } catch (error) {
        console.error("QR token resolution error:", error);
        res.status(500).json({ error: "Failed to resolve QR code" });
      }
    }
  );

  // ============================================================================
  // Get tables list for MANUAL mode (dropdown selection)
  // ============================================================================
  app.get(
    "/api/order/:token/tables",
    publicRateLimiter,
    async (req, res) => {
      try {
        const { token } = req.params;

        // Validate token first
        const [qrToken] = await db
          .select({ restaurantId: qrTokens.restaurantId, isActive: qrTokens.isActive })
          .from(qrTokens)
          .where(eq(qrTokens.token, token));

        if (!qrToken || !qrToken.isActive) {
          return res.status(404).json({ error: "Invalid or inactive QR code" });
        }

        // Get QR ordering settings
        const qrSettings = await getQrOrderingSettings(qrToken.restaurantId);

        // Only return tables if manual mode with dropdown
        if (qrSettings.mode !== "manual") {
          return res.status(400).json({
            error: "Table selection not required in auto mode"
          });
        }

        // Get active tables
        const rawTables = await db
          .select({
            id: diningTables.id,
            number: diningTables.number,
            name: diningTables.name,
            capacity: diningTables.capacity,
          })
          .from(diningTables)
          .where(and(
            eq(diningTables.restaurantId, qrToken.restaurantId),
            eq(diningTables.isActive, true)
          ))
          .orderBy(diningTables.number);

        // Transform to include label
        const tables = rawTables.map(t => ({
          ...t,
          label: t.name || `Table ${t.number}`,
        }));

        res.json({
          tables,
          inputType: qrSettings.manualInputType,
        });
      } catch (error) {
        console.error("Get tables error:", error);
        res.status(500).json({ error: "Failed to get tables" });
      }
    }
  );

  // ============================================================================
  // Public menu endpoint - Get restaurant menu for ordering
  // ============================================================================
  app.get(
    "/api/order/:token/menu",
    publicRateLimiter,
    async (req, res) => {
      try {
        const { token } = req.params;

        // Validate token
        const [qrToken] = await db
          .select({ restaurantId: qrTokens.restaurantId, isActive: qrTokens.isActive })
          .from(qrTokens)
          .where(eq(qrTokens.token, token));

        if (!qrToken || !qrToken.isActive) {
          return res.status(404).json({ error: "Invalid or inactive QR code" });
        }

        const restaurantId = qrToken.restaurantId;

        // Get restaurant timezone for proper time comparisons
        const [restaurant] = await db
          .select({ timezone: restaurants.timezone })
          .from(restaurants)
          .where(eq(restaurants.id, restaurantId));

        const restaurantTimezone = restaurant?.timezone || 'America/New_York';

        // Get active menus with their categories and items
        const activeMenus = await db
          .select()
          .from(menus)
          .where(and(
            eq(menus.restaurantId, restaurantId),
            eq(menus.isActive, true)
          ))
          .orderBy(menus.sortOrder);

        // Build full menu structure
        const menuData = [];

        for (const menu of activeMenus) {
          // Check time availability if specified (using restaurant's timezone)
          if (menu.availableFrom && menu.availableTo) {
            const now = new Date();
            // Convert to restaurant's local time using Intl.DateTimeFormat
            const localTime = new Intl.DateTimeFormat('en-US', {
              timeZone: restaurantTimezone,
              hour: '2-digit',
              minute: '2-digit',
              hour12: false
            }).format(now);
            // localTime format is "HH:MM"
            if (localTime < menu.availableFrom || localTime > menu.availableTo) {
              continue; // Skip this menu if outside availability window
            }
          }

          // Get categories for this menu
          const menuCategories = await db
            .select()
            .from(categories)
            .where(and(
              eq(categories.menuId, menu.id),
              eq(categories.isActive, true)
            ))
            .orderBy(categories.sortOrder);

          const categoriesWithItems = [];

          for (const category of menuCategories) {
            // Get items for this category
            const items = await db
              .select({
                id: menuItems.id,
                name: menuItems.name,
                description: menuItems.description,
                price: menuItems.price,
                imageUrl: menuItems.imageUrl,
                allergens: menuItems.allergens,
                tags: menuItems.tags,
                preparationTime: menuItems.preparationTime,
                isPopular: menuItems.isPopular,
                isNew: menuItems.isNew,
              })
              .from(menuItems)
              .where(and(
                eq(menuItems.categoryId, category.id),
                eq(menuItems.isAvailable, true)
              ))
              .orderBy(menuItems.sortOrder);

            // Get modifier groups for each item
            const itemsWithModifiers = [];
            for (const item of items) {
              const itemModifierGroups = await db
                .select({
                  groupId: modifierGroups.id,
                  groupName: modifierGroups.name,
                  minSelections: modifierGroups.minSelections,
                  maxSelections: modifierGroups.maxSelections,
                  isRequired: modifierGroups.isRequired,
                })
                .from(menuItemModifierGroups)
                .innerJoin(modifierGroups, eq(menuItemModifierGroups.modifierGroupId, modifierGroups.id))
                .where(eq(menuItemModifierGroups.menuItemId, item.id));

              const modifierGroupsWithOptions = [];
              for (const group of itemModifierGroups) {
                const options = await db
                  .select({
                    id: modifiers.id,
                    name: modifiers.name,
                    price: modifiers.price,
                    isDefault: modifiers.isDefault,
                    isAvailable: modifiers.isAvailable,
                  })
                  .from(modifiers)
                  .where(and(
                    eq(modifiers.modifierGroupId, group.groupId),
                    eq(modifiers.isAvailable, true)
                  ))
                  .orderBy(modifiers.sortOrder);

                modifierGroupsWithOptions.push({
                  id: group.groupId,
                  name: group.groupName,
                  minSelections: group.minSelections,
                  maxSelections: group.maxSelections,
                  isRequired: group.isRequired,
                  modifiers: options,
                });
              }

              itemsWithModifiers.push({
                ...item,
                modifierGroups: modifierGroupsWithOptions,
              });
            }

            if (itemsWithModifiers.length > 0) {
              categoriesWithItems.push({
                id: category.id,
                name: category.name,
                description: category.description,
                imageUrl: category.imageUrl,
                items: itemsWithModifiers,
              });
            }
          }

          if (categoriesWithItems.length > 0) {
            menuData.push({
              id: menu.id,
              name: menu.name,
              description: menu.description,
              categories: categoriesWithItems,
            });
          }
        }

        res.json({ menus: menuData });
      } catch (error) {
        console.error("Get public menu error:", error);
        res.status(500).json({ error: "Failed to get menu" });
      }
    }
  );

  // ============================================================================
  // Create Order - Cart submission
  // ============================================================================
  const createOrderSchema = z.object({
    qrTokenId: z.string().min(1),
    tableId: z.string().optional(),
    tableLabel: z.string().optional(),
    customerName: z.string().min(1, "Customer name is required"),
    customerPhone: z.string().optional(),
    customerEmail: z.string().email().optional().or(z.literal("")),
    guestCount: z.number().int().min(1).default(1),
    notes: z.string().optional(),
    paymentMethod: z.string().optional(),
    promoCode: z.string().optional(),
    giftCardCode: z.string().optional(),
    giftCardAmount: z.union([z.string(), z.number()]).optional(),
    items: z.array(z.object({
      menuItemId: z.string(),
      name: z.string(),
      quantity: z.number().int().min(1),
      unitPrice: z.string(),
      modifiers: z.array(z.object({
        id: z.string(),
        name: z.string(),
        price: z.string(),
      })).optional().default([]),
      notes: z.string().optional(),
    })).min(1),
  });

  app.post(
    "/api/order",
    orderCreationRateLimiter,
    async (req, res) => {
      try {
        const validation = createOrderSchema.safeParse(req.body);
        if (!validation.success) {
          return res.status(400).json({
            error: "Invalid order data",
            details: z.flattenError(validation.error).fieldErrors
          });
        }

        const orderData = validation.data;

        // Validate QR token
        const [qrToken] = await db
          .select()
          .from(qrTokens)
          .where(eq(qrTokens.id, orderData.qrTokenId));

        if (!qrToken || !qrToken.isActive) {
          return res.status(400).json({ error: "Invalid or inactive QR code" });
        }

        if (qrToken.expiresAt && new Date(qrToken.expiresAt) < new Date()) {
          return res.status(400).json({ error: "QR code has expired" });
        }

        const restaurantId = qrToken.restaurantId;

        // Check if restaurant is active
        const caps = await getSchemaCapabilities();
        const [restaurant] = await db
          .select(getRestaurantTaxColumns(caps))
          .from(restaurants)
          .where(eq(restaurants.id, restaurantId));

        if (!restaurant || restaurant.suspendedAt) {
          return res.status(400).json({ error: "Restaurant is not accepting orders" });
        }

        // Check QR feature and settings
        const hasQrFeature = await checkFeature(restaurantId, "qr_ordering");
        if (!hasQrFeature) {
          return res.status(400).json({ error: "QR ordering is not available" });
        }

        const qrSettings = await getQrOrderingSettings(restaurantId);
        if (!qrSettings.enabled) {
          return res.status(400).json({ error: "QR ordering is currently disabled" });
        }

        // Determine table context
        let finalTableId: string | null = null;
        let finalTableLabel: string | null = null;

        if (qrSettings.mode === "auto") {
          // AUTO mode - table comes from QR token
          if (qrToken.tableId) {
            finalTableId = qrToken.tableId;
            // Get table name for display
            const [table] = await db
              .select({ name: diningTables.name, number: diningTables.number })
              .from(diningTables)
              .where(eq(diningTables.id, qrToken.tableId));
            finalTableLabel = table?.name || `Table ${table?.number}`;
          }
        } else {
          // MANUAL mode
          if (qrSettings.manualInputType === "dropdown") {
            // Validate tableId from dropdown
            if (!orderData.tableId) {
              return res.status(400).json({ error: "Please select a table" });
            }
            // Verify table exists and belongs to restaurant
            const [table] = await db
              .select()
              .from(diningTables)
              .where(and(
                eq(diningTables.id, orderData.tableId),
                eq(diningTables.restaurantId, restaurantId),
                eq(diningTables.isActive, true)
              ));
            if (!table) {
              return res.status(400).json({ error: "Invalid table selection" });
            }
            finalTableId = table.id;
            finalTableLabel = table.name || `Table ${table.number}`;
          } else {
            // TEXT input - just use the label
            if (!orderData.tableLabel) {
              return res.status(400).json({ error: "Please enter your table number" });
            }
            finalTableLabel = orderData.tableLabel;
            // Try to match to existing table by name or number (as text)
            const [matchedTable] = await db
              .select()
              .from(diningTables)
              .where(and(
                eq(diningTables.restaurantId, restaurantId),
                eq(diningTables.isActive, true),
                or(
                  eq(diningTables.name, orderData.tableLabel),
                  eq(diningTables.number, orderData.tableLabel)
                )
              ));
            if (matchedTable) {
              finalTableId = matchedTable.id;
            }
          }
        }

        // Validate currency and decimal scale from restaurant configuration (strictly supported currency)
        const restCurrencyCheck = validateImmutableTransactionCurrency(restaurant.currency, "restaurant");
        if (!restCurrencyCheck.valid || !restCurrencyCheck.currency || restCurrencyCheck.decimals === undefined) {
          return res.status(400).json({
            error: restCurrencyCheck.error || "Restaurant currency is invalid or missing",
          });
        }
        const restCurrency = restCurrencyCheck.currency;
        const decimals = restCurrencyCheck.decimals;

        if ((orderData as any).currency !== undefined) {
          if (typeof (orderData as any).currency !== "string" || (orderData as any).currency.trim().toUpperCase() !== restCurrency) {
            return res.status(400).json({
              error: `Currency mismatch: requested currency '${(orderData as any).currency}' does not match restaurant currency '${restCurrency}'`,
            });
          }
        }

        // Calculate totals using exact integer minor units (paise/cents)
        let subtotalMinor = BigInt(0);
        const processedItems: any[] = [];

        for (const item of orderData.items) {
          const qty = item.quantity && Number.isInteger(item.quantity) && item.quantity > 0 ? item.quantity : 1;
          const unitPriceParsed = parseMonetaryInput(item.unitPrice, { maxDecimals: decimals, allowNegative: false });
          if (!unitPriceParsed.valid || unitPriceParsed.minorUnits === undefined) {
            return res.status(400).json({ error: `Invalid item unit price: ${unitPriceParsed.error || item.unitPrice}` });
          }
          const unitPriceMinor = unitPriceParsed.minorUnits;

          let modifiersTotalMinor = BigInt(0);
          if (Array.isArray(item.modifiers)) {
            for (const mod of item.modifiers) {
              if (mod.price !== undefined && mod.price !== null && mod.price !== "") {
                const modParsed = parseMonetaryInput(mod.price, { maxDecimals: decimals, allowNegative: false });
                if (!modParsed.valid || modParsed.minorUnits === undefined) {
                  return res.status(400).json({ error: `Invalid modifier price: ${modParsed.error || mod.price}` });
                }
                modifiersTotalMinor += modParsed.minorUnits;
              }
            }
          }

          const itemTotalMinor = (unitPriceMinor + modifiersTotalMinor) * BigInt(qty);
          subtotalMinor += itemTotalMinor;

          processedItems.push({
            menuItemId: item.menuItemId,
            name: item.name,
            quantity: qty,
            unitPrice: fromMinorUnits(unitPriceMinor, decimals),
            modifiersPrice: fromMinorUnits(modifiersTotalMinor, decimals),
            totalPrice: fromMinorUnits(itemTotalMinor, decimals),
            modifiers: item.modifiers,
            notes: item.notes,
            status: "pending",
          });
        }

        const taxBasis = resolveTaxRateBasis(restaurant);
        const taxAmountMinor = computeTaxAmount(subtotalMinor, restaurant.taxRate, taxBasis);
        const totalMinor = subtotalMinor + taxAmountMinor;

        // Generate order identifiers
        const orderNumber = generateOrderNumber();
        const displayNumber = await generateDisplayNumber(restaurantId);

        // Validate QR payment requirement: if payment methods are enabled, payment method selection is required
        const qrPayMethods = await resolvePaymentMethods(restaurantId);
        const hasPaymentMethods = qrPayMethods.cash || qrPayMethods.counter || qrPayMethods.card || qrPayMethods.stripe || qrPayMethods.paypal || qrPayMethods.upi || qrPayMethods.razorpay;

        if (hasPaymentMethods && !orderData.paymentMethod) {
          return res.status(400).json({ error: "Payment method selection is required to place this order" });
        }

        // Safeguard: manual_card is for staff-operated physical POS terminals only, strictly forbidden for public QR checkout
        if (orderData.paymentMethod === "manual_card") {
          return res.status(400).json({ error: "Manual terminal card payments cannot be submitted via online QR ordering" });
        }

        // Validate the payment method is actually enabled for this restaurant
        if (orderData.paymentMethod) {
          const methodMap: Record<string, boolean> = {
            cash: qrPayMethods.cash || qrPayMethods.counter,
            counter: qrPayMethods.cash || qrPayMethods.counter,
            card: qrPayMethods.card || qrPayMethods.stripe,
            stripe: qrPayMethods.stripe || qrPayMethods.card,
            paypal: qrPayMethods.paypal,
            upi: qrPayMethods.upi,
            razorpay: qrPayMethods.razorpay,
          };
          if (!methodMap[orderData.paymentMethod]) {
            return res.status(400).json({ error: `Payment method '${orderData.paymentMethod}' is not available for this restaurant` });
          }
        }

        // Security requirement: Never allow client-submitted card payment to establish 'completed' status without gateway confirmation
        const initialStatus = "pending";

        let linkedCustomerId: string | null = null;
        let linkedCustomerName: string | null = orderData.customerName;
        let linkedCustomerPhone: string | null = orderData.customerPhone ?? null;
        let linkedCustomerEmail: string | null = orderData.customerEmail || null;

        if (caps.hasOrderCustomerId && caps.hasCustomersTable) {
          const link = await resolveOrderCustomerLink(db, restaurantId, {
            customerId: (req.body as any)?.customerId ?? null,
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

        const orderInsertValues: Record<string, any> = {
          restaurantId,
          ...(caps.hasOrderCurrency ? { currency: restCurrency } : {}),
          ...(caps.hasOrderCustomerId ? { customerId: linkedCustomerId } : {}),
          tableId: finalTableId,
          qrTokenId: qrToken.id,
          orderNumber,
          displayNumber,
          status: initialStatus,
          orderType: "dine_in",
          source: "qr",
          subtotal: fromMinorUnits(subtotalMinor, decimals),
          taxAmount: fromMinorUnits(taxAmountMinor, decimals),
          total: fromMinorUnits(totalMinor, decimals),
          paidAmount: "0.00",

          customerName: linkedCustomerName,
          customerPhone: linkedCustomerPhone,
          customerEmail: linkedCustomerEmail,
          guestCount: orderData.guestCount,
          notes: orderData.notes ? `${orderData.notes}${finalTableLabel && !finalTableId ? ` | Table: ${finalTableLabel}` : ''}` : (finalTableLabel && !finalTableId ? `Table: ${finalTableLabel}` : null),
        };

        const qrStockCheck = await withTransactionRetry((tx) =>
          validateOrderStockInTx(tx, { restaurantId, items: processedItems as any[] })
        );
        if (!qrStockCheck.allowed) {
          return res.status(409).json({
            error: "Some ordered items are currently out of stock",
            blockedItems: qrStockCheck.blockedItems,
          });
        }

        const { order, appliedPromo } = await withTransactionRetry(async (tx) => {
          const [createdOrder] = await tx
            .insert(orders)
            .values(orderInsertValues as any)
            .returning(getOrderColumns(caps));

          let finalOrder = createdOrder;
          let promoResult: { applied: boolean; discountMinor?: bigint; name?: string; code?: string | null } = { applied: false };

          if (caps.hasPromotionTables) {
            const resPromo = await applyOrderPromotionInTx(tx, {
              restaurantId,
              orderId: createdOrder.id,
              promoCode: orderData.promoCode,
              channel: "qr",
              items: processedItems.map((i) => ({
                menuItemId: i.menuItemId,
                totalPrice: i.totalPrice,
              })),
              orderSubtotalMinor: subtotalMinor,
              maxOrderRedeemableMinor: totalMinor,
              decimals,
            });
            if (resPromo.applied) {
              promoResult = resPromo;
              const newTotalMinor = totalMinor > resPromo.discountMinor ? totalMinor - resPromo.discountMinor : BigInt(0);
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

          // Create order items
          for (const item of processedItems) {
            await tx
              .insert(orderItems)
              .values({
                orderId: finalOrder.id,
                ...item,
              });
          }

          // Create status history
          await tx
            .insert(orderStatusHistory)
            .values({
              orderId: finalOrder.id,
              fromStatus: null,
              toStatus: "pending",
              notes: "Order placed via QR code",
            });

          if (orderData.paymentMethod) {
            const effectiveMethod = orderData.paymentMethod === "counter" ? "cash" : orderData.paymentMethod;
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
                channel: "qr",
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
              const paymentValues: Record<string, any> = {
                orderId: finalOrder.id,
                restaurantId,
                ...(caps.hasPaymentCurrency ? { currency: restCurrency } : {}),
                amount: fromMinorUnits(remainingMinor, decimals),
                method: effectiveMethod,
                status: "pending",
                processedAt: null,
                metadata: {
                  source: "qr_order",
                  notes: effectiveMethod === "cash" ? "Customer selected cash payment at table/counter" : undefined,
                  currency: restCurrency,
                },
              };
              await tx
                .insert(payments)
                .values(paymentValues as any);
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
              channel: "qr",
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

        // Update table status to occupied if a table was assigned
        if (finalTableId) {
          await db
            .update(diningTables)
            .set({ status: "occupied", updatedAt: new Date() })
            .where(eq(diningTables.id, finalTableId));
        }

        // Emit socket event for real-time updates
        const io = req.app.get("io") as SocketIOServer;
        io.to(getTenantRoom(restaurantId)).emit("order:created", {
          orderId: order.id,
          orderNumber: order.orderNumber,
          displayNumber: order.displayNumber,
          tableLabel: finalTableLabel,
          source: "qr",
        });
        io.to(getKitchenRoom(restaurantId)).emit("order:new", {
          orderId: order.id,
          orderNumber: order.orderNumber,
          displayNumber: order.displayNumber,
          tableLabel: finalTableLabel,
          itemCount: processedItems.length,
        });

        // Generate customer tracking token for real-time updates
        const trackingToken = generateCustomerTrackingToken(
          order.id,
          restaurantId,
          finalTableId || undefined
        );

        res.status(201).json({
          orderId: order.id,
          orderNumber: order.orderNumber,
          displayNumber: order.displayNumber,
          status: order.status,
          table: finalTableLabel,
          subtotal: order.subtotal,
          taxAmount: order.taxAmount,
          total: order.total,
          itemCount: processedItems.length,
          trackingToken,
          ...(qrStockCheck.warnings.length > 0 ? { stockWarnings: qrStockCheck.warnings } : {}),
          ...(appliedPromo?.applied ? { appliedPromotion: { name: appliedPromo.name, code: appliedPromo.code } } : {}),
          message: "Order placed successfully!",
        });
      } catch (error) {
        if (error instanceof PromoOrderError) {
          return res.status(error.status).json({ error: error.message });
        }
        if (error instanceof GiftCardError) {
          return res.status(error.status).json({ error: error.message });
        }
        console.error("Create order error:", error);
        res.status(500).json({ error: "Failed to create order" });
      }
    }
  );

  // ============================================================================
  // Get Order Status - For customer tracking
  // ============================================================================
  app.get(
    "/api/order/:orderId/status",
    publicRateLimiter,
    async (req, res) => {
      try {
        const { restaurantId, orderId } = req.params;

        // Get order
        const caps = await getSchemaCapabilities();
        const [order] = await db
          .select({
            id: orders.id,
            orderNumber: orders.orderNumber,
            displayNumber: orders.displayNumber,
            status: orders.status,
            orderType: orders.orderType,
            notes: orders.notes,
            total: orders.total,
            paidAmount: orders.paidAmount,
            tableId: orders.tableId,
            estimatedReadyAt: orders.estimatedReadyAt,
            createdAt: orders.createdAt,
            source: orders.source,
            restaurantId: orders.restaurantId,
            ...(caps.hasOrderCurrency ? { currency: orders.currency } : {}),
          })
          .from(orders)
          .where(eq(orders.id, orderId));

        if (!order) {
          return res.status(404).json({ error: "Order not found" });
        }

        const [rest] = await db
          .select({ currency: restaurants.currency })
          .from(restaurants)
          .where(eq(restaurants.id, order.restaurantId));

        // Only allow checking QR or Online-sourced orders via this public endpoint
        if (!["qr", "online"].includes(order.source || "")) {
          return res.status(403).json({ error: "Access denied" });
        }

        // Get table info
        let tableLabel = null;
        if (order.tableId) {
          const [table] = await db
            .select({ number: diningTables.number, name: diningTables.name })
            .from(diningTables)
            .where(eq(diningTables.id, order.tableId));
          tableLabel = table?.name || `Table ${table?.number}`;
        }

        // Get order items
        const items = await db
          .select({
            id: orderItems.id,
            name: orderItems.name,
            quantity: orderItems.quantity,
            totalPrice: orderItems.totalPrice,
            status: orderItems.status,
            modifiers: orderItems.modifiers,
          })
          .from(orderItems)
          .where(eq(orderItems.orderId, orderId));

        // Get status history
        const history = await db
          .select({
            fromStatus: orderStatusHistory.fromStatus,
            toStatus: orderStatusHistory.toStatus,
            notes: orderStatusHistory.notes,
            createdAt: orderStatusHistory.createdAt,
          })
          .from(orderStatusHistory)
          .where(eq(orderStatusHistory.orderId, orderId))
          .orderBy(desc(orderStatusHistory.createdAt));

        // Get latest payment record for this order
        const [latestPayment] = await db
          .select({
            method: payments.method,
            status: payments.status,
            metadata: payments.metadata,
          })
          .from(payments)
          .where(eq(payments.orderId, orderId))
          .orderBy(desc(payments.createdAt))
          .limit(1);

        const orderCurrency = ((order as any).currency || rest?.currency || "INR").toUpperCase();
        const decimals = getCurrencyMinorUnitDecimals(orderCurrency);
        const paidMinor = toMinorUnits(order.paidAmount || "0.00", { maxDecimals: decimals, allowNegative: false });
        const totalMinor = toMinorUnits(order.total || "0.00", { maxDecimals: decimals, allowNegative: false });
        const isPaid = paidMinor >= totalMinor && totalMinor > BigInt(0);

        res.json({
          order: {
            id: order.id,
            orderNumber: order.orderNumber,
            displayNumber: order.displayNumber,
            status: order.status,
            orderType: order.orderType,
            source: order.source,
            notes: order.notes,
            deliveryFee: (latestPayment?.metadata as any)?.deliveryFee || null,
            table: tableLabel,
            total: order.total,
            paidAmount: order.paidAmount || "0.00",
            paymentMethod: latestPayment?.method || null,
            paymentStatus: isPaid ? "completed" : (latestPayment?.status || "pending"),
            currency: rest?.currency || "INR",
            estimatedReadyAt: order.estimatedReadyAt,
            createdAt: order.createdAt,
          },
          items,
          statusHistory: history,
        });
      } catch (error) {
        console.error("Get order status error:", error);
        res.status(500).json({ error: "Failed to get order status" });
      }
    }
  );

  // ============================================================================
  // POS ORDER MANAGEMENT (Staff) - Phase 7
  // ============================================================================

  // Helper function to record status change in history (POS)
  async function recordOrderStatusChange(
    orderId: string,
    userId: string | null,
    fromStatus: string | null,
    toStatus: string,
    notes?: string
  ) {
    await db.insert(orderStatusHistory).values({
      orderId,
      userId,
      fromStatus,
      toStatus,
      notes,
    });
  }

  // Helper function to generate POS order number
  async function generatePosOrderNumber(restaurantId: string): Promise<{ orderNumber: string; displayNumber: number }> {
    const today = new Date();
    const dateStr = today.toISOString().slice(0, 10).replace(/-/g, '');

    // Get today's order count for display number
    const startOfDay = new Date(today);
    startOfDay.setHours(0, 0, 0, 0);
    const [countResult] = await db
      .select({ count: sql<number>`count(*)` })
      .from(orders)
      .where(and(
        eq(orders.restaurantId, restaurantId),
        gt(orders.createdAt, startOfDay)
      ));

    const displayNumber = (countResult?.count || 0) + 1;
    const orderNumber = `POS-${dateStr}-${displayNumber.toString().padStart(4, '0')}`;

    return { orderNumber, displayNumber };
  }

  // Get all orders for a restaurant (with filters)
  app.get(
    "/api/restaurants/:restaurantId/orders",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("pos"),
    requirePermission("orders:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const { status, tableId, date, source } = req.query;

        let query = db
          .select({
            id: orders.id,
            orderNumber: orders.orderNumber,
            displayNumber: orders.displayNumber,
            status: orders.status,
            orderType: orders.orderType,
            source: orders.source,
            tableId: orders.tableId,
            tableName: diningTables.name,
            tableNumber: diningTables.number,
            serverId: orders.serverId,
            subtotal: orders.subtotal,
            taxAmount: orders.taxAmount,
            total: orders.total,
            paidAmount: orders.paidAmount,
            customerName: orders.customerName,
            guestCount: orders.guestCount,
            notes: orders.notes,
            createdAt: orders.createdAt,
            updatedAt: orders.updatedAt,
          })
          .from(orders)
          .leftJoin(diningTables, eq(orders.tableId, diningTables.id))
          .where(eq(orders.restaurantId, restaurantId))
          .orderBy(desc(orders.createdAt))
          .$dynamic();

        // Apply filters
        const conditions = [eq(orders.restaurantId, restaurantId)];

        if (status && typeof status === 'string') {
          conditions.push(eq(orders.status, status));
        }
        if (tableId && typeof tableId === 'string') {
          conditions.push(eq(orders.tableId, tableId));
        }
        if (source && typeof source === 'string') {
          conditions.push(eq(orders.source, source));
        }
        if (date && typeof date === 'string') {
          const startOfDay = new Date(date);
          startOfDay.setHours(0, 0, 0, 0);
          const endOfDay = new Date(date);
          endOfDay.setHours(23, 59, 59, 999);
          conditions.push(gt(orders.createdAt, startOfDay));
        }

        const result = await db
          .select({
            id: orders.id,
            orderNumber: orders.orderNumber,
            displayNumber: orders.displayNumber,
            status: orders.status,
            orderType: orders.orderType,
            source: orders.source,
            tableId: orders.tableId,
            tableName: diningTables.name,
            tableNumber: diningTables.number,
            serverId: orders.serverId,
            subtotal: orders.subtotal,
            taxAmount: orders.taxAmount,
            total: orders.total,
            paidAmount: orders.paidAmount,
            customerName: orders.customerName,
            guestCount: orders.guestCount,
            notes: orders.notes,
            completedAt: orders.completedAt,
            cancelledAt: orders.cancelledAt,
            cancelReason: orders.cancelReason,
            createdAt: orders.createdAt,
            updatedAt: orders.updatedAt,
          })
          .from(orders)
          .leftJoin(diningTables, eq(orders.tableId, diningTables.id))
          .where(and(...conditions))
          .orderBy(desc(orders.createdAt));

        res.json({ orders: result });
      } catch (error) {
        console.error("Get orders error:", error);
        res.status(500).json({ error: "Failed to fetch orders" });
      }
    }
  );

  // Get live orders (active orders not completed/cancelled)
  app.get(
    "/api/restaurants/:restaurantId/orders/live",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("pos"),
    requirePermission("orders:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const caps = await getSchemaCapabilities();

        const liveOrders = await db
          .select({
            id: orders.id,
            orderNumber: orders.orderNumber,
            displayNumber: orders.displayNumber,
            status: orders.status,
            ...(caps.hasOrderPriority ? { priority: orders.priority } : {}),
            orderType: orders.orderType,
            source: orders.source,
            tableId: orders.tableId,
            tableName: diningTables.name,
            tableNumber: diningTables.number,
            serverId: orders.serverId,
            subtotal: orders.subtotal,
            taxAmount: orders.taxAmount,
            total: orders.total,
            paidAmount: orders.paidAmount,
            customerName: orders.customerName,
            guestCount: orders.guestCount,
            notes: orders.notes,
            estimatedReadyAt: orders.estimatedReadyAt,
            createdAt: orders.createdAt,
          })
          .from(orders)
          .leftJoin(diningTables, eq(orders.tableId, diningTables.id))
          .where(and(
            eq(orders.restaurantId, restaurantId),
            sql`${orders.status} NOT IN ('completed', 'cancelled')`
          ))
          .orderBy(orders.createdAt);

        const ordersWithItems = await Promise.all(
          liveOrders.map(async (order) => {
            const items = await db
              .select({
                id: orderItems.id,
                menuItemId: orderItems.menuItemId,
                name: orderItems.name,
                quantity: orderItems.quantity,
                unitPrice: orderItems.unitPrice,
                modifiersPrice: orderItems.modifiersPrice,
                totalPrice: orderItems.totalPrice,
                modifiers: orderItems.modifiers,
                notes: orderItems.notes,
                status: orderItems.status,
                sentToKitchenAt: orderItems.sentToKitchenAt,
                preparedAt: orderItems.preparedAt,
                preparationTime: menuItems.preparationTime,
                tags: menuItems.tags,
                categoryName: categories.name,
                ...(caps.hasMenuItemKitchenStation ? { kitchenStation: menuItems.kitchenStation } : {}),
              })
              .from(orderItems)
              .leftJoin(menuItems, eq(orderItems.menuItemId, menuItems.id))
              .leftJoin(categories, eq(menuItems.categoryId, categories.id))
              .where(eq(orderItems.orderId, order.id));
            return {
              ...order,
              priority: (order as any).priority || "normal",
              items: items.map((item) => ({
                ...item,
                kitchenStation: normalizeKitchenStation((item as any).kitchenStation),
                course: inferItemCourse({
                  categoryName: item.categoryName,
                  tags: item.tags,
                  notes: item.notes,
                }),
              })),
            };
          })
        );

        res.json({ orders: ordersWithItems });
      } catch (error) {
        console.error("Get live orders error:", error);
        res.status(500).json({ error: "Failed to fetch live orders" });
      }
    }
  );

  // Get orders by table
  app.get(
    "/api/restaurants/:restaurantId/tables/:tableId/orders",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("pos"),
    requirePermission("orders:read"),
    async (req, res) => {
      try {
        const { restaurantId, tableId } = req.params;
        const { activeOnly } = req.query;

        const conditions = [
          eq(orders.restaurantId, restaurantId),
          eq(orders.tableId, tableId),
        ];

        if (activeOnly === 'true') {
          conditions.push(sql`${orders.status} NOT IN ('completed', 'cancelled')`);
        }

        const tableOrders = await db
          .select({
            id: orders.id,
            orderNumber: orders.orderNumber,
            displayNumber: orders.displayNumber,
            status: orders.status,
            orderType: orders.orderType,
            source: orders.source,
            subtotal: orders.subtotal,
            taxAmount: orders.taxAmount,
            total: orders.total,
            paidAmount: orders.paidAmount,
            customerName: orders.customerName,
            guestCount: orders.guestCount,
            notes: orders.notes,
            createdAt: orders.createdAt,
          })
          .from(orders)
          .where(and(...conditions))
          .orderBy(desc(orders.createdAt));

        res.json({ orders: tableOrders });
      } catch (error) {
        console.error("Get table orders error:", error);
        res.status(500).json({ error: "Failed to fetch table orders" });
      }
    }
  );

  // Get single order with items
  app.get(
    "/api/restaurants/:restaurantId/orders/:orderId",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("pos"),
    requirePermission("orders:read"),
    async (req, res) => {
      try {
        const { restaurantId, orderId } = req.params;

        const [order] = await db
          .select({
            id: orders.id,
            orderNumber: orders.orderNumber,
            displayNumber: orders.displayNumber,
            status: orders.status,
            orderType: orders.orderType,
            source: orders.source,
            tableId: orders.tableId,
            tableName: diningTables.name,
            tableNumber: diningTables.number,
            serverId: orders.serverId,
            subtotal: orders.subtotal,
            taxAmount: orders.taxAmount,
            tipAmount: orders.tipAmount,
            discountAmount: orders.discountAmount,
            total: orders.total,
            paidAmount: orders.paidAmount,
            customerName: orders.customerName,
            customerPhone: orders.customerPhone,
            customerEmail: orders.customerEmail,
            guestCount: orders.guestCount,
            notes: orders.notes,
            estimatedReadyAt: orders.estimatedReadyAt,
            completedAt: orders.completedAt,
            cancelledAt: orders.cancelledAt,
            cancelReason: orders.cancelReason,
            createdAt: orders.createdAt,
            updatedAt: orders.updatedAt,
          })
          .from(orders)
          .leftJoin(diningTables, eq(orders.tableId, diningTables.id))
          .where(and(
            eq(orders.id, orderId),
            eq(orders.restaurantId, restaurantId)
          ));

        if (!order) {
          return res.status(404).json({ error: "Order not found" });
        }

        // Get order items
        const items = await db
          .select()
          .from(orderItems)
          .where(eq(orderItems.orderId, orderId))
          .orderBy(orderItems.createdAt);

        // Get status history
        const history = await db
          .select({
            id: orderStatusHistory.id,
            fromStatus: orderStatusHistory.fromStatus,
            toStatus: orderStatusHistory.toStatus,
            notes: orderStatusHistory.notes,
            userId: orderStatusHistory.userId,
            createdAt: orderStatusHistory.createdAt,
          })
          .from(orderStatusHistory)
          .where(eq(orderStatusHistory.orderId, orderId))
          .orderBy(desc(orderStatusHistory.createdAt));

        res.json({ order, items, statusHistory: history });
      } catch (error) {
        console.error("Get order error:", error);
        res.status(500).json({ error: "Failed to fetch order" });
      }
    }
  );

  // Bulk delete orders (completed/cancelled only)
  app.delete(
    "/api/restaurants/:restaurantId/orders/bulk",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("pos"),
    requirePermission("orders:update"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const { orderIds } = req.body;

        if (!Array.isArray(orderIds) || orderIds.length === 0) {
          return res.status(400).json({ error: "orderIds array is required" });
        }

        const targetOrders = await db
          .select({ id: orders.id, status: orders.status })
          .from(orders)
          .where(and(
            eq(orders.restaurantId, restaurantId),
            inArray(orders.id, orderIds)
          ));

        const nonDeletable = targetOrders.filter(o => !['completed', 'cancelled'].includes(o.status || ''));
        if (nonDeletable.length > 0) {
          return res.status(400).json({ error: "Can only delete completed or cancelled orders" });
        }

        const validIds = targetOrders.map(o => o.id);
        if (validIds.length === 0) {
          return res.status(404).json({ error: "No matching orders found" });
        }

        const deletedOrders = await db
          .select({ tableId: orders.tableId })
          .from(orders)
          .where(inArray(orders.id, validIds));

        const tableIds = Array.from(new Set(deletedOrders.map(o => o.tableId).filter(Boolean))) as string[];

        await db.delete(orders).where(inArray(orders.id, validIds));

        for (const tableId of tableIds) {
          const remainingActive = await db
            .select({ id: orders.id })
            .from(orders)
            .where(and(
              eq(orders.tableId, tableId),
              notInArray(orders.status, ['completed', 'cancelled'])
            ));
          if (remainingActive.length === 0) {
            await db.update(diningTables).set({ status: "available" }).where(eq(diningTables.id, tableId));
          }
        }

        res.json({ message: `${validIds.length} order(s) deleted`, deletedCount: validIds.length });
      } catch (error) {
        console.error("Bulk delete orders error:", error);
        res.status(500).json({ error: "Failed to delete orders" });
      }
    }
  );

  // Create POS order
  app.post(
    "/api/restaurants/:restaurantId/orders",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("pos"),
    requirePermission("orders:create"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const userId = req.user!.userId;
        const {
          tableId,
          orderType = "dine_in",
          customerId,
          customerName,
          customerPhone,
          customerEmail,
          guestCount = 1,
          notes,
          items = [],
          redeemPoints,
          promoCode,
          giftCardCode,
          giftCardAmount,
        } = req.body;

        // Validate table if provided
        if (tableId) {
          const [table] = await db
            .select({ id: diningTables.id })
            .from(diningTables)
            .where(and(
              eq(diningTables.id, tableId),
              eq(diningTables.restaurantId, restaurantId)
            ));
          if (!table) {
            return res.status(400).json({ error: "Invalid table" });
          }
        }

        // Generate order number
        const { orderNumber, displayNumber } = await generatePosOrderNumber(restaurantId);

        // Get restaurant tax rate and currency
        const caps = await getSchemaCapabilities();
        const [restaurant] = await db
          .select(getRestaurantTaxColumns(caps))
          .from(restaurants)
          .where(eq(restaurants.id, restaurantId));

        const restCurrencyCheck = validateImmutableTransactionCurrency(restaurant?.currency, "restaurant");
        if (!restCurrencyCheck.valid || !restCurrencyCheck.currency || restCurrencyCheck.decimals === undefined) {
          return res.status(400).json({ error: restCurrencyCheck.error || "Restaurant currency is invalid or missing" });
        }
        const restCurrency = restCurrencyCheck.currency;
        const decimals = restCurrencyCheck.decimals;

        if (req.body.currency !== undefined) {
          if (typeof req.body.currency !== "string" || req.body.currency.trim().toUpperCase() !== restCurrency) {
            return res.status(400).json({
              error: `Currency mismatch: requested currency '${req.body.currency}' does not match restaurant currency '${restCurrency}'`,
            });
          }
        }

        // Calculate totals from items using exact integer minor units (paise/cents)
        let subtotalMinor = BigInt(0);
        const orderItemsData: any[] = [];

        for (const item of items) {
          // Get menu item details
          const [menuItem] = await db
            .select({
              id: menuItems.id,
              name: menuItems.name,
              price: menuItems.price,
            })
            .from(menuItems)
            .where(eq(menuItems.id, item.menuItemId));

          if (!menuItem) {
            return res.status(400).json({ error: `Menu item ${item.menuItemId} not found` });
          }

          const qty = item.quantity && Number.isInteger(item.quantity) && item.quantity > 0 ? item.quantity : 1;
          const unitPriceParsed = parseMonetaryInput(menuItem.price, { maxDecimals: decimals, allowNegative: false });
          if (!unitPriceParsed.valid || unitPriceParsed.minorUnits === undefined) {
            return res.status(400).json({ error: `Invalid menu item price: ${unitPriceParsed.error || menuItem.price}` });
          }
          const unitPriceMinor = unitPriceParsed.minorUnits;

          let modifiersPriceMinor = BigInt(0);
          if (item.modifiers && Array.isArray(item.modifiers)) {
            for (const mod of item.modifiers) {
              if (mod.price !== undefined && mod.price !== null && mod.price !== "") {
                const modParsed = parseMonetaryInput(mod.price, { maxDecimals: decimals, allowNegative: false });
                if (!modParsed.valid || modParsed.minorUnits === undefined) {
                  return res.status(400).json({ error: `Invalid modifier price: ${modParsed.error || mod.price}` });
                }
                modifiersPriceMinor += modParsed.minorUnits;
              }
            }
          }

          const totalPriceMinor = (unitPriceMinor + modifiersPriceMinor) * BigInt(qty);
          subtotalMinor += totalPriceMinor;

          orderItemsData.push({
            menuItemId: menuItem.id,
            name: menuItem.name,
            quantity: qty,
            unitPrice: fromMinorUnits(unitPriceMinor, decimals),
            modifiersPrice: fromMinorUnits(modifiersPriceMinor, decimals),
            totalPrice: fromMinorUnits(totalPriceMinor, decimals),
            modifiers: item.modifiers || [],
            notes: item.notes,
            status: "pending",
          });
        }

        const taxBasis = resolveTaxRateBasis(restaurant);
        const taxAmountMinor = computeTaxAmount(subtotalMinor, restaurant?.taxRate, taxBasis);
        const totalMinor = subtotalMinor + taxAmountMinor;

        // Create order
        let linkedCustomerId: string | null = null;
        let linkedCustomerName: string | null = customerName ?? null;
        let linkedCustomerPhone: string | null = customerPhone ?? null;
        let linkedCustomerEmail: string | null = customerEmail ?? null;

        if (caps.hasOrderCustomerId && caps.hasCustomersTable) {
          const link = await resolveOrderCustomerLink(db, restaurantId, {
            customerId: customerId ?? null,
            customerName,
            customerPhone,
            customerEmail,
          });
          if (!link.ok) {
            return res.status(link.status).json({ error: link.error });
          }
          linkedCustomerId = link.customerId;
          linkedCustomerName = link.customerName;
          linkedCustomerPhone = link.customerPhone;
          linkedCustomerEmail = link.customerEmail;
        }

        const parsedRedeemPoints =
          redeemPoints !== undefined && redeemPoints !== null && Number(redeemPoints) > 0
            ? Number(redeemPoints)
            : 0;

        if (parsedRedeemPoints > 0 && !linkedCustomerId) {
          return res.status(400).json({ error: "A customer must be linked to redeem loyalty points" });
        }

        let posStockWarnings: any[] = [];
        const newOrder = await withTransactionRetry(async (tx) => {
          const stockCheck = await validateOrderStockInTx(tx, { restaurantId, items });
          if (!stockCheck.allowed) {
            throw new StockGuardError(
              409,
              "Order blocked: insufficient inventory stock",
              stockCheck.blockedItems
            );
          }
          posStockWarnings = stockCheck.warnings;

          const posOrderValues: Record<string, any> = {
            restaurantId,
            ...(caps.hasOrderCurrency ? { currency: restCurrency } : {}),
            ...(caps.hasOrderCustomerId ? { customerId: linkedCustomerId } : {}),
            tableId: tableId || null,
            serverId: userId,
            orderNumber,
            displayNumber,
            status: "pending",
            orderType,
            source: "pos",
            subtotal: fromMinorUnits(subtotalMinor, decimals),
            taxAmount: fromMinorUnits(taxAmountMinor, decimals),
            total: fromMinorUnits(totalMinor, decimals),

            customerName: linkedCustomerName,
            customerPhone: linkedCustomerPhone,
            customerEmail: linkedCustomerEmail,
            guestCount,
            notes,
          };

          const [createdOrder] = await tx
            .insert(orders)
            .values(posOrderValues as any)
            .returning(getOrderColumns(caps));

          let finalOrder = createdOrder;
          let existingDiscountMinor = BigInt(0);
          let currentTotalMinor = totalMinor;

          if (parsedRedeemPoints > 0 && linkedCustomerId) {
            const redemption = await redeemPointsForOrder(tx, {
              restaurantId,
              customerId: linkedCustomerId,
              orderId: createdOrder.id,
              requestedPoints: parsedRedeemPoints,
              orderTotalMinor: totalMinor,
              decimals,
              userId,
            });
            existingDiscountMinor = redemption.discountMinor;
            currentTotalMinor = redemption.finalTotalMinor;

            if (caps.hasOrderLoyaltyColumns) {
              const [discountedOrder] = await tx
                .update(orders)
                .set({
                  discountAmount: fromMinorUnits(redemption.discountMinor, decimals),
                  loyaltyDiscountAmount: fromMinorUnits(redemption.discountMinor, decimals),
                  loyaltyPointsRedeemed: redemption.pointsRedeemed,
                  total: fromMinorUnits(redemption.finalTotalMinor, decimals),
                  updatedAt: new Date(),
                })
                .where(eq(orders.id, createdOrder.id))
                .returning(getOrderColumns(caps));
              finalOrder = discountedOrder;
            }
          }

          if (caps.hasPromotionTables) {
            const promoRes = await applyOrderPromotionInTx(tx, {
              restaurantId,
              orderId: finalOrder.id,
              promoCode: typeof promoCode === "string" ? promoCode : null,
              channel: "pos",
              items: orderItemsData.map((i) => ({
                menuItemId: i.menuItemId,
                totalPrice: i.totalPrice,
              })),
              orderSubtotalMinor: subtotalMinor,
              existingDiscountMinor,
              maxOrderRedeemableMinor: totalMinor,
              decimals,
            });
            if (promoRes.applied) {
              const combinedDiscountMinor = existingDiscountMinor + promoRes.discountMinor;
              const finalTotalAfterPromo =
                currentTotalMinor > promoRes.discountMinor
                  ? currentTotalMinor - promoRes.discountMinor
                  : BigInt(0);
              const [promoOrder] = await tx
                .update(orders)
                .set({
                  discountAmount: fromMinorUnits(combinedDiscountMinor, decimals),
                  total: fromMinorUnits(finalTotalAfterPromo, decimals),
                  updatedAt: new Date(),
                })
                .where(eq(orders.id, finalOrder.id))
                .returning(getOrderColumns(caps));
              finalOrder = promoOrder;
            }
          }

          if (typeof giftCardCode === "string" && giftCardCode.trim() && caps.hasGiftCardTables) {
            const orderRemainingMinor =
              parseMonetaryInput(finalOrder.total || "0.00", { maxDecimals: decimals, allowNegative: false })
                .minorUnits ?? BigInt(0);
            const reqGcMinor =
              giftCardAmount !== undefined && String(giftCardAmount).trim() !== ""
                ? parseMonetaryInput(String(giftCardAmount), {
                    maxDecimals: decimals,
                    allowNegative: false,
                  }).minorUnits ?? null
                : null;
            const gcRes = await redeemGiftCardInTx(tx, {
              restaurantId,
              code: giftCardCode,
              orderId: finalOrder.id,
              orderRemainingMinor,
              requestedAmountMinor: reqGcMinor,
              currency: restCurrency,
              decimals,
              channel: "pos",
              userId,
              idempotencyKey: `order-gc-${finalOrder.id}`,
            });
            const [paidOrder] = await tx
              .update(orders)
              .set({ paidAmount: gcRes.redeemedAmount, updatedAt: new Date() })
              .where(eq(orders.id, finalOrder.id))
              .returning(getOrderColumns(caps));
            finalOrder = paidOrder;
          }

          // Create order items
          if (orderItemsData.length > 0) {
            await tx.insert(orderItems).values(
              orderItemsData.map(item => ({
                ...item,
                orderId: finalOrder.id,
                customerName,
              }))
            );
          }

          return finalOrder;
        });

        // Record status history
        await recordOrderStatusChange(newOrder.id, userId, null, "pending", "Order created via POS");

        // Emit socket event
        const io = app.get("io") as SocketIOServer;
        io.to(getTenantRoom(restaurantId)).emit("order:created", {
          orderId: newOrder.id,
          orderNumber: newOrder.orderNumber,
          displayNumber: newOrder.displayNumber,
          source: "pos",
          tableId,
        });
        io.to(getKitchenRoom(restaurantId)).emit("order:new", {
          orderId: newOrder.id,
          displayNumber: newOrder.displayNumber,
        });

        // Update table status if assigned
        if (tableId) {
          await db
            .update(diningTables)
            .set({ status: "occupied", updatedAt: new Date() })
            .where(eq(diningTables.id, tableId));
        }

        res.status(201).json({
          message: "Order created",
          order: newOrder,
          ...(posStockWarnings.length > 0 ? { stockWarnings: posStockWarnings } : {}),
        });
      } catch (error) {
        if (error instanceof StockGuardError) {
          return res.status(error.statusCode).json({
            error: error.message,
            blockedItems: error.blockedItems,
          });
        }
        if (error instanceof LoyaltyError) {
          return res.status(error.status).json({ error: error.message });
        }
        if (error instanceof PromoOrderError) {
          return res.status(error.status).json({ error: error.message });
        }
        if (error instanceof GiftCardError) {
          return res.status(error.status).json({ error: error.message });
        }
        console.error("Create POS order error:", error);
        res.status(500).json({ error: "Failed to create order" });
      }
    }
  );

  // Get order items
  app.get(
    "/api/restaurants/:restaurantId/orders/:orderId/items",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("pos"),
    requirePermission("orders:read"),
    async (req, res) => {
      try {
        const { restaurantId, orderId } = req.params;
        const [order] = await db
          .select({ id: orders.id })
          .from(orders)
          .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)));
        if (!order) {
          return res.status(404).json({ error: "Order not found" });
        }
        const items = await db
          .select({
            id: orderItems.id,
            name: orderItems.name,
            quantity: orderItems.quantity,
            unitPrice: orderItems.unitPrice,
            totalPrice: orderItems.totalPrice,
            status: orderItems.status,
            modifiers: orderItems.modifiers,
            modifiersPrice: orderItems.modifiersPrice,
          })
          .from(orderItems)
          .where(eq(orderItems.orderId, orderId));
        res.json(items);
      } catch (error) {
        console.error("Get order items error:", error);
        res.status(500).json({ error: "Failed to get order items" });
      }
    }
  );

  // Add items to order
  app.post(
    "/api/restaurants/:restaurantId/orders/:orderId/items",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("pos"),
    requirePermission("orders:update"),
    async (req, res) => {
      try {
        const { restaurantId, orderId } = req.params;
        const { items } = req.body;

        if (!items || !Array.isArray(items) || items.length === 0) {
          return res.status(400).json({ error: "Items array is required" });
        }

        const caps = await getSchemaCapabilities();

        // Get restaurant tax rate and currency
        const [restaurant] = await db
          .select(getRestaurantTaxColumns(caps))
          .from(restaurants)
          .where(eq(restaurants.id, restaurantId));

        const txResult = await db.transaction(async (tx) => {
          const [order] = await tx
            .select({
              id: orders.id,
              orderNumber: orders.orderNumber,
              status: orders.status,
              subtotal: orders.subtotal,
              taxAmount: orders.taxAmount,
              total: orders.total,
              ...(caps.hasOrderCurrency ? { currency: orders.currency } : {}),
            })
            .from(orders)
            .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)))
            .for("update");

          if (!order) {
            return { errorStatus: 404 as const, errorBody: { error: "Order not found" } };
          }

          if (['completed', 'cancelled'].includes(order.status || '')) {
            return { errorStatus: 400 as const, errorBody: { error: "Cannot modify completed or cancelled order" } };
          }

          // Require immutable order currency when ledger currency column is active
          const currencySource = caps.hasOrderCurrency ? (order as any).currency : restaurant?.currency;
          const orderCurrencyCheck = validateImmutableTransactionCurrency(currencySource, caps.hasOrderCurrency ? "order" : "restaurant");
          if (!orderCurrencyCheck.valid || !orderCurrencyCheck.currency || orderCurrencyCheck.decimals === undefined) {
            return { errorStatus: 400 as const, errorBody: { error: orderCurrencyCheck.error || "Order currency is missing or invalid" } };
          }
          const decimals = orderCurrencyCheck.decimals;

          let addedSubtotalMinor = BigInt(0);
          const newItems: any[] = [];

          for (const item of items) {
            const [menuItem] = await tx
              .select({ id: menuItems.id, name: menuItems.name, price: menuItems.price })
              .from(menuItems)
              .where(eq(menuItems.id, item.menuItemId));

            if (!menuItem) {
              return { errorStatus: 400 as const, errorBody: { error: `Menu item ${item.menuItemId} not found` } };
            }

            const qty = item.quantity && Number.isInteger(item.quantity) && item.quantity > 0 ? item.quantity : 1;
            const unitPriceParsed = parseMonetaryInput(menuItem.price, { maxDecimals: decimals, allowNegative: false });
            if (!unitPriceParsed.valid || unitPriceParsed.minorUnits === undefined) {
              return { errorStatus: 400 as const, errorBody: { error: `Invalid item price: ${unitPriceParsed.error || menuItem.price}` } };
            }
            const unitPriceMinor = unitPriceParsed.minorUnits;

            let modifiersPriceMinor = BigInt(0);
            if (item.modifiers && Array.isArray(item.modifiers)) {
              for (const mod of item.modifiers) {
                if (mod.price !== undefined && mod.price !== null && mod.price !== "") {
                  const modParsed = parseMonetaryInput(mod.price, { maxDecimals: decimals, allowNegative: false });
                  if (!modParsed.valid || modParsed.minorUnits === undefined) {
                    return { errorStatus: 400 as const, errorBody: { error: `Invalid modifier price: ${modParsed.error || mod.price}` } };
                  }
                  modifiersPriceMinor += modParsed.minorUnits;
                }
              }
            }

            const totalPriceMinor = (unitPriceMinor + modifiersPriceMinor) * BigInt(qty);
            addedSubtotalMinor += totalPriceMinor;

            newItems.push({
              orderId,
              menuItemId: menuItem.id,
              name: menuItem.name,
              quantity: qty,
              unitPrice: fromMinorUnits(unitPriceMinor, decimals),
              modifiersPrice: fromMinorUnits(modifiersPriceMinor, decimals),
              totalPrice: fromMinorUnits(totalPriceMinor, decimals),
              modifiers: item.modifiers || [],
              notes: item.notes,
              status: "pending",
            });
          }

          // Insert new items
          const insertedItems = await tx.insert(orderItems).values(newItems).returning();

          // Update order totals using exact integer minor units
          const currentSubtotalMinor = toMinorUnits(order.subtotal || "0.00", { maxDecimals: decimals, allowNegative: false });
          const newSubtotalMinor = currentSubtotalMinor + addedSubtotalMinor;
          const taxBasis = resolveTaxRateBasis(restaurant);
          const newTaxAmountMinor = computeTaxAmount(newSubtotalMinor, restaurant?.taxRate, taxBasis);
          const newTotalMinor = newSubtotalMinor + newTaxAmountMinor;

          await tx.update(orders).set({
            subtotal: fromMinorUnits(newSubtotalMinor, decimals),
            taxAmount: fromMinorUnits(newTaxAmountMinor, decimals),
            total: fromMinorUnits(newTotalMinor, decimals),
            updatedAt: new Date(),
          }).where(eq(orders.id, orderId));

          if (isConfirmedInventoryStatus(order.status)) {
            await deductAddedOrderItems(tx, {
              restaurantId,
              orderId,
              items: insertedItems.map((inserted) => ({
                id: inserted.id,
                menuItemId: inserted.menuItemId,
                quantity: inserted.quantity,
                modifiers: inserted.modifiers,
                status: inserted.status,
              })),
              userId: req.user?.userId,
              orderNumber: order.orderNumber,
            });
          }

          return { insertedItems };
        });

        if ("errorStatus" in txResult && txResult.errorStatus) {
          return res.status(txResult.errorStatus).json(txResult.errorBody);
        }
        const { insertedItems } = txResult;


        // Emit socket event
        const io = app.get("io") as SocketIOServer;
        io.to(getKitchenRoom(restaurantId)).emit("order:items-added", {
          orderId,
          items: insertedItems,
        });
        io.to(getOrderRoom(orderId)).emit("order:items-added", {
          orderId,
          items: insertedItems,
        });

        res.status(201).json({ message: "Items added", items: insertedItems });
      } catch (error) {
        console.error("Add order items error:", error);
        res.status(500).json({ error: "Failed to add items" });
      }
    }
  );

  // Update order item
  app.patch(
    "/api/restaurants/:restaurantId/orders/:orderId/items/:itemId",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("pos"),
    requirePermission("orders:update", "orders:update:status"),
    async (req, res) => {
      try {
        const { restaurantId, orderId, itemId } = req.params;
        const { quantity, notes, status } = req.body;

        if ((quantity !== undefined || notes !== undefined) && !userHasFullOrderUpdatePermission(req.user)) {
          return res.status(403).json({
            error: "Forbidden",
            message: "Required permission: orders:update",
          });
        }

        if (status !== undefined && !ITEM_PREP_STATUSES.includes(status as ItemPrepStatus)) {
          return res.status(400).json({
            error: `Invalid item status. Must be one of: ${ITEM_PREP_STATUSES.join(", ")}`,
          });
        }

        const caps = await getSchemaCapabilities();
        const [restaurant] = await db
          .select(getRestaurantTaxColumns(caps))
          .from(restaurants)
          .where(eq(restaurants.id, restaurantId));

        const txResult = await db.transaction(async (tx) => {
          const [order] = await tx
            .select({
              id: orders.id,
              orderNumber: orders.orderNumber,
              status: orders.status,
              ...(caps.hasOrderCurrency ? { currency: orders.currency } : {}),
            })
            .from(orders)
            .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)))
            .for("update");

          if (!order) {
            return { errorStatus: 404 as const, errorBody: { error: "Order not found" } };
          }

          if (['completed', 'cancelled'].includes(order.status || '')) {
            return { errorStatus: 400 as const, errorBody: { error: "Cannot modify completed or cancelled order" } };
          }

          // Get the item
          const [item] = await tx
            .select()
            .from(orderItems)
            .where(and(eq(orderItems.id, itemId), eq(orderItems.orderId, orderId)));

          if (!item) {
            return { errorStatus: 404 as const, errorBody: { error: "Item not found" } };
          }

          const updates: any = { updatedAt: new Date() };

          const currencySource = caps.hasOrderCurrency ? (order as any).currency : restaurant?.currency;
          const orderCurrencyCheck = validateImmutableTransactionCurrency(currencySource, caps.hasOrderCurrency ? "order" : "restaurant");
          if (!orderCurrencyCheck.valid || !orderCurrencyCheck.currency || orderCurrencyCheck.decimals === undefined) {
            return { errorStatus: 400 as const, errorBody: { error: orderCurrencyCheck.error || "Order currency is missing or invalid" } };
          }
          const decimals = orderCurrencyCheck.decimals;

          if (quantity !== undefined) {
            const qty = Number.isInteger(quantity) && quantity > 0 ? quantity : 1;
            updates.quantity = qty;
            const unitPriceMinor = toMinorUnits(item.unitPrice, { maxDecimals: decimals, allowNegative: false });
            const modifiersPriceMinor = toMinorUnits(item.modifiersPrice || "0.00", { maxDecimals: decimals, allowNegative: false });
            const itemTotalMinor = (unitPriceMinor + modifiersPriceMinor) * BigInt(qty);
            updates.totalPrice = fromMinorUnits(itemTotalMinor, decimals);
          }
          if (notes !== undefined) updates.notes = notes;
          if (status !== undefined) {
            updates.status = status;
            if (status === 'preparing') updates.sentToKitchenAt = new Date();
            if (status === 'ready') updates.preparedAt = new Date();
            if (status === 'served') updates.servedAt = new Date();
          }

          const [updatedItem] = await tx
            .update(orderItems)
            .set(updates)
            .where(eq(orderItems.id, itemId))
            .returning();

          // Recalculate order totals if quantity changed using exact minor units
          if (quantity !== undefined) {
            const allItems = await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId));
            const newSubtotalMinor = allItems.reduce((sum, i) => {
              const priceMinor = toMinorUnits(i.totalPrice || "0.00", { maxDecimals: decimals, allowNegative: false });
              return sum + priceMinor;
            }, BigInt(0));

            const taxBasis = resolveTaxRateBasis(restaurant);
            const newTaxAmountMinor = computeTaxAmount(newSubtotalMinor, restaurant?.taxRate, taxBasis);
            const newTotalMinor = newSubtotalMinor + newTaxAmountMinor;

            await tx.update(orders).set({
              subtotal: fromMinorUnits(newSubtotalMinor, decimals),
              taxAmount: fromMinorUnits(newTaxAmountMinor, decimals),
              total: fromMinorUnits(newTotalMinor, decimals),
              updatedAt: new Date(),
            }).where(eq(orders.id, orderId));
          }

          if (isConfirmedInventoryStatus(order.status)) {
            await syncUpdatedOrderItemInventory(tx, {
              restaurantId,
              orderId,
              orderItemId: itemId,
              menuItemId: item.menuItemId,
              modifiers: item.modifiers,
              oldQty: item.quantity,
              newQty: updatedItem.quantity,
              oldStatus: item.status || "pending",
              newStatus: updatedItem.status || "pending",
              userId: req.user?.userId,
              orderNumber: order.orderNumber,
            });
          }

          return { updatedItem };
        });

        if ("errorStatus" in txResult && txResult.errorStatus) {
          return res.status(txResult.errorStatus).json(txResult.errorBody);
        }

        const io = app.get("io") as SocketIOServer | undefined;
        if (io && txResult.updatedItem) {
          const itemPayload = {
            orderId,
            restaurantId,
            itemId,
            status: txResult.updatedItem.status,
            item: txResult.updatedItem,
          };
          io.to(getTenantRoom(restaurantId)).emit("order:item-updated", itemPayload);
          io.to(getKitchenRoom(restaurantId)).emit("order:item-updated", itemPayload);
          io.to(getOrderRoom(orderId)).emit("order:item-updated", itemPayload);
        }

        res.json({ message: "Item updated", item: txResult.updatedItem });
      } catch (error) {
        console.error("Update order item error:", error);
        res.status(500).json({ error: "Failed to update item" });
      }
    }
  );

  // Remove item from order
  app.delete(
    "/api/restaurants/:restaurantId/orders/:orderId/items/:itemId",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("pos"),
    requirePermission("orders:update"),
    async (req, res) => {
      try {
        const { restaurantId, orderId, itemId } = req.params;

        const caps = await getSchemaCapabilities();
        const [restaurant] = await db
          .select(getRestaurantTaxColumns(caps))
          .from(restaurants)
          .where(eq(restaurants.id, restaurantId));

        const txResult = await db.transaction(async (tx) => {
          const [order] = await tx
            .select({
              id: orders.id,
              orderNumber: orders.orderNumber,
              status: orders.status,
              ...(caps.hasOrderCurrency ? { currency: orders.currency } : {}),
            })
            .from(orders)
            .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)))
            .for("update");

          if (!order) {
            return { errorStatus: 404 as const, errorBody: { error: "Order not found" } };
          }

          if (['completed', 'cancelled'].includes(order.status || '')) {
            return { errorStatus: 400 as const, errorBody: { error: "Cannot modify completed or cancelled order" } };
          }

          const currencySource = caps.hasOrderCurrency ? (order as any).currency : restaurant?.currency;
          const orderCurrencyCheck = validateImmutableTransactionCurrency(currencySource, caps.hasOrderCurrency ? "order" : "restaurant");
          if (!orderCurrencyCheck.valid || !orderCurrencyCheck.currency || orderCurrencyCheck.decimals === undefined) {
            return { errorStatus: 400 as const, errorBody: { error: orderCurrencyCheck.error || "Order currency is missing or invalid" } };
          }
          const decimals = orderCurrencyCheck.decimals;

          // Delete the item
          const [deletedItem] = await tx
            .delete(orderItems)
            .where(and(eq(orderItems.id, itemId), eq(orderItems.orderId, orderId)))
            .returning();

          if (!deletedItem) {
            return { errorStatus: 404 as const, errorBody: { error: "Item not found" } };
          }

          const allItems = await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId));
          const newSubtotalMinor = allItems.reduce((sum, i) => {
            const priceMinor = toMinorUnits(i.totalPrice || "0.00", { maxDecimals: decimals, allowNegative: false });
            return sum + priceMinor;
          }, BigInt(0));

          const taxBasis = resolveTaxRateBasis(restaurant);
          const newTaxAmountMinor = computeTaxAmount(newSubtotalMinor, restaurant?.taxRate, taxBasis);
          const newTotalMinor = newSubtotalMinor + newTaxAmountMinor;

          await tx.update(orders).set({
            subtotal: fromMinorUnits(newSubtotalMinor, decimals),
            taxAmount: fromMinorUnits(newTaxAmountMinor, decimals),
            total: fromMinorUnits(newTotalMinor, decimals),
            updatedAt: new Date(),
          }).where(eq(orders.id, orderId));

          if (isConfirmedInventoryStatus(order.status)) {
            await restoreDeletedOrderItemInventory(tx, {
              restaurantId,
              orderId,
              orderItemId: itemId,
              userId: req.user?.userId,
              orderNumber: order.orderNumber,
            });
          }

          return { deletedItem };
        });

        if ("errorStatus" in txResult && txResult.errorStatus) {
          return res.status(txResult.errorStatus).json(txResult.errorBody);
        }


        // Emit socket event
        const io = app.get("io") as SocketIOServer;
        io.to(getKitchenRoom(restaurantId)).emit("order:item-removed", {
          orderId,
          itemId,
        });
        io.to(getOrderRoom(orderId)).emit("order:item-removed", {
          orderId,
          itemId,
        });

        res.json({ message: "Item removed" });
      } catch (error) {
        console.error("Remove order item error:", error);
        res.status(500).json({ error: "Failed to remove item" });
      }
    }
  );

  // Update order status
  app.patch(
    "/api/restaurants/:restaurantId/orders/:orderId/status",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("pos"),
    requirePermission("orders:update", "orders:update:status"),
    async (req, res) => {
      try {
        const { restaurantId, orderId } = req.params;
        const userId = req.user!.userId;
        const { status, notes } = req.body;

        const validStatuses = ['pending', 'confirmed', 'preparing', 'ready', 'served', 'completed', 'cancelled'];
        if (!status || !validStatuses.includes(status)) {
          return res.status(400).json({ error: `Invalid status. Must be one of: ${validStatuses.join(', ')}` });
        }

        const statusResult = await db.transaction(async (tx) => {
          const caps = await getSchemaCapabilities(tx);
          const orderCols = getOrderColumns(caps);
          const [order] = await tx
            .select(orderCols)
            .from(orders)
            .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)))
            .for("update");

          if (!order) {
            return { error: "Order not found", status: 404 };
          }

          const fromStatus = order.status;

          // Prevent status changes on completed/cancelled orders
          if (['completed', 'cancelled'].includes(fromStatus || '') && status !== fromStatus) {
            return { error: "Cannot change status of completed or cancelled order", status: 400 };
          }

          // Get restaurant currency and minor unit scale
          const [rest] = await tx.select({ currency: restaurants.currency }).from(restaurants).where(eq(restaurants.id, restaurantId));
          const currencySource = caps.hasOrderCurrency ? (order as any).currency : rest?.currency;
          const orderCurrencyCheck = validateImmutableTransactionCurrency(currencySource, caps.hasOrderCurrency ? "order" : "restaurant");
          if (!orderCurrencyCheck.valid || !orderCurrencyCheck.currency || orderCurrencyCheck.decimals === undefined) {
            return { error: orderCurrencyCheck.error || "Order currency is invalid or missing", status: 400 };
          }
          const orderCurrency = orderCurrencyCheck.currency;
          const decimals = orderCurrencyCheck.decimals;

          // Prevent confirming an order without payment
          if (status === 'confirmed' && fromStatus === 'pending') {
            const paidMinor = toMinorUnits(order.paidAmount || "0.00", { maxDecimals: decimals, allowNegative: false });
            if (paidMinor <= BigInt(0)) {
              return { error: "Payment is required before confirming an order", status: 400 };
            }
          }

          const updates: any = { status, updatedAt: new Date() };

          if (status === 'completed') {
            const paidMinor = toMinorUnits(order.paidAmount || "0.00", { maxDecimals: decimals, allowNegative: false });
            const totalMinor = toMinorUnits(order.total || "0.00", { maxDecimals: decimals, allowNegative: false });
            const remainingMinor = totalMinor > paidMinor ? totalMinor - paidMinor : BigInt(0);
            if (remainingMinor > BigInt(0)) {
              const formattedRemaining = formatCurrency(fromMinorUnits(remainingMinor, decimals), { currency: orderCurrency });
              return {
                error: `Cannot complete order: order is not fully paid. Outstanding balance: ${formattedRemaining}`,
                remainingBalance: fromMinorUnits(remainingMinor, decimals),
                status: 400,
              };
            }
            updates.completedAt = new Date();
          }
          if (status === 'cancelled') {
            updates.cancelledAt = new Date();
            updates.cancelReason = notes || null;
          }

          const [updatedOrder] = await tx
            .update(orders)
            .set(updates)
            .where(eq(orders.id, orderId))
            .returning(orderCols);

          await tx.insert(orderStatusHistory).values({
            orderId,
            userId,
            fromStatus,
            toStatus: status,
            notes: notes || null,
          });

          if (['confirmed', 'preparing', 'ready', 'served', 'completed'].includes(status)) {
            await deductInventoryForOrder(tx, {
              restaurantId,
              orderId,
              userId,
              orderNumber: updatedOrder.orderNumber,
            });
          } else if (status === 'cancelled') {
            await restoreInventoryForOrder(tx, {
              restaurantId,
              orderId,
              userId,
              orderNumber: updatedOrder.orderNumber,
            });
            await reversePointsForCancellation(tx, {
              restaurantId,
              orderId,
              customerId: (updatedOrder as any).customerId,
              userId,
            });
          }

          if (status === 'completed') {
            await awardPointsForCompletedOrder(tx, {
              restaurantId,
              orderId,
              customerId: (updatedOrder as any).customerId,
              orderTotal: updatedOrder.total,
              paidAmount: updatedOrder.paidAmount,
              decimals,
              userId,
            });
          }

          return { ok: true as const, fromStatus, updatedOrder };
        });

        if ("error" in statusResult || !statusResult.updatedOrder) {
          return res.status(("status" in statusResult && statusResult.status) || 400).json({
            error: ("error" in statusResult && statusResult.error) || "Failed to update status",
            ...("remainingBalance" in statusResult && statusResult.remainingBalance !== undefined
              ? { remainingBalance: statusResult.remainingBalance }
              : {}),
          });
        }

        const { fromStatus, updatedOrder } = statusResult;

        // Emit socket event to staff and customer rooms after commit
        const io = app.get("io") as SocketIOServer;
        const statusPayload = {
          orderId,
          fromStatus,
          toStatus: status,
          displayNumber: updatedOrder.displayNumber,
        };
        io.to(getTenantRoom(restaurantId)).emit("order:status-changed", statusPayload);
        io.to(getKitchenRoom(restaurantId)).emit("order:status-changed", statusPayload);
        io.to(getOrderRoom(orderId)).emit("order:status-changed", statusPayload);

        res.json({ message: "Status updated", order: updatedOrder });
      } catch (error) {
        console.error("Update order status error:", error);
        res.status(500).json({ error: "Failed to update status" });
      }
    }
  );

  // Move order to different table
  app.patch(
    "/api/restaurants/:restaurantId/orders/:orderId/table",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("pos"),
    requirePermission("orders:update"),
    async (req, res) => {
      try {
        const { restaurantId, orderId } = req.params;
        const { tableId } = req.body;

        if (!tableId) {
          return res.status(400).json({ error: "tableId is required" });
        }

        // Verify new table exists
        const [newTable] = await db
          .select({ id: diningTables.id, number: diningTables.number })
          .from(diningTables)
          .where(and(eq(diningTables.id, tableId), eq(diningTables.restaurantId, restaurantId)));

        if (!newTable) {
          return res.status(404).json({ error: "Table not found" });
        }

        // Get current order
        const [order] = await db
          .select({ id: orders.id, tableId: orders.tableId, status: orders.status })
          .from(orders)
          .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)));

        if (!order) {
          return res.status(404).json({ error: "Order not found" });
        }

        if (['completed', 'cancelled'].includes(order.status || '')) {
          return res.status(400).json({ error: "Cannot move completed or cancelled order" });
        }

        const oldTableId = order.tableId;

        // Update order table
        await db.update(orders).set({ tableId, updatedAt: new Date() }).where(eq(orders.id, orderId));

        // Update table statuses
        if (oldTableId) {
          // Check if old table has other active orders
          const [otherOrders] = await db
            .select({ count: sql<number>`count(*)::int` })
            .from(orders)
            .where(and(
              eq(orders.restaurantId, restaurantId),
              eq(orders.tableId, oldTableId),
              sql`(${orders.status} IS NULL OR ${orders.status} NOT IN ('completed', 'cancelled'))`,
              sql`${orders.id} != ${orderId}`
            ));

          if (Number(otherOrders?.count ?? 0) === 0) {
            await db.update(diningTables).set({ status: 'available', updatedAt: new Date() }).where(eq(diningTables.id, oldTableId));
          }
        }

        await db.update(diningTables).set({ status: 'occupied', updatedAt: new Date() }).where(eq(diningTables.id, tableId));

        res.json({ message: "Order moved to table", tableNumber: newTable.number });
      } catch (error) {
        console.error("Move order table error:", error);
        res.status(500).json({ error: "Failed to move order" });
      }
    }
  );

  // Merge orders (combine multiple orders into one)
  app.post(
    "/api/restaurants/:restaurantId/orders/merge",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("pos"),
    requirePermission("orders:update"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const { sourceOrderIds, targetOrderId } = req.body;

        if (!sourceOrderIds || !Array.isArray(sourceOrderIds) || sourceOrderIds.length === 0) {
          return res.status(400).json({ error: "sourceOrderIds array is required" });
        }
        if (typeof targetOrderId !== "string" || !targetOrderId.trim()) {
          return res.status(400).json({ error: "targetOrderId is required" });
        }
        if (sourceOrderIds.some((id: unknown) => typeof id !== "string" || !id.trim())) {
          return res.status(400).json({ error: "All sourceOrderIds must be non-empty strings" });
        }

        const normalizedTargetId = targetOrderId.trim();
        const uniqueSourceIds = Array.from(
          new Set(
            (sourceOrderIds as string[])
              .map((id) => id.trim())
              .filter((id) => id !== normalizedTargetId)
          )
        );
        if (uniqueSourceIds.length === 0) {
          return res.status(400).json({ error: "At least one distinct source order is required to merge" });
        }

        // Execute all validations and mutations inside one database transaction with deterministic row locks
        const mergeResult = await db.transaction(async (tx) => {
          const caps = await getSchemaCapabilities(tx);
          const orderCols = getOrderColumns(caps);

          // 1. Lock ALL involved orders (target + sources) in deterministic sorted ID order to prevent deadlocks
          const sortedOrderIds = Array.from(new Set([normalizedTargetId, ...uniqueSourceIds])).sort();
          const lockedOrdersMap = new Map<string, any>();

          for (const oid of sortedOrderIds) {
            const [locked] = await tx
              .select(orderCols)
              .from(orders)
              .where(and(eq(orders.id, oid), eq(orders.restaurantId, restaurantId)))
              .for("update");

            if (!locked) {
              return {
                error: oid === normalizedTargetId
                  ? "Target order not found for this restaurant"
                  : `Source order '${oid}' was not found for this restaurant`,
                status: 404,
              };
            }
            lockedOrdersMap.set(oid, locked);
          }

          const targetOrder = lockedOrdersMap.get(normalizedTargetId);
          const sourceOrders = uniqueSourceIds.map((id) => lockedOrdersMap.get(id)).filter(Boolean);

          // 2. PRE-FLIGHT VALIDATION: Validate target and ALL source orders BEFORE ANY MUTATION
          if (!targetOrder.status || ['completed', 'cancelled'].includes(targetOrder.status)) {
            return { error: "Cannot merge into completed, cancelled, or invalid-status order", status: 400 };
          }

          const targetCurrencyCheck = validateImmutableTransactionCurrency((targetOrder as any).currency, "target order");
          if (!targetCurrencyCheck.valid || !targetCurrencyCheck.currency || targetCurrencyCheck.decimals === undefined) {
            return { error: targetCurrencyCheck.error || "Target order has invalid or missing currency", status: 400 };
          }
          const targetCurrency = targetCurrencyCheck.currency;
          const decimals = targetCurrencyCheck.decimals;

          for (const sourceOrder of sourceOrders) {
            if (!sourceOrder.status || ['completed', 'cancelled'].includes(sourceOrder.status)) {
              return {
                error: `Cannot merge order ${sourceOrder.orderNumber}: order is in status '${sourceOrder.status || "null"}'`,
                status: 400,
              };
            }

            const sourceCurrencyCheck = validateImmutableTransactionCurrency(
              (sourceOrder as any).currency,
              `source order ${sourceOrder.orderNumber}`
            );
            if (!sourceCurrencyCheck.valid || !sourceCurrencyCheck.currency) {
              return {
                error: sourceCurrencyCheck.error || `Source order ${sourceOrder.orderNumber} has invalid or missing currency`,
                status: 400,
              };
            }

            if (sourceCurrencyCheck.currency !== targetCurrency) {
              return {
                error: `Cannot merge orders with different currencies: source order ${sourceOrder.orderNumber} is '${sourceCurrencyCheck.currency}' but target order ${targetOrder.orderNumber} is '${targetCurrency}'`,
                status: 400,
              };
            }
          }

          // Reject merging orders with active or locked split billing sessions
          const activeSplits = await tx
            .select({ id: splitSessions.id, orderId: splitSessions.orderId })
            .from(splitSessions)
            .where(and(
              inArray(splitSessions.orderId, sortedOrderIds),
              or(eq(splitSessions.status, "active"), eq(splitSessions.status, "locked"))
            ));
          if (activeSplits.length > 0) {
            return {
              error: "Cannot merge orders while an active or locked split billing session exists",
              status: 400,
            };
          }

          // Validate dining table associations and lock involved dining_tables rows in sorted ID order
          const involvedTableIds = Array.from(
            new Set(
              [targetOrder, ...sourceOrders]
                .map((o) => o.tableId)
                .filter((tid): tid is string => typeof tid === "string" && tid.length > 0)
            )
          ).sort();

          for (const tblId of involvedTableIds) {
            const [lockedTable] = await tx
              .select({ id: diningTables.id, restaurantId: diningTables.restaurantId, status: diningTables.status })
              .from(diningTables)
              .where(and(eq(diningTables.id, tblId), eq(diningTables.restaurantId, restaurantId)))
              .for("update");
            if (!lockedTable) {
              return { error: `Associated dining table '${tblId}' not found for this restaurant`, status: 400 };
            }
          }

          // 3. ALL VALIDATIONS PASSED -> MUTATE ATOMICALLY
          // Move items from all source orders to target order
          await tx
            .update(orderItems)
            .set({ orderId: normalizedTargetId, updatedAt: new Date() })
            .where(inArray(orderItems.orderId, uniqueSourceIds));

          // Preserve partial-payment history by transferring source-order payments to target order
          await tx
            .update(payments)
            .set({ orderId: normalizedTargetId, updatedAt: new Date() })
            .where(inArray(payments.orderId, uniqueSourceIds));

          // Cancel all source orders
          await tx
            .update(orders)
            .set({
              status: 'cancelled',
              cancelledAt: new Date(),
              cancelReason: `Merged into order ${targetOrder.orderNumber}`,
              updatedAt: new Date(),
            })
            .where(inArray(orders.id, uniqueSourceIds));

          // Recalculate target order totals excluding cancelled items, preserving discounts & partial payments
          const allTargetItems = await tx
            .select()
            .from(orderItems)
            .where(eq(orderItems.orderId, normalizedTargetId));

          const newSubtotalMinor = allTargetItems
            .filter((item) => item.status !== "cancelled")
            .reduce((sum, item) => {
              const itemTotalMinor = toMinorUnits(item.totalPrice || "0.00", { maxDecimals: decimals, allowNegative: false });
              return sum + itemTotalMinor;
            }, BigInt(0));

          const allMergedOrders = [targetOrder, ...sourceOrders];
          const totalDiscountMinor = allMergedOrders.reduce(
            (sum, ord) => sum + toMinorUnits(ord.discountAmount || "0.00", { maxDecimals: decimals, allowNegative: false }),
            BigInt(0)
          );
          const totalPaidMinor = allMergedOrders.reduce(
            (sum, ord) => sum + toMinorUnits(ord.paidAmount || "0.00", { maxDecimals: decimals, allowNegative: false }),
            BigInt(0)
          );
          const totalTipMinor = allMergedOrders.reduce(
            (sum, ord) => sum + toMinorUnits(ord.tipAmount || "0.00", { maxDecimals: decimals, allowNegative: false }),
            BigInt(0)
          );

          const [restaurant] = await tx
            .select(getRestaurantTaxColumns(caps))
            .from(restaurants)
            .where(eq(restaurants.id, restaurantId));

          const taxBasis = resolveTaxRateBasis(restaurant);
          const newTaxAmountMinor = computeTaxAmount(newSubtotalMinor, restaurant?.taxRate, taxBasis);
          const grossTotalMinor = newSubtotalMinor + newTaxAmountMinor;
          const newTotalMinor = grossTotalMinor > totalDiscountMinor ? grossTotalMinor - totalDiscountMinor : BigInt(0);

          await tx
            .update(orders)
            .set({
              subtotal: fromMinorUnits(newSubtotalMinor, decimals),
              taxAmount: fromMinorUnits(newTaxAmountMinor, decimals),
              discountAmount: fromMinorUnits(totalDiscountMinor, decimals),
              paidAmount: fromMinorUnits(totalPaidMinor, decimals),
              tipAmount: fromMinorUnits(totalTipMinor, decimals),
              total: fromMinorUnits(newTotalMinor, decimals),
              updatedAt: new Date(),
            })
            .where(eq(orders.id, normalizedTargetId));

          // Preserve target table occupied status if assigned
          if (targetOrder.tableId) {
            await tx
              .update(diningTables)
              .set({ status: 'occupied', updatedAt: new Date() })
              .where(and(eq(diningTables.id, targetOrder.tableId), eq(diningTables.restaurantId, restaurantId)));
          }

          // Free up tables from source orders ONLY if no other active orders remain in this restaurant (handling NULL status)
          const sourceTableIds = involvedTableIds.filter((tid) => tid !== targetOrder.tableId);

          for (const tblId of sourceTableIds) {
            const [otherOrders] = await tx
              .select({ count: sql<number>`count(*)::int` })
              .from(orders)
              .where(and(
                eq(orders.restaurantId, restaurantId),
                eq(orders.tableId, tblId),
                sql`(${orders.status} IS NULL OR ${orders.status} NOT IN ('completed', 'cancelled'))`,
                notInArray(orders.id, uniqueSourceIds)
              ));

            const remainingCount = Number(otherOrders?.count ?? 0);
            if (remainingCount === 0) {
              await tx
                .update(diningTables)
                .set({ status: 'available', updatedAt: new Date() })
                .where(and(eq(diningTables.id, tblId), eq(diningTables.restaurantId, restaurantId)));
            }
          }

          return { success: true };
        });

        if (mergeResult.error) {
          return res.status(mergeResult.status || 400).json({ error: mergeResult.error });
        }

        res.json({ message: "Orders merged successfully" });
      } catch (error) {
        console.error("Merge orders error:", error);
        res.status(500).json({ error: "Failed to merge orders" });
      }
    }
  );

  // Record payment
  app.post(
    "/api/restaurants/:restaurantId/orders/:orderId/payments",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("pos"),
    requirePermission("payments:create"),
    async (req, res) => {
      try {
        const { restaurantId, orderId } = req.params;
        const { amount, method, transactionId, cardLastFour, cardBrand, autoConfirm, notes } = req.body;
        const rawTipInput = req.body.tipAmount;

        if (!method) {
          return res.status(400).json({ error: "Payment method is required" });
        }

        const validMethods = ['cash', 'counter', 'manual_card', 'card', 'mobile', 'gift_card', 'other'];
        if (!validMethods.includes(method)) {
          return res.status(400).json({ error: `Invalid method. Must be one of: ${validMethods.join(', ')}` });
        }

        const paymentConfig = await getRestaurantPaymentConfig(restaurantId);
        if (method === "cash" || method === "counter") {
          if (!paymentConfig.cashPaymentsEnabled) {
            return res.status(403).json({ error: "Cash payment collection is currently disabled for this restaurant" });
          }
        } else if (method === "card") {
          if (!paymentConfig.onlinePaymentsEnabled || !paymentConfig.stripeEnabled) {
            return res.status(403).json({ error: "Card / Online payments are currently disabled for this restaurant" });
          }
        } else if (method === "paypal") {
          if (!paymentConfig.onlinePaymentsEnabled || !paymentConfig.paypalEnabled) {
            return res.status(403).json({ error: "PayPal payments are currently disabled for this restaurant" });
          }
        }

        // Security check: Card payments require transaction or terminal authorization
        if (method === "card" && !transactionId) {
          return res.status(400).json({ error: "Card transaction reference or terminal authorization is required" });
        }

        const caps = await getSchemaCapabilities();

        // Load parent order first to enforce mandatory immutable order.currency before parsing precision
        const [preOrder] = await db
          .select(getOrderColumns(caps))
          .from(orders)
          .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)));

        if (!preOrder) {
          return res.status(404).json({ error: "Order not found" });
        }

        const preOrderCurrencyCheck = validateImmutableTransactionCurrency((preOrder as any).currency, "order");
        if (!preOrderCurrencyCheck.valid || !preOrderCurrencyCheck.currency || preOrderCurrencyCheck.decimals === undefined) {
          return res.status(400).json({ error: preOrderCurrencyCheck.error || "Order currency is missing or invalid" });
        }
        const preOrderCurrency = preOrderCurrencyCheck.currency;
        const decimals = preOrderCurrencyCheck.decimals;

        if (req.body.currency !== undefined) {
          if (typeof req.body.currency !== "string" || req.body.currency.trim().toUpperCase() !== preOrderCurrency) {
            return res.status(400).json({
              error: `Currency mismatch: payment currency '${req.body.currency}' does not match order currency '${preOrderCurrency}'`,
            });
          }
        }

        const parsedAmount = parseMonetaryInput(amount, {
          maxDecimals: decimals,
          allowNegative: false,
          rounding: "reject",
        });

        if (!parsedAmount.valid || parsedAmount.minorUnits === undefined || parsedAmount.minorUnits <= BigInt(0)) {
          return res.status(400).json({ error: "Valid positive amount is required" });
        }
        const paymentAmountMinor = parsedAmount.minorUnits;

        // Strictly validate tipAmount with identical rules (never silently coerce invalid tips to 0)
        let tipMinor = BigInt(0);
        if (rawTipInput !== undefined) {
          const tipParsed = parseMonetaryInput(rawTipInput, {
            maxDecimals: decimals,
            allowNegative: false,
            rounding: "reject",
          });
          if (!tipParsed.valid || tipParsed.minorUnits === undefined) {
            return res.status(400).json({
              error: `Valid non-negative tip amount is required: ${tipParsed.error || "invalid tip amount"}`,
            });
          }
          tipMinor = tipParsed.minorUnits;
        }

        let effectiveTxId = transactionId || null;
        let effectiveCardLastFour = cardLastFour || null;
        let effectiveCardBrand = cardBrand || null;
        let paymentSource = "pos_collection";
        let isGatewayVerified = false;

        if (method === "card") {
          // Verify Stripe credentials
          const stripeCreds = await getRestaurantPaymentCredentials(restaurantId, "stripe");
          if (!stripeCreds?.secretKey) {
            return res.status(400).json({
              error: "Card payments via Stripe are unavailable because Stripe is not configured for this restaurant",
              code: "GATEWAY_UNAVAILABLE"
            });
          }

          const verification = await verifyStripePaymentIntent(
            transactionId,
            {
              orderId,
              restaurantId,
              amount: fromMinorUnits(paymentAmountMinor, decimals),
              currency: preOrderCurrency,
            },
            stripeCreds
          );

          if (!verification.verified) {
            return res.status(400).json({
              error: `Card payment verification failed: ${verification.error}`,
              code: "CARD_VERIFICATION_FAILED"
            });
          }

          if (verification.details) {
            effectiveTxId = verification.details.paymentIntentId;
            effectiveCardBrand = verification.details.cardBrand || cardBrand || "card";
            effectiveCardLastFour = verification.details.cardLastFour || cardLastFour || "4242";
          }
          paymentSource = "stripe_gateway";
          isGatewayVerified = true;
        } else if (method === "manual_card") {
          const { terminalId, authCode } = req.body;
          const terminalValidation = validateManualTerminalPayment({ terminalId, authCode });
          if (!terminalValidation.valid) {
            return res.status(400).json({ error: terminalValidation.error });
          }
          effectiveTxId = authCode;
          paymentSource = "manual_terminal";
          isGatewayVerified = false;
        }

        const featureList = await db
          .select()
          .from(restaurantFeatureAllowlist)
          .where(eq(restaurantFeatureAllowlist.restaurantId, restaurantId));
        const featureFlags = featureList.reduce((acc, f) => ({
          ...acc,
          [f.featureKey]: f.isEnabled ?? false
        }), {} as Record<string, boolean>);

        const methodFeatureMap: Record<string, string> = {
          cash: 'counter_payments',
          counter: 'counter_payments',
          manual_card: 'counter_payments',
          card: 'stripe_payments',
        };
        const requiredFeature = methodFeatureMap[method];
        if (requiredFeature && featureFlags[requiredFeature] === false) {
          return res.status(403).json({ error: `Payment method '${method}' is not enabled for this restaurant` });
        }

        // Transaction-safe row-level locked payment insertion, order update, and audit recording
        const txResult = await db.transaction(async (tx) => {
          const txCaps = await getSchemaCapabilities(tx);
          const txOrderCols = getOrderColumns(txCaps);
          const txPaymentCols = getPaymentColumns(txCaps);

          // Lock the order row to serialize concurrent payment attempts and prevent double collection
          const [order] = await tx
            .select(txOrderCols)
            .from(orders)
            .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)))
            .for("update");

          if (!order) {
            return { error: "Order not found", status: 404 };
          }

          // Security check: cannot accept payment for cancelled orders
          if (order.status === "cancelled") {
            return { error: "Cannot process payment for a cancelled order", status: 400 };
          }

          // Mandatory currency validation and consistency enforcement (no fallback)
          const lockedCurrencyCheck = validateImmutableTransactionCurrency((order as any).currency, "order");
          if (!lockedCurrencyCheck.valid || !lockedCurrencyCheck.currency) {
            return { error: lockedCurrencyCheck.error || "Order currency is invalid or missing", status: 400 };
          }
          const orderCurrency = lockedCurrencyCheck.currency;

          if (orderCurrency !== preOrderCurrency) {
            return { error: "Order currency changed during payment verification", status: 400 };
          }

          const currentPaidMinor = toMinorUnits(order.paidAmount || "0.00", { maxDecimals: decimals, allowNegative: false });
          const orderTotalMinor = toMinorUnits(order.total || "0.00", { maxDecimals: decimals, allowNegative: false });
          const remainingBalanceMinor = orderTotalMinor > currentPaidMinor ? orderTotalMinor - currentPaidMinor : BigInt(0);

          // Security check: prevent duplicate payment on already fully paid orders
          if (remainingBalanceMinor <= BigInt(0)) {
            return { error: "Order is already fully paid", status: 400 };
          }

          // Security check: reject overpayment
          if (paymentAmountMinor > remainingBalanceMinor) {
            const formattedPayment = formatCurrency(fromMinorUnits(paymentAmountMinor, decimals), { currency: orderCurrency });
            const formattedOutstanding = formatCurrency(fromMinorUnits(remainingBalanceMinor, decimals), { currency: orderCurrency });
            return {
              error: `Payment amount (${formattedPayment}) exceeds outstanding balance (${formattedOutstanding})`,
              status: 400,
            };
          }

          // Cross-order provider transaction ID duplicate protection with advisory lock
          if (effectiveTxId) {
            await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`${method}:${effectiveTxId}`}))`);
            const [existingTx] = await tx
              .select(txPaymentCols)
              .from(payments)
              .where(and(
                eq(payments.transactionId, effectiveTxId),
                eq(payments.method, method),
                eq(payments.status, "completed")
              ))
              .limit(1);

            if (existingTx) {
              if (existingTx.orderId === orderId) {
                return {
                  error: `Transaction ID '${effectiveTxId}' has already been recorded as completed for this order`,
                  status: 400,
                };
              } else {
                return {
                  error: `Transaction ID '${effectiveTxId}' for ${method} has already been credited to another order (${existingTx.orderId})`,
                  status: 400,
                };
              }
            }
          }

          // Find any existing pending payment placeholder for this order (e.g. from QR cash selection)
          const [existingPendingPayment] = await tx
            .select(txPaymentCols)
            .from(payments)
            .where(and(
              eq(payments.orderId, orderId),
              eq(payments.status, "pending"),
              eq(payments.method, method)
            ))
            .for("update")
            .limit(1);

          let paymentRecord: any;

          if (existingPendingPayment) {
            const pendingAmountMinor = toMinorUnits(existingPendingPayment.amount || "0.00", { maxDecimals: decimals, allowNegative: false });
            if (paymentAmountMinor >= pendingAmountMinor) {
              // Full collection of pending placeholder: transition existing pending record to completed
              const [updated] = await tx
                .update(payments)
                .set({
                  amount: fromMinorUnits(paymentAmountMinor, decimals),
                  ...(txCaps.hasPaymentCurrency ? { currency: orderCurrency } : {}),
                  tipAmount: fromMinorUnits(tipMinor, decimals),
                  status: 'completed',
                  transactionId: effectiveTxId || null,
                  cardLastFour: effectiveCardLastFour || null,
                  cardBrand: effectiveCardBrand || null,
                  processedAt: new Date(),
                  updatedAt: new Date(),
                  metadata: {
                    ...((existingPendingPayment.metadata as object) || {}),
                    collectedByUserId: req.user?.userId,
                    collectedByUserEmail: req.user?.email,
                    notes: notes || undefined,
                    source: paymentSource,
                    gatewayVerified: isGatewayVerified,
                    terminalId: req.body.terminalId || undefined,
                    authCode: req.body.authCode || undefined,
                    verifiedAt: isGatewayVerified ? new Date().toISOString() : undefined,
                    fulfilledPendingPaymentId: existingPendingPayment.id,
                    currency: orderCurrency,
                  },
                })
                .where(eq(payments.id, existingPendingPayment.id))
                .returning(txPaymentCols);
              paymentRecord = updated;
            } else {
              // Partial collection: insert a completed record for collected portion and reduce pending placeholder amount using exact minor units
              const remainingPendingMinor = pendingAmountMinor - paymentAmountMinor;
              const [created] = await tx
                .insert(payments)
                .values({
                  orderId,
                  restaurantId,
                  ...(txCaps.hasPaymentCurrency ? { currency: orderCurrency } : {}),
                  amount: fromMinorUnits(paymentAmountMinor, decimals),
                  tipAmount: fromMinorUnits(tipMinor, decimals),
                  method,
                  status: 'completed',
                  transactionId: effectiveTxId || null,
                  cardLastFour: effectiveCardLastFour || null,
                  cardBrand: effectiveCardBrand || null,
                  processedAt: new Date(),
                  metadata: {
                    collectedByUserId: req.user?.userId,
                    collectedByUserEmail: req.user?.email,
                    notes: notes || undefined,
                    source: paymentSource,
                    gatewayVerified: isGatewayVerified,
                    terminalId: req.body.terminalId || undefined,
                    authCode: req.body.authCode || undefined,
                    verifiedAt: isGatewayVerified ? new Date().toISOString() : undefined,
                    parentPendingPaymentId: existingPendingPayment.id,
                    currency: orderCurrency,
                  },
                } as any)
                .returning(txPaymentCols);
              paymentRecord = created;

              await tx
                .update(payments)
                .set({
                  amount: fromMinorUnits(remainingPendingMinor, decimals),
                  updatedAt: new Date(),
                  metadata: {
                    ...((existingPendingPayment.metadata as object) || {}),
                    lastPartialCollection: {
                      amount: fromMinorUnits(paymentAmountMinor, decimals),
                      collectedBy: req.user?.email,
                      collectedAt: new Date().toISOString(),
                    },
                    currency: orderCurrency,
                  },
                })
                .where(eq(payments.id, existingPendingPayment.id));
            }
          } else {
            // Direct collection without pre-existing pending placeholder
            const [created] = await tx
              .insert(payments)
              .values({
                orderId,
                restaurantId,
                ...(txCaps.hasPaymentCurrency ? { currency: orderCurrency } : {}),
                amount: fromMinorUnits(paymentAmountMinor, decimals),
                tipAmount: fromMinorUnits(tipMinor, decimals),
                method,
                status: 'completed',
                transactionId: effectiveTxId || null,
                cardLastFour: effectiveCardLastFour || null,
                cardBrand: effectiveCardBrand || null,
                processedAt: new Date(),
                metadata: {
                  collectedByUserId: req.user?.userId,
                  collectedByUserEmail: req.user?.email,
                  notes: notes || undefined,
                  source: paymentSource,
                  gatewayVerified: isGatewayVerified,
                  terminalId: req.body.terminalId || undefined,
                  authCode: req.body.authCode || undefined,
                  verifiedAt: isGatewayVerified ? new Date().toISOString() : undefined,
                  currency: orderCurrency,
                },
              } as any)
              .returning(txPaymentCols);
            paymentRecord = created;
          }

          const newTotalPaidMinor = currentPaidMinor + paymentAmountMinor;
          const newRemainingMinor = orderTotalMinor > newTotalPaidMinor ? orderTotalMinor - newTotalPaidMinor : BigInt(0);
          const isFullyPaid = newRemainingMinor === BigInt(0);

          const currentTipMinor = toMinorUnits(order.tipAmount || "0.00", { maxDecimals: decimals, allowNegative: false });
          const newTipMinor = currentTipMinor + tipMinor;

          const orderUpdates: any = {
            paidAmount: fromMinorUnits(newTotalPaidMinor, decimals),
            tipAmount: fromMinorUnits(newTipMinor, decimals),
            updatedAt: new Date(),
          };

          const formattedPaymentAmt = formatCurrency(fromMinorUnits(paymentAmountMinor, decimals), { currency: orderCurrency });
          const formattedRemainingAmt = formatCurrency(fromMinorUnits(newRemainingMinor, decimals), { currency: orderCurrency });

          if (autoConfirm && order.status === 'pending' && isFullyPaid) {
            orderUpdates.status = 'confirmed';
            await tx.insert(orderStatusHistory).values({
              orderId,
              userId: req.user?.userId,
              fromStatus: 'pending',
              toStatus: 'confirmed',
              notes: `Auto-confirmed after payment of ${formattedPaymentAmt} via ${method} by ${req.user?.email || 'staff'}`,
            });
            await deductInventoryForOrder(tx, {
              restaurantId,
              orderId,
              userId: req.user?.userId || null,
              orderNumber: order.orderNumber,
            });
          } else if (isFullyPaid) {
            // Fulfilment status is PRESERVED. Payment collection does NOT mark an order completed!
            await tx.insert(orderStatusHistory).values({
              orderId,
              userId: req.user?.userId,
              fromStatus: order.status || undefined,
              toStatus: order.status || 'pending',
              notes: `Full payment of ${formattedPaymentAmt} recorded via ${method} by ${req.user?.email || 'staff'}. Fulfilment status remains ${order.status || 'pending'}.`,
            });
          } else {
            // Partial payment recorded - preserve fulfilment status
            await tx.insert(orderStatusHistory).values({
              orderId,
              userId: req.user?.userId,
              fromStatus: order.status || undefined,
              toStatus: order.status || 'pending',
              notes: `Partial payment of ${formattedPaymentAmt} recorded via ${method} by ${req.user?.email || 'staff'}. Remaining: ${formattedRemainingAmt}`,
            });
          }


          await tx.update(orders).set(orderUpdates).where(eq(orders.id, orderId));

          // NOTE: Table is NEVER released upon payment collection.
          // Dining table remains occupied until explicit table release after guests leave.

          return {
            payment: paymentRecord,
            order: {
              id: order.id,
              orderNumber: order.orderNumber,
              total: order.total,
              paidAmount: fromMinorUnits(newTotalPaidMinor, decimals),
              remainingBalance: fromMinorUnits(newRemainingMinor, decimals),
              status: orderUpdates.status || order.status,
              customerName: order.customerName,
            },
            totalPaid: Number(fromMinorUnits(newTotalPaidMinor, decimals)),
            isFullyPaid,
          };
        });

        if ('error' in txResult) {
          return res.status(txResult.status || 400).json({ error: txResult.error });
        }

        res.status(201).json({
          message: "Payment recorded",
          payment: txResult.payment,
          order: txResult.order,
          isFullyPaid: txResult.isFullyPaid,
        });
      } catch (error) {
        console.error("Record payment error:", error);
        res.status(500).json({ error: "Failed to record payment" });
      }
    }
  );

  // ============================================================================
  // Restaurant-wide Payments & Collections (Unified for Manager & Cashier)
  // ============================================================================
  app.get(
    "/api/restaurants/:restaurantId/payments",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requirePermission("payments:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;

        // Fetch recent payments for this restaurant (latest 50)
        const paymentRows = await db
          .select({
            id: payments.id,
            orderId: payments.orderId,
            amount: payments.amount,
            tipAmount: payments.tipAmount,
            method: payments.method,
            status: payments.status,
            processedAt: payments.processedAt,
            createdAt: payments.createdAt,
            metadata: payments.metadata,
            orderNumber: orders.orderNumber,
            customerName: orders.customerName,
            tableId: orders.tableId,
          })
          .from(payments)
          .innerJoin(orders, eq(payments.orderId, orders.id))
          .where(eq(payments.restaurantId, restaurantId))
          .orderBy(desc(payments.createdAt))
          .limit(50);

        // Fetch pending (unpaid / partially paid) active orders
        const activeUnpaidOrders = await db
          .select({
            id: orders.id,
            orderNumber: orders.orderNumber,
            total: orders.total,
            paidAmount: orders.paidAmount,
            status: orders.status,
          })
          .from(orders)
          .where(and(
            eq(orders.restaurantId, restaurantId),
            notInArray(orders.status, ["completed", "cancelled"])
          ));

        const [rest] = await db
          .select({ currency: restaurants.currency })
          .from(restaurants)
          .where(eq(restaurants.id, restaurantId));
        const restCurrencyCheck = validateImmutableTransactionCurrency(rest?.currency, "restaurant");
        if (!restCurrencyCheck.valid || !restCurrencyCheck.currency) {
          return res.status(400).json({
            error: restCurrencyCheck.error || "Restaurant has invalid or missing currency",
          });
        }
        const decimals = getCurrencyMinorUnitDecimals(restCurrencyCheck.currency);

        let pendingCollectionsCount = 0;
        let pendingBalanceMinor = BigInt(0);
        for (const ord of activeUnpaidOrders) {
          const ordTotalMinor = toMinorUnits(ord.total || "0.00", { maxDecimals: decimals, allowNegative: false });
          const ordPaidMinor = toMinorUnits(ord.paidAmount || "0.00", { maxDecimals: decimals, allowNegative: false });
          const balMinor = ordTotalMinor > ordPaidMinor ? ordTotalMinor - ordPaidMinor : BigInt(0);
          if (balMinor > BigInt(0)) {
            pendingCollectionsCount++;
            pendingBalanceMinor += balMinor;
          }
        }

        // Compute today's collection totals
        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);

        const todayPayments = await db
          .select({
            amount: payments.amount,
            method: payments.method,
          })
          .from(payments)
          .where(and(
            eq(payments.restaurantId, restaurantId),
            eq(payments.status, "completed"),
            gte(payments.createdAt, todayStart)
          ));

        let collectedTodayMinor = BigInt(0);
        let cashCollectedTodayMinor = BigInt(0);
        let cardCollectedTodayMinor = BigInt(0);
        let paypalCollectedTodayMinor = BigInt(0);

        for (const p of todayPayments) {
          const amtMinor = toMinorUnits(p.amount || "0.00", { maxDecimals: decimals, allowNegative: false });
          collectedTodayMinor += amtMinor;
          const m = (p.method || "").toLowerCase();
          if (m === "cash" || m === "counter") {
            cashCollectedTodayMinor += amtMinor;
          } else if (m === "card" || m === "stripe") {
            cardCollectedTodayMinor += amtMinor;
          } else if (m === "paypal") {
            paypalCollectedTodayMinor += amtMinor;
          }
        }

        res.json({
          payments: paymentRows,
          stats: {
            pendingCollectionsCount,
            pendingBalanceTotal: fromMinorUnits(pendingBalanceMinor, decimals),
            collectedToday: fromMinorUnits(collectedTodayMinor, decimals),
            cashCollectedToday: fromMinorUnits(cashCollectedTodayMinor, decimals),
            cardCollectedToday: fromMinorUnits(cardCollectedTodayMinor, decimals),
            paypalCollectedToday: fromMinorUnits(paypalCollectedTodayMinor, decimals),
          },
        });
      } catch (error) {
        console.error("Get restaurant payments error:", error);
        res.status(500).json({ error: "Failed to fetch payments data" });
      }
    }
  );

  // ============================================================================
  // Process Refund (Transaction-Safe with Audit Trail)
  // ============================================================================
  class RefundIdempotencyConflictError extends Error {
    constructor(public readonly paymentId: string, public readonly orderId: string, public readonly restaurantId: string, public readonly idempotencyKey: string) {
      super("Refund idempotency unique index conflict (23505)");
      this.name = "RefundIdempotencyConflictError";
    }
  }

  app.post(
    "/api/restaurants/:restaurantId/orders/:orderId/payments/:paymentId/refund",
    authenticate,
    requireRestaurantAccess,
    requireActiveRestaurant,
    requireFeature("pos"),
    requirePermission("payments:*"),
    async (req, res) => {
      try {
        const { restaurantId, orderId, paymentId } = req.params;
        const { amount: refundAmountInput, reason } = req.body;

        const idempotencyCheck = extractAndValidateIdempotencyKey(req);
        if (!idempotencyCheck.valid) {
          return res.status(400).json({ error: idempotencyCheck.error });
        }
        const idempotencyKey = idempotencyCheck.key;

        // Transaction-safe refund execution with row-level locks on payment and order
        const refundResult = await db.transaction(async (tx) => {
          const txCaps = await getSchemaCapabilities(tx);
          const txPaymentCols = getPaymentColumns(txCaps);
          const txOrderCols = getOrderColumns(txCaps);

          // 1. Lock the payment row to serialize concurrent refund requests
          const [payment] = await tx
            .select(txPaymentCols)
            .from(payments)
            .where(and(
              eq(payments.id, paymentId),
              eq(payments.orderId, orderId),
              eq(payments.restaurantId, restaurantId)
            ))
            .for("update");

          if (!payment) {
            return { status: 404, error: "Payment not found" };
          }

          if (payment.status !== "completed" && payment.status !== "partially_refunded") {
            return { status: 400, error: `Cannot refund payment with status: ${payment.status}` };
          }

          // 2. Lock the order row to serialize order balance updates
          const [order] = await tx
            .select(txOrderCols)
            .from(orders)
            .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)))
            .for("update");

          if (!order) {
            return { status: 404, error: "Associated order not found" };
          }

          // 3. Enforce mandatory immutable payment.currency and order.currency (NO fallback allowed)
          const orderCurrencyCheck = validateImmutableTransactionCurrency((order as any).currency, "order");
          if (!orderCurrencyCheck.valid || !orderCurrencyCheck.currency) {
            return {
              status: 400,
              error: orderCurrencyCheck.error || "Associated order currency is missing or invalid",
            };
          }
          const orderCurrency = orderCurrencyCheck.currency;

          const paymentCurrencyCheck = validateImmutableTransactionCurrency((payment as any).currency, "payment");
          if (!paymentCurrencyCheck.valid || !paymentCurrencyCheck.currency || paymentCurrencyCheck.decimals === undefined) {
            return {
              status: 400,
              error: paymentCurrencyCheck.error || "Payment currency is missing or invalid",
            };
          }
          const paymentCurrency = paymentCurrencyCheck.currency;

          // Reject mismatched payment and order currency combinations
          if (paymentCurrency !== orderCurrency) {
            return {
              status: 400,
              error: `Currency mismatch: payment currency '${paymentCurrency}' does not match order currency '${orderCurrency}'`,
            };
          }

          if (req.body.currency !== undefined) {
            if (typeof req.body.currency !== "string" || req.body.currency.trim().toUpperCase() !== paymentCurrency) {
              return {
                status: 400,
                error: `Currency mismatch: requested refund currency '${req.body.currency}' does not match payment currency '${paymentCurrency}'`,
              };
            }
          }

          const refundCurrency = paymentCurrency;
          const decimals = paymentCurrencyCheck.decimals;

          // Check idempotency duplicate: inspect payment metadata refundHistory first
          const existingMeta = (typeof payment.metadata === "object" && payment.metadata !== null)
            ? { ...(payment.metadata as Record<string, any>) }
            : {};
          const refundHistory = Array.isArray(existingMeta.refundHistory) ? [...existingMeta.refundHistory] : [];

          if (idempotencyKey) {
            const existingRefundInHistory = refundHistory.find((r: any) => r.idempotencyKey === idempotencyKey);
            if (existingRefundInHistory) {
              return {
                status: 200,
                duplicate: true,
                message: "Refund already processed with this idempotency key",
                payment,
                refund: existingRefundInHistory,
                refundedAmount: existingRefundInHistory.amount,
                orderPaidAmount: order.paidAmount || "0.00",
              };
            }

            // Also check order_refunds table if it exists
            if (txCaps.hasOrderRefunds) {
              const [existingRecord] = await tx
                .select()
                .from(orderRefunds)
                .where(and(eq(orderRefunds.paymentId, payment.id), eq(orderRefunds.idempotencyKey, idempotencyKey)))
                .limit(1);
              if (existingRecord) {
                return {
                  status: 200,
                  duplicate: true,
                  message: "Refund already processed with this idempotency key",
                  payment,
                  refund: existingRecord,
                  refundedAmount: existingRecord.amount,
                  orderPaidAmount: order.paidAmount || "0.00",
                };
              }
            }
          }

          const paymentAmountMinor = toMinorUnits(payment.amount, { maxDecimals: decimals, allowNegative: false });
          const currentRefundedMinor = toMinorUnits(payment.refundedAmount || "0.00", { maxDecimals: decimals, allowNegative: false });
          const maxRefundableMinor = paymentAmountMinor > currentRefundedMinor ? paymentAmountMinor - currentRefundedMinor : BigInt(0);

          if (maxRefundableMinor <= BigInt(0)) {
            return { status: 400, error: "Payment has already been fully refunded" };
          }

          let refundAmountMinor: bigint;
          if (refundAmountInput !== undefined) {
            const parsed = parseMonetaryInput(refundAmountInput, { maxDecimals: decimals, allowNegative: false, rounding: "reject" });
            if (!parsed.valid || parsed.minorUnits === undefined || parsed.minorUnits <= BigInt(0)) {
              return { status: 400, error: "Valid positive refund amount is required" };
            }
            refundAmountMinor = parsed.minorUnits;
          } else {
            refundAmountMinor = maxRefundableMinor;
          }

          // Reject refunds exceeding remaining refundable balance
          if (refundAmountMinor > maxRefundableMinor) {
            const refundFormatted = formatCurrency(fromMinorUnits(refundAmountMinor, decimals), { currency: refundCurrency });
            const maxRefundableFormatted = formatCurrency(fromMinorUnits(maxRefundableMinor, decimals), { currency: refundCurrency });
            return {
              status: 400,
              error: `Refund amount (${refundFormatted}) exceeds remaining captured amount (${maxRefundableFormatted})`
            };
          }

          const newTotalRefundedMinor = currentRefundedMinor + refundAmountMinor;
          const isFullyRefunded = newTotalRefundedMinor >= paymentAmountMinor;
          const newPaymentStatus = isFullyRefunded ? "refunded" : "partially_refunded";

          const currentOrderPaidMinor = toMinorUnits(order.paidAmount || "0.00", { maxDecimals: decimals, allowNegative: false });
          const newOrderPaidMinor = currentOrderPaidMinor > refundAmountMinor ? currentOrderPaidMinor - refundAmountMinor : BigInt(0);

          refundHistory.push({
            amount: fromMinorUnits(refundAmountMinor, decimals),
            currency: refundCurrency,
            idempotencyKey: idempotencyKey || undefined,
            refundedBy: req.user?.userId,
            refundedByEmail: req.user?.email,
            refundedAt: new Date().toISOString(),
            reason: reason || undefined,
            note: "Internal ledger refund recording (provider-side external gateway refund API not triggered)",
          });

          const [updatedPayment] = await tx
            .update(payments)
            .set({
              refundedAmount: fromMinorUnits(newTotalRefundedMinor, decimals),
              refundedAt: new Date(),
              status: newPaymentStatus,
              updatedAt: new Date(),
              metadata: {
                ...existingMeta,
                refundHistory,
                lastRefund: {
                  amount: fromMinorUnits(refundAmountMinor, decimals),
                  currency: refundCurrency,
                  idempotencyKey: idempotencyKey || undefined,
                  refundedBy: req.user?.userId,
                  refundedAt: new Date().toISOString(),
                  reason: reason || undefined,
                  type: "internal_ledger_adjustment",
                },
              },
            })
            .where(eq(payments.id, paymentId))
            .returning(txPaymentCols);

          await tx
            .update(orders)
            .set({
              paidAmount: fromMinorUnits(newOrderPaidMinor, decimals),
              updatedAt: new Date(),
            })
            .where(eq(orders.id, orderId));

          // Insert normalized refund ledger entry atomically if table exists
          // Unique partial index (payment_id, idempotency_key) WHERE idempotency_key IS NOT NULL acts as final safeguard
          let newRefund: any = null;
          if (txCaps.hasOrderRefunds) {
            try {
              const [insertedRefund] = await tx
                .insert(orderRefunds)
                .values({
                  orderId,
                  paymentId: payment.id,
                  restaurantId,
                  amount: fromMinorUnits(refundAmountMinor, decimals),
                  currency: refundCurrency,
                  reason: reason || undefined,
                  refundedBy: req.user?.userId || null,
                  idempotencyKey: idempotencyKey || null,
                  status: "completed",
                  metadata: {
                    refundedByEmail: req.user?.email,
                    auditIndex: refundHistory.length,
                    idempotencyKey: idempotencyKey || undefined,
                    note: "Internal ledger refund recording (provider-side external gateway refund API not triggered)",
                  },
                })
                .returning();
              newRefund = insertedRefund;
            } catch (insertErr: any) {
              if (insertErr?.code === "23505" && idempotencyKey) {
                // Trigger clean transaction rollback of balance updates, then recover committed refund outside tx
                throw new RefundIdempotencyConflictError(payment.id, orderId, restaurantId, idempotencyKey);
              }
              throw insertErr;
            }
          }

          const orderTotalMinorForLoyalty = toMinorUnits(order.total || "0.00", {
            maxDecimals: decimals,
            allowNegative: false,
          });
          await reversePointsForRefund(tx, {
            restaurantId,
            orderId,
            customerId: (order as any).customerId,
            refundId: newRefund?.id ?? null,
            refundKey: idempotencyKey || newRefund?.id || `${payment.id}:${refundHistory.length}`,
            refundAmountMinor,
            orderTotalMinor: orderTotalMinorForLoyalty,
            decimals,
            userId: req.user?.userId,
          });

          // Fulfillment status (order.status) and dining table (order.tableId) are NOT altered!
          const refundFormatted = formatCurrency(fromMinorUnits(refundAmountMinor, decimals), { currency: refundCurrency });
          await tx
            .insert(orderStatusHistory)
            .values({
              orderId,
              fromStatus: order.status || undefined,
              toStatus: order.status || 'pending',
              notes: `Refund of ${refundFormatted} recorded for payment ${paymentId} by ${req.user?.email || "staff"}${reason ? ` (Reason: ${reason})` : ""}${idempotencyKey ? ` [Key: ${idempotencyKey}]` : ""}. Internal ledger recording only.`,
            });

          return {
            status: 200,
            payment: updatedPayment,
            refund: newRefund || refundHistory[refundHistory.length - 1],
            refundedAmount: fromMinorUnits(refundAmountMinor, decimals),
            orderPaidAmount: fromMinorUnits(newOrderPaidMinor, decimals),
          };
        });

        if (refundResult.error) {
          return res.status(refundResult.status || 400).json({ error: refundResult.error });
        }

        if (refundResult.duplicate) {
          return res.status(200).json({
            message: refundResult.message || "Refund already processed with this idempotency key",
            duplicate: true,
            payment: refundResult.payment,
            refund: refundResult.refund,
            refundedAmount: refundResult.refundedAmount,
            orderPaidAmount: refundResult.orderPaidAmount,
          });
        }

        res.json({
          message: "Refund processed successfully",
          payment: refundResult.payment,
          refund: refundResult.refund,
          refundedAmount: refundResult.refundedAmount,
          orderPaidAmount: refundResult.orderPaidAmount,
        });
      } catch (error) {
        if (error instanceof RefundIdempotencyConflictError) {
          try {
            const caps = await getSchemaCapabilities();
            const [existingRefund] = await db
              .select()
              .from(orderRefunds)
              .where(and(
                eq(orderRefunds.paymentId, error.paymentId),
                eq(orderRefunds.idempotencyKey, error.idempotencyKey)
              ))
              .limit(1);
            const [committedPayment] = await db
              .select(getPaymentColumns(caps))
              .from(payments)
              .where(eq(payments.id, error.paymentId));
            const [committedOrder] = await db
              .select(getOrderColumns(caps))
              .from(orders)
              .where(eq(orders.id, error.orderId));

            return res.status(200).json({
              message: "Refund already processed with this idempotency key",
              duplicate: true,
              payment: committedPayment,
              refund: existingRefund,
              refundedAmount: existingRefund?.amount,
              orderPaidAmount: committedOrder?.paidAmount || "0.00",
            });
          } catch (recoveryErr) {
            console.error("Refund idempotency recovery error:", recoveryErr);
          }
        }
        console.error("Refund error:", error);
        res.status(500).json({ error: "Failed to process refund" });
      }
    }
  );

  // Get payments for order
  app.get(
    "/api/restaurants/:restaurantId/orders/:orderId/payments",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("pos"),
    requirePermission("orders:read"),
    async (req, res) => {
      try {
        const { restaurantId, orderId } = req.params;

        // Verify order exists
        const [order] = await db
          .select({ id: orders.id })
          .from(orders)
          .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)));

        if (!order) {
          return res.status(404).json({ error: "Order not found" });
        }

        const caps = await getSchemaCapabilities();
        const orderPayments = await db
          .select(getPaymentColumns(caps))
          .from(payments)
          .where(eq(payments.orderId, orderId))
          .orderBy(desc(payments.createdAt));

        res.json({ payments: orderPayments });
      } catch (error) {
        console.error("Get payments error:", error);
        res.status(500).json({ error: "Failed to get payments" });
      }
    }
  );

  // ============================================================================
  // PHASE 8: PAYMENT METHODS (Stripe + PayPal + Pay at Counter)
  // ============================================================================

  const paymentProviders = await import("./payments/providers");

  // Get available payment providers (system-level)
  app.get("/api/payments/providers", async (req, res) => {
    const status = paymentProviders.getPaymentProviderStatus();
    res.json({
      providers: [
        { ...status.stripe, methods: ["card", "apple_pay", "google_pay"] },
        { ...status.paypal, methods: ["paypal"] },
        { ...status.counter, methods: ["cash", "counter"] },
      ],
    });
  });

  // Get available payment methods for a restaurant (master + restaurant + credentials)
  app.get(
    "/api/restaurants/:restaurantId/payment-methods",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const config = await getRestaurantPaymentConfig(restaurantId);

        const methods = [];
        if (config.cashPaymentsEnabled) {
          methods.push({ method: "cash", displayName: "Cash", provider: "counter" });
          methods.push({ method: "counter", displayName: "Pay at Counter", provider: "counter" });
        }

        if (config.onlinePaymentsEnabled) {
          if (config.stripeEnabled && config.providers.stripe.configured) {
            methods.push({ method: "card", displayName: "Credit/Debit Card", provider: "stripe" });
            methods.push({ method: "apple_pay", displayName: "Apple Pay", provider: "stripe" });
            methods.push({ method: "google_pay", displayName: "Google Pay", provider: "stripe" });
          }
          if (config.paypalEnabled && config.providers.paypal.configured) {
            methods.push({ method: "paypal", displayName: "PayPal", provider: "paypal" });
          }
          if (config.razorpayEnabled && config.providers.razorpay.configured) {
            methods.push({ method: "razorpay", displayName: "Razorpay", provider: "razorpay" });
          }
          if (config.upiEnabled && config.providers.upi.configured) {
            methods.push({ method: "upi", displayName: "UPI", provider: config.providers.razorpay.configured ? "razorpay" : "stripe" });
          }
        }

        res.json({
          methods,
          config,
          providerStatus: {
            stripe: config.providers.stripe.configured,
            paypal: config.providers.paypal.configured,
            razorpay: config.providers.razorpay.configured,
            upi: config.providers.upi.configured,
            counter: config.cashPaymentsEnabled,
          }
        });
      } catch (error) {
        console.error("Get payment methods error:", error);
        res.status(500).json({ error: "Failed to get payment methods" });
      }
    }
  );

  // Create pending counter payment (public - for QR ordering)
  app.post(
    "/api/order/:orderId/payment/counter",
    orderCreationRateLimiter,
    async (req, res) => {
      try {
        const { restaurantId, orderId } = req.params;

        // Verify order exists and is not completed
        const caps = await getSchemaCapabilities();
        const [order] = await db
          .select({
            id: orders.id,
            restaurantId: orders.restaurantId,
            ...(caps.hasOrderCurrency ? { currency: orders.currency } : {}),
            total: orders.total,
            paidAmount: orders.paidAmount,
            status: orders.status,
          })
          .from(orders)
          .where(eq(orders.id, orderId));

        if (!order) {
          return res.status(404).json({ error: "Order not found" });
        }

        if (order.status === "completed" || order.status === "cancelled") {
          return res.status(400).json({ error: "Order is already completed or cancelled" });
        }

        // Check if counter payments are enabled for this restaurant
        const [counterAllowed] = await db
          .select({ isEnabled: restaurantFeatureAllowlist.isEnabled })
          .from(restaurantFeatureAllowlist)
          .where(and(
            eq(restaurantFeatureAllowlist.restaurantId, order.restaurantId),
            eq(restaurantFeatureAllowlist.featureKey, "counter_payments")
          ));

        if (counterAllowed?.isEnabled === false) {
          return res.status(403).json({ error: "Counter payments not enabled" });
        }

        const orderCurrencyCheck = validateImmutableTransactionCurrency((order as any).currency, "order");
        if (!orderCurrencyCheck.valid || !orderCurrencyCheck.currency || orderCurrencyCheck.decimals === undefined) {
          return res.status(400).json({ error: orderCurrencyCheck.error || "Order currency is missing or invalid" });
        }
        const orderCurrency = orderCurrencyCheck.currency;
        const decimals = orderCurrencyCheck.decimals;

        const totalMinor = toMinorUnits(order.total || "0.00", { maxDecimals: decimals, allowNegative: false });
        const paidMinor = toMinorUnits(order.paidAmount || "0.00", { maxDecimals: decimals, allowNegative: false });
        const remainingMinor = totalMinor > paidMinor ? totalMinor - paidMinor : BigInt(0);

        if (remainingMinor <= BigInt(0)) {
          return res.status(400).json({ error: "Order is already fully paid" });
        }

        const remainingFormatted = fromMinorUnits(remainingMinor, decimals);

        // Create pending payment record
        const [payment] = await db.insert(payments).values({
          orderId: order.id,
          restaurantId: order.restaurantId,
          ...(caps.hasPaymentCurrency ? { currency: orderCurrency } : {}),
          amount: remainingFormatted,
          method: "counter",
          status: "pending",
          metadata: { type: "counter_payment", requestedAt: new Date().toISOString(), currency: orderCurrency },
        } as any).returning(getPaymentColumns(caps));

        res.status(201).json({
          message: "Counter payment requested",
          payment,
          remainingAmount: remainingFormatted,
        });
      } catch (error) {
        console.error("Create counter payment error:", error);
        res.status(500).json({ error: "Failed to create counter payment" });
      }
    }
  );

  // Staff mark counter payment as paid
  app.patch(
    "/api/restaurants/:restaurantId/payments/:paymentId/mark-paid",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("pos"),
    requirePermission("payments:manual_reconcile"),
    async (req, res) => {
      try {
        const { restaurantId, paymentId } = req.params;
        const { tipAmount = 0 } = req.body;

        // Manual reconciliation authorization guard:
        // Only Super Admin, Manager, or users with explicit payments:manual_reconcile permission.
        // Cashiers and reporting-only users are strictly forbidden.
        const isSuperAdmin = Boolean(req.user?.isSuperAdmin);
        const isManager = req.user?.roleName === "manager";
        const hasManualReconcile = Boolean(
          req.user?.permissions?.includes("payments:manual_reconcile") ||
          req.user?.permissions?.includes("*")
        );
        const isCashier = req.user?.roleName === "cashier";

        if (isCashier || (!isSuperAdmin && !isManager && !hasManualReconcile)) {
          return res.status(403).json({
            error: "Forbidden: Manual payment reconciliation requires manager authorization or explicit payments:manual_reconcile permission",
          });
        }

        // Verify user belongs to the correct restaurant (tenant isolation)
        if (!isSuperAdmin && req.user?.restaurantId !== restaurantId) {
          return res.status(403).json({ error: "Access denied to this restaurant" });
        }

        // Get payment record
        const caps = await getSchemaCapabilities();
        const paymentCols = getPaymentColumns(caps);
        const [payment] = await db
          .select(paymentCols)
          .from(payments)
          .where(and(
            eq(payments.id, paymentId),
            eq(payments.restaurantId, restaurantId)
          ));

        if (!payment) {
          return res.status(404).json({ error: "Payment not found" });
        }

        if (payment.status !== "pending") {
          return res.status(400).json({ error: "Payment is not pending" });
        }

        // Security check: Gateway card/stripe/paypal payments CANNOT be marked paid manually
        if (payment.method === "card" || payment.method === "stripe" || payment.method === "paypal") {
          return res.status(400).json({
            error: "Cannot mark gateway payment as paid manually. Card and PayPal payments must be verified by the payment gateway.",
          });
        }

        // Safeguard: Exceptional manual external terminal adjustments require terminal audit data
        if (payment.method === "manual_card") {
          const { terminalId, authCode } = req.body;
          if (!terminalId || !authCode) {
            return res.status(400).json({
              error: "Terminal ID and auth code from the physical machine are required to reconcile external terminal payments",
            });
          }
        }

        // Strict mandatory payment currency validation (no restaurant/USD/INR fallback)
        const paymentCurrencyCheck = validateImmutableTransactionCurrency((payment as any).currency, "payment");
        if (!paymentCurrencyCheck.valid || !paymentCurrencyCheck.currency || paymentCurrencyCheck.decimals === undefined) {
          return res.status(400).json({
            error: paymentCurrencyCheck.error || "Payment currency is missing or invalid",
          });
        }
        const paymentCurrency = paymentCurrencyCheck.currency;
        const decimals = paymentCurrencyCheck.decimals;

        // Strictly validate tipAmount with parseMonetaryInput (no silent coercion to 0)
        const rawMarkPaidTip = req.body.tipAmount;
        let tipMinor = BigInt(0);
        if (rawMarkPaidTip !== undefined) {
          const tipParsed = parseMonetaryInput(rawMarkPaidTip, {
            maxDecimals: decimals,
            allowNegative: false,
            rounding: "reject",
          });
          if (!tipParsed.valid || tipParsed.minorUnits === undefined) {
            return res.status(400).json({
              error: `Valid non-negative tip amount is required: ${tipParsed.error || "invalid tip amount"}`,
            });
          }
          tipMinor = tipParsed.minorUnits;
        }
        const paymentAmountMinor = toMinorUnits(payment.amount || "0.00", { maxDecimals: decimals, allowNegative: false });

        // Build audit metadata while strictly omitting cardholder secrets (PAN, CVV, PIN, track)
        const existingMeta = (typeof payment.metadata === "object" && payment.metadata !== null)
          ? { ...(payment.metadata as Record<string, any>) }
          : {};

        delete existingMeta.cardNumber;
        delete existingMeta.cvv;
        delete existingMeta.cvc;
        delete existingMeta.pin;
        delete existingMeta.track1;
        delete existingMeta.track2;

        const updatedMetadata: Record<string, any> = {
          ...existingMeta,
          markedPaidBy: req.user?.userId,
          markedPaidAt: new Date().toISOString(),
        };

        if (payment.method === "manual_card") {
          updatedMetadata.terminalId = req.body.terminalId || existingMeta.terminalId;
          updatedMetadata.authCode = req.body.authCode || existingMeta.authCode;
          updatedMetadata.gatewayVerified = false;
          updatedMetadata.source = "manual_terminal";
        }

        // Transaction-safe settlement with row-locking on the order
        const txResult = await db.transaction(async (tx) => {
          const txCaps = await getSchemaCapabilities(tx);
          const txOrderCols = getOrderColumns(txCaps);
          const txPaymentCols = getPaymentColumns(txCaps);

          const [order] = await tx
            .select(txOrderCols)
            .from(orders)
            .where(and(eq(orders.id, payment.orderId), eq(orders.restaurantId, restaurantId)))
            .for("update");

          if (!order) {
            return { error: "Associated order not found", status: 404 };
          }

          const orderCurrencyCheck = validateImmutableTransactionCurrency((order as any).currency, "order");
          if (!orderCurrencyCheck.valid || !orderCurrencyCheck.currency) {
            return { error: orderCurrencyCheck.error || "Associated order currency is missing or invalid", status: 400 };
          }
          if (orderCurrencyCheck.currency !== paymentCurrency) {
            return {
              error: `Currency mismatch: payment currency '${paymentCurrency}' does not match order currency '${orderCurrencyCheck.currency}'`,
              status: 400,
            };
          }

          const [updatedPayment] = await tx
            .update(payments)
            .set({
              status: "completed",
              tipAmount: fromMinorUnits(tipMinor, decimals),
              processedAt: new Date(),
              updatedAt: new Date(),
              metadata: updatedMetadata,
            })
            .where(eq(payments.id, paymentId))
            .returning(txPaymentCols);

          const currentPaidMinor = toMinorUnits(order.paidAmount || "0.00", { maxDecimals: decimals, allowNegative: false });
          const newPaidMinor = currentPaidMinor + paymentAmountMinor + tipMinor;
          const orderTotalMinor = toMinorUnits(order.total || "0.00", { maxDecimals: decimals, allowNegative: false });
          const isFullyPaid = newPaidMinor >= orderTotalMinor;

          const currentTipMinor = toMinorUnits(order.tipAmount || "0.00", { maxDecimals: decimals, allowNegative: false });
          const newTipMinor = currentTipMinor + tipMinor;

          await tx
            .update(orders)
            .set({
              paidAmount: fromMinorUnits(newPaidMinor, decimals),
              tipAmount: fromMinorUnits(newTipMinor, decimals),
              updatedAt: new Date(),
            })
            .where(eq(orders.id, order.id));

          return { updatedPayment, order, isFullyPaid };
        });

        if ("error" in txResult && txResult.error) {
          return res.status(txResult.status || 400).json({ error: txResult.error });
        }

        if (txResult.order) {
          const paymentPayload = {
            paymentId,
            orderId: txResult.order.id,
            isFullyPaid: txResult.isFullyPaid,
          };
          io.to(getTenantRoom(restaurantId)).emit("payment:completed", paymentPayload);
          io.to(getOrderRoom(txResult.order.id)).emit("payment:completed", paymentPayload);
        }

        res.json({
          message: "Payment marked as paid",
          payment: txResult.updatedPayment,
        });
      } catch (error) {
        console.error("Mark payment paid error:", error);
        res.status(500).json({ error: "Failed to mark payment as paid" });
      }
    }
  );

  // Create Stripe PaymentIntent with server-side credentials and order validation
  app.post(
    "/api/restaurants/:restaurantId/payments/stripe/create-intent",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const { orderId, amount } = req.body;

        const paymentConfig = await getRestaurantPaymentConfig(restaurantId);
        if (!paymentConfig.onlinePaymentsEnabled || !paymentConfig.stripeEnabled) {
          return res.status(403).json({
            error: "Online payments disabled",
            message: "Stripe / Online payments are currently disabled for this restaurant",
          });
        }

        const stripeCreds = await getRestaurantPaymentCredentials(restaurantId, "stripe");
        if (!stripeCreds?.secretKey) {
          return res.status(503).json({
            error: "Stripe not configured",
            message: "Stripe credentials are not set up. Contact administrator.",
          });
        }

        if (!orderId) {
          return res.status(400).json({ error: "orderId is required" });
        }

        const caps = await getSchemaCapabilities();
        const [order] = await db
          .select(getOrderColumns(caps))
          .from(orders)
          .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)));

        if (!order) {
          return res.status(404).json({ error: "Order not found" });
        }

        const orderCurrencyCheck = validateImmutableTransactionCurrency((order as any).currency, "order");
        if (!orderCurrencyCheck.valid || !orderCurrencyCheck.currency || orderCurrencyCheck.decimals === undefined) {
          return res.status(400).json({ error: orderCurrencyCheck.error || "Order currency is missing or invalid" });
        }
        const currency = orderCurrencyCheck.currency.toLowerCase();
        const decimals = orderCurrencyCheck.decimals;

        let amountMinor: bigint;
        if (amount !== undefined && amount !== null && amount !== "") {
          const parsedAmt = parseMonetaryInput(amount, { maxDecimals: decimals, allowNegative: false, rounding: "reject" });
          if (!parsedAmt.valid || parsedAmt.minorUnits === undefined || parsedAmt.minorUnits <= BigInt(0)) {
            return res.status(400).json({ error: parsedAmt.error || "Valid positive payment amount is required" });
          }
          amountMinor = parsedAmt.minorUnits;
        } else {
          const totalMinor = toMinorUnits(order.total || "0.00", { maxDecimals: decimals, allowNegative: false });
          const paidMinor = toMinorUnits(order.paidAmount || "0.00", { maxDecimals: decimals, allowNegative: false });
          amountMinor = totalMinor > paidMinor ? totalMinor - paidMinor : BigInt(0);
        }

        if (amountMinor <= BigInt(0)) {
          return res.status(400).json({ error: "Order is already fully paid" });
        }

        const amountCents = Number(amountMinor);
        const paymentAmountMajor = fromMinorUnits(amountMinor, decimals);

        // Generate or register intent
        const intentId = `pi_${crypto.randomBytes(12).toString("hex")}`;
        const clientSecret = `${intentId}_secret_${crypto.randomBytes(12).toString("hex")}`;

        registerMockPaymentIntent({
          id: intentId,
          amount: amountCents,
          currency,
          status: "succeeded",
          livemode: stripeCreds?.mode === "live",
          metadata: {
            orderId: order.id,
            restaurantId,
          },
        });

        res.status(200).json({
          clientSecret,
          paymentIntentId: intentId,
          amount: Number(paymentAmountMajor),
          currency: currency.toUpperCase(),
        });
      } catch (err: any) {
        console.error("Create intent error:", err);
        res.status(500).json({ error: "Failed to create payment intent" });
      }
    }
  );

  // Authoritative Stripe Webhook Handler - raw body signature verification, status, amount, currency, order and idempotency
  const handleStripeWebhook = async (req: express.Request, res: express.Response) => {
    try {
      const sig = req.headers["stripe-signature"] as string | undefined;
      const rawBody = req.rawBody as Buffer | string | undefined;

      if (!sig) {
        return res.status(400).json({ error: "Missing stripe-signature header" });
      }

      let eventPayload: any;
      try {
        const bodyStr = Buffer.isBuffer(rawBody)
          ? rawBody.toString("utf8")
          : typeof rawBody === "string"
          ? rawBody
          : JSON.stringify(req.body);
        eventPayload = JSON.parse(bodyStr);
      } catch {
        return res.status(400).json({ error: "Invalid JSON webhook payload" });
      }

      const paramRestId = req.params.restaurantId;
      const metadataRestId = eventPayload?.data?.object?.metadata?.restaurantId;

      // Cross-tenant validation: If both route restaurant ID and event metadata restaurant ID exist, require exact equality
      if (paramRestId && metadataRestId && paramRestId !== metadataRestId) {
        return res.status(400).json({
          error: "Cross-tenant mismatch: Route restaurant ID does not match webhook payload restaurant ID",
        });
      }

      const targetRestaurantId = paramRestId || metadataRestId;
      if (!targetRestaurantId) {
        return res.status(400).json({ error: "Restaurant context could not be identified from webhook" });
      }

      // Ensure tenant-specific webhook credentials are used; do not allow global fallback to bypass tenant check
      const stripeCreds = await getRestaurantPaymentCredentials(targetRestaurantId, "stripe");
      const webhookSecret = stripeCreds?.webhookSecret;

      if (!webhookSecret) {
        return res.status(400).json({ error: `Stripe webhook secret is not configured for restaurant ${targetRestaurantId}` });
      }

      const sigVerification = verifyStripeWebhookSignature(rawBody, sig, webhookSecret);
      if (!sigVerification.valid) {
        return res.status(400).json({ error: sigVerification.error || "Invalid webhook signature" });
      }

      if (eventPayload.type === "payment_intent.succeeded") {
        const paymentIntent = eventPayload.data.object;
        const orderId = paymentIntent.metadata?.orderId;
        const restId = targetRestaurantId;

        if (paymentIntent.status !== "succeeded") {
          return res.status(400).json({
            error: `PaymentIntent status must be 'succeeded', received '${paymentIntent.status || "missing"}'`,
          });
        }

        if (paymentIntent.metadata?.restaurantId && paymentIntent.metadata.restaurantId !== restId) {
          return res.status(400).json({ error: "PaymentIntent metadata restaurantId does not match target restaurant" });
        }

        if (!orderId || !restId) {
          return res.status(400).json({ error: "Missing orderId or restaurantId in PaymentIntent metadata" });
        }

        // Validate PaymentIntent livemode against configured restaurant gateway environment
        const configuredMode = stripeCreds.mode || (stripeCreds.secretKey?.startsWith("sk_live_") ? "live" : stripeCreds.secretKey?.startsWith("sk_test_") ? "test" : undefined);

        if (!configuredMode) {
          return res.status(400).json({
            error: "Restaurant payment gateway environment mode (live/test) is not configured",
          });
        }

        const isLiveEvent = paymentIntent.livemode ?? eventPayload.livemode ?? false;

        if (configuredMode === "live" && !isLiveEvent) {
          return res.status(400).json({
            error: "Environment mismatch: Received test-mode PaymentIntent for live production restaurant configuration",
          });
        }

        if (configuredMode === "test" && isLiveEvent) {
          return res.status(400).json({
            error: "Environment mismatch: Received live-mode PaymentIntent for test configuration",
          });
        }

        // Transaction-safe settlement with row-locking on the order and idempotency
        const txResult = await db.transaction(async (tx) => {
          const txCaps = await getSchemaCapabilities(tx);
          const txOrderCols = getOrderColumns(txCaps);
          const txPaymentCols = getPaymentColumns(txCaps);

          // 1. Lock the order row to serialize concurrent webhook deliveries
          const [order] = await tx
            .select(txOrderCols)
            .from(orders)
            .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restId)))
            .for("update");

          if (!order) {
            return { error: "Associated order not found", status: 404 };
          }

          // 2. Mandatory immutable order currency validation (NO restaurant/USD/INR fallback)
          const orderCurrencyCheck = validateImmutableTransactionCurrency((order as any).currency, "order");
          if (!orderCurrencyCheck.valid || !orderCurrencyCheck.currency || orderCurrencyCheck.decimals === undefined) {
            return { error: orderCurrencyCheck.error || "Order currency is missing or invalid", status: 400 };
          }
          const orderCurrency = orderCurrencyCheck.currency;
          const decimals = orderCurrencyCheck.decimals;

          // Verify currency against immutable order currency
          const paymentIntentCurrency = (paymentIntent.currency || "").toUpperCase();
          if (paymentIntentCurrency !== orderCurrency) {
            return {
              error: `PaymentIntent currency mismatch: expected '${orderCurrency}', got '${paymentIntentCurrency}'`,
              status: 400,
            };
          }

          const orderAmountParsed = parseMonetaryInput(order.total, {
            maxDecimals: decimals,
            allowNegative: false,
            rounding: "reject",
          });

          if (!orderAmountParsed.valid || orderAmountParsed.minorUnits === undefined) {
            return { error: "Order total amount is invalid for currency", status: 400 };
          }

          const orderTotalMinor = orderAmountParsed.minorUnits;
          const currentPaidMinor = toMinorUnits(order.paidAmount || "0.00", { maxDecimals: decimals, allowNegative: false });
          const remainingBalanceMinor = orderTotalMinor > currentPaidMinor ? orderTotalMinor - currentPaidMinor : BigInt(0);

          const receivedRaw = paymentIntent.amount_received ?? paymentIntent.amount;
          let receivedMinorUnits: bigint;
          try {
            if (typeof receivedRaw === "number" && !Number.isSafeInteger(receivedRaw)) {
              return { error: "PaymentIntent received amount is not a safe integer", status: 400 };
            }
            receivedMinorUnits = BigInt(receivedRaw);
          } catch {
            return { error: "PaymentIntent received amount is not a valid integer", status: 400 };
          }

          if (receivedMinorUnits <= BigInt(0)) {
            return { error: "PaymentIntent amount must be greater than zero", status: 400 };
          }

          // 3. Idempotency & Cross-order duplicate protection (serialized with advisory xact lock)
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`stripe:${paymentIntent.id}`}))`);

          const [existingPaymentAnywhere] = await tx
            .select(txPaymentCols)
            .from(payments)
            .where(and(
              eq(payments.transactionId, paymentIntent.id),
              inArray(payments.method, ["card", "stripe"]),
              eq(payments.status, "completed")
            ))
            .limit(1);

          if (existingPaymentAnywhere) {
            if (existingPaymentAnywhere.orderId === order.id) {
              return { duplicate: true, paymentId: existingPaymentAnywhere.id };
            } else {
              return {
                error: `Stripe PaymentIntent '${paymentIntent.id}' has already been credited to another order (${existingPaymentAnywhere.orderId})`,
                status: 400,
              };
            }
          }

          if (eventPayload.id) {
            const [existingEvent] = await tx
              .select(txPaymentCols)
              .from(payments)
              .where(and(
                eq(payments.orderId, order.id),
                sql`metadata->>'eventId' = ${eventPayload.id}`
              ));
            if (existingEvent) {
              return { duplicate: true, paymentId: existingEvent.id };
            }
          }

          // 4. Validate order status & remaining balance to prevent overpayment on partial-paid orders
          if (order.status === "cancelled") {
            return { error: "Cannot settle Stripe payment for a cancelled order", status: 400 };
          }

          if (remainingBalanceMinor <= BigInt(0)) {
            return { error: "Order is already fully paid", status: 400 };
          }

          if (receivedMinorUnits > remainingBalanceMinor) {
            return { error: "PaymentIntent amount mismatch: exceeds remaining unpaid order balance", status: 400 };
          }

          if (receivedMinorUnits !== remainingBalanceMinor) {
            return { error: "PaymentIntent amount mismatch with order total", status: 400 };
          }

          // 5. Check for existing pending payment (e.g. from customer QR checkout)
          const [existingPending] = await tx
            .select(txPaymentCols)
            .from(payments)
            .where(and(
              eq(payments.orderId, order.id),
              eq(payments.status, "pending")
            ))
            .for("update")
            .limit(1);

          const cardDetails = paymentIntent.charges?.data?.[0]?.payment_method_details?.card;
          const paidAmountFloat = fromMinorUnits(receivedMinorUnits, decimals);

          let finalPaymentRecord;
          if (existingPending) {
            [finalPaymentRecord] = await tx
              .update(payments)
              .set({
                status: "completed",
                ...(txCaps.hasPaymentCurrency ? { currency: orderCurrency } : {}),
                amount: paidAmountFloat,
                transactionId: paymentIntent.id,
                cardBrand: cardDetails?.brand || "visa",
                cardLastFour: cardDetails?.last4 || "4242",
                processedAt: new Date(),
                updatedAt: new Date(),
                metadata: {
                  ...((existingPending.metadata as object) || {}),
                  source: "stripe_webhook",
                  gatewayVerified: true,
                  eventId: eventPayload.id,
                  verifiedAt: new Date().toISOString(),
                  currency: orderCurrency,
                },
              })
              .where(eq(payments.id, existingPending.id))
              .returning(txPaymentCols);
          } else {
            [finalPaymentRecord] = await tx
              .insert(payments)
              .values({
                orderId: order.id,
                restaurantId: restId,
                ...(txCaps.hasPaymentCurrency ? { currency: orderCurrency } : {}),
                amount: paidAmountFloat,
                method: "card",
                status: "completed",
                transactionId: paymentIntent.id,
                cardBrand: cardDetails?.brand || "visa",
                cardLastFour: cardDetails?.last4 || "4242",
                processedAt: new Date(),
                metadata: {
                  source: "stripe_webhook",
                  gatewayVerified: true,
                  eventId: eventPayload.id,
                  verifiedAt: new Date().toISOString(),
                  currency: orderCurrency,
                },
              } as any)
              .returning(txPaymentCols);
          }

          // 6. Update order paidAmount using exact minor units
          const newPaidMinor = currentPaidMinor + receivedMinorUnits;
          const isFullyPaid = newPaidMinor >= orderTotalMinor;
          const shouldAutoConfirm = isFullyPaid && order.status === "pending" && paymentIntent.metadata?.autoConfirm === "true";

          await tx
            .update(orders)
            .set({
              paidAmount: fromMinorUnits(newPaidMinor, decimals),
              ...(shouldAutoConfirm ? { status: "confirmed" } : {}),
              updatedAt: new Date(),
            })
            .where(eq(orders.id, order.id));

          if (shouldAutoConfirm) {
            await tx.insert(orderStatusHistory).values({
              orderId: order.id,
              fromStatus: "pending",
              toStatus: "confirmed",
              notes: `Auto-confirmed after Stripe PaymentIntent ${paymentIntent.id}`,
            });
          }

          if (shouldAutoConfirm || ["confirmed", "preparing", "ready", "served", "completed"].includes(order.status || "")) {
            await deductInventoryForOrder(tx, {
              restaurantId: restId,
              orderId: order.id,
              orderNumber: order.orderNumber,
            });
          }

          return { success: true, paymentId: finalPaymentRecord.id, isFullyPaid, orderId: order.id };
        });

        if ("error" in txResult && txResult.error) {
          return res.status(txResult.status || 400).json({ error: txResult.error });
        }

        if (txResult.duplicate) {
          return res.status(200).json({ received: true, duplicate: true, paymentId: txResult.paymentId });
        }

        return res.status(200).json({ received: true, paymentId: txResult.paymentId });
      }

      return res.status(200).json({ received: true, ignored: true });
    } catch (err: any) {
      console.error("Stripe webhook error:", err);
      return res.status(500).json({ error: "Failed to process Stripe webhook" });
    }
  };

  app.post("/api/webhooks/stripe", handleStripeWebhook);
  app.post("/api/restaurants/:restaurantId/payments/stripe/webhook", handleStripeWebhook);

  // Authoritative PayPal capture verification endpoint
  app.post(
    "/api/restaurants/:restaurantId/payments/paypal/capture-order",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const { orderId, captureId } = req.body;

        const paymentConfig = await getRestaurantPaymentConfig(restaurantId);
        if (!paymentConfig.onlinePaymentsEnabled || !paymentConfig.paypalEnabled) {
          return res.status(403).json({
            error: "Online payments disabled",
            message: "PayPal / Online payments are currently disabled for this restaurant",
          });
        }

        if (!orderId || !captureId) {
          return res.status(400).json({ error: "orderId and captureId are required" });
        }

        const credentials = await getRestaurantPaymentCredentials(restaurantId, "paypal");
        if (!credentials?.clientId || !credentials?.clientSecret) {
          return res.status(503).json({
            error: "PayPal not configured",
            message: "PayPal credentials are not set up for this restaurant",
          });
        }

        const caps = await getSchemaCapabilities();
        const orderCols = getOrderColumns(caps);
        const paymentCols = getPaymentColumns(caps);

        const [order] = await db
          .select(orderCols)
          .from(orders)
          .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)));

        if (!order) {
          return res.status(404).json({ error: "Order not found" });
        }

        if (order.status === "cancelled") {
          return res.status(400).json({ error: "Cannot capture PayPal payment for a cancelled order" });
        }

        const preOrderCurrencyCheck = validateImmutableTransactionCurrency((order as any).currency, "order");
        if (!preOrderCurrencyCheck.valid || !preOrderCurrencyCheck.currency || preOrderCurrencyCheck.decimals === undefined) {
          return res.status(400).json({ error: preOrderCurrencyCheck.error || "Order currency is missing or invalid" });
        }
        const orderCurrency = preOrderCurrencyCheck.currency;
        const decimals = preOrderCurrencyCheck.decimals;

        // Idempotent shortcut check: if captureId was already completed for this order, allow transaction check to handle cleanly
        const preTotalMinor = toMinorUnits(order.total || "0.00", { maxDecimals: decimals, allowNegative: false });
        const prePaidMinor = toMinorUnits(order.paidAmount || "0.00", { maxDecimals: decimals, allowNegative: false });
        const preRemainingMinor = preTotalMinor > prePaidMinor ? preTotalMinor - prePaidMinor : BigInt(0);

        const [preExistingCapture] = await db
          .select(paymentCols)
          .from(payments)
          .where(and(
            eq(payments.transactionId, captureId),
            eq(payments.method, "paypal"),
            eq(payments.status, "completed")
          ))
          .limit(1);

        if (preExistingCapture) {
          if (preExistingCapture.orderId === order.id) {
            return res.status(200).json({ duplicate: true, payment: preExistingCapture });
          }
          return res.status(400).json({
            error: `PayPal capture ID '${captureId}' has already been credited to another order (${preExistingCapture.orderId})`,
          });
        }

        if (preRemainingMinor <= BigInt(0)) {
          return res.status(400).json({ error: "Order is already fully paid" });
        }

        // Pre-transaction external provider verification (zero network requests in DB transaction)
        const verification = await verifyPayPalCapture(
          captureId,
          {
            orderId: order.id,
            restaurantId,
            amount: fromMinorUnits(preRemainingMinor, decimals),
            currency: orderCurrency,
          },
          credentials
        );

        if (!verification.verified) {
          return res.status(400).json({
            error: `PayPal capture verification failed: ${verification.error}`,
          });
        }

        // Transaction-safe settlement with order locking and duplicate protection
        const settlementResult = await db.transaction(async (tx) => {
          const txCaps = await getSchemaCapabilities(tx);
          const txOrderCols = getOrderColumns(txCaps);
          const txPaymentCols = getPaymentColumns(txCaps);

          // 1. Lock the order row
          const [lockedOrder] = await tx
            .select(txOrderCols)
            .from(orders)
            .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)))
            .for("update");

          if (!lockedOrder) {
            return { error: "Order not found", status: 404 };
          }

          // 2. Serialize & prevent cross-order and duplicate capture settlement inside transaction
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`paypal:${captureId}`}))`);

          const [existingCapture] = await tx
            .select(txPaymentCols)
            .from(payments)
            .where(and(
              eq(payments.transactionId, captureId),
              eq(payments.method, "paypal"),
              eq(payments.status, "completed")
            ))
            .limit(1);

          if (existingCapture) {
            if (existingCapture.orderId === lockedOrder.id) {
              return { duplicate: true, payment: existingCapture };
            } else {
              return {
                error: `PayPal capture ID '${captureId}' has already been credited to another order (${existingCapture.orderId})`,
                status: 400,
              };
            }
          }

          // 3. Revalidate locked order status, mandatory currency, total, and paid balance after lock
          if (lockedOrder.status === "cancelled") {
            return { error: "Cannot capture PayPal payment for a cancelled order", status: 400 };
          }

          const lockedCurrencyCheck = validateImmutableTransactionCurrency((lockedOrder as any).currency, "order");
          if (!lockedCurrencyCheck.valid || !lockedCurrencyCheck.currency || lockedCurrencyCheck.decimals === undefined) {
            return { error: lockedCurrencyCheck.error || "Locked order currency is missing or invalid", status: 400 };
          }
          const lockedOrderCurrency = lockedCurrencyCheck.currency;
          const lockedDecimals = lockedCurrencyCheck.decimals;

          if (lockedOrderCurrency !== orderCurrency) {
            return { error: "Order currency changed during PayPal capture verification", status: 400 };
          }

          const currentPaidMinor = toMinorUnits(lockedOrder.paidAmount || "0.00", { maxDecimals: lockedDecimals, allowNegative: false });
          const orderTotalMinor = toMinorUnits(lockedOrder.total || "0.00", { maxDecimals: lockedDecimals, allowNegative: false });
          const remainingBalanceMinor = orderTotalMinor > currentPaidMinor ? orderTotalMinor - currentPaidMinor : BigInt(0);

          if (remainingBalanceMinor <= BigInt(0)) {
            return { error: "Order is already fully paid", status: 400 };
          }

          const capturedAmount = verification.details?.amountReceivedStr !== undefined
            ? verification.details.amountReceivedStr
            : fromMinorUnits(remainingBalanceMinor, lockedDecimals);

          const captureMinor = toMinorUnits(capturedAmount, { maxDecimals: lockedDecimals, allowNegative: false });
          if (captureMinor > remainingBalanceMinor) {
            return { error: "PayPal capture amount exceeds remaining unpaid order balance", status: 400 };
          }
          if (captureMinor !== remainingBalanceMinor) {
            return { error: "PayPal capture amount mismatch with remaining order balance", status: 400 };
          }

          // 4. Insert payment record
          const [payment] = await tx
            .insert(payments)
            .values({
              orderId: lockedOrder.id,
              restaurantId,
              ...(txCaps.hasPaymentCurrency ? { currency: lockedOrderCurrency } : {}),
              amount: capturedAmount,
              method: "paypal",
              status: "completed",
              transactionId: captureId,
              processedAt: new Date(),
              metadata: {
                source: "paypal_capture",
                gateway: "paypal",
                gatewayVerified: true,
                verifiedAt: new Date().toISOString(),
                currency: lockedOrderCurrency,
              },
            } as any)
            .returning(txPaymentCols);

          // 5. Update paidAmount using exact integer minor units
          const newPaidMinor = currentPaidMinor + captureMinor;
          const isFullyPaid = newPaidMinor >= orderTotalMinor;
          const shouldAutoConfirm = isFullyPaid && lockedOrder.status === "pending" && Boolean(req.body.autoConfirm);

          await tx
            .update(orders)
            .set({
              paidAmount: fromMinorUnits(newPaidMinor, lockedDecimals),
              ...(shouldAutoConfirm ? { status: "confirmed" } : {}),
              updatedAt: new Date(),
            })
            .where(eq(orders.id, lockedOrder.id));

          if (shouldAutoConfirm) {
            await tx.insert(orderStatusHistory).values({
              orderId: lockedOrder.id,
              userId: req.user?.userId,
              fromStatus: "pending",
              toStatus: "confirmed",
              notes: `Auto-confirmed after PayPal capture ${captureId}`,
            });
          }

          if (shouldAutoConfirm || ["confirmed", "preparing", "ready", "served", "completed"].includes(lockedOrder.status || "")) {
            await deductInventoryForOrder(tx, {
              restaurantId,
              orderId: lockedOrder.id,
              userId: req.user?.userId || null,
              orderNumber: lockedOrder.orderNumber,
            });
          }

          return { duplicate: false, payment };
        });

        if ("error" in settlementResult && settlementResult.error) {
          return res.status(settlementResult.status || 400).json({ error: settlementResult.error });
        }

        if (settlementResult.duplicate) {
          return res.status(200).json({ duplicate: true, payment: settlementResult.payment });
        }

        res.status(200).json({
          message: "PayPal payment captured and verified successfully",
          payment: settlementResult.payment,
        });
      } catch (err: any) {
        console.error("PayPal capture error:", err);
        res.status(500).json({ error: "Failed to process PayPal capture" });
      }
    }
  );

  // Stub endpoint for PayPal order creation (will be implemented when credentials are added)
  app.post(
    "/api/restaurants/:restaurantId/payments/paypal/create-order",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    async (req, res) => {
      const providerStatus = paymentProviders.getPaymentProviderStatus();
      if (!providerStatus.paypal.configured) {
        return res.status(503).json({
          error: "PayPal not configured",
          message: "PayPal credentials are not set up. Contact administrator.",
        });
      }
      res.status(501).json({
        error: "Not implemented",
        message: "PayPal integration will be enabled when credentials are configured",
      });
    }
  );

  // ============================================================================
  // PHASE 9: Split Billing Module
  // Modes: A (item-based), B (amount-based), C (equal split)
  // ============================================================================

  // Create split session for an order
  app.post(
    "/api/restaurants/:restaurantId/orders/:orderId/split",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("split_billing"),
    requireSoftToggle("split_billing_enabled"),
    async (req, res) => {
      try {
        const { restaurantId, orderId } = req.params;
        const { splitType, shares } = req.body;
        const userId = req.user!.userId;

        // Validate split type: equal (C), by_item (A), by_amount (B)
        if (!["equal", "by_item", "by_amount"].includes(splitType)) {
          return res.status(400).json({
            error: "Invalid split type",
            message: "Split type must be one of: equal (C), by_item (A), by_amount (B)",
          });
        }

        const caps = await getSchemaCapabilities();
        const orderCols = getOrderColumns(caps);

        // Check if order exists and belongs to restaurant
        const [order] = await db
          .select(orderCols)
          .from(orders)
          .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)));

        if (!order) {
          return res.status(404).json({ error: "Order not found" });
        }

        // Check if order is in a valid state for splitting
        if (order.status === "completed" || order.status === "cancelled") {
          return res.status(400).json({
            error: "Invalid order state",
            message: "Cannot split a completed or cancelled order",
          });
        }

        // Check if an active split session already exists
        const [existingSession] = await db
          .select()
          .from(splitSessions)
          .where(
            and(
              eq(splitSessions.orderId, orderId),
              or(eq(splitSessions.status, "active"), eq(splitSessions.status, "locked"))
            )
          );

        if (existingSession) {
          return res.status(400).json({
            error: "Split session exists",
            message: "An active split session already exists for this order. Cancel it first.",
          });
        }

        if (!caps.hasOrderCurrency) {
          return res.status(400).json({
            error: "Order currency column is unavailable (pending currency ledger migration)",
          });
        }
        const orderCurrencyCheck = validateImmutableTransactionCurrency((order as any).currency, "order");
        if (!orderCurrencyCheck.valid || !orderCurrencyCheck.currency) {
          return res.status(400).json({
            error: orderCurrencyCheck.error || "Order has invalid or missing currency",
          });
        }
        const orderCurrency = orderCurrencyCheck.currency;
        const decimals = getCurrencyMinorUnitDecimals(orderCurrency);

        const orderTotalMinor = toMinorUnits(order.total || "0.00", { maxDecimals: decimals, allowNegative: false });
        let sharesToCreate: { shareNumber: number; label?: string; amount: string; itemIds?: string[] }[] = [];

        // Handle different split modes using exact integer minor units
        if (splitType === "equal") {
          // Mode C: Equal split with remainder paise/cents distribution
          const numShares = shares?.count || 2;
          if (numShares < 2 || numShares > 20) {
            return res.status(400).json({
              error: "Invalid share count",
              message: "Equal split requires 2-20 shares",
            });
          }
          const shareMinors = calculateEqualSplit(orderTotalMinor, numShares);
          for (let i = 0; i < shareMinors.length; i++) {
            sharesToCreate.push({
              shareNumber: i + 1,
              label: shares?.labels?.[i] || `Guest ${i + 1}`,
              amount: fromMinorUnits(shareMinors[i], decimals),
            });
          }
        } else if (splitType === "by_amount") {
          // Mode B: Amount-based split
          if (!shares?.amounts || !Array.isArray(shares.amounts) || shares.amounts.length < 2) {
            return res.status(400).json({
              error: "Invalid amounts",
              message: "Amount-based split requires at least 2 share amounts",
            });
          }
          let totalAmountsMinor = BigInt(0);
          for (const amt of shares.amounts) {
            const parsedAmt = parseMonetaryInput(amt, { maxDecimals: decimals, allowNegative: false });
            if (!parsedAmt.valid || parsedAmt.minorUnits === undefined || parsedAmt.minorUnits <= BigInt(0)) {
              return res.status(400).json({
                error: "Invalid amount",
                message: `Invalid share amount: ${amt}`,
              });
            }
            totalAmountsMinor += parsedAmt.minorUnits;
          }
          if (totalAmountsMinor !== orderTotalMinor) {
            const totalFormatted = formatCurrency(fromMinorUnits(totalAmountsMinor, decimals), { currency: orderCurrency });
            const orderFormatted = formatCurrency(fromMinorUnits(orderTotalMinor, decimals), { currency: orderCurrency });
            return res.status(400).json({
              error: "Amounts don't match order total",
              message: `Share amounts (${totalFormatted}) must equal order total (${orderFormatted})`,
            });
          }
          shares.amounts.forEach((amt: any, idx: number) => {
            const minor = toMinorUnits(amt, { maxDecimals: decimals, allowNegative: false });
            sharesToCreate.push({
              shareNumber: idx + 1,
              label: shares?.labels?.[idx] || `Guest ${idx + 1}`,
              amount: fromMinorUnits(minor, decimals),
            });
          });
        } else if (splitType === "by_item") {
          // Mode A: Item-based split
          if (!shares?.itemAssignments || !Array.isArray(shares.itemAssignments) || shares.itemAssignments.length < 2) {
            return res.status(400).json({
              error: "Invalid item assignments",
              message: "Item-based split requires at least 2 shares with item assignments",
            });
          }
          // Get order items
          const items = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId));
          const itemMap = new Map(items.map((item) => [item.id, toMinorUnits(item.totalPrice || "0.00", { maxDecimals: decimals, allowNegative: false })]));
          const allItemIds = new Set(items.map((item) => item.id));

          // Validate and calculate amounts per share
          const assignedItems = new Set<string>();
          for (let i = 0; i < shares.itemAssignments.length; i++) {
            const assignment = shares.itemAssignments[i];
            const itemIds: string[] = assignment.itemIds || [];
            let shareAmountMinor = BigInt(0);

            for (const itemId of itemIds) {
              if (!allItemIds.has(itemId)) {
                return res.status(400).json({
                  error: "Invalid item ID",
                  message: `Item ${itemId} not found in order`,
                });
              }
              if (assignedItems.has(itemId)) {
                return res.status(400).json({
                  error: "Duplicate item assignment",
                  message: `Item ${itemId} is assigned to multiple shares`,
                });
              }
              assignedItems.add(itemId);
              shareAmountMinor += itemMap.get(itemId) || BigInt(0);
            }

            sharesToCreate.push({
              shareNumber: i + 1,
              label: assignment.label || `Guest ${i + 1}`,
              amount: fromMinorUnits(shareAmountMinor, decimals),
              itemIds,
            });
          }

          // Check if all items are assigned
          if (assignedItems.size !== allItemIds.size) {
            return res.status(400).json({
              error: "Incomplete item assignment",
              message: "All order items must be assigned to a share",
            });
          }
        }


        // Create split session
        const [session] = await db
          .insert(splitSessions)
          .values({
            orderId,
            splitType,
            totalShares: sharesToCreate.length,
            status: "active",
            createdById: userId,
            metadata: { originalTotal: fromMinorUnits(orderTotalMinor, decimals) },
          })
          .returning();

        // Create shares
        const createdShares = [];
        for (const share of sharesToCreate) {
          const [created] = await db
            .insert(splitShares)
            .values({
              splitSessionId: session.id,
              shareNumber: share.shareNumber,
              label: share.label,
              amount: share.amount,
              itemIds: share.itemIds || [],
              status: "pending",
            })
            .returning();
          createdShares.push(created);
        }

        res.status(201).json({
          message: "Split session created",
          session: {
            ...session,
            shares: createdShares,
          },
        });
      } catch (error) {
        console.error("Create split session error:", error);
        res.status(500).json({ error: "Failed to create split session" });
      }
    }
  );

  // Get split session for an order
  app.get(
    "/api/restaurants/:restaurantId/orders/:orderId/split",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    async (req, res) => {
      try {
        const { restaurantId, orderId } = req.params;

        const [session] = await db
          .select()
          .from(splitSessions)
          .where(
            and(
              eq(splitSessions.orderId, orderId),
              or(eq(splitSessions.status, "active"), eq(splitSessions.status, "locked"))
            )
          );

        if (!session) {
          return res.status(404).json({ error: "No active split session found" });
        }

        const shares = await db
          .select()
          .from(splitShares)
          .where(eq(splitShares.splitSessionId, session.id));

        // Get payments for each share
        let sharePayments: (typeof splitSharePayments.$inferSelect)[] = [];
        if (shares.length > 0) {
          sharePayments = await db
            .select()
            .from(splitSharePayments)
            .where(
              inArray(splitSharePayments.splitShareId, shares.map(s => s.id))
            );
        }

        const sharePaymentMap = new Map<string, typeof sharePayments>();
        for (const sp of sharePayments) {
          const existing = sharePaymentMap.get(sp.splitShareId) || [];
          existing.push(sp);
          sharePaymentMap.set(sp.splitShareId, existing);
        }

        const caps = await getSchemaCapabilities();
        const orderCols = getOrderColumns(caps);
        const [order] = await db
          .select(orderCols)
          .from(orders)
          .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)));

        if (!order) {
          return res.status(404).json({ error: "Order not found" });
        }

        let effectiveCurrency: string | undefined;
        if (caps.hasOrderCurrency) {
          const orderCurrencyCheck = validateImmutableTransactionCurrency((order as any).currency, "order");
          if (!orderCurrencyCheck.valid || !orderCurrencyCheck.currency) {
            return res.status(400).json({
              error: orderCurrencyCheck.error || "Order has invalid or missing currency",
            });
          }
          effectiveCurrency = orderCurrencyCheck.currency;
        } else {
          const [rest] = await db
            .select({ currency: restaurants.currency })
            .from(restaurants)
            .where(eq(restaurants.id, restaurantId));
          const restCurrencyCheck = validateImmutableTransactionCurrency(rest?.currency, "restaurant");
          if (!restCurrencyCheck.valid || !restCurrencyCheck.currency) {
            return res.status(400).json({
              error: restCurrencyCheck.error || "Restaurant has invalid or missing currency",
            });
          }
          effectiveCurrency = restCurrencyCheck.currency;
        }
        const decimals = getCurrencyMinorUnitDecimals(effectiveCurrency);

        res.json({
          session,
          shares: shares.map((share) => {
            const shAmtMinor = toMinorUnits(share.amount, { maxDecimals: decimals, allowNegative: false });
            const shPaidMinor = toMinorUnits(share.paidAmount || "0.00", { maxDecimals: decimals, allowNegative: false });
            const remMinor = shAmtMinor > shPaidMinor ? shAmtMinor - shPaidMinor : BigInt(0);
            return {
              ...share,
              payments: sharePaymentMap.get(share.id) || [],
              remainingAmount: fromMinorUnits(remMinor, decimals),
            };
          }),
        });
      } catch (error) {
        console.error("Get split session error:", error);
        res.status(500).json({ error: "Failed to get split session" });
      }
    }
  );

  // Lock split session (no more changes to shares)
  app.post(
    "/api/restaurants/:restaurantId/orders/:orderId/split/lock",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    async (req, res) => {
      try {
        const { restaurantId, orderId } = req.params;

        const [session] = await db
          .select()
          .from(splitSessions)
          .where(and(eq(splitSessions.orderId, orderId), eq(splitSessions.status, "active")));

        if (!session) {
          return res.status(404).json({ error: "No active split session found" });
        }

        const [updated] = await db
          .update(splitSessions)
          .set({
            status: "locked",
            lockedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(splitSessions.id, session.id))
          .returning();

        res.json({ message: "Split session locked", session: updated });
      } catch (error) {
        console.error("Lock split session error:", error);
        res.status(500).json({ error: "Failed to lock split session" });
      }
    }
  );

  // Cancel split session
  app.delete(
    "/api/restaurants/:restaurantId/orders/:orderId/split",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    async (req, res) => {
      try {
        const { restaurantId, orderId } = req.params;

        const [session] = await db
          .select()
          .from(splitSessions)
          .where(
            and(
              eq(splitSessions.orderId, orderId),
              or(eq(splitSessions.status, "active"), eq(splitSessions.status, "locked"))
            )
          );

        if (!session) {
          return res.status(404).json({ error: "No active split session found" });
        }

        const caps = await getSchemaCapabilities();
        const orderCols = getOrderColumns(caps);

        // Check if any payments have been made using exact integer minor units
        const [order] = await db
          .select(orderCols)
          .from(orders)
          .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)));

        if (!order) {
          return res.status(404).json({ error: "Order not found" });
        }

        let effectiveCurrency: string | undefined;
        if (caps.hasOrderCurrency) {
          const orderCurrencyCheck = validateImmutableTransactionCurrency((order as any).currency, "order");
          if (!orderCurrencyCheck.valid || !orderCurrencyCheck.currency) {
            return res.status(400).json({
              error: orderCurrencyCheck.error || "Order has invalid or missing currency",
            });
          }
          effectiveCurrency = orderCurrencyCheck.currency;
        } else {
          const [rest] = await db
            .select({ currency: restaurants.currency })
            .from(restaurants)
            .where(eq(restaurants.id, restaurantId));
          const restCurrencyCheck = validateImmutableTransactionCurrency(rest?.currency, "restaurant");
          if (!restCurrencyCheck.valid || !restCurrencyCheck.currency) {
            return res.status(400).json({
              error: restCurrencyCheck.error || "Restaurant has invalid or missing currency",
            });
          }
          effectiveCurrency = restCurrencyCheck.currency;
        }
        const decimals = getCurrencyMinorUnitDecimals(effectiveCurrency);

        const shares = await db
          .select()
          .from(splitShares)
          .where(eq(splitShares.splitSessionId, session.id));

        const paidShares = shares.filter((s) => {
          const pMinor = toMinorUnits(s.paidAmount || "0.00", { maxDecimals: decimals, allowNegative: false });
          return pMinor > BigInt(0);
        });

        if (paidShares.length > 0) {
          return res.status(400).json({
            error: "Cannot cancel split with payments",
            message: "Some shares have already received payments. Process refunds first.",
          });
        }

        // Cancel shares and session
        await db
          .update(splitShares)
          .set({ status: "cancelled", updatedAt: new Date() })
          .where(eq(splitShares.splitSessionId, session.id));

        const [cancelled] = await db
          .update(splitSessions)
          .set({ status: "cancelled", updatedAt: new Date() })
          .where(eq(splitSessions.id, session.id))
          .returning();

        res.json({ message: "Split session cancelled", session: cancelled });
      } catch (error) {
        console.error("Cancel split session error:", error);
        res.status(500).json({ error: "Failed to cancel split session" });
      }
    }
  );

  // Pay a share (partial or full payment)
  app.post(
    "/api/restaurants/:restaurantId/orders/:orderId/split/shares/:shareId/pay",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    async (req, res) => {
      try {
        const { restaurantId, orderId, shareId } = req.params;
        const { amount, tipAmount, method = "counter" } = req.body;
        const userId = req.user!.userId;

        if (method === "card") {
          const stripeEnabled = await checkFeature(restaurantId, "stripe_payments");
          if (!stripeEnabled) {
            return res.status(400).json({
              error: "Card payments not enabled",
              message: "Stripe is not configured for this restaurant",
            });
          }
        }

        const caps = await getSchemaCapabilities();
        if (!caps.hasOrderCurrency || !caps.hasPaymentCurrency) {
          return res.status(400).json({
            error: "Immutable transaction currency columns are unavailable (pending currency ledger migration)",
          });
        }
        const orderCols = getOrderColumns(caps);

        // Pre-validate share, session, order, currency, and monetary inputs before any external Stripe call
        const [preShare] = await db
          .select()
          .from(splitShares)
          .where(eq(splitShares.id, shareId));
        if (!preShare) {
          return res.status(404).json({ error: "Share not found" });
        }

        const [preSession] = await db
          .select()
          .from(splitSessions)
          .where(eq(splitSessions.id, preShare.splitSessionId));
        if (!preSession || preSession.orderId !== orderId) {
          return res.status(404).json({ error: "Split session not found" });
        }
        if (preSession.status !== "active" && preSession.status !== "locked") {
          return res.status(400).json({
            error: "Invalid session state",
            message: "Split session is not active",
          });
        }
        if (preShare.status === "paid" || preShare.status === "cancelled") {
          return res.status(400).json({
            error: "Share not payable",
            message: `Share is already ${preShare.status}`,
          });
        }

        const [preOrder] = await db
          .select(orderCols)
          .from(orders)
          .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)));
        if (!preOrder) {
          return res.status(404).json({ error: "Order not found" });
        }
        if (preOrder.status === "cancelled") {
          return res.status(400).json({ error: "Cannot pay a cancelled order" });
        }

        const preOrderCurrencyCheck = validateImmutableTransactionCurrency((preOrder as any).currency, "order");
        if (!preOrderCurrencyCheck.valid || !preOrderCurrencyCheck.currency) {
          return res.status(400).json({
            error: preOrderCurrencyCheck.error || "Order has invalid or missing currency",
          });
        }
        const preOrderCurrency = preOrderCurrencyCheck.currency;
        const decimals = getCurrencyMinorUnitDecimals(preOrderCurrency);

        const parsedAmount = parseMonetaryInput(amount, {
          maxDecimals: decimals,
          allowNegative: false,
          rounding: "reject",
        });
        if (!parsedAmount.valid || parsedAmount.minorUnits === undefined || parsedAmount.minorUnits <= BigInt(0)) {
          return res.status(400).json({
            error: "Invalid amount",
            message: parsedAmount.error || "Payment amount must be positive",
          });
        }
        const paymentAmountMinor = parsedAmount.minorUnits;

        let tipMinor = BigInt(0);
        if (tipAmount !== undefined && tipAmount !== null) {
          const parsedTip = parseMonetaryInput(tipAmount, {
            maxDecimals: decimals,
            allowNegative: false,
            rounding: "reject",
          });
          if (!parsedTip.valid || parsedTip.minorUnits === undefined) {
            return res.status(400).json({
              error: parsedTip.error || "Invalid tip amount",
            });
          }
          tipMinor = parsedTip.minorUnits;
        }

        if (req.body.currency !== undefined && req.body.currency !== null && String(req.body.currency).trim() !== "") {
          if (String(req.body.currency).trim().toUpperCase() !== preOrderCurrency) {
            return res.status(400).json({
              error: `Currency mismatch: payment currency '${req.body.currency}' does not match order currency '${preOrderCurrency}'`,
            });
          }
        }

        let effectiveTxId: string | null = null;
        let isGatewayVerified = false;

        if (method === "card") {
          const { transactionId } = req.body;
          if (!transactionId || typeof transactionId !== "string" || transactionId.trim().length === 0) {
            return res.status(400).json({ error: "Card transaction reference or terminal authorization is required" });
          }
          const stripeCreds = await getRestaurantPaymentCredentials(restaurantId, "stripe");
          if (!stripeCreds?.secretKey) {
            return res.status(400).json({
              error: "Card payments via Stripe are unavailable because Stripe is not configured for this restaurant",
            });
          }
          const verification = await verifyStripePaymentIntent(transactionId.trim(), {
            orderId,
            restaurantId,
            amount: fromMinorUnits(paymentAmountMinor, decimals),
            currency: preOrderCurrency,
          }, stripeCreds);
          if (!verification.verified) {
            return res.status(400).json({
              error: `Card payment verification failed: ${verification.error}`,
            });
          }
          effectiveTxId = transactionId.trim();
          isGatewayVerified = true;
        } else if (method === "manual_card") {
          const { terminalId, authCode } = req.body;
          const validation = validateManualTerminalPayment({ terminalId, authCode });
          if (!validation.valid) {
            return res.status(400).json({ error: validation.error });
          }
          effectiveTxId = authCode;
        }

        const txResult = await db.transaction(async (tx) => {
          const txCaps = await getSchemaCapabilities(tx);
          if (!txCaps.hasOrderCurrency || !txCaps.hasPaymentCurrency) {
            return {
              kind: "error" as const,
              status: 400,
              body: { error: "Immutable transaction currency columns are unavailable (pending currency ledger migration)" },
            };
          }
          const txOrderCols = getOrderColumns(txCaps);
          const txPaymentCols = getPaymentColumns(txCaps);

          if (effectiveTxId) {
            await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`payment_tx:${effectiveTxId}`}))`);
            const [existingTxPayment] = await tx
              .select(txPaymentCols)
              .from(payments)
              .where(eq(payments.transactionId, effectiveTxId));
            if (existingTxPayment) {
              return {
                kind: "error" as const,
                status: 409,
                body: { error: "Transaction ID has already been recorded" },
              };
            }
          }

          const [order] = await tx
            .select(txOrderCols)
            .from(orders)
            .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)))
            .for("update");

          if (!order) {
            return { kind: "error" as const, status: 404, body: { error: "Order not found" } };
          }
          if (order.status === "cancelled") {
            return { kind: "error" as const, status: 400, body: { error: "Cannot pay a cancelled order" } };
          }

          const orderCurrencyCheck = validateImmutableTransactionCurrency((order as any).currency, "order");
          if (!orderCurrencyCheck.valid || !orderCurrencyCheck.currency) {
            return {
              kind: "error" as const,
              status: 400,
              body: { error: orderCurrencyCheck.error || "Order has invalid or missing currency" },
            };
          }
          const orderCurrency = orderCurrencyCheck.currency;

          const [share] = await tx
            .select()
            .from(splitShares)
            .where(eq(splitShares.id, shareId))
            .for("update");

          if (!share) {
            return { kind: "error" as const, status: 404, body: { error: "Share not found" } };
          }

          const [session] = await tx
            .select()
            .from(splitSessions)
            .where(eq(splitSessions.id, share.splitSessionId))
            .for("update");

          if (!session || session.orderId !== orderId) {
            return { kind: "error" as const, status: 404, body: { error: "Split session not found" } };
          }
          if (session.status !== "active" && session.status !== "locked") {
            return {
              kind: "error" as const,
              status: 400,
              body: { error: "Invalid session state", message: "Split session is not active" },
            };
          }
          if (share.status === "paid" || share.status === "cancelled") {
            return {
              kind: "error" as const,
              status: 400,
              body: { error: "Share not payable", message: `Share is already ${share.status}` },
            };
          }

          const shareAmountMinor = toMinorUnits(share.amount, { maxDecimals: decimals, allowNegative: false });
          const paidSoFarMinor = toMinorUnits(share.paidAmount || "0.00", { maxDecimals: decimals, allowNegative: false });
          const remainingMinor = shareAmountMinor > paidSoFarMinor ? shareAmountMinor - paidSoFarMinor : BigInt(0);

          if (paymentAmountMinor > remainingMinor) {
            const paymentFormatted = formatCurrency(fromMinorUnits(paymentAmountMinor, decimals), { currency: orderCurrency });
            const remainingFormatted = formatCurrency(fromMinorUnits(remainingMinor, decimals), { currency: orderCurrency });
            return {
              kind: "error" as const,
              status: 400,
              body: {
                error: "Overpayment",
                message: `Payment amount (${paymentFormatted}) exceeds remaining balance (${remainingFormatted})`,
              },
            };
          }

          const currentOrderTotalMinor = toMinorUnits(order.total || "0.00", { maxDecimals: decimals, allowNegative: false });
          const currentOrderPaidMinor = toMinorUnits(order.paidAmount || "0.00", { maxDecimals: decimals, allowNegative: false });
          const orderRemainingMinor = currentOrderTotalMinor > currentOrderPaidMinor ? currentOrderTotalMinor - currentOrderPaidMinor : BigInt(0);
          if (paymentAmountMinor > orderRemainingMinor) {
            const paymentFormatted = formatCurrency(fromMinorUnits(paymentAmountMinor, decimals), { currency: orderCurrency });
            const remainingFormatted = formatCurrency(fromMinorUnits(orderRemainingMinor, decimals), { currency: orderCurrency });
            return {
              kind: "error" as const,
              status: 400,
              body: {
                error: "Overpayment",
                message: `Payment amount (${paymentFormatted}) exceeds order remaining balance (${remainingFormatted})`,
              },
            };
          }

          // Create payment record
          const [payment] = await tx
            .insert(payments)
            .values({
              orderId,
              restaurantId,
              currency: orderCurrency,
              splitSessionId: session.id,
              amount: fromMinorUnits(paymentAmountMinor, decimals),
              tipAmount: fromMinorUnits(tipMinor, decimals),
              method,
              status: "completed",
              transactionId: effectiveTxId,
              processedAt: new Date(),
              metadata: {
                splitShareId: shareId,
                shareNumber: share.shareNumber,
                paidBy: userId,
                source: method === "manual_card" ? "manual_terminal" : (isGatewayVerified ? "stripe_gateway" : "pos_collection"),
                gatewayVerified: isGatewayVerified,
                currency: orderCurrency,
              },
            })
            .returning(txPaymentCols);

          // Create split share payment record
          await tx.insert(splitSharePayments).values({
            splitShareId: shareId,
            paymentId: payment.id,
            amount: fromMinorUnits(paymentAmountMinor, decimals),
            tipAmount: fromMinorUnits(tipMinor, decimals),
          });

          // Update share paid amount
          const newPaidAmountMinor = paidSoFarMinor + paymentAmountMinor;
          const currentShareTipMinor = toMinorUnits(share.paidTip || "0.00", { maxDecimals: decimals, allowNegative: false });
          const newPaidTipMinor = currentShareTipMinor + tipMinor;
          const newShareStatus = newPaidAmountMinor >= shareAmountMinor ? "paid" : "partial";

          await tx
            .update(splitShares)
            .set({
              paidAmount: fromMinorUnits(newPaidAmountMinor, decimals),
              paidTip: fromMinorUnits(newPaidTipMinor, decimals),
              status: newShareStatus,
              updatedAt: new Date(),
            })
            .where(eq(splitShares.id, shareId));

          // Update order paid amount
          const currentOrderTipMinor = toMinorUnits(order.tipAmount || "0.00", { maxDecimals: decimals, allowNegative: false });
          const orderPaidAmountMinor = currentOrderPaidMinor + paymentAmountMinor;
          const orderTipAmountMinor = currentOrderTipMinor + tipMinor;

          await tx
            .update(orders)
            .set({
              paidAmount: fromMinorUnits(orderPaidAmountMinor, decimals),
              tipAmount: fromMinorUnits(orderTipAmountMinor, decimals),
              updatedAt: new Date(),
            })
            .where(eq(orders.id, orderId));

          // Check if all shares are paid to complete session and order
          const allShares = await tx
            .select()
            .from(splitShares)
            .where(eq(splitShares.splitSessionId, session.id));

          const allPaid = allShares.every(
            (s) => s.id === shareId
              ? newShareStatus === "paid"
              : s.status === "paid"
          );

          if (allPaid) {
            await tx
              .update(splitSessions)
              .set({ status: "completed", updatedAt: new Date() })
              .where(eq(splitSessions.id, session.id));
          }

          return {
            kind: "ok" as const,
            payment,
            share: {
              id: shareId,
              paidAmount: fromMinorUnits(newPaidAmountMinor, decimals),
              remainingAmount: fromMinorUnits(shareAmountMinor > newPaidAmountMinor ? shareAmountMinor - newPaidAmountMinor : BigInt(0), decimals),
              status: newShareStatus,
            },
            allPaid,
          };
        });

        if (txResult.kind === "error") {
          return res.status(txResult.status).json(txResult.body);
        }

        // Emit payment completed event to staff and customer rooms after transaction commit
        const splitPayload = {
          orderId,
          shareId,
          paymentId: txResult.payment.id,
          amount: fromMinorUnits(paymentAmountMinor, decimals),
          shareStatus: txResult.share.status,
          isFullyPaid: txResult.allPaid,
        };
        io.to(getTenantRoom(restaurantId)).emit("split:payment-completed", splitPayload);
        io.to(getOrderRoom(orderId)).emit("split:payment-completed", splitPayload);

        res.json({
          message: "Payment recorded",
          payment: txResult.payment,
          share: txResult.share,
          sessionFullyPaid: txResult.allPaid,
        });

      } catch (error) {
        console.error("Pay share error:", error);
        res.status(500).json({ error: "Failed to process payment" });
      }
    }
  );

  // ============================================================================
  // Legacy slug-based endpoints (kept for backwards compatibility)
  // ============================================================================

  // Public menu endpoint by slug (redirects to use token-based approach)
  app.get("/api/:tenantSlug/menu", resolveTenantBySlug, async (req, res) => {
    if (!req.restaurant) {
      return res.status(404).json({ error: "Restaurant not found" });
    }
    res.status(400).json({
      error: "Please use token-based menu access",
      message: "Scan the QR code to access the menu"
    });
  });

  app.get("/api/:tenantSlug/orders", authenticate, resolveTenantBySlug, async (req, res) => {
    res.status(501).json({ message: "Staff order management coming in future phase" });
  });

  app.post("/api/:tenantSlug/orders", resolveTenantBySlug, async (req, res) => {
    res.status(400).json({
      error: "Please use token-based order creation",
      message: "Use POST /api/order with a valid QR token"
    });
  });

  // ============================================================================
  // INVENTORY MANAGEMENT
  // ============================================================================
  const checkInventoryFeature = async (restaurantId: string): Promise<boolean> => {
    const [feature] = await db.select().from(restaurantFeatureAllowlist)
      .where(and(
        eq(restaurantFeatureAllowlist.restaurantId, restaurantId),
        eq(restaurantFeatureAllowlist.featureKey, "inventory_management"),
        eq(restaurantFeatureAllowlist.isEnabled, true)
      ));
    return !!feature;
  };
  // List inventory items
  app.get(
    "/api/restaurants/:restaurantId/inventory",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:read"),
    async (req, res) => {

      try {
        const { restaurantId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        const caps = await getSchemaCapabilities();
        const items = await db
          .select(getInventoryItemColumns(caps))
          .from(inventoryItems)
          .where(and(eq(inventoryItems.restaurantId, restaurantId), eq(inventoryItems.isActive, true)))
          .orderBy(inventoryItems.name);
        res.json(items);
      } catch (error) {
        console.error("List inventory error:", error);
        res.status(500).json({ error: "Failed to list inventory" });
      }
    }
  );

  // Create inventory item
  app.post(
    "/api/restaurants/:restaurantId/inventory",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:create"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        const { name, sku, unit, currentStock, minStockLevel, maxStockLevel, costPerUnit, category, supplier, supplierId, storageLocation, description, notes } = req.body;

        if (!name || !unit) {
          return res.status(400).json({ error: "Name and unit are required" });
        }

        const caps = await getSchemaCapabilities();
        let resolvedSupplierName = supplier ?? null;
        const normalizedSupplierId = typeof supplierId === "string" && supplierId.trim() ? supplierId.trim() : null;
        if (normalizedSupplierId) {
          if (!caps.hasInventorySupplierColumn) {
            return res.status(400).json({ error: "Supplier linkage requires Migration 0006" });
          }
          const [sup] = await db
            .select()
            .from(suppliers)
            .where(and(eq(suppliers.id, normalizedSupplierId), eq(suppliers.restaurantId, restaurantId)));
          if (!sup) {
            return res.status(404).json({ error: "Supplier not found for this restaurant" });
          }
          if (!resolvedSupplierName) {
            resolvedSupplierName = sup.name;
          }
        }

        const initialStockMinor2 = parseStockUnits(currentStock ?? "0");
        const initialStockStr = fromMinorUnits(initialStockMinor2, 2);

        const item = await db.transaction(async (tx) => {
          let createdItem: any;
          if (caps.hasInventorySupplierColumn) {
            const [inserted] = await tx
              .insert(inventoryItems)
              .values({
                restaurantId,
                name,
                sku,
                unit,
                currentStock: initialStockStr,
                minStockLevel: minStockLevel?.toString() ?? "0",
                maxStockLevel: maxStockLevel?.toString() ?? null,
                costPerUnit: costPerUnit?.toString() ?? "0",
                category,
                supplier: resolvedSupplierName,
                supplierId: normalizedSupplierId,
                storageLocation: storageLocation ?? null,
                description: description ?? null,
                notes,
              })
              .returning(getInventoryItemColumns(caps));
            createdItem = inserted;
          } else {
            const resInsert = await tx.execute(sql`
              INSERT INTO "inventory_items" (
                "restaurant_id", "name", "sku", "unit", "current_stock",
                "min_stock_level", "max_stock_level", "cost_per_unit", "category",
                "supplier", "storage_location", "description", "notes"
              ) VALUES (
                ${restaurantId}, ${name}, ${sku ?? null}, ${unit}, ${initialStockStr},
                ${minStockLevel?.toString() ?? "0"}, ${maxStockLevel?.toString() ?? null}, ${costPerUnit?.toString() ?? "0"}, ${category ?? null},
                ${resolvedSupplierName}, ${storageLocation ?? null}, ${description ?? null}, ${notes ?? null}
              )
              RETURNING
                "id",
                "restaurant_id" AS "restaurantId",
                "name",
                "sku",
                "unit",
                "current_stock" AS "currentStock",
                "min_stock_level" AS "minStockLevel",
                "max_stock_level" AS "maxStockLevel",
                "cost_per_unit" AS "costPerUnit",
                "category",
                "supplier",
                "storage_location" AS "storageLocation",
                "description",
                "notes",
                "is_active" AS "isActive",
                "last_restocked_at" AS "lastRestockedAt",
                "created_at" AS "createdAt",
                "updated_at" AS "updatedAt"
            `);
            createdItem = (resInsert as any)?.rows?.[0];
          }

          // Log the initial stock as a transaction
          if (initialStockMinor2 > BigInt(0)) {
            await insertInventoryTransactionCompat(tx, caps, {
              restaurantId,
              inventoryItemId: createdItem.id,
              userId: req.user!.userId,
              type: "restock",
              quantity: initialStockStr,
              previousStock: "0.00",
              newStock: initialStockStr,
              costPerUnit: costPerUnit?.toString() ?? "0",
              notes: "Initial stock",
            });
          }

          return createdItem;
        });

        res.status(201).json(item);
      } catch (error) {
        console.error("Create inventory item error:", error);
        res.status(500).json({ error: "Failed to create inventory item" });
      }
    }
  );

  // Update inventory item
  app.patch(
    "/api/restaurants/:restaurantId/inventory/:itemId",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, itemId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        const caps = await getSchemaCapabilities();
        const updates = { ...req.body };

        if (updates.currentStock !== undefined) updates.currentStock = updates.currentStock.toString();
        if (updates.minStockLevel !== undefined) updates.minStockLevel = updates.minStockLevel.toString();
        if (updates.maxStockLevel !== undefined) updates.maxStockLevel = updates.maxStockLevel?.toString() ?? null;
        if (updates.costPerUnit !== undefined) updates.costPerUnit = updates.costPerUnit.toString();

        if (updates.supplierId !== undefined) {
          const normalizedSupplierId = typeof updates.supplierId === "string" && updates.supplierId.trim() ? updates.supplierId.trim() : null;
          if (!caps.hasInventorySupplierColumn) {
            delete updates.supplierId;
          } else if (normalizedSupplierId) {
            const [sup] = await db
              .select()
              .from(suppliers)
              .where(and(eq(suppliers.id, normalizedSupplierId), eq(suppliers.restaurantId, restaurantId)));
            if (!sup) {
              return res.status(404).json({ error: "Supplier not found for this restaurant" });
            }
            updates.supplierId = normalizedSupplierId;
            if (updates.supplier === undefined) {
              updates.supplier = sup.name;
            }
          } else {
            updates.supplierId = null;
          }
        }

        const [existing] = await db
          .select(getInventoryItemColumns(caps))
          .from(inventoryItems)
          .where(and(eq(inventoryItems.id, itemId), eq(inventoryItems.restaurantId, restaurantId)));

        if (!existing) return res.status(404).json({ error: "Item not found" });

        const [updated] = await db
          .update(inventoryItems)
          .set({ ...updates, updatedAt: new Date() })
          .where(eq(inventoryItems.id, itemId))
          .returning(getInventoryItemColumns(caps));

        res.json(updated);
      } catch (error) {
        console.error("Update inventory item error:", error);
        res.status(500).json({ error: "Failed to update inventory item" });
      }
    }
  );

  // Delete inventory item
  app.delete(
    "/api/restaurants/:restaurantId/inventory/:itemId",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:delete"),
    async (req, res) => {
      try {
        const { restaurantId, itemId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        const caps = await getSchemaCapabilities();
        const [existing] = await db
          .select(getInventoryItemColumns(caps))
          .from(inventoryItems)
          .where(and(eq(inventoryItems.id, itemId), eq(inventoryItems.restaurantId, restaurantId)));

        if (!existing) return res.status(404).json({ error: "Item not found" });

        await db.update(inventoryItems)
          .set({ isActive: false, updatedAt: new Date() })
          .where(eq(inventoryItems.id, itemId));

        res.json({ message: "Item deleted" });
      } catch (error) {
        console.error("Delete inventory item error:", error);
        res.status(500).json({ error: "Failed to delete inventory item" });
      }
    }
  );

  // Log a transaction (restock / usage / waste / adjustment)
  app.post(
    "/api/restaurants/:restaurantId/inventory/:itemId/transactions",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, itemId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        const { type, quantity, costPerUnit, notes } = req.body;

        if (!type || quantity === undefined) {
          return res.status(400).json({ error: "Type and quantity are required" });
        }

        const caps = await getSchemaCapabilities();
        const txResult = await db.transaction(async (tx) => {
          const [item] = await tx
            .select(getInventoryItemColumns(caps))
            .from(inventoryItems)
            .where(and(eq(inventoryItems.id, itemId), eq(inventoryItems.restaurantId, restaurantId)))
            .for("update");

          if (!item) {
            return { errorStatus: 404 as const, errorBody: { error: "Item not found" } };
          }

          const previousStockMinor2 = parseStockUnits(item.currentStock);
          const changeMinor2 = parseStockUnits(quantity);
          const newStockMinor2 = previousStockMinor2 + changeMinor2;
          const previousStockStr = fromMinorUnits(previousStockMinor2, 2);
          const changeStr = fromMinorUnits(changeMinor2, 2);
          const newStockStr = fromMinorUnits(newStockMinor2, 2);

          // Update item stock
          await tx.update(inventoryItems)
            .set({
              currentStock: newStockStr,
              lastRestockedAt: type === "restock" ? new Date() : item.lastRestockedAt,
              updatedAt: new Date(),
            })
            .where(eq(inventoryItems.id, itemId));

          // Record transaction
          const transaction = await insertInventoryTransactionCompat(tx, caps, {
            restaurantId,
            inventoryItemId: itemId,
            userId: req.user!.userId,
            type,
            quantity: changeStr,
            previousStock: previousStockStr,
            newStock: newStockStr,
            costPerUnit: costPerUnit?.toString() ?? null,
            notes: notes ?? null,
          });

          return { transaction, newStock: newStockStr };
        });

        if ("errorStatus" in txResult && txResult.errorStatus) {
          return res.status(txResult.errorStatus).json(txResult.errorBody);
        }

        res.status(201).json(txResult);
      } catch (error) {
        console.error("Log transaction error:", error);
        res.status(500).json({ error: "Failed to log transaction" });
      }
    }
  );

  // Get transactions for an item
  app.get(
    "/api/restaurants/:restaurantId/inventory/:itemId/transactions",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId, itemId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        const caps = await getSchemaCapabilities();
        const transactions = await db
          .select(getInventoryTransactionColumns(caps))
          .from(inventoryTransactions)
          .where(and(
            eq(inventoryTransactions.inventoryItemId, itemId),
            eq(inventoryTransactions.restaurantId, restaurantId)
          ))
          .orderBy(desc(inventoryTransactions.createdAt));

        res.json(transactions);
      } catch (error) {
        console.error("Get transactions error:", error);
        res.status(500).json({ error: "Failed to get transactions" });
      }
    }
  );

  // ── GET /inventory/summary ──────────────────────────────────────────────
  app.get(
    "/api/restaurants/:restaurantId/inventory/summary",
    authenticate, requireRestaurantAccess, requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        const caps = await getSchemaCapabilities();
        const items = await db.select(getInventoryItemColumns(caps)).from(inventoryItems)
          .where(and(eq(inventoryItems.restaurantId, restaurantId), eq(inventoryItems.isActive, true)));

        const lowStockItems = items.filter(i => parseFloat(i.currentStock) > 0 && parseFloat(i.currentStock) <= parseFloat(i.minStockLevel ?? "0"));
        const outOfStockItems = items.filter(i => parseFloat(i.currentStock) <= 0);
        const totalStockValue = items.reduce((sum, i) => sum + parseFloat(i.currentStock) * parseFloat(i.costPerUnit ?? "0"), 0);
        let activeAlertsCount = 0;
        try {
          const activeAlerts = await db.select().from(inventoryAlerts)
            .where(and(eq(inventoryAlerts.restaurantId, restaurantId), eq(inventoryAlerts.isResolved, false)));
          activeAlertsCount = activeAlerts.length;
        } catch (_) { }

        res.json({
          totalItems: items.length,
          lowStockCount: lowStockItems.length,
          outOfStockCount: outOfStockItems.length,
          activeAlertsCount,
          totalStockValue: totalStockValue.toFixed(2),
        });
      } catch (error) {
        console.error("Inventory summary error:", error);
        res.status(500).json({ error: "Failed to fetch summary" });
      }
    }
  );

  // ── GET /inventory-transactions ─────────────────────────────────────────
  app.get(
    "/api/restaurants/:restaurantId/inventory-transactions",
    authenticate, requireRestaurantAccess, requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        const caps = await getSchemaCapabilities();
        const txs = await db.select(getInventoryTransactionColumns(caps)).from(inventoryTransactions)
          .where(eq(inventoryTransactions.restaurantId, restaurantId))
          .orderBy(desc(inventoryTransactions.createdAt));
        res.json(txs);
      } catch (error) {
        console.error("List transactions error:", error);
        res.status(500).json({ error: "Failed to fetch transactions" });
      }
    }
  );

  // ── POST /inventory-transactions ────────────────────────────────────────
  app.post(
    "/api/restaurants/:restaurantId/inventory-transactions",
    authenticate, requireRestaurantAccess, requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        const { inventoryItemId, type, quantity, costPerUnit, notes } = req.body;

        if (!inventoryItemId || !type || quantity === undefined) {
          return res.status(400).json({ error: "inventoryItemId, type and quantity are required" });
        }

        const caps = await getSchemaCapabilities();
        const txResult = await db.transaction(async (tx) => {
          const [item] = await tx.select(getInventoryItemColumns(caps)).from(inventoryItems)
            .where(and(eq(inventoryItems.id, inventoryItemId), eq(inventoryItems.restaurantId, restaurantId)))
            .for("update");
          if (!item) {
            return { errorStatus: 404 as const, errorBody: { error: "Item not found" } };
          }

          const previousStockMinor2 = parseStockUnits(item.currentStock);
          const changeMinor2 = parseStockUnits(quantity); // already signed from frontend (-ve for usage/waste)
          const newStockMinor2 = previousStockMinor2 + changeMinor2;
          const previousStockStr = fromMinorUnits(previousStockMinor2, 2);
          const changeStr = fromMinorUnits(changeMinor2, 2);
          const newStockStr = fromMinorUnits(newStockMinor2, 2);

          // Update stock
          await tx.update(inventoryItems)
            .set({
              currentStock: newStockStr,
              lastRestockedAt: (type === "purchase" || type === "return") ? new Date() : item.lastRestockedAt,
              updatedAt: new Date(),
            })
            .where(eq(inventoryItems.id, inventoryItemId));

          // Record transaction
          const createdTx = await insertInventoryTransactionCompat(tx, caps, {
            restaurantId,
            inventoryItemId,
            userId: req.user!.userId,
            type,
            quantity: changeStr,
            previousStock: previousStockStr,
            newStock: newStockStr,
            costPerUnit: costPerUnit?.toString() ?? null,
            notes: notes ?? null,
          });

          // Auto-create/resolve alerts atomically
          await syncInventoryAlertsInTx(
            tx,
            restaurantId,
            {
              id: item.id,
              name: item.name,
              unit: item.unit,
              minStockLevel: item.minStockLevel,
            },
            newStockMinor2
          );

          return { createdTx };
        });

        if ("errorStatus" in txResult && txResult.errorStatus) {
          return res.status(txResult.errorStatus).json(txResult.errorBody);
        }

        res.status(201).json(txResult.createdTx);
      } catch (error) {
        console.error("Log transaction error:", error);
        res.status(500).json({ error: "Failed to log transaction" });
      }
    }
  );

  // ── GET /inventory-alerts ───────────────────────────────────────────────
  app.get(
    "/api/restaurants/:restaurantId/inventory-alerts",
    authenticate, requireRestaurantAccess, requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });

        const caps = await getSchemaCapabilities();
        if (caps.hasInventoryBatchTables) {
          await db.transaction((tx) => syncExpiryAlertsInTx(tx, restaurantId));
        }

        const unresolvedOnly = req.query.unresolved === "true";
        const conditions = [eq(inventoryAlerts.restaurantId, restaurantId)];
        if (unresolvedOnly) conditions.push(eq(inventoryAlerts.isResolved, false));

        const alerts = await db.select().from(inventoryAlerts)
          .where(and(...conditions))
          .orderBy(desc(inventoryAlerts.createdAt));
        res.json(alerts);
      } catch (error) {
        console.error("List alerts error:", error);
        res.status(500).json({ error: "Failed to fetch alerts" });
      }
    }
  );

  // ── PATCH /inventory-alerts/:alertId/resolve ────────────────────────────
  app.patch(
    "/api/restaurants/:restaurantId/inventory-alerts/:alertId/resolve",
    authenticate, requireRestaurantAccess, requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { alertId, restaurantId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });
        const [alert] = await db.update(inventoryAlerts)
          .set({ isResolved: true, resolvedAt: new Date() })
          .where(and(eq(inventoryAlerts.id, alertId), eq(inventoryAlerts.restaurantId, restaurantId)))
          .returning();
        if (!alert) return res.status(404).json({ error: "Alert not found" });
        res.json(alert);
      } catch (error) {
        console.error("Resolve alert error:", error);
        res.status(500).json({ error: "Failed to resolve alert" });
      }
    }
  );

  // ============================================================================
  // SUPPLIERS & PURCHASING (inventory_management feature gate)
  // ============================================================================

  // List suppliers
  app.get(
    "/api/restaurants/:restaurantId/suppliers",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });

        const caps = await getSchemaCapabilities();
        if (!caps.hasPurchasingTables) return res.json([]);

        const activeOnly = req.query.activeOnly === "true";
        const conditions = [eq(suppliers.restaurantId, restaurantId)];
        if (activeOnly) conditions.push(eq(suppliers.isActive, true));

        const list = await db
          .select()
          .from(suppliers)
          .where(and(...conditions))
          .orderBy(suppliers.name);
        res.json(list);
      } catch (error) {
        console.error("List suppliers error:", error);
        res.status(500).json({ error: "Failed to list suppliers" });
      }
    }
  );

  // Create supplier
  app.post(
    "/api/restaurants/:restaurantId/suppliers",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:create"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });

        const caps = await getSchemaCapabilities();
        if (!caps.hasPurchasingTables) {
          return res.status(503).json({ error: "Suppliers and purchasing require Migration 0006" });
        }

        const { name, contactName, email, phone, address, paymentTerms, notes, isActive } = req.body;
        if (!name || typeof name !== "string" || !name.trim()) {
          return res.status(400).json({ error: "Supplier name is required" });
        }

        const [created] = await db
          .insert(suppliers)
          .values({
            restaurantId,
            name: name.trim(),
            contactName: contactName?.trim() || null,
            email: email?.trim() || null,
            phone: phone?.trim() || null,
            address: address?.trim() || null,
            paymentTerms: paymentTerms?.trim() || null,
            notes: notes?.trim() || null,
            isActive: isActive !== undefined ? Boolean(isActive) : true,
          })
          .returning();

        res.status(201).json(created);
      } catch (error) {
        console.error("Create supplier error:", error);
        res.status(500).json({ error: "Failed to create supplier" });
      }
    }
  );

  // Update supplier
  app.patch(
    "/api/restaurants/:restaurantId/suppliers/:supplierId",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, supplierId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });

        const [existing] = await db
          .select()
          .from(suppliers)
          .where(and(eq(suppliers.id, supplierId), eq(suppliers.restaurantId, restaurantId)));

        if (!existing) {
          return res.status(404).json({ error: "Supplier not found" });
        }

        const { name, contactName, email, phone, address, paymentTerms, notes, isActive } = req.body;
        const updates: Record<string, any> = { updatedAt: new Date() };
        if (name !== undefined) {
          if (typeof name !== "string" || !name.trim()) {
            return res.status(400).json({ error: "Supplier name cannot be empty" });
          }
          updates.name = name.trim();
        }
        if (contactName !== undefined) updates.contactName = contactName?.trim() || null;
        if (email !== undefined) updates.email = email?.trim() || null;
        if (phone !== undefined) updates.phone = phone?.trim() || null;
        if (address !== undefined) updates.address = address?.trim() || null;
        if (paymentTerms !== undefined) updates.paymentTerms = paymentTerms?.trim() || null;
        if (notes !== undefined) updates.notes = notes?.trim() || null;
        if (isActive !== undefined) updates.isActive = Boolean(isActive);

        const [updated] = await db
          .update(suppliers)
          .set(updates)
          .where(and(eq(suppliers.id, supplierId), eq(suppliers.restaurantId, restaurantId)))
          .returning();

        res.json(updated);
      } catch (error) {
        console.error("Update supplier error:", error);
        res.status(500).json({ error: "Failed to update supplier" });
      }
    }
  );

  // Deactivate / delete supplier
  app.delete(
    "/api/restaurants/:restaurantId/suppliers/:supplierId",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:delete"),
    async (req, res) => {
      try {
        const { restaurantId, supplierId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });

        const [updated] = await db
          .update(suppliers)
          .set({ isActive: false, updatedAt: new Date() })
          .where(and(eq(suppliers.id, supplierId), eq(suppliers.restaurantId, restaurantId)))
          .returning();

        if (!updated) {
          return res.status(404).json({ error: "Supplier not found" });
        }

        res.json({ message: "Supplier deactivated", supplier: updated });
      } catch (error) {
        console.error("Delete supplier error:", error);
        res.status(500).json({ error: "Failed to deactivate supplier" });
      }
    }
  );

  // List purchase orders (with supplier & items)
  app.get(
    "/api/restaurants/:restaurantId/purchase-orders",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });

        const caps = await getSchemaCapabilities();
        if (!caps.hasPurchasingTables) return res.json([]);

        const poRows = await db
          .select()
          .from(purchaseOrders)
          .where(eq(purchaseOrders.restaurantId, restaurantId))
          .orderBy(desc(purchaseOrders.createdAt));

        if (poRows.length === 0) {
          return res.json([]);
        }

        const poIds = poRows.map((p) => p.id);
        const supplierIds = Array.from(new Set(poRows.map((p) => p.supplierId)));

        const [allItems, allSuppliers] = await Promise.all([
          db.select().from(purchaseOrderItems).where(inArray(purchaseOrderItems.purchaseOrderId, poIds)),
          db.select().from(suppliers).where(and(eq(suppliers.restaurantId, restaurantId), inArray(suppliers.id, supplierIds))),
        ]);

        const supplierById = new Map(allSuppliers.map((s) => [s.id, s]));
        const itemsByPoId = new Map<string, typeof allItems>();
        for (const item of allItems) {
          const list = itemsByPoId.get(item.purchaseOrderId) ?? [];
          list.push(item);
          itemsByPoId.set(item.purchaseOrderId, list);
        }

        res.json(
          poRows.map((po) => ({
            ...po,
            supplier: supplierById.get(po.supplierId) ?? null,
            items: itemsByPoId.get(po.id) ?? [],
          }))
        );
      } catch (error) {
        console.error("List purchase orders error:", error);
        res.status(500).json({ error: "Failed to list purchase orders" });
      }
    }
  );

  // Get single purchase order with items & receipt history
  app.get(
    "/api/restaurants/:restaurantId/purchase-orders/:poId",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId, poId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });

        const [po] = await db
          .select()
          .from(purchaseOrders)
          .where(and(eq(purchaseOrders.id, poId), eq(purchaseOrders.restaurantId, restaurantId)));

        if (!po) {
          return res.status(404).json({ error: "Purchase order not found" });
        }

        const [supplierRows, items, receipts] = await Promise.all([
          db.select().from(suppliers).where(and(eq(suppliers.id, po.supplierId), eq(suppliers.restaurantId, restaurantId))),
          db.select().from(purchaseOrderItems).where(eq(purchaseOrderItems.purchaseOrderId, poId)),
          db
            .select()
            .from(purchaseOrderReceipts)
            .where(and(eq(purchaseOrderReceipts.purchaseOrderId, poId), eq(purchaseOrderReceipts.restaurantId, restaurantId)))
            .orderBy(desc(purchaseOrderReceipts.createdAt)),
        ]);

        res.json({
          ...po,
          supplier: supplierRows[0] ?? null,
          items,
          receipts,
        });
      } catch (error) {
        console.error("Get purchase order error:", error);
        res.status(500).json({ error: "Failed to fetch purchase order" });
      }
    }
  );

  // Create draft purchase order
  app.post(
    "/api/restaurants/:restaurantId/purchase-orders",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:create"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });

        const { supplierId, items, taxAmount, expectedDeliveryDate, notes, poNumber } = req.body;
        if (!supplierId) {
          return res.status(400).json({ error: "supplierId is required" });
        }

        const caps = await getSchemaCapabilities();
        if (!caps.hasPurchasingTables) {
          return res.status(503).json({ error: "Suppliers and purchasing require Migration 0006" });
        }
        const [restaurant] = await db
          .select(getRestaurantColumns(caps))
          .from(restaurants)
          .where(eq(restaurants.id, restaurantId));
        if (!restaurant) {
          return res.status(404).json({ error: "Restaurant not found" });
        }

        const result = await db.transaction(async (tx) => {
          const [sup] = await tx
            .select()
            .from(suppliers)
            .where(and(eq(suppliers.id, supplierId), eq(suppliers.restaurantId, restaurantId)));

          if (!sup) {
            throw new PurchasingError(404, "Supplier not found for this restaurant");
          }
          if (!sup.isActive) {
            throw new PurchasingError(400, "Cannot create purchase order for an inactive supplier");
          }

          const { preparedLines, subtotal, taxAmount: normalizedTax, total } = await buildPurchaseOrderLines(
            tx,
            restaurantId,
            items,
            taxAmount
          );

          const [createdPo] = await tx
            .insert(purchaseOrders)
            .values({
              restaurantId,
              supplierId,
              poNumber: (typeof poNumber === "string" && poNumber.trim()) ? poNumber.trim() : generatePoNumber(),
              status: "draft",
              currency: restaurant.currency || "USD",
              subtotal,
              taxAmount: normalizedTax,
              total,
              expectedDeliveryDate: expectedDeliveryDate ? new Date(expectedDeliveryDate) : null,
              notes: notes ?? null,
              createdBy: req.user!.userId,
            })
            .returning();

          const insertedItems = await tx
            .insert(purchaseOrderItems)
            .values(
              preparedLines.map((line) => ({
                ...line,
                purchaseOrderId: createdPo.id,
              }))
            )
            .returning();

          return { ...createdPo, supplier: sup, items: insertedItems };
        });

        res.status(201).json(result);
      } catch (error: any) {
        if (error instanceof PurchasingError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        if (error?.code === "23505") {
          return res.status(409).json({ error: "Purchase order number already exists" });
        }
        console.error("Create purchase order error:", error);
        res.status(500).json({ error: "Failed to create purchase order" });
      }
    }
  );

  // Update draft purchase order
  app.patch(
    "/api/restaurants/:restaurantId/purchase-orders/:poId",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, poId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });

        const { supplierId, items, taxAmount, expectedDeliveryDate, notes } = req.body;

        const result = await db.transaction(async (tx) => {
          const [po] = await tx
            .select()
            .from(purchaseOrders)
            .where(and(eq(purchaseOrders.id, poId), eq(purchaseOrders.restaurantId, restaurantId)))
            .for("update");

          if (!po) {
            throw new PurchasingError(404, "Purchase order not found");
          }
          if (po.status !== "draft") {
            throw new PurchasingError(400, `Cannot edit purchase order in '${po.status}' status`);
          }

          let nextSupplierId = po.supplierId;
          if (supplierId !== undefined) {
            const [sup] = await tx
              .select()
              .from(suppliers)
              .where(and(eq(suppliers.id, supplierId), eq(suppliers.restaurantId, restaurantId)));
            if (!sup) {
              throw new PurchasingError(404, "Supplier not found for this restaurant");
            }
            if (!sup.isActive) {
              throw new PurchasingError(400, "Cannot assign an inactive supplier");
            }
            nextSupplierId = supplierId;
          }

          let subtotal = po.subtotal;
          let normalizedTax = po.taxAmount;
          let total = po.total;
          let nextItems: any[] | null = null;

          if (items !== undefined) {
            const built = await buildPurchaseOrderLines(
              tx,
              restaurantId,
              items,
              taxAmount !== undefined ? taxAmount : po.taxAmount
            );
            subtotal = built.subtotal;
            normalizedTax = built.taxAmount;
            total = built.total;
            await tx.delete(purchaseOrderItems).where(eq(purchaseOrderItems.purchaseOrderId, poId));
            nextItems = await tx
              .insert(purchaseOrderItems)
              .values(built.preparedLines.map((line) => ({ ...line, purchaseOrderId: poId })))
              .returning();
          }

          const [updatedPo] = await tx
            .update(purchaseOrders)
            .set({
              supplierId: nextSupplierId,
              subtotal,
              taxAmount: normalizedTax,
              total,
              expectedDeliveryDate:
                expectedDeliveryDate !== undefined
                  ? expectedDeliveryDate
                    ? new Date(expectedDeliveryDate)
                    : null
                  : po.expectedDeliveryDate,
              notes: notes !== undefined ? notes : po.notes,
              updatedAt: new Date(),
            })
            .where(eq(purchaseOrders.id, poId))
            .returning();

          if (!nextItems) {
            nextItems = await tx
              .select()
              .from(purchaseOrderItems)
              .where(eq(purchaseOrderItems.purchaseOrderId, poId));
          }

          return { ...updatedPo, items: nextItems };
        });

        res.json(result);
      } catch (error) {
        if (error instanceof PurchasingError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        console.error("Update purchase order error:", error);
        res.status(500).json({ error: "Failed to update purchase order" });
      }
    }
  );

  // Submit draft purchase order
  app.post(
    "/api/restaurants/:restaurantId/purchase-orders/:poId/submit",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, poId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });

        const updated = await db.transaction(async (tx) => {
          const [po] = await tx
            .select()
            .from(purchaseOrders)
            .where(and(eq(purchaseOrders.id, poId), eq(purchaseOrders.restaurantId, restaurantId)))
            .for("update");

          if (!po) throw new PurchasingError(404, "Purchase order not found");
          if (po.status !== "draft") {
            throw new PurchasingError(400, `Cannot submit purchase order in '${po.status}' status`);
          }

          const lines = await tx
            .select()
            .from(purchaseOrderItems)
            .where(eq(purchaseOrderItems.purchaseOrderId, poId));
          if (lines.length === 0) {
            throw new PurchasingError(400, "Cannot submit a purchase order with no items");
          }

          const [saved] = await tx
            .update(purchaseOrders)
            .set({
              status: "submitted",
              submittedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(purchaseOrders.id, poId))
            .returning();

          return { ...saved, items: lines };
        });

        res.json(updated);
      } catch (error) {
        if (error instanceof PurchasingError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        console.error("Submit purchase order error:", error);
        res.status(500).json({ error: "Failed to submit purchase order" });
      }
    }
  );

  // Cancel purchase order (draft, submitted, or partially_received)
  app.post(
    "/api/restaurants/:restaurantId/purchase-orders/:poId/cancel",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, poId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });

        const updated = await db.transaction(async (tx) => {
          const [po] = await tx
            .select()
            .from(purchaseOrders)
            .where(and(eq(purchaseOrders.id, poId), eq(purchaseOrders.restaurantId, restaurantId)))
            .for("update");

          if (!po) throw new PurchasingError(404, "Purchase order not found");
          if (!["draft", "submitted", "partially_received"].includes(po.status)) {
            throw new PurchasingError(400, `Cannot cancel purchase order in '${po.status}' status`);
          }

          const [saved] = await tx
            .update(purchaseOrders)
            .set({
              status: "cancelled",
              cancelledAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(purchaseOrders.id, poId))
            .returning();

          return saved;
        });

        res.json(updated);
      } catch (error) {
        if (error instanceof PurchasingError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        console.error("Cancel purchase order error:", error);
        res.status(500).json({ error: "Failed to cancel purchase order" });
      }
    }
  );

  // Receive goods (partial or full) atomically into inventory
  app.post(
    "/api/restaurants/:restaurantId/purchase-orders/:poId/receive",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, poId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });

        const rawKey = req.get("Idempotency-Key") ?? req.body?.idempotencyKey ?? null;
        const idempotencyKey = typeof rawKey === "string" && rawKey.trim() ? rawKey.trim() : null;
        const { receiveAll, lines, notes } = req.body || {};

        const result = await db.transaction(async (tx) =>
          receivePurchaseOrderInTx(tx, {
            restaurantId,
            purchaseOrderId: poId,
            userId: req.user?.userId ?? null,
            idempotencyKey,
            notes: typeof notes === "string" ? notes : null,
            receiveAll: Boolean(receiveAll),
            lines,
          })
        );

        res.status(result.duplicate ? 200 : 201).json(result);
      } catch (error: any) {
        if (error instanceof PurchasingError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        if (error?.code === "23505") {
          return res.status(409).json({ error: "Idempotency key conflict during receiving" });
        }
        console.error("Receive purchase order error:", error);
        res.status(500).json({ error: "Failed to receive purchase order" });
      }
    }
  );

  // ============================================================================
  // WASTE & SPOILAGE MANAGEMENT (inventory_management feature gate)
  // ============================================================================

  // List waste logs (with optional filters: inventoryItemId, reason, startDate, endDate)
  app.get(
    "/api/restaurants/:restaurantId/inventory-waste",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });

        const { inventoryItemId, reason, startDate, endDate } = req.query;
        const result = await queryWasteLogsAndSummary(db, {
          restaurantId,
          inventoryItemId: typeof inventoryItemId === "string" && inventoryItemId ? inventoryItemId : undefined,
          reason: typeof reason === "string" && reason ? reason : undefined,
          startDate: typeof startDate === "string" && startDate ? startDate : undefined,
          endDate: typeof endDate === "string" && endDate ? endDate : undefined,
        });
        res.json(result.logs);
      } catch (error) {
        if (error instanceof WasteError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        console.error("List waste logs error:", error);
        res.status(500).json({ error: "Failed to fetch waste logs" });
      }
    }
  );

  // Waste summary (filtered by inventoryItemId, reason, startDate, endDate)
  app.get(
    "/api/restaurants/:restaurantId/inventory-waste/summary",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });

        const { inventoryItemId, reason, startDate, endDate } = req.query;
        const result = await queryWasteLogsAndSummary(db, {
          restaurantId,
          inventoryItemId: typeof inventoryItemId === "string" && inventoryItemId ? inventoryItemId : undefined,
          reason: typeof reason === "string" && reason ? reason : undefined,
          startDate: typeof startDate === "string" && startDate ? startDate : undefined,
          endDate: typeof endDate === "string" && endDate ? endDate : undefined,
        });
        res.json(result.summary);
      } catch (error) {
        if (error instanceof WasteError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        console.error("Waste summary error:", error);
        res.status(500).json({ error: "Failed to fetch waste summary" });
      }
    }
  );

  // Record waste & spoilage atomically
  app.post(
    "/api/restaurants/:restaurantId/inventory-waste",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });

        const caps = await getSchemaCapabilities();
        if (!caps.hasWasteTables) {
          return res.status(503).json({ error: "Waste & spoilage management requires Migration 0007" });
        }

        const rawKey = req.get("Idempotency-Key") ?? req.body?.idempotencyKey ?? null;
        const idempotencyKey = typeof rawKey === "string" && rawKey.trim() ? rawKey.trim() : null;
        const { inventoryItemId, quantity, unit, reason, notes, wastedAt, batchId } = req.body || {};

        const result = await db.transaction(async (tx) =>
          recordWasteInTx(tx, {
            restaurantId,
            inventoryItemId,
            quantity,
            unit,
            reason,
            notes: typeof notes === "string" ? notes : null,
            wastedAt: wastedAt ?? null,
            userId: req.user?.userId ?? null,
            idempotencyKey,
            batchId: typeof batchId === "string" && batchId.trim() ? batchId.trim() : null,
          })
        );

        res.status(result.duplicate ? 200 : 201).json(result);
      } catch (error: any) {
        if (error instanceof WasteError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        if (error?.code === "23505") {
          return res.status(409).json({ error: "Duplicate idempotency key for waste entry" });
        }
        console.error("Record waste error:", error);
        res.status(500).json({ error: "Failed to record waste" });
      }
    }
  );

  // ============================================================================
  // STOCKTAKE & RECONCILIATION (inventory_management feature gate)
  // ============================================================================

  // List stocktake sessions (with item counts & variance summary)
  app.get(
    "/api/restaurants/:restaurantId/stocktakes",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });

        const caps = await getSchemaCapabilities();
        if (!caps.hasStocktakeTables) return res.json([]);

        const sessions = await db
          .select()
          .from(stocktakeSessions)
          .where(eq(stocktakeSessions.restaurantId, restaurantId))
          .orderBy(desc(stocktakeSessions.createdAt));

        if (sessions.length === 0) return res.json([]);

        const sessionIds = sessions.map((s) => s.id);
        const allItems = await db
          .select()
          .from(stocktakeItems)
          .where(inArray(stocktakeItems.stocktakeSessionId, sessionIds));

        const itemsBySession = new Map<string, typeof allItems>();
        for (const item of allItems) {
          const list = itemsBySession.get(item.stocktakeSessionId) ?? [];
          list.push(item);
          itemsBySession.set(item.stocktakeSessionId, list);
        }

        res.json(
          sessions.map((s) => ({
            ...s,
            items: itemsBySession.get(s.id) ?? [],
          }))
        );
      } catch (error) {
        console.error("List stocktakes error:", error);
        res.status(500).json({ error: "Failed to fetch stocktake sessions" });
      }
    }
  );

  // Get single stocktake session with counted items and user metadata
  app.get(
    "/api/restaurants/:restaurantId/stocktakes/:sessionId",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId, sessionId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });

        const caps = await getSchemaCapabilities();
        if (!caps.hasStocktakeTables) {
          return res.status(404).json({ error: "Stocktake session not found" });
        }

        const [session] = await db
          .select()
          .from(stocktakeSessions)
          .where(and(eq(stocktakeSessions.id, sessionId), eq(stocktakeSessions.restaurantId, restaurantId)));
        if (!session) return res.status(404).json({ error: "Stocktake session not found" });

        const items = await db
          .select()
          .from(stocktakeItems)
          .where(eq(stocktakeItems.stocktakeSessionId, sessionId));

        res.json({ ...session, items });
      } catch (error) {
        console.error("Get stocktake error:", error);
        res.status(500).json({ error: "Failed to fetch stocktake session" });
      }
    }
  );

  // Create stocktake session (optionally with initial counts)
  app.post(
    "/api/restaurants/:restaurantId/stocktakes",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });

        const caps = await getSchemaCapabilities();
        if (!caps.hasStocktakeTables) {
          return res.status(503).json({ error: "Stocktake & reconciliation requires Migration 0008" });
        }

        const { title, notes, sessionNumber, items } = req.body || {};
        if (!title || typeof title !== "string" || !title.trim()) {
          return res.status(400).json({ error: "Stocktake title is required" });
        }

        const result = await db.transaction(async (tx) => {
          const [created] = await tx
            .insert(stocktakeSessions)
            .values({
              restaurantId,
              sessionNumber: typeof sessionNumber === "string" && sessionNumber.trim() ? sessionNumber.trim() : generateStocktakeNumber(),
              title: title.trim(),
              status: "draft",
              notes: typeof notes === "string" ? notes.trim() || null : null,
              createdBy: req.user?.userId ?? null,
            })
            .returning();

          if (Array.isArray(items) && items.length > 0) {
            return recordStocktakeCountsInTx(tx, {
              restaurantId,
              sessionId: created.id,
              items,
              userId: req.user?.userId ?? null,
            });
          }

          return { session: created, items: [] };
        });

        res.status(201).json({ ...result.session, items: result.items });
      } catch (error: any) {
        if (error instanceof StocktakeError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        if (error?.code === "23505") {
          return res.status(409).json({ error: "Stocktake session number already exists" });
        }
        console.error("Create stocktake error:", error);
        res.status(500).json({ error: "Failed to create stocktake session" });
      }
    }
  );

  // Record physical counts (single or batch)
  app.post(
    "/api/restaurants/:restaurantId/stocktakes/:sessionId/counts",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, sessionId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });

        const caps = await getSchemaCapabilities();
        if (!caps.hasStocktakeTables) {
          return res.status(503).json({ error: "Stocktake & reconciliation requires Migration 0008" });
        }

        const { items } = req.body || {};
        const result = await db.transaction(async (tx) =>
          recordStocktakeCountsInTx(tx, {
            restaurantId,
            sessionId,
            items,
            userId: req.user?.userId ?? null,
          })
        );

        res.status(200).json({ ...result.session, items: result.items });
      } catch (error) {
        if (error instanceof StocktakeError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        console.error("Record stocktake counts error:", error);
        res.status(500).json({ error: "Failed to record stocktake counts" });
      }
    }
  );

  // Submit stocktake session for approval
  app.post(
    "/api/restaurants/:restaurantId/stocktakes/:sessionId/submit",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, sessionId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });

        const caps = await getSchemaCapabilities();
        if (!caps.hasStocktakeTables) {
          return res.status(503).json({ error: "Stocktake & reconciliation requires Migration 0008" });
        }

        const result = await db.transaction(async (tx) =>
          submitStocktakeInTx(tx, {
            restaurantId,
            sessionId,
            userId: req.user?.userId ?? null,
          })
        );

        res.json({ ...result.session, items: result.items });
      } catch (error) {
        if (error instanceof StocktakeError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        console.error("Submit stocktake error:", error);
        res.status(500).json({ error: "Failed to submit stocktake session" });
      }
    }
  );

  // Approve stocktake session (requires manager/admin authority) & apply variances atomically
  app.post(
    "/api/restaurants/:restaurantId/stocktakes/:sessionId/approve",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, sessionId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });

        if (!hasStocktakeApprovalAuthority(req.user)) {
          return res.status(403).json({ error: "Manager or admin authorization is required to approve stocktake adjustments" });
        }

        const caps = await getSchemaCapabilities();
        if (!caps.hasStocktakeTables) {
          return res.status(503).json({ error: "Stocktake & reconciliation requires Migration 0008" });
        }

        const rawKey = req.get("Idempotency-Key") ?? req.body?.idempotencyKey ?? null;
        const idempotencyKey = typeof rawKey === "string" && rawKey.trim() ? rawKey.trim() : null;

        const result = await db.transaction(async (tx) =>
          approveStocktakeInTx(tx, {
            restaurantId,
            sessionId,
            userId: req.user?.userId ?? null,
            idempotencyKey,
          })
        );

        res.status(result.duplicate ? 200 : 200).json(result);
      } catch (error: any) {
        if (error instanceof StocktakeError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        if (error?.code === "23505") {
          return res.status(409).json({ error: "Idempotency key conflict during stocktake approval" });
        }
        console.error("Approve stocktake error:", error);
        res.status(500).json({ error: "Failed to approve stocktake session" });
      }
    }
  );

  // Cancel stocktake session (draft, in_progress, or submitted)
  app.post(
    "/api/restaurants/:restaurantId/stocktakes/:sessionId/cancel",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, sessionId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });

        const caps = await getSchemaCapabilities();
        if (!caps.hasStocktakeTables) {
          return res.status(503).json({ error: "Stocktake & reconciliation requires Migration 0008" });
        }

        const updated = await db.transaction(async (tx) =>
          cancelStocktakeInTx(tx, {
            restaurantId,
            sessionId,
            userId: req.user?.userId ?? null,
          })
        );

        res.json(updated);
      } catch (error) {
        if (error instanceof StocktakeError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        console.error("Cancel stocktake error:", error);
        res.status(500).json({ error: "Failed to cancel stocktake session" });
      }
    }
  );

  // ============================================================================
  // INVENTORY VALUATION & REPORTING (inventory_management feature gate)
  // ============================================================================

  app.get(
    "/api/restaurants/:restaurantId/inventory-reports",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });

        const { startDate, endDate, inventoryItemId, supplierId, transactionType } = req.query;
        const report = await getInventoryValuationReport(db, {
          restaurantId,
          startDate: typeof startDate === "string" && startDate ? startDate : undefined,
          endDate: typeof endDate === "string" && endDate ? endDate : undefined,
          inventoryItemId: typeof inventoryItemId === "string" && inventoryItemId ? inventoryItemId : undefined,
          supplierId: typeof supplierId === "string" && supplierId ? supplierId : undefined,
          transactionType: typeof transactionType === "string" && transactionType ? transactionType : undefined,
        });
        res.json(report);
      } catch (error) {
        if (error instanceof InventoryReportError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        console.error("Inventory reports error:", error);
        res.status(500).json({ error: "Failed to generate inventory valuation report" });
      }
    }
  );

  app.get(
    "/api/restaurants/:restaurantId/inventory-reports/export",
    authenticate,
    requireRestaurantAccess,
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;
        const allowed = await checkInventoryFeature(restaurantId);
        if (!allowed) return res.status(403).json({ error: "Inventory management is not enabled for this restaurant" });

        const sectionRaw = typeof req.query.section === "string" ? req.query.section : "valuation";
        if (!(REPORT_CSV_SECTIONS as readonly string[]).includes(sectionRaw)) {
          return res.status(400).json({
            error: `Invalid export section '${sectionRaw}'. Must be one of: ${REPORT_CSV_SECTIONS.join(", ")}`,
          });
        }
        const section = sectionRaw as ReportCsvSection;

        const { startDate, endDate, inventoryItemId, supplierId, transactionType } = req.query;
        const report = await getInventoryValuationReport(db, {
          restaurantId,
          startDate: typeof startDate === "string" && startDate ? startDate : undefined,
          endDate: typeof endDate === "string" && endDate ? endDate : undefined,
          inventoryItemId: typeof inventoryItemId === "string" && inventoryItemId ? inventoryItemId : undefined,
          supplierId: typeof supplierId === "string" && supplierId ? supplierId : undefined,
          transactionType: typeof transactionType === "string" && transactionType ? transactionType : undefined,
        });

        const csv = buildValuationCsv(report, section);
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="inventory-${section}-report.csv"`);
        res.send(csv);
      } catch (error) {
        if (error instanceof InventoryReportError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        console.error("Inventory report export error:", error);
        res.status(500).json({ error: "Failed to export inventory report" });
      }
    }
  );

  // ============================================================================
  // RECIPE COSTING (inventory_management feature gate)
  // ============================================================================

  // GET all recipes for a restaurant
  app.get(
    "/api/restaurants/:restaurantId/recipes",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("inventory_management"),
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;

        const recipes = await db
          .select({
            id: menuItemRecipes.id,
            menuItemId: menuItemRecipes.menuItemId,
            menuItemName: menuItems.name,
            menuItemPrice: menuItems.price,
            menuItemCost: menuItems.cost,
            modifierId: menuItemRecipes.modifierId,
            inventoryItemId: menuItemRecipes.inventoryItemId,
            quantity: menuItemRecipes.quantity,
            unit: menuItemRecipes.unit,
            notes: menuItemRecipes.notes,
            createdAt: menuItemRecipes.createdAt,
          })
          .from(menuItemRecipes)
          .innerJoin(menuItems, eq(menuItemRecipes.menuItemId, menuItems.id))
          .where(eq(menuItemRecipes.restaurantId, restaurantId))
          .orderBy(menuItems.name);

        res.json({ recipes });
      } catch (error) {
        console.error("List recipes error:", error);
        res.status(500).json({ error: "Failed to list recipes" });
      }
    }
  );

  // GET recipes for a specific menu item
  app.get(
    "/api/restaurants/:restaurantId/menu-items/:itemId/recipes",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("inventory_management"),
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId, itemId } = req.params;

        // Verify menu item belongs to restaurant
        const [item] = await db
          .select()
          .from(menuItems)
          .where(and(eq(menuItems.id, itemId), eq(menuItems.restaurantId, restaurantId)));

        if (!item) {
          return res.status(404).json({ error: "Menu item not found" });
        }

        const recipes = await db
          .select()
          .from(menuItemRecipes)
          .where(
            and(
              eq(menuItemRecipes.menuItemId, itemId),
              eq(menuItemRecipes.restaurantId, restaurantId)
            )
          );

        res.json({ item, recipes });
      } catch (error) {
        console.error("Get item recipes error:", error);
        res.status(500).json({ error: "Failed to get recipes" });
      }
    }
  );

  // POST add an ingredient to a menu item's recipe
  app.post(
    "/api/restaurants/:restaurantId/menu-items/:itemId/recipes",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("inventory_management"),
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, itemId } = req.params;
        const { inventoryItemId, modifierId, quantity, unit, notes } = req.body;

        if (!inventoryItemId || !quantity || !unit) {
          return res.status(400).json({ error: "inventoryItemId, quantity, and unit are required" });
        }

        // Verify menu item belongs to restaurant
        const [item] = await db
          .select()
          .from(menuItems)
          .where(and(eq(menuItems.id, itemId), eq(menuItems.restaurantId, restaurantId)));

        if (!item) {
          return res.status(404).json({ error: "Menu item not found" });
        }

        const [recipe] = await db
          .insert(menuItemRecipes)
          .values({
            restaurantId,
            menuItemId: itemId,
            modifierId: modifierId || null,
            inventoryItemId,
            quantity: quantity.toString(),
            unit,
            notes,
          })
          .returning();

        res.status(201).json({ recipe });
      } catch (error) {
        console.error("Add recipe error:", error);
        res.status(500).json({ error: "Failed to add recipe ingredient" });
      }
    }
  );

  // PATCH update a recipe ingredient
  app.patch(
    "/api/restaurants/:restaurantId/recipes/:recipeId",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("inventory_management"),
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, recipeId } = req.params;
        const { quantity, unit, notes } = req.body;

        const [existing] = await db
          .select()
          .from(menuItemRecipes)
          .where(and(eq(menuItemRecipes.id, recipeId), eq(menuItemRecipes.restaurantId, restaurantId)));

        if (!existing) {
          return res.status(404).json({ error: "Recipe ingredient not found" });
        }

        const [updated] = await db
          .update(menuItemRecipes)
          .set({
            quantity: quantity !== undefined ? quantity.toString() : existing.quantity,
            unit: unit ?? existing.unit,
            notes: notes ?? existing.notes,
            updatedAt: new Date(),
          })
          .where(eq(menuItemRecipes.id, recipeId))
          .returning();

        res.json({ recipe: updated });
      } catch (error) {
        console.error("Update recipe error:", error);
        res.status(500).json({ error: "Failed to update recipe ingredient" });
      }
    }
  );

  // DELETE a recipe ingredient
  app.delete(
    "/api/restaurants/:restaurantId/recipes/:recipeId",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("inventory_management"),
    requirePermission("menu:update"),
    async (req, res) => {
      try {
        const { restaurantId, recipeId } = req.params;

        const [existing] = await db
          .select()
          .from(menuItemRecipes)
          .where(and(eq(menuItemRecipes.id, recipeId), eq(menuItemRecipes.restaurantId, restaurantId)));

        if (!existing) {
          return res.status(404).json({ error: "Recipe ingredient not found" });
        }

        await db.delete(menuItemRecipes).where(eq(menuItemRecipes.id, recipeId));

        res.json({ message: "Recipe ingredient deleted" });
      } catch (error) {
        console.error("Delete recipe error:", error);
        res.status(500).json({ error: "Failed to delete recipe ingredient" });
      }
    }
  );

  // GET profit report - cost vs price per menu item
  app.get(
    "/api/restaurants/:restaurantId/recipes/profit-report",
    authenticate,
    requireRestaurantAccess, requireActiveRestaurant,
    requireFeature("inventory_management"),
    requirePermission("menu:read"),
    async (req, res) => {
      try {
        const { restaurantId } = req.params;

        // Get all menu items
        const items = await db
          .select({
            id: menuItems.id,
            name: menuItems.name,
            price: menuItems.price,
            cost: menuItems.cost,
          })
          .from(menuItems)
          .where(eq(menuItems.restaurantId, restaurantId))
          .orderBy(menuItems.name);

        // Calculate recipe-based cost per menu item:
        // SUM(recipe.quantity * inventory_item.costPerUnit) grouped by menuItemId
        const recipeCosts = await db
          .select({
            menuItemId: menuItemRecipes.menuItemId,
            recipeCost: sql<string>`SUM(CAST(${menuItemRecipes.quantity} AS numeric) * CAST(${inventoryItems.costPerUnit} AS numeric))`,
          })
          .from(menuItemRecipes)
          .innerJoin(inventoryItems, eq(menuItemRecipes.inventoryItemId, inventoryItems.id))
          .where(eq(menuItemRecipes.restaurantId, restaurantId))
          .groupBy(menuItemRecipes.menuItemId);

        // Build a lookup map: menuItemId → calculated recipe cost
        const recipeCostMap = new Map<string, number>();
        for (const r of recipeCosts) {
          recipeCostMap.set(r.menuItemId, parseFloat(r.recipeCost || "0"));
        }

        const report = items.map((item) => {
          const sellingPrice = parseFloat(item.price || "0");

          // Use recipe cost if available, otherwise fall back to manual cost
          const hasRecipeCost = recipeCostMap.has(item.id);
          const costPrice = hasRecipeCost
            ? recipeCostMap.get(item.id)!
            : parseFloat(item.cost || "0");

          const grossProfit = sellingPrice - costPrice;
          const marginPct = sellingPrice > 0
            ? ((grossProfit / sellingPrice) * 100).toFixed(1)
            : "0.0";

          return {
            menuItemId: item.id,
            name: item.name,
            sellingPrice: sellingPrice.toFixed(2),
            costPrice: costPrice.toFixed(2),
            grossProfit: grossProfit.toFixed(2),
            marginPercent: marginPct,
            hasCost: costPrice > 0,
            costSource: hasRecipeCost ? "recipe" : "manual",
          };
        });

        const totalRevenuePotential = report.reduce((sum, r) => sum + parseFloat(r.sellingPrice), 0);
        const totalCost = report.reduce((sum, r) => sum + parseFloat(r.costPrice), 0);
        const totalProfit = totalRevenuePotential - totalCost;
        const avgMargin = totalRevenuePotential > 0
          ? ((totalProfit / totalRevenuePotential) * 100).toFixed(1)
          : "0.0";

        res.json({
          items: report,
          summary: {
            totalItems: report.length,
            itemsWithCost: report.filter((r) => r.hasCost).length,
            avgMarginPercent: avgMargin,
          },
        });
      } catch (error) {
        console.error("Profit report error:", error);
        res.status(500).json({ error: "Failed to generate profit report" });
      }
    }
  );

  registerWaiterRoutes(app);
  registerKdsRoutes(app);
  registerReportingRoutes(app);
  registerReservationRoutes(app, { publicRateLimiter });
  registerStaffSchedulingRoutes(app);
  registerOrganizationRoutes(app);
  registerPromotionsRoutes(app);
  registerGiftCardRoutes(app);
  registerAdvancedBillingRoutes(app);
  registerOnlineOrderingRoutes(app, {
    publicRateLimiter,
    resolvePaymentMethods,
    generateOrderNumber,
    generateDisplayNumber,
  });
  registerCrmRoutes(app);
  registerLoyaltyRoutes(app);
  registerEngagementRoutes(app);
  registerReorderingRoutes(app);
  registerBatchRoutes(app);
  registerPrepRoutes(app);
  registerInventoryM4Routes(app);

  log("API routes registered", "express");
  return httpServer;
}
