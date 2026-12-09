-- ============================================================================
-- Migration: 0016_inventory_controls_and_procurement_analytics.sql
-- Status: PREPARED FOR REVIEW (DO NOT APPLY WITHOUT APPROVAL)
-- Database: PostgreSQL
-- Description: Restaurant stock guard settings (low-stock warning, out-of-stock
--              blocking, auto-86), menu_items.auto_disabled_by_stock,
--              invoice-vs-receipt variance tracking, and dry-run PO dispatches
-- ============================================================================

BEGIN;

ALTER TABLE "menu_items"
  ADD COLUMN IF NOT EXISTS "auto_disabled_by_stock" boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS "inventory_control_settings" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "restaurant_id" varchar NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "low_stock_warning_enabled" boolean NOT NULL DEFAULT false,
  "out_of_stock_blocking_enabled" boolean NOT NULL DEFAULT false,
  "auto_86_enabled" boolean NOT NULL DEFAULT false,
  "updated_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "inventory_control_settings_restaurant_uq"
  ON "inventory_control_settings" ("restaurant_id");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'purchase_orders_restaurant_id_id_uq'
  ) THEN
    ALTER TABLE "purchase_orders"
      ADD CONSTRAINT "purchase_orders_restaurant_id_id_uq" UNIQUE ("restaurant_id", "id");
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "purchase_order_invoices" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "restaurant_id" varchar NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "purchase_order_id" varchar NOT NULL REFERENCES "purchase_orders"("id") ON DELETE CASCADE,
  "invoice_number" text NOT NULL,
  "invoice_date" timestamp NOT NULL DEFAULT now(),
  "billed_subtotal" numeric(12, 2) NOT NULL CHECK ("billed_subtotal" >= 0),
  "received_value" numeric(12, 2) NOT NULL CHECK ("received_value" >= 0),
  "quantity_variance" numeric(10, 2) NOT NULL DEFAULT '0.00',
  "price_variance" numeric(12, 2) NOT NULL DEFAULT '0.00',
  "line_items" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "review_status" text NOT NULL DEFAULT 'pending' CHECK ("review_status" IN ('pending', 'approved', 'disputed', 'resolved')),
  "review_notes" text,
  "reviewed_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "reviewed_at" timestamp,
  "created_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "purchase_order_invoices_restaurant_idx"
  ON "purchase_order_invoices" ("restaurant_id");

CREATE INDEX IF NOT EXISTS "purchase_order_invoices_po_idx"
  ON "purchase_order_invoices" ("purchase_order_id");

CREATE UNIQUE INDEX IF NOT EXISTS "purchase_order_invoices_unique_num"
  ON "purchase_order_invoices" ("restaurant_id", "purchase_order_id", "invoice_number");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'purchase_order_invoices_po_tenant_fk'
  ) THEN
    ALTER TABLE "purchase_order_invoices"
      ADD CONSTRAINT "purchase_order_invoices_po_tenant_fk"
      FOREIGN KEY ("restaurant_id", "purchase_order_id")
      REFERENCES "purchase_orders" ("restaurant_id", "id")
      ON UPDATE NO ACTION
      ON DELETE CASCADE
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "purchase_order_dispatches" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "restaurant_id" varchar NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "purchase_order_id" varchar NOT NULL REFERENCES "purchase_orders"("id") ON DELETE CASCADE,
  "channel" text NOT NULL CHECK ("channel" IN ('printable', 'dry_run_email', 'dry_run_whatsapp')),
  "recipient" text,
  "status" text NOT NULL DEFAULT 'simulated' CHECK ("status" IN ('simulated', 'printed')),
  "reference_code" text NOT NULL,
  "dispatched_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "notes" text,
  "dispatched_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "purchase_order_dispatches_restaurant_idx"
  ON "purchase_order_dispatches" ("restaurant_id");

CREATE INDEX IF NOT EXISTS "purchase_order_dispatches_po_idx"
  ON "purchase_order_dispatches" ("purchase_order_id");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'purchase_order_dispatches_po_tenant_fk'
  ) THEN
    ALTER TABLE "purchase_order_dispatches"
      ADD CONSTRAINT "purchase_order_dispatches_po_tenant_fk"
      FOREIGN KEY ("restaurant_id", "purchase_order_id")
      REFERENCES "purchase_orders" ("restaurant_id", "id")
      ON UPDATE NO ACTION
      ON DELETE CASCADE
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
END $$;

COMMIT;
