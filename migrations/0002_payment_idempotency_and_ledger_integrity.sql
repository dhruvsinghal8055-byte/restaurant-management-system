-- ============================================================================
-- Migration: 0002_payment_idempotency_and_ledger_integrity.sql
-- Status: PREPARED FOR REVIEW (DO NOT APPLY - UNAPPLIED SCHEMA SPECIFICATION)
-- Database: PostgreSQL
-- Generated: 2026-11-30
-- Description: Database-level idempotency constraints and webhook event audit log
-- ============================================================================

-- 1. Create payment_webhook_events table for tracking and deduplicating gateway events
CREATE TABLE IF NOT EXISTS "payment_webhook_events" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "restaurant_id" varchar NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "provider" text NOT NULL,
  "event_id" text NOT NULL,
  "event_type" text NOT NULL,
  "order_id" varchar REFERENCES "orders"("id") ON DELETE SET NULL,
  "payment_id" varchar REFERENCES "payments"("id") ON DELETE SET NULL,
  "status" text NOT NULL DEFAULT 'processed',
  "payload" jsonb DEFAULT '{}'::jsonb,
  "created_at" timestamp DEFAULT now() NOT NULL
);

-- Unique constraint ensuring no provider event (e.g. Stripe evt_..., PayPal WH-...) can be processed more than once
CREATE UNIQUE INDEX IF NOT EXISTS "payment_webhook_events_provider_event_id_unique"
  ON "payment_webhook_events" ("provider", "event_id");

CREATE INDEX IF NOT EXISTS "payment_webhook_events_restaurant_id_idx"
  ON "payment_webhook_events" ("restaurant_id");

CREATE INDEX IF NOT EXISTS "payment_webhook_events_order_id_idx"
  ON "payment_webhook_events" ("order_id");

-- 2. Partial unique index on payments to prevent duplicate settlements per order
-- Allows legitimate partial payments:
--   - Cash payments have transaction_id IS NULL and are excluded by the partial predicate
--   - Different gateway transactions (e.g. split cards, different PayPal captures) have distinct transaction_ids
--   - Failed payments are excluded so failed attempts can be retried
CREATE UNIQUE INDEX IF NOT EXISTS "payments_order_provider_tx_unique"
  ON "payments" ("order_id", "method", "transaction_id")
  WHERE "transaction_id" IS NOT NULL AND "status" != 'failed';

-- 3. Global gateway transaction uniqueness specification
-- PRE-MIGRATION CONFLICT NOTICE:
-- In development/testing environments, prior automated test suites created mock records with shared IDs
-- (such as 'AUTH-789012', 'paypal_cap_valid_success_001', 'pi_valid_success_pos_001') across different test orders.
-- For production environments where transaction IDs are globally unique per processor,
-- this index should be created after running a data deduplication / cleanup script:
--
-- CREATE UNIQUE INDEX IF NOT EXISTS "payments_gateway_tx_global_unique"
--   ON "payments" ("method", "transaction_id")
--   WHERE "transaction_id" IS NOT NULL AND "method" IN ('card', 'stripe', 'paypal') AND "status" != 'failed';
