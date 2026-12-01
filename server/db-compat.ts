import { sql } from "drizzle-orm";
import { inventoryItems, inventoryTransactions, orders, payments, restaurants } from "@shared/schema";
import { SUPPORTED_CURRENCIES } from "@shared/currency";
import type { Request } from "express";

/**
 * Runtime schema capability flags reflecting whether Migration 0004
 * (`0004_immutable_currency_ledger_and_defaults.sql`) has been applied.
 *
 * Compatibility Strategy:
 * - Pre-0004 database: `orders.currency`, `payments.currency`, `restaurants.tax_rate_basis`,
 *   and `order_refunds` do not exist in PostgreSQL yet. Queries use explicit column projections
 *   omitting unapplied columns so read/dashboard/auth/POS-listing endpoints do not fail with
 *   SQLSTATE 42703 (`column does not exist`). Transaction currency values are NEVER silently
 *   invented; immutable currency mutation endpoints fail safely if ledger currency is absent.
 * - Post-0004 database: All new columns and `order_refunds` exist and are selected/persisted
 *   explicitly without fallback to restaurant currency, metadata, USD, or INR.
 */
export interface SchemaCapabilities {
  hasOrderCurrency: boolean;
  hasPaymentCurrency: boolean;
  hasTaxRateBasis: boolean;
  hasOrderRefunds: boolean;
  hasInventoryOrderColumns?: boolean;
  hasInventorySupplierColumn?: boolean;
  hasPurchasingTables?: boolean;
  hasWasteTables?: boolean;
  hasStocktakeTables?: boolean;
}

const CAPABILITY_CACHE_TTL_MS = 5000;
let cachedCapabilities: { value: SchemaCapabilities; expiresAt: number } | null = null;

export function resetSchemaCapabilitiesCache(): void {
  cachedCapabilities = null;
}

function toBoolean(val: unknown): boolean {
  return val === true || val === "t" || val === "true" || val === 1;
}

/**
 * Detects whether Migration 0004 columns and tables exist in the active executor.
 * Test harnesses implementing `_getMockCapabilities()` bypass the cache cleanly.
 */
export async function getSchemaCapabilities(executor?: any): Promise<SchemaCapabilities> {
  if (executor && typeof executor._getMockCapabilities === "function") {
    return executor._getMockCapabilities();
  }

  const target = executor ?? (await import("./db")).db;
  if (target && typeof target._getMockCapabilities === "function") {
    return target._getMockCapabilities();
  }

  const now = Date.now();
  if (cachedCapabilities && now < cachedCapabilities.expiresAt) {
    return cachedCapabilities.value;
  }

  const result = await target.execute(sql`
    SELECT
      EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'currency'
      ) AS has_order_currency,
      EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'payments' AND column_name = 'currency'
      ) AS has_payment_currency,
      EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'restaurants' AND column_name = 'tax_rate_basis'
      ) AS has_tax_rate_basis,
      (to_regclass('public.order_refunds') IS NOT NULL) AS has_order_refunds,
      (
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'inventory_transactions' AND column_name = 'order_id'
        )
        AND EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'inventory_transactions' AND column_name = 'idempotency_key'
        )
      ) AS has_inventory_order_columns,
      EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'inventory_items' AND column_name = 'supplier_id'
      ) AS has_inventory_supplier_column,
      (
        to_regclass('public.suppliers') IS NOT NULL
        AND to_regclass('public.purchase_orders') IS NOT NULL
        AND to_regclass('public.purchase_order_items') IS NOT NULL
        AND to_regclass('public.purchase_order_receipts') IS NOT NULL
      ) AS has_purchasing_tables,
      (to_regclass('public.inventory_waste_logs') IS NOT NULL) AS has_waste_tables,
      (
        to_regclass('public.stocktake_sessions') IS NOT NULL
        AND to_regclass('public.stocktake_items') IS NOT NULL
      ) AS has_stocktake_tables
  `);

  const row = (result?.rows?.[0] ?? {}) as Record<string, unknown>;
  const caps: SchemaCapabilities = {
    hasOrderCurrency: toBoolean(row.has_order_currency),
    hasPaymentCurrency: toBoolean(row.has_payment_currency),
    hasTaxRateBasis: toBoolean(row.has_tax_rate_basis),
    hasOrderRefunds: toBoolean(row.has_order_refunds),
    hasInventoryOrderColumns: toBoolean(row.has_inventory_order_columns),
    hasInventorySupplierColumn: toBoolean(row.has_inventory_supplier_column),
    hasPurchasingTables: toBoolean(row.has_purchasing_tables),
    hasWasteTables: toBoolean(row.has_waste_tables),
    hasStocktakeTables: toBoolean(row.has_stocktake_tables),
  };

  cachedCapabilities = {
    value: caps,
    expiresAt: now + CAPABILITY_CACHE_TTL_MS,
  };

  return caps;
}

