-- ============================================================================
-- Migration: 0004_immutable_currency_ledger_and_defaults.sql
-- Status: PREPARED FOR REVIEW (DO NOT APPLY - UNAPPLIED SCHEMA SPECIFICATION)
-- Database: PostgreSQL
-- Generated: 2026-12-01
-- Description: Immutable currency ledger snapshots, strict parent backfill, normalized refund ledger, and future restaurant default alignment
-- Rerunnability: Safely rerunnable (idempotent). All DDL statements use IF NOT EXISTS;
--   Step 2 backfills guard via WHERE currency IS NULL and Step 2d deduplicates strictly
--   by (payment_id, idempotency_key) or (payment_id, migratedAuditIndex / auditIndex)
--   so equal-amount legitimate partial refunds are preserved without duplication on rerun.
--   Entire script executes atomically within BEGIN ... COMMIT.
-- ============================================================================

BEGIN;

-- ============================================================================
-- STEP 1: ADD NULLABLE CURRENCY COLUMNS & NORMALIZED REFUND LEDGER TABLE
-- ============================================================================

-- Add nullable currency column to orders (no default for multi-tenant safety)
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "currency" text;

-- Add nullable currency column to payments (no default for multi-tenant safety)
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "currency" text;

-- Add tax_rate_basis column to restaurants (default 'percentage')
ALTER TABLE "restaurants" ADD COLUMN IF NOT EXISTS "tax_rate_basis" text DEFAULT 'percentage';

-- Create normalized order_refunds ledger table
CREATE TABLE IF NOT EXISTS "order_refunds" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "order_id" varchar NOT NULL REFERENCES "orders"("id") ON DELETE CASCADE,
  "payment_id" varchar REFERENCES "payments"("id") ON DELETE SET NULL,
  "restaurant_id" varchar NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "amount" numeric(10, 2) NOT NULL,
  "currency" text,
  "reason" text,
  "refunded_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "status" text NOT NULL DEFAULT 'completed',
  "gateway_refund_id" text,
  "idempotency_key" text,
  "metadata" jsonb DEFAULT '{}'::jsonb,
  "created_at" timestamp DEFAULT now() NOT NULL
);

-- ============================================================================
-- STEP 2: STRICT PARENT-RELATIONSHIP BACKFILL & HISTORICAL NORMALIZATION
-- Rule: Never backfill all historical records with a blanket 'INR'.
-- Rule: Flying Fork records MUST resolve to USD via parent restaurant.
-- Rule: Payments inherit from parent orders strictly.
-- Rule: Refunds inherit from parent payments and orders strictly.
-- Rule: NO silent orphan fallback to 'USD' or 'INR' (orphans must cause failure).
-- ============================================================================

-- 2a. Set The Flying Fork legacy restaurant to explicit fraction tax basis
UPDATE "restaurants"
SET "tax_rate_basis" = 'fraction'
WHERE "id" = 'c83e373f-c04c-49ec-b3f7-bb96466bbe5a';

-- 2b. Backfill orders.currency strictly from associated verified restaurant
UPDATE "orders" o
SET "currency" = UPPER(r."currency")
FROM "restaurants" r
WHERE o."restaurant_id" = r."id"
  AND o."currency" IS NULL;

-- 2c. Backfill payments.currency strictly from parent order's verified currency
UPDATE "payments" p
SET "currency" = UPPER(o."currency")
FROM "orders" o
WHERE p."order_id" = o."id"
  AND p."currency" IS NULL;

