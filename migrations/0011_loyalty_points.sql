-- ============================================================================
-- Migration: 0011_loyalty_points.sql
-- Status: PREPARED FOR REVIEW (DO NOT APPLY WITHOUT APPROVAL)
-- Database: PostgreSQL
-- Description: Restaurant loyalty settings (disabled by default), customer
--              loyalty balance/tier columns, immutable loyalty_transactions
--              ledger with idempotency & tenant isolation, and order fields
-- ============================================================================

BEGIN;

-- 1. Loyalty settings (one row per restaurant; disabled by default)
CREATE TABLE IF NOT EXISTS "loyalty_settings" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "restaurant_id" varchar NOT NULL UNIQUE REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "enabled" boolean NOT NULL DEFAULT false,
  "points_per_unit" decimal(10, 4) NOT NULL DEFAULT '1.0000' CHECK ("points_per_unit" >= 0),
  "min_qualifying_spend" decimal(10, 2) NOT NULL DEFAULT '0.00' CHECK ("min_qualifying_spend" >= 0),
  "redemption_value_per_point" decimal(10, 4) NOT NULL DEFAULT '0.1000' CHECK ("redemption_value_per_point" >= 0),
  "min_redeem_points" integer NOT NULL DEFAULT 1 CHECK ("min_redeem_points" >= 1),
  "max_redeem_percent" integer NOT NULL DEFAULT 50 CHECK ("max_redeem_percent" >= 1 AND "max_redeem_percent" <= 100),
  "expiry_days" integer CHECK ("expiry_days" IS NULL OR "expiry_days" >= 1),
  "tier_config" jsonb NOT NULL DEFAULT '[{"name":"Bronze","minPoints":0},{"name":"Silver","minPoints":500},{"name":"Gold","minPoints":1500}]'::jsonb,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

-- 2. Customer loyalty balance & tier columns (non-negative balance enforced at DB level)
ALTER TABLE "customers"
  ADD COLUMN IF NOT EXISTS "loyalty_points_balance" integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "lifetime_points_earned" integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "loyalty_tier" text NOT NULL DEFAULT 'Bronze';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'customers_loyalty_balance_nonneg_chk'
  ) THEN
    ALTER TABLE "customers"
      ADD CONSTRAINT "customers_loyalty_balance_nonneg_chk" CHECK ("loyalty_points_balance" >= 0);
  END IF;
END $$;

-- 3. Order loyalty redemption snapshot columns
ALTER TABLE "orders"
  ADD COLUMN IF NOT EXISTS "loyalty_points_redeemed" integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "loyalty_discount_amount" decimal(10, 2) NOT NULL DEFAULT '0.00';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'orders_restaurant_id_id_uq'
  ) THEN
    ALTER TABLE "orders"
      ADD CONSTRAINT "orders_restaurant_id_id_uq" UNIQUE ("restaurant_id", "id");
  END IF;
END $$;

-- 4. Immutable tenant-scoped loyalty transaction ledger
CREATE TABLE IF NOT EXISTS "loyalty_transactions" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "restaurant_id" varchar NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "customer_id" varchar NOT NULL REFERENCES "customers"("id") ON DELETE CASCADE,
  "order_id" varchar REFERENCES "orders"("id") ON DELETE SET NULL,
  "refund_id" varchar REFERENCES "order_refunds"("id") ON DELETE SET NULL,
  "type" text NOT NULL CHECK ("type" IN ('earned', 'redeemed', 'expired', 'reversed')),
  "points_delta" integer NOT NULL,
  "balance_after" integer NOT NULL CHECK ("balance_after" >= 0),
  "currency_amount" decimal(10, 2),
  "idempotency_key" text,
  "expires_at" timestamp,
  "notes" text,
  "created_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "loyalty_tx_restaurant_customer_idx"
  ON "loyalty_transactions" ("restaurant_id", "customer_id", "created_at");

CREATE INDEX IF NOT EXISTS "loyalty_tx_order_idx"
  ON "loyalty_transactions" ("order_id");

CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_tx_restaurant_idempotency_uq"
  ON "loyalty_transactions" ("restaurant_id", "idempotency_key")
  WHERE "idempotency_key" IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_tx_customer_tenant_fk'
  ) THEN
    ALTER TABLE "loyalty_transactions"
      ADD CONSTRAINT "loyalty_tx_customer_tenant_fk"
      FOREIGN KEY ("restaurant_id", "customer_id")
      REFERENCES "customers" ("restaurant_id", "id")
      ON UPDATE NO ACTION
      ON DELETE NO ACTION
      DEFERRABLE INITIALLY DEFERRED;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_tx_order_tenant_fk'
  ) THEN
    ALTER TABLE "loyalty_transactions"
      ADD CONSTRAINT "loyalty_tx_order_tenant_fk"
      FOREIGN KEY ("restaurant_id", "order_id")
      REFERENCES "orders" ("restaurant_id", "id")
      ON UPDATE NO ACTION
      ON DELETE NO ACTION
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
END $$;

-- 5. Enforce immutability of loyalty_transactions ledger rows (append-only)
CREATE OR REPLACE FUNCTION "prevent_loyalty_transaction_update"()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'loyalty_transactions ledger entries are immutable and cannot be updated';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "trg_loyalty_transactions_immutable" ON "loyalty_transactions";
CREATE TRIGGER "trg_loyalty_transactions_immutable"
  BEFORE UPDATE ON "loyalty_transactions"
  FOR EACH ROW
  EXECUTE FUNCTION "prevent_loyalty_transaction_update"();

COMMIT;
