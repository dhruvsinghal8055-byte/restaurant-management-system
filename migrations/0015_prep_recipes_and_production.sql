-- ============================================================================
-- Migration: 0015_prep_recipes_and_production.sql
-- Status: PREPARED FOR REVIEW (DO NOT APPLY WITHOUT APPROVAL)
-- Database: PostgreSQL
-- Description: Prep recipes (sub-recipes), ingredient BOM, atomic batch
--              production logs with yield variance & full batch traceability
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS "prep_recipes" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "restaurant_id" varchar NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "target_inventory_item_id" varchar NOT NULL REFERENCES "inventory_items"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "expected_yield" numeric(10, 2) NOT NULL CHECK ("expected_yield" > 0),
  "yield_unit" text NOT NULL,
  "shelf_life_days" integer CHECK ("shelf_life_days" IS NULL OR "shelf_life_days" >= 0),
  "notes" text,
  "is_active" boolean NOT NULL DEFAULT true,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "prep_recipes_restaurant_idx"
  ON "prep_recipes" ("restaurant_id");

CREATE UNIQUE INDEX IF NOT EXISTS "prep_recipes_target_item_uq"
  ON "prep_recipes" ("restaurant_id", "target_inventory_item_id");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'prep_recipes_restaurant_id_id_uq'
  ) THEN
    ALTER TABLE "prep_recipes"
      ADD CONSTRAINT "prep_recipes_restaurant_id_id_uq" UNIQUE ("restaurant_id", "id");
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'prep_recipes_target_item_tenant_fk'
  ) THEN
    ALTER TABLE "prep_recipes"
      ADD CONSTRAINT "prep_recipes_target_item_tenant_fk"
      FOREIGN KEY ("restaurant_id", "target_inventory_item_id")
      REFERENCES "inventory_items" ("restaurant_id", "id")
      ON UPDATE NO ACTION
      ON DELETE CASCADE
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "prep_recipe_ingredients" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "restaurant_id" varchar NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "prep_recipe_id" varchar NOT NULL REFERENCES "prep_recipes"("id") ON DELETE CASCADE,
  "inventory_item_id" varchar NOT NULL REFERENCES "inventory_items"("id") ON DELETE CASCADE,
  "quantity" numeric(10, 2) NOT NULL CHECK ("quantity" > 0),
  "unit" text NOT NULL,
  "notes" text,
  "created_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "prep_recipe_ingredients_recipe_idx"
  ON "prep_recipe_ingredients" ("prep_recipe_id");

CREATE UNIQUE INDEX IF NOT EXISTS "prep_recipe_ingredients_unique"
  ON "prep_recipe_ingredients" ("prep_recipe_id", "inventory_item_id");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'prep_recipe_ingredients_recipe_tenant_fk'
  ) THEN
    ALTER TABLE "prep_recipe_ingredients"
      ADD CONSTRAINT "prep_recipe_ingredients_recipe_tenant_fk"
      FOREIGN KEY ("restaurant_id", "prep_recipe_id")
      REFERENCES "prep_recipes" ("restaurant_id", "id")
      ON UPDATE NO ACTION
      ON DELETE CASCADE
      DEFERRABLE INITIALLY DEFERRED;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'prep_recipe_ingredients_item_tenant_fk'
  ) THEN
    ALTER TABLE "prep_recipe_ingredients"
      ADD CONSTRAINT "prep_recipe_ingredients_item_tenant_fk"
      FOREIGN KEY ("restaurant_id", "inventory_item_id")
      REFERENCES "inventory_items" ("restaurant_id", "id")
      ON UPDATE NO ACTION
      ON DELETE CASCADE
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "prep_production_logs" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "restaurant_id" varchar NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "prep_recipe_id" varchar NOT NULL REFERENCES "prep_recipes"("id") ON DELETE CASCADE,
  "target_inventory_item_id" varchar NOT NULL REFERENCES "inventory_items"("id") ON DELETE CASCADE,
  "resulting_transaction_id" varchar REFERENCES "inventory_transactions"("id") ON DELETE SET NULL,
  "resulting_batch_id" varchar REFERENCES "inventory_batches"("id") ON DELETE SET NULL,
  "produced_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "batch_number" text NOT NULL,
  "scale_factor" numeric(10, 2) NOT NULL DEFAULT '1.00' CHECK ("scale_factor" > 0),
  "expected_yield" numeric(10, 2) NOT NULL CHECK ("expected_yield" > 0),
  "actual_yield" numeric(10, 2) NOT NULL CHECK ("actual_yield" > 0),
  "yield_variance" numeric(10, 2) NOT NULL DEFAULT '0.00',
  "production_loss_qty" numeric(10, 2) NOT NULL DEFAULT '0.00' CHECK ("production_loss_qty" >= 0),
  "total_ingredient_cost" numeric(12, 2) NOT NULL DEFAULT '0.00' CHECK ("total_ingredient_cost" >= 0),
  "actual_unit_cost" numeric(10, 2) NOT NULL DEFAULT '0.00' CHECK ("actual_unit_cost" >= 0),
  "idempotency_key" text,
  "notes" text,
  "produced_at" timestamp NOT NULL DEFAULT now(),
  "created_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "prep_production_logs_restaurant_idx"
  ON "prep_production_logs" ("restaurant_id");

CREATE INDEX IF NOT EXISTS "prep_production_logs_recipe_idx"
  ON "prep_production_logs" ("prep_recipe_id");

CREATE UNIQUE INDEX IF NOT EXISTS "prep_production_logs_idempotency_idx"
  ON "prep_production_logs" ("restaurant_id", "idempotency_key")
  WHERE "idempotency_key" IS NOT NULL;

CREATE TABLE IF NOT EXISTS "prep_production_ingredients" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "restaurant_id" varchar NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "prep_production_log_id" varchar NOT NULL REFERENCES "prep_production_logs"("id") ON DELETE CASCADE,
  "inventory_item_id" varchar NOT NULL REFERENCES "inventory_items"("id") ON DELETE CASCADE,
  "inventory_transaction_id" varchar REFERENCES "inventory_transactions"("id") ON DELETE SET NULL,
  "quantity_consumed" numeric(10, 2) NOT NULL CHECK ("quantity_consumed" > 0),
  "unit" text NOT NULL,
  "unit_cost" numeric(10, 2) NOT NULL CHECK ("unit_cost" >= 0),
  "total_cost" numeric(12, 2) NOT NULL CHECK ("total_cost" >= 0),
  "source_batch_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "created_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "prep_production_ingredients_log_idx"
  ON "prep_production_ingredients" ("prep_production_log_id");

COMMIT;