-- 2d. Normalize historical refunds from payments metadata refundHistory if any exists
-- Preserves idempotencyKey, safely resolves refunded_by against existing users (NULL if deleted),
-- and avoids dropping legitimate equal-amount partial refunds by keying on ordinal audit index.
INSERT INTO "order_refunds" ("id", "order_id", "payment_id", "restaurant_id", "amount", "currency", "reason", "refunded_by", "status", "idempotency_key", "created_at", "metadata")
SELECT
  gen_random_uuid(),
  p."order_id",
  p."id",
  p."restaurant_id",
  (r.ref->>'amount')::numeric(10, 2),
  UPPER(COALESCE(NULLIF(TRIM(r.ref->>'currency'), ''), p."currency")),
  r.ref->>'reason',
  (SELECT u."id" FROM "users" u WHERE u."id" = NULLIF(TRIM(r.ref->>'refundedBy'), '') LIMIT 1),
  'completed',
  NULLIF(TRIM(r.ref->>'idempotencyKey'), ''),
  COALESCE((r.ref->>'refundedAt')::timestamp, p."created_at"),
  jsonb_strip_nulls(
    jsonb_build_object(
      'source', 'migrated_from_payment_metadata',
      'migratedAuditIndex', r.idx::int,
      'refundedByEmail', r.ref->>'refundedByEmail',
      'originalRefundedBy', NULLIF(TRIM(r.ref->>'refundedBy'), '')
    )
  )
FROM "payments" p
CROSS JOIN LATERAL jsonb_array_elements(
  CASE WHEN jsonb_typeof(p."metadata"->'refundHistory') = 'array' THEN p."metadata"->'refundHistory' ELSE '[]'::jsonb END
) WITH ORDINALITY AS r(ref, idx)
WHERE NOT EXISTS (
  SELECT 1 FROM "order_refunds" rsub
  WHERE rsub."payment_id" = p."id"
    AND (
      (NULLIF(TRIM(r.ref->>'idempotencyKey'), '') IS NOT NULL AND rsub."idempotency_key" = NULLIF(TRIM(r.ref->>'idempotencyKey'), ''))
      OR (rsub."metadata"->>'source' = 'migrated_from_payment_metadata' AND rsub."metadata"->>'migratedAuditIndex' = r.idx::text)
      OR (rsub."metadata"->>'auditIndex' = r.idx::text)
    )
);

-- 2e. Backfill order_refunds.currency strictly from parent payment or order
UPDATE "order_refunds" rf
SET "currency" = UPPER((SELECT p."currency" FROM "payments" p WHERE p."id" = rf."payment_id"))
WHERE (rf."currency" IS NULL OR TRIM(rf."currency") = '') AND rf."payment_id" IS NOT NULL;

UPDATE "order_refunds" rf
SET "currency" = UPPER((SELECT o."currency" FROM "orders" o WHERE o."id" = rf."order_id"))
WHERE rf."currency" IS NULL OR TRIM(rf."currency") = '';


-- ============================================================================
-- STEP 3: PRE-ENFORCEMENT AUDIT & INCONSISTENCY VERIFICATION
-- Check that zero orphaned, unassigned, null, empty, unsupported, or mismatched currency records remain.
-- If any record failed validation, abort immediately.
-- ============================================================================

DO $$
DECLARE
  invalid_orders_count INTEGER;
  invalid_payments_count INTEGER;
  invalid_refunds_count INTEGER;
  mismatched_payments_count INTEGER;
  mismatched_refunds_count INTEGER;
