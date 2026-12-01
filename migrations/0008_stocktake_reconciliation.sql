-- ============================================================================
-- Migration: 0008_stocktake_reconciliation.sql
-- Status: PREPARED FOR REVIEW (DO NOT APPLY WITHOUT APPROVAL)
-- Database: PostgreSQL
-- Description: Stocktake sessions, physical counts & variance reconciliation
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS "stocktake_sessions" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "restaurant_id" varchar NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "session_number" text NOT NULL,
  "title" text NOT NULL,
  "status" text NOT NULL DEFAULT 'draft',
  "notes" text,
  "created_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "submitted_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "submitted_at" timestamp,
  "approved_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "approved_at" timestamp,
  "cancelled_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "cancelled_at" timestamp,
  "approval_idempotency_key" text,
  "total_items_counted" integer NOT NULL DEFAULT 0,
  "total_variance_cost" numeric(12, 2) NOT NULL DEFAULT '0.00',
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "stocktake_sessions_restaurant_id_idx"
  ON "stocktake_sessions" ("restaurant_id");

CREATE INDEX IF NOT EXISTS "stocktake_sessions_status_idx"
  ON "stocktake_sessions" ("restaurant_id", "status");

CREATE UNIQUE INDEX IF NOT EXISTS "stocktake_sessions_restaurant_number_idx"
  ON "stocktake_sessions" ("restaurant_id", "session_number");

CREATE UNIQUE INDEX IF NOT EXISTS "stocktake_sessions_approval_idempotency_idx"
  ON "stocktake_sessions" ("restaurant_id", "approval_idempotency_key")
  WHERE "approval_idempotency_key" IS NOT NULL;

CREATE TABLE IF NOT EXISTS "stocktake_items" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "stocktake_session_id" varchar NOT NULL REFERENCES "stocktake_sessions"("id") ON DELETE CASCADE,
  "inventory_item_id" varchar NOT NULL REFERENCES "inventory_items"("id") ON DELETE CASCADE,
  "item_name" text NOT NULL,
  "unit" text NOT NULL,
  "system_quantity" numeric(10, 2) NOT NULL,
  "counted_quantity" numeric(10, 2) NOT NULL,
  "variance_quantity" numeric(10, 2) NOT NULL,
  "unit_cost" numeric(10, 2) NOT NULL,
  "variance_cost" numeric(12, 2) NOT NULL,
  "inventory_transaction_id" varchar REFERENCES "inventory_transactions"("id") ON DELETE SET NULL,
  "counted_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "counted_at" timestamp NOT NULL DEFAULT now(),
  "notes" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "stocktake_items_session_id_idx"
  ON "stocktake_items" ("stocktake_session_id");

CREATE INDEX IF NOT EXISTS "stocktake_items_inventory_item_id_idx"
  ON "stocktake_items" ("inventory_item_id");

CREATE UNIQUE INDEX IF NOT EXISTS "stocktake_items_session_item_idx"
  ON "stocktake_items" ("stocktake_session_id", "inventory_item_id");

COMMIT;