export const BASE_RESTAURANT_COLUMNS = {
  id: restaurants.id,
  name: restaurants.name,
  slug: restaurants.slug,
  logoUrl: restaurants.logoUrl,
  address: restaurants.address,
  city: restaurants.city,
  state: restaurants.state,
  country: restaurants.country,
  postalCode: restaurants.postalCode,
  phone: restaurants.phone,
  email: restaurants.email,
  description: restaurants.description,
  openingHours: restaurants.openingHours,
  timezone: restaurants.timezone,
  currency: restaurants.currency,
  taxRate: restaurants.taxRate,
  isActive: restaurants.isActive,
  subscriptionStartAt: restaurants.subscriptionStartAt,
  subscriptionEndAt: restaurants.subscriptionEndAt,
  isSuspended: restaurants.isSuspended,
  suspendedAt: restaurants.suspendedAt,
  suspendedReason: restaurants.suspendedReason,
  createdAt: restaurants.createdAt,
  updatedAt: restaurants.updatedAt,
} as const;

export function getRestaurantColumns(caps: SchemaCapabilities) {
  return {
    ...BASE_RESTAURANT_COLUMNS,
    ...(caps.hasTaxRateBasis ? { taxRateBasis: restaurants.taxRateBasis } : {}),
  };
}

export function getRestaurantTaxColumns(caps: SchemaCapabilities) {
  return {
    id: restaurants.id,
    taxRate: restaurants.taxRate,
    currency: restaurants.currency,
    suspendedAt: restaurants.suspendedAt,
    ...(caps.hasTaxRateBasis ? { taxRateBasis: restaurants.taxRateBasis } : {}),
  };
}

export const BASE_ORDER_COLUMNS = {
  id: orders.id,
  restaurantId: orders.restaurantId,
  tableId: orders.tableId,
  serverId: orders.serverId,
  qrTokenId: orders.qrTokenId,
  orderNumber: orders.orderNumber,
  displayNumber: orders.displayNumber,
  status: orders.status,
  orderType: orders.orderType,
  source: orders.source,
  subtotal: orders.subtotal,
  taxAmount: orders.taxAmount,
  tipAmount: orders.tipAmount,
  discountAmount: orders.discountAmount,
  total: orders.total,
  paidAmount: orders.paidAmount,
  notes: orders.notes,
  customerName: orders.customerName,
  customerPhone: orders.customerPhone,
  customerEmail: orders.customerEmail,
  guestCount: orders.guestCount,
  estimatedReadyAt: orders.estimatedReadyAt,
  completedAt: orders.completedAt,
  cancelledAt: orders.cancelledAt,
  cancelReason: orders.cancelReason,
  createdAt: orders.createdAt,
  updatedAt: orders.updatedAt,
} as const;

export function getOrderColumns(caps: SchemaCapabilities) {
  return {
    ...BASE_ORDER_COLUMNS,
    ...(caps.hasOrderCurrency ? { currency: orders.currency } : {}),
  };
}

export const BASE_PAYMENT_COLUMNS = {
  id: payments.id,
  orderId: payments.orderId,
  restaurantId: payments.restaurantId,
  splitSessionId: payments.splitSessionId,
  amount: payments.amount,
  tipAmount: payments.tipAmount,
  method: payments.method,
  status: payments.status,
  transactionId: payments.transactionId,
  cardLastFour: payments.cardLastFour,
  cardBrand: payments.cardBrand,
  receiptUrl: payments.receiptUrl,
  refundedAmount: payments.refundedAmount,
  metadata: payments.metadata,
  processedAt: payments.processedAt,
  refundedAt: payments.refundedAt,
  createdAt: payments.createdAt,
  updatedAt: payments.updatedAt,
} as const;

export function getPaymentColumns(caps: SchemaCapabilities) {
  return {
    ...BASE_PAYMENT_COLUMNS,
    ...(caps.hasPaymentCurrency ? { currency: payments.currency } : {}),
  };
}

export const BASE_INVENTORY_TRANSACTION_COLUMNS = {
  id: inventoryTransactions.id,
  restaurantId: inventoryTransactions.restaurantId,
  inventoryItemId: inventoryTransactions.inventoryItemId,
  userId: inventoryTransactions.userId,
  type: inventoryTransactions.type,
  quantity: inventoryTransactions.quantity,
  previousStock: inventoryTransactions.previousStock,
  newStock: inventoryTransactions.newStock,
  costPerUnit: inventoryTransactions.costPerUnit,
  notes: inventoryTransactions.notes,
  createdAt: inventoryTransactions.createdAt,
} as const;

export function getInventoryTransactionColumns(caps: SchemaCapabilities) {
  return {
    ...BASE_INVENTORY_TRANSACTION_COLUMNS,
    ...(caps.hasInventoryOrderColumns
      ? {
          orderId: inventoryTransactions.orderId,
          idempotencyKey: inventoryTransactions.idempotencyKey,
        }
      : {}),
  };
}

