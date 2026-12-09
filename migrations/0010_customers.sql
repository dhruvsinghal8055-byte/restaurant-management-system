-- ============================================================================
-- Migration: 0010_customers.sql
-- Status: PREPARED FOR REVIEW (DO NOT APPLY WITHOUT APPROVAL)
-- Database: PostgreSQL
-- Description: Tenant-scoped customers table with per-restaurant duplicate
--              prevention and nullable orders.customer_id with tenant FK
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS "customers" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "restaurant_id" varchar NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "phone" text,
  "normalized_phone" text,
  "email" text,
  "normalized_email" text,
  "birthday" date,
  "notes" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "customers_restaurant_id_idx"
  ON "customers" ("restaurant_id");

CREATE INDEX IF NOT EXISTS "customers_restaurant_name_idx"
  ON "customers" ("restaurant_id", "name");

CREATE UNIQUE INDEX IF NOT EXISTS "customers_restaurant_phone_uq"
  ON "customers" ("restaurant_id", "normalized_phone")
  WHERE "normalized_phone" IS NOT NULL AND "normalized_phone" <> '';

CREATE UNIQUE INDEX IF NOT EXISTS "customers_restaurant_email_uq"
  ON "customers" ("restaurant_id", "normalized_email")
  WHERE "normalized_email" IS NOT NULL AND "normalized_email" <> '';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'customers_restaurant_id_id_uq'
  ) THEN
    ALTER TABLE "customers"
      ADD CONSTRAINT "customers_restaurant_id_id_uq" UNIQUE ("restaurant_id", "id");
  END IF;
END $$;

ALTER TABLE "orders"
  ADD COLUMN IF NOT EXISTS "customer_id" varchar
  REFERENCES "customers"("id") ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS "orders_customer_id_idx"
  ON "orders" ("restaurant_id", "customer_id");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'orders_customer_tenant_fk'
  ) THEN
    ALTER TABLE "orders"
      ADD CONSTRAINT "orders_customer_tenant_fk"
      FOREIGN KEY ("restaurant_id", "customer_id")
      REFERENCES "customers" ("restaurant_id", "id")
      ON UPDATE NO ACTION
      ON DELETE NO ACTION
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
END $$;

COMMIT;
