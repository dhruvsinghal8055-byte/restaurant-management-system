-- ============================================================================
-- Migration: 0014_inventory_batches_and_expiry.sql
-- Status: PREPARED FOR REVIEW (DO NOT APPLY WITHOUT APPROVAL)
-- Database: PostgreSQL
-- Description: Inventory batches/lots, expiry tracking, FEFO batch movement
--              ledger, and nullable batch links on transactions & waste logs
-- ============================================================================

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'inventory_items_restaurant_id_id_uq'
  ) THEN
    ALTER TABLE "inventory_items"
      ADD CONSTRAINT "inventory_items_restaurant_id_id_uq" UNIQUE ("restaurant_id", "id");
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "inventory_batches" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "restaurant_id" varchar NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "inventory_item_id" varchar NOT NULL REFERENCES "inventory_items"("id") ON DELETE CASCADE,
  "supplier_id" varchar REFERENCES "suppliers"("id") ON DELETE SET NULL,
  "purchase_order_id" varchar REFERENCES "purchase_orders"("id") ON DELETE SET NULL,
  "purchase_order_receipt_id" varchar REFERENCES "purchase_order_receipts"("id") ON DELETE SET NULL,
  "batch_number" text NOT NULL,
  "received_quantity" numeric(10, 2) NOT NULL CHECK ("received_quantity" > 0),
  "remaining_quantity" numeric(10, 2) NOT NULL CHECK ("remaining_quantity" >= 0),
  "unit_cost" numeric(10, 2) NOT NULL DEFAULT '0.00' CHECK ("unit_cost" >= 0),
  "received_at" timestamp NOT NULL DEFAULT now(),
  "expiry_date" timestamp,
  "notes" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "inventory_batches_restaurant_item_idx"
  ON "inventory_batches" ("restaurant_id", "inventory_item_id");

CREATE INDEX IF NOT EXISTS "inventory_batches_fefo_idx"
  ON "inventory_batches" ("restaurant_id", "inventory_item_id", "expiry_date", "received_at");

CREATE INDEX IF NOT EXISTS "inventory_batches_po_idx"
  ON "inventory_batches" ("purchase_order_id");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'inventory_batches_restaurant_id_id_uq'
  ) THEN
    ALTER TABLE "inventory_batches"
      ADD CONSTRAINT "inventory_batches_restaurant_id_id_uq" UNIQUE ("restaurant_id", "id");
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'inventory_batches_item_tenant_fk'
  ) THEN
    ALTER TABLE "inventory_batches"
      ADD CONSTRAINT "inventory_batches_item_tenant_fk"
      FOREIGN KEY ("restaurant_id", "inventory_item_id")
      REFERENCES "inventory_items" ("restaurant_id", "id")
      ON UPDATE NO ACTION
      ON DELETE CASCADE
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "inventory_batch_movements" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "restaurant_id" varchar NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "batch_id" varchar NOT NULL REFERENCES "inventory_batches"("id") ON DELETE CASCADE,
  "inventory_item_id" varchar NOT NULL REFERENCES "inventory_items"("id") ON DELETE CASCADE,
  "inventory_transaction_id" varchar REFERENCES "inventory_transactions"("id") ON DELETE SET NULL,
  "order_id" varchar REFERENCES "orders"("id") ON DELETE SET NULL,
  "waste_log_id" varchar REFERENCES "inventory_waste_logs"("id") ON DELETE SET NULL,
  "movement_type" text NOT NULL CHECK ("movement_type" IN ('receive', 'deduct', 'restore', 'waste', 'adjustment')),
  "quantity" numeric(10, 2) NOT NULL,
  "previous_remaining" numeric(10, 2) NOT NULL,
  "new_remaining" numeric(10, 2) NOT NULL CHECK ("new_remaining" >= 0),
  "notes" text,
  "created_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "inventory_batch_movements_batch_idx"
  ON "inventory_batch_movements" ("restaurant_id", "batch_id");

CREATE INDEX IF NOT EXISTS "inventory_batch_movements_order_idx"
  ON "inventory_batch_movements" ("restaurant_id", "order_id");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'inventory_batch_movements_batch_tenant_fk'
  ) THEN
    ALTER TABLE "inventory_batch_movements"
      ADD CONSTRAINT "inventory_batch_movements_batch_tenant_fk"
      FOREIGN KEY ("restaurant_id", "batch_id")
      REFERENCES "inventory_batches" ("restaurant_id", "id")
      ON UPDATE NO ACTION
      ON DELETE CASCADE
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
END $$;

ALTER TABLE "inventory_transactions"
  ADD COLUMN IF NOT EXISTS "batch_id" varchar REFERENCES "inventory_batches"("id") ON DELETE SET NULL;

ALTER TABLE "inventory_waste_logs"
  ADD COLUMN IF NOT EXISTS "batch_id" varchar REFERENCES "inventory_batches"("id") ON DELETE SET NULL;

COMMIT;
