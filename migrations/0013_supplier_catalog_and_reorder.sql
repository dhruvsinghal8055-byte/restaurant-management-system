-- ============================================================================
-- Migration: 0013_supplier_catalog_and_reorder.sql
-- Status: PREPARED FOR REVIEW (DO NOT APPLY WITHOUT APPROVAL)
-- Database: PostgreSQL
-- Description: Multi-supplier catalog per inventory item (vendor SKU,
--              contracted unit price, MOQ, lead time, preferred supplier)
-- ============================================================================

BEGIN;

-- Composite uniqueness on parent tables for tenant-scoped foreign keys
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'suppliers_restaurant_id_id_uq'
  ) THEN
    ALTER TABLE "suppliers"
      ADD CONSTRAINT "suppliers_restaurant_id_id_uq" UNIQUE ("restaurant_id", "id");
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'inventory_items_restaurant_id_id_uq'
  ) THEN
    ALTER TABLE "inventory_items"
      ADD CONSTRAINT "inventory_items_restaurant_id_id_uq" UNIQUE ("restaurant_id", "id");
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "supplier_items" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "restaurant_id" varchar NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "supplier_id" varchar NOT NULL REFERENCES "suppliers"("id") ON DELETE CASCADE,
  "inventory_item_id" varchar NOT NULL REFERENCES "inventory_items"("id") ON DELETE CASCADE,
  "vendor_sku" text,
  "unit_price" numeric(10, 2) NOT NULL CHECK ("unit_price" >= 0),
  "min_order_qty" numeric(10, 2) NOT NULL DEFAULT '1.00' CHECK ("min_order_qty" > 0),
  "lead_time_days" integer NOT NULL DEFAULT 1 CHECK ("lead_time_days" >= 0),
  "is_preferred" boolean NOT NULL DEFAULT false,
  "is_active" boolean NOT NULL DEFAULT true,
  "notes" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "supplier_items_restaurant_id_idx"
  ON "supplier_items" ("restaurant_id");

CREATE INDEX IF NOT EXISTS "supplier_items_inventory_item_idx"
  ON "supplier_items" ("restaurant_id", "inventory_item_id");

CREATE INDEX IF NOT EXISTS "supplier_items_supplier_idx"
  ON "supplier_items" ("restaurant_id", "supplier_id");

CREATE UNIQUE INDEX IF NOT EXISTS "supplier_items_unique_pair"
  ON "supplier_items" ("restaurant_id", "supplier_id", "inventory_item_id");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'supplier_items_supplier_tenant_fk'
  ) THEN
    ALTER TABLE "supplier_items"
      ADD CONSTRAINT "supplier_items_supplier_tenant_fk"
      FOREIGN KEY ("restaurant_id", "supplier_id")
      REFERENCES "suppliers" ("restaurant_id", "id")
      ON UPDATE NO ACTION
      ON DELETE CASCADE
      DEFERRABLE INITIALLY DEFERRED;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'supplier_items_inventory_tenant_fk'
  ) THEN
    ALTER TABLE "supplier_items"
      ADD CONSTRAINT "supplier_items_inventory_tenant_fk"
      FOREIGN KEY ("restaurant_id", "inventory_item_id")
      REFERENCES "inventory_items" ("restaurant_id", "id")
      ON UPDATE NO ACTION
      ON DELETE CASCADE
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
END $$;

COMMIT;
