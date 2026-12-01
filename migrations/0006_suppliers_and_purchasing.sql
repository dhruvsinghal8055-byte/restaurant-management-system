-- ============================================================================
-- Migration: 0006_suppliers_and_purchasing.sql
-- Status: PREPARED FOR REVIEW (DO NOT APPLY WITHOUT APPROVAL)
-- Database: PostgreSQL
-- Description: Suppliers, inventory supplier linkage, purchase orders & receiving
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS "suppliers" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "restaurant_id" varchar NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "contact_name" text,
  "email" text,
  "phone" text,
  "address" text,
  "payment_terms" text,
  "notes" text,
  "is_active" boolean NOT NULL DEFAULT true,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "suppliers_restaurant_id_idx"
  ON "suppliers" ("restaurant_id");

CREATE INDEX IF NOT EXISTS "suppliers_is_active_idx"
  ON "suppliers" ("restaurant_id", "is_active");

ALTER TABLE "inventory_items"
  ADD COLUMN IF NOT EXISTS "supplier_id" varchar REFERENCES "suppliers"("id") ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS "inventory_items_supplier_id_idx"
  ON "inventory_items" ("supplier_id");

CREATE TABLE IF NOT EXISTS "purchase_orders" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "restaurant_id" varchar NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "supplier_id" varchar NOT NULL REFERENCES "suppliers"("id") ON DELETE RESTRICT,
  "po_number" text NOT NULL,
  "status" text NOT NULL DEFAULT 'draft',
  "currency" varchar(3) NOT NULL DEFAULT 'USD',
  "subtotal" numeric(12, 2) NOT NULL DEFAULT '0.00',
  "tax_amount" numeric(12, 2) NOT NULL DEFAULT '0.00',
  "total" numeric(12, 2) NOT NULL DEFAULT '0.00',
  "expected_delivery_date" timestamp,
  "submitted_at" timestamp,
  "received_at" timestamp,
  "cancelled_at" timestamp,
  "notes" text,
  "created_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "purchase_orders_restaurant_id_idx"
  ON "purchase_orders" ("restaurant_id");

CREATE INDEX IF NOT EXISTS "purchase_orders_supplier_id_idx"
  ON "purchase_orders" ("supplier_id");

CREATE INDEX IF NOT EXISTS "purchase_orders_status_idx"
  ON "purchase_orders" ("restaurant_id", "status");

CREATE UNIQUE INDEX IF NOT EXISTS "purchase_orders_restaurant_po_number_idx"
  ON "purchase_orders" ("restaurant_id", "po_number");

CREATE TABLE IF NOT EXISTS "purchase_order_items" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "purchase_order_id" varchar NOT NULL REFERENCES "purchase_orders"("id") ON DELETE CASCADE,
  "inventory_item_id" varchar NOT NULL REFERENCES "inventory_items"("id") ON DELETE RESTRICT,
  "item_name" text NOT NULL,
  "unit" text NOT NULL,
  "quantity_ordered" numeric(10, 2) NOT NULL,
  "quantity_received" numeric(10, 2) NOT NULL DEFAULT '0.00',
  "unit_cost" numeric(10, 2) NOT NULL,
  "total_cost" numeric(12, 2) NOT NULL,
  "notes" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "purchase_order_items_po_id_idx"
  ON "purchase_order_items" ("purchase_order_id");

CREATE INDEX IF NOT EXISTS "purchase_order_items_inventory_item_id_idx"
  ON "purchase_order_items" ("inventory_item_id");

CREATE TABLE IF NOT EXISTS "purchase_order_receipts" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "restaurant_id" varchar NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "purchase_order_id" varchar NOT NULL REFERENCES "purchase_orders"("id") ON DELETE CASCADE,
  "idempotency_key" text,
  "received_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "notes" text,
  "items" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "created_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "purchase_order_receipts_restaurant_id_idx"
  ON "purchase_order_receipts" ("restaurant_id");

CREATE INDEX IF NOT EXISTS "purchase_order_receipts_po_id_idx"
  ON "purchase_order_receipts" ("purchase_order_id");

CREATE UNIQUE INDEX IF NOT EXISTS "purchase_order_receipts_idempotency_idx"
  ON "purchase_order_receipts" ("restaurant_id", "idempotency_key")
  WHERE "idempotency_key" IS NOT NULL;

COMMIT;