export const BASE_INVENTORY_ITEM_COLUMNS = {
  id: inventoryItems.id,
  restaurantId: inventoryItems.restaurantId,
  name: inventoryItems.name,
  sku: inventoryItems.sku,
  unit: inventoryItems.unit,
  currentStock: inventoryItems.currentStock,
  minStockLevel: inventoryItems.minStockLevel,
  maxStockLevel: inventoryItems.maxStockLevel,
  costPerUnit: inventoryItems.costPerUnit,
  category: inventoryItems.category,
  supplier: inventoryItems.supplier,
  storageLocation: inventoryItems.storageLocation,
  description: inventoryItems.description,
  notes: inventoryItems.notes,
  isActive: inventoryItems.isActive,
  lastRestockedAt: inventoryItems.lastRestockedAt,
  createdAt: inventoryItems.createdAt,
  updatedAt: inventoryItems.updatedAt,
} as const;

export function getInventoryItemColumns(caps: SchemaCapabilities) {
  return {
    ...BASE_INVENTORY_ITEM_COLUMNS,
    ...(caps.hasInventorySupplierColumn ? { supplierId: inventoryItems.supplierId } : {}),
  };
}

export interface CurrencyValidationResult {
  valid: boolean;
  currency?: string;
  decimals?: number;
  error?: string;
}

/**
 * Strictly validates an immutable transaction currency without any fallback.
 * Rejects null, undefined, non-string, empty strings, and unsupported ISO currency codes.
 */
export function validateImmutableTransactionCurrency(
  value: unknown,
  label: string = "transaction"
): CurrencyValidationResult {
  if (value === null || value === undefined) {
    return {
      valid: false,
      error: `Missing required ${label} currency (no fallback allowed)`,
    };
  }
  if (typeof value !== "string") {
    return {
      valid: false,
      error: `Invalid ${label} currency type: expected string`,
    };
  }
  const normalized = value.trim().toUpperCase();
  if (!normalized) {
    return {
      valid: false,
      error: `Empty ${label} currency is not allowed`,
    };
  }
  const config = SUPPORTED_CURRENCIES[normalized];
  if (!config) {
    return {
      valid: false,
      error: `Unsupported ${label} currency '${normalized}'`,
    };
  }
  return {
    valid: true,
    currency: config.code,
    decimals: config.minorUnitDecimals,
  };
}

export interface IdempotencyExtractionResult {
  valid: boolean;
  key?: string;
  error?: string;
}

/**
 * Extracts, validates, and checks consistency of refund idempotency keys across
 * `Idempotency-Key` header, `X-Idempotency-Key` header, and `req.body.idempotencyKey`.
 *
 * - Rejects empty/whitespace strings in ANY provided source (even if another source is valid).
 * - Rejects conflicting non-empty values across sources.
 * - Rejects non-string values, duplicate differing header arrays, control chars, or >255 chars.
 * - Returns `{ valid: true, key: undefined }` when no key is supplied anywhere (keyless historical compatibility).
 */
export function extractAndValidateIdempotencyKey(req: Request): IdempotencyExtractionResult {
  const candidates: { source: string; raw: unknown }[] = [
    { source: "Idempotency-Key header", raw: req.headers["idempotency-key"] },
    { source: "X-Idempotency-Key header", raw: req.headers["x-idempotency-key"] },
    { source: "body.idempotencyKey", raw: req.body?.idempotencyKey },
  ];

  const normalizedKeys: { source: string; value: string }[] = [];

  for (const candidate of candidates) {
    if (candidate.raw === undefined) {
      continue;
    }
    if (Array.isArray(candidate.raw)) {
      const trimmedItems = candidate.raw.map((item) => (typeof item === "string" ? item.trim() : ""));
      if (trimmedItems.length === 0 || trimmedItems.some((v) => v.length === 0)) {
        return {
          valid: false,
          error: `${candidate.source} contains an empty idempotency key`,
        };
      }
      if (new Set(trimmedItems).size > 1) {
        return {
          valid: false,
          error: `${candidate.source} contains conflicting duplicate header values`,
        };
      }
      const val = trimmedItems[0];
      if (val.length > 255 || /[\u0000-\u001f\u007f]/.test(val)) {
        return {
          valid: false,
          error: `${candidate.source} is malformed or exceeds 255 characters`,
        };
      }
      normalizedKeys.push({ source: candidate.source, value: val });
      continue;
    }

    if (typeof candidate.raw !== "string") {
      return {
        valid: false,
        error: `${candidate.source} must be a non-empty string`,
      };
    }

    const trimmed = candidate.raw.trim();
    if (trimmed.length === 0) {
      return {
        valid: false,
        error: `${candidate.source} must not be empty`,
      };
    }
    if (trimmed.length > 255 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
      return {
        valid: false,
        error: `${candidate.source} is malformed or exceeds 255 characters`,
      };
    }
    normalizedKeys.push({ source: candidate.source, value: trimmed });
  }

  if (normalizedKeys.length === 0) {
    return { valid: true, key: undefined };
  }

  const distinct = new Set(normalizedKeys.map((k) => k.value));
  if (distinct.size > 1) {
    return {
      valid: false,
      error: `Conflicting idempotency keys provided across ${normalizedKeys.map((k) => k.source).join(" and ")}`,
    };
  }

  return { valid: true, key: normalizedKeys[0].value };
}
