-- ============================================================================
-- Migration: 0005_inventory_order_deduction_idempotency.sql
-- Status: PREPARED FOR REVIEW (DO NOT APPLY WITHOUT APPROVAL)
-- Database: PostgreSQL
-- Description: Order-scoped inventory deduction & restoration idempotency
-- ============================================================================

BEGIN;

ALTER TABLE "inventory_transactions"
  ADD COLUMN IF NOT EXISTS "order_id" varchar REFERENCES "orders"("id") ON DELETE SET NULL;

ALTER TABLE "inventory_transactions"
  ADD COLUMN IF NOT EXISTS "idempotency_key" text;

CREATE INDEX IF NOT EXISTS "inventory_transactions_order_id_idx"
  ON "inventory_transactions" ("order_id");

CREATE UNIQUE INDEX IF NOT EXISTS "inventory_transactions_idempotency_idx"
  ON "inventory_transactions" ("restaurant_id", "idempotency_key")
  WHERE "idempotency_key" IS NOT NULL;

COMMIT;
