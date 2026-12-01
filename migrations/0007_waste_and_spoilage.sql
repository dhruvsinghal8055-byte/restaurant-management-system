-- ============================================================================
-- Migration: 0007_waste_and_spoilage.sql
-- Status: PREPARED FOR REVIEW (DO NOT APPLY WITHOUT APPROVAL)
-- Database: PostgreSQL
-- Description: Inventory waste & spoilage tracking linked to inventory transactions
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS "inventory_waste_logs" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "restaurant_id" varchar NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "inventory_item_id" varchar NOT NULL REFERENCES "inventory_items"("id") ON DELETE CASCADE,
  "inventory_transaction_id" varchar NOT NULL REFERENCES "inventory_transactions"("id") ON DELETE CASCADE,
  "recorded_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "reason" text NOT NULL,
  "quantity" numeric(10, 2) NOT NULL,
  "unit" text NOT NULL,
  "unit_cost" numeric(10, 2) NOT NULL,
  "total_cost_impact" numeric(12, 2) NOT NULL,
  "notes" text,
  "idempotency_key" text,
  "wasted_at" timestamp NOT NULL DEFAULT now(),
  "created_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "inventory_waste_logs_restaurant_id_idx"
  ON "inventory_waste_logs" ("restaurant_id");

CREATE INDEX IF NOT EXISTS "inventory_waste_logs_item_id_idx"
  ON "inventory_waste_logs" ("inventory_item_id");

CREATE INDEX IF NOT EXISTS "inventory_waste_logs_reason_idx"
  ON "inventory_waste_logs" ("restaurant_id", "reason");

CREATE INDEX IF NOT EXISTS "inventory_waste_logs_wasted_at_idx"
  ON "inventory_waste_logs" ("restaurant_id", "wasted_at");

CREATE UNIQUE INDEX IF NOT EXISTS "inventory_waste_logs_idempotency_idx"
  ON "inventory_waste_logs" ("restaurant_id", "idempotency_key")
  WHERE "idempotency_key" IS NOT NULL;

COMMIT;