BEGIN
  -- Check for null, empty, or unsupported currencies in orders
  SELECT COUNT(*) INTO invalid_orders_count
  FROM "orders"
  WHERE "currency" IS NULL OR TRIM("currency") = '' OR UPPER("currency") NOT IN ('INR', 'USD', 'EUR', 'GBP');
  IF invalid_orders_count > 0 THEN
    RAISE EXCEPTION 'Backfill verification failed: % orders have NULL, empty, or unsupported currency', invalid_orders_count;
  END IF;

  -- Check for null, empty, or unsupported currencies in payments
  SELECT COUNT(*) INTO invalid_payments_count
  FROM "payments"
  WHERE "currency" IS NULL OR TRIM("currency") = '' OR UPPER("currency") NOT IN ('INR', 'USD', 'EUR', 'GBP');
  IF invalid_payments_count > 0 THEN
    RAISE EXCEPTION 'Backfill verification failed: % payments have NULL, empty, or unsupported currency', invalid_payments_count;
  END IF;

  -- Check for null, empty, or unsupported currencies in refunds
  SELECT COUNT(*) INTO invalid_refunds_count
  FROM "order_refunds"
  WHERE "currency" IS NULL OR TRIM("currency") = '' OR UPPER("currency") NOT IN ('INR', 'USD', 'EUR', 'GBP');
  IF invalid_refunds_count > 0 THEN
    RAISE EXCEPTION 'Backfill verification failed: % order_refunds have NULL, empty, or unsupported currency', invalid_refunds_count;
  END IF;

  -- Verify currency consistency between orders and payments
  SELECT COUNT(*) INTO mismatched_payments_count
  FROM "payments" p
  JOIN "orders" o ON p."order_id" = o."id"
  WHERE UPPER(p."currency") != UPPER(o."currency");

  IF mismatched_payments_count > 0 THEN
    RAISE EXCEPTION 'Backfill verification failed: % payments have currency mismatch with parent order', mismatched_payments_count;
  END IF;

  -- Verify currency consistency between order_refunds and parent payment / order
  SELECT COUNT(*) INTO mismatched_refunds_count
  FROM "order_refunds" rf
  JOIN "orders" o ON rf."order_id" = o."id"
  LEFT JOIN "payments" p ON rf."payment_id" = p."id"
  WHERE UPPER(rf."currency") != UPPER(o."currency")
     OR (rf."payment_id" IS NOT NULL AND UPPER(rf."currency") != UPPER(p."currency"));

  IF mismatched_refunds_count > 0 THEN
    RAISE EXCEPTION 'Backfill verification failed: % order_refunds have currency mismatch with parent payment or order', mismatched_refunds_count;
  END IF;
END $$;

-- ============================================================================
-- STEP 4: ENFORCE NOT NULL CONSTRAINTS AND INDEXES
-- Enforce NOT NULL without blanket defaults on multi-tenant transaction tables.
-- ============================================================================

-- Enforce NOT NULL on transaction tables (NO DEFAULT to prevent cross-currency corruption)
ALTER TABLE "orders" ALTER COLUMN "currency" SET NOT NULL;
ALTER TABLE "payments" ALTER COLUMN "currency" SET NOT NULL;
ALTER TABLE "order_refunds" ALTER COLUMN "currency" SET NOT NULL;

-- Add indexes for currency-partitioned ledger queries and multi-tenant reporting
CREATE INDEX IF NOT EXISTS "orders_currency_idx" ON "orders" ("currency");
CREATE INDEX IF NOT EXISTS "payments_currency_idx" ON "payments" ("currency");
CREATE INDEX IF NOT EXISTS "order_refunds_currency_idx" ON "order_refunds" ("currency");
CREATE UNIQUE INDEX IF NOT EXISTS "order_refunds_idempotency_idx" ON "order_refunds" ("payment_id", "idempotency_key") WHERE "idempotency_key" IS NOT NULL;

-- ============================================================================
-- STEP 5: DATABASE DEFAULT ALIGNMENT FOR FUTURE RESTAURANT CREATION
-- Aligns PostgreSQL table defaults with India-first configuration for new restaurants.
-- Does NOT modify existing restaurant rows (Flying Fork USD remains intact).
-- ============================================================================

ALTER TABLE "restaurants" ALTER COLUMN "currency" SET DEFAULT 'INR';
ALTER TABLE "restaurants" ALTER COLUMN "timezone" SET DEFAULT 'Asia/Kolkata';
ALTER TABLE "restaurants" ALTER COLUMN "country" SET DEFAULT 'IN';
ALTER TABLE "restaurants" ALTER COLUMN "tax_rate_basis" SET DEFAULT 'percentage';

COMMIT;
