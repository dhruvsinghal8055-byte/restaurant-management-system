-- ============================================================================
-- Migration: 0009_waiter_assignments_and_service_requests.sql
-- Status: PREPARED FOR REVIEW (DO NOT APPLY WITHOUT APPROVAL)
-- Database: PostgreSQL
-- Description: Nullable waiter assignment on dining_tables and tenant-scoped
--              service_requests table with concurrent-safe cross-tenant DB triggers
-- ============================================================================

BEGIN;

-- 1. Add nullable assigned_server_id to dining_tables
ALTER TABLE "dining_tables"
  ADD COLUMN IF NOT EXISTS "assigned_server_id" varchar
  REFERENCES "users"("id") ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS "dining_tables_assigned_server_idx"
  ON "dining_tables" ("restaurant_id", "assigned_server_id");

-- 2. Create tenant-scoped service_requests table
CREATE TABLE IF NOT EXISTS "service_requests" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "restaurant_id" varchar NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "table_id" varchar REFERENCES "dining_tables"("id") ON DELETE SET NULL,
  "order_id" varchar REFERENCES "orders"("id") ON DELETE SET NULL,
  "qr_token_id" varchar REFERENCES "qr_tokens"("id") ON DELETE SET NULL,
  "request_type" text NOT NULL CHECK ("request_type" IN ('waiter_call', 'bill_request', 'water_cutlery', 'assistance')),
  "status" text NOT NULL DEFAULT 'open' CHECK ("status" IN ('open', 'acknowledged', 'resolved', 'cancelled')),
  "source" text NOT NULL DEFAULT 'qr' CHECK ("source" IN ('qr', 'pos')),
  "customer_name" text,
  "notes" text,
  "assigned_to" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "acknowledged_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "acknowledged_at" timestamp,
  "resolved_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "resolved_at" timestamp,
  "resolution_notes" text,
  "cancelled_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "cancelled_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "service_requests_restaurant_id_idx"
  ON "service_requests" ("restaurant_id");

CREATE INDEX IF NOT EXISTS "service_requests_restaurant_status_idx"
  ON "service_requests" ("restaurant_id", "status");

CREATE INDEX IF NOT EXISTS "service_requests_table_id_idx"
  ON "service_requests" ("table_id");

CREATE INDEX IF NOT EXISTS "service_requests_assigned_to_idx"
  ON "service_requests" ("restaurant_id", "assigned_to");

-- 2b. Composite unique indexes + deferred composite FKs to close concurrent
-- parent-tenant-move vs service_requests-insert MVCC races
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'dining_tables_restaurant_id_id_uq'
  ) THEN
    ALTER TABLE "dining_tables"
      ADD CONSTRAINT "dining_tables_restaurant_id_id_uq" UNIQUE ("restaurant_id", "id");
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'orders_restaurant_id_id_uq'
  ) THEN
    ALTER TABLE "orders"
      ADD CONSTRAINT "orders_restaurant_id_id_uq" UNIQUE ("restaurant_id", "id");
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'qr_tokens_restaurant_id_id_uq'
  ) THEN
    ALTER TABLE "qr_tokens"
      ADD CONSTRAINT "qr_tokens_restaurant_id_id_uq" UNIQUE ("restaurant_id", "id");
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'service_requests_table_tenant_fk'
  ) THEN
    ALTER TABLE "service_requests"
      ADD CONSTRAINT "service_requests_table_tenant_fk"
      FOREIGN KEY ("restaurant_id", "table_id")
      REFERENCES "dining_tables" ("restaurant_id", "id")
      ON UPDATE NO ACTION
      ON DELETE NO ACTION
      DEFERRABLE INITIALLY DEFERRED;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'service_requests_order_tenant_fk'
  ) THEN
    ALTER TABLE "service_requests"
      ADD CONSTRAINT "service_requests_order_tenant_fk"
      FOREIGN KEY ("restaurant_id", "order_id")
      REFERENCES "orders" ("restaurant_id", "id")
      ON UPDATE NO ACTION
      ON DELETE NO ACTION
      DEFERRABLE INITIALLY DEFERRED;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'service_requests_qr_token_tenant_fk'
  ) THEN
    ALTER TABLE "service_requests"
      ADD CONSTRAINT "service_requests_qr_token_tenant_fk"
      FOREIGN KEY ("restaurant_id", "qr_token_id")
      REFERENCES "qr_tokens" ("restaurant_id", "id")
      ON UPDATE NO ACTION
      ON DELETE NO ACTION
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
END $$;

-- 3. Enforce same-restaurant active floor staff integrity on dining_tables.assigned_server_id
-- Locks in canonical order (users -> restaurant_users -> roles) using FOR SHARE
-- to prevent concurrent deactivation/role-change races and avoid lock-order inversions.
CREATE OR REPLACE FUNCTION "enforce_dining_table_server_tenant_integrity"()
RETURNS TRIGGER AS $$
DECLARE
  v_role_id varchar;
BEGIN
  IF NEW."assigned_server_id" IS NOT NULL THEN
    PERFORM 1 FROM "users" u
    WHERE u."id" = NEW."assigned_server_id"
      AND COALESCE(u."is_active", true) = true
    FOR SHARE OF u;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'assigned_server_id must reference an active floor staff member of the same restaurant';
    END IF;

    SELECT ru."role_id" INTO v_role_id
    FROM "restaurant_users" ru
    WHERE ru."restaurant_id" = NEW."restaurant_id"
      AND ru."user_id" = NEW."assigned_server_id"
      AND COALESCE(ru."is_active", true) = true
    FOR SHARE OF ru;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'assigned_server_id must reference an active floor staff member of the same restaurant';
    END IF;

    PERFORM 1 FROM "roles" r
    WHERE r."id" = v_role_id
      AND r."restaurant_id" = NEW."restaurant_id"
      AND LOWER(r."name") IN ('server', 'manager', 'admin')
    FOR SHARE OF r;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'assigned_server_id must reference an active floor staff member of the same restaurant';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "trg_dining_tables_server_tenant_integrity" ON "dining_tables";
CREATE TRIGGER "trg_dining_tables_server_tenant_integrity"
  BEFORE INSERT OR UPDATE OF "restaurant_id", "assigned_server_id" ON "dining_tables"
  FOR EACH ROW
  EXECUTE FUNCTION "enforce_dining_table_server_tenant_integrity"();

-- 4. Enforce cross-restaurant isolation on service_requests child & staff references
-- Locks in canonical order (dining_tables -> orders -> qr_tokens -> users -> restaurant_users)
-- and preserves historical audit-user references on unrelated updates.
CREATE OR REPLACE FUNCTION "enforce_service_request_tenant_integrity"()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW."table_id" IS NOT NULL THEN
    PERFORM 1 FROM "dining_tables" dt
    WHERE dt."id" = NEW."table_id" AND dt."restaurant_id" = NEW."restaurant_id"
    FOR SHARE OF dt;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'service_requests.table_id must belong to the same restaurant';
    END IF;
  END IF;

  IF NEW."order_id" IS NOT NULL THEN
    PERFORM 1 FROM "orders" o
    WHERE o."id" = NEW."order_id" AND o."restaurant_id" = NEW."restaurant_id"
    FOR SHARE OF o;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'service_requests.order_id must belong to the same restaurant';
    END IF;
  END IF;

  IF NEW."qr_token_id" IS NOT NULL THEN
    PERFORM 1 FROM "qr_tokens" qt
    WHERE qt."id" = NEW."qr_token_id" AND qt."restaurant_id" = NEW."restaurant_id"
    FOR SHARE OF qt;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'service_requests.qr_token_id must belong to the same restaurant';
    END IF;
  END IF;

  IF NEW."assigned_to" IS NOT NULL THEN
    PERFORM 1 FROM "users" u
    WHERE u."id" = NEW."assigned_to"
      AND COALESCE(u."is_active", true) = true
    FOR SHARE OF u;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'service_requests.assigned_to must reference an active staff member of the same restaurant';
    END IF;

    PERFORM 1 FROM "restaurant_users" ru
    WHERE ru."restaurant_id" = NEW."restaurant_id"
      AND ru."user_id" = NEW."assigned_to"
      AND COALESCE(ru."is_active", true) = true
    FOR SHARE OF ru;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'service_requests.assigned_to must reference an active staff member of the same restaurant';
    END IF;
  END IF;

  IF NEW."acknowledged_by" IS NOT NULL AND (
    TG_OP = 'INSERT'
    OR NEW."acknowledged_by" IS DISTINCT FROM OLD."acknowledged_by"
    OR NEW."restaurant_id" IS DISTINCT FROM OLD."restaurant_id"
  ) THEN
    PERFORM 1 FROM "restaurant_users" ru
    WHERE ru."restaurant_id" = NEW."restaurant_id" AND ru."user_id" = NEW."acknowledged_by"
    FOR SHARE OF ru;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'service_requests.acknowledged_by must belong to the same restaurant';
    END IF;
  END IF;

  IF NEW."resolved_by" IS NOT NULL AND (
    TG_OP = 'INSERT'
    OR NEW."resolved_by" IS DISTINCT FROM OLD."resolved_by"
    OR NEW."restaurant_id" IS DISTINCT FROM OLD."restaurant_id"
  ) THEN
    PERFORM 1 FROM "restaurant_users" ru
    WHERE ru."restaurant_id" = NEW."restaurant_id" AND ru."user_id" = NEW."resolved_by"
    FOR SHARE OF ru;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'service_requests.resolved_by must belong to the same restaurant';
    END IF;
  END IF;

  IF NEW."cancelled_by" IS NOT NULL AND (
    TG_OP = 'INSERT'
    OR NEW."cancelled_by" IS DISTINCT FROM OLD."cancelled_by"
    OR NEW."restaurant_id" IS DISTINCT FROM OLD."restaurant_id"
  ) THEN
    PERFORM 1 FROM "restaurant_users" ru
    WHERE ru."restaurant_id" = NEW."restaurant_id" AND ru."user_id" = NEW."cancelled_by"
    FOR SHARE OF ru;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'service_requests.cancelled_by must belong to the same restaurant';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "trg_service_requests_tenant_integrity" ON "service_requests";
CREATE TRIGGER "trg_service_requests_tenant_integrity"
  BEFORE INSERT OR UPDATE ON "service_requests"
  FOR EACH ROW
  EXECUTE FUNCTION "enforce_service_request_tenant_integrity"();

-- 5. Automatically clear stale waiter assignments when membership is removed, moved, deactivated, or role changes.
-- Locks service_requests before dining_tables in deterministic id order; preserves historical audit-user columns.
CREATE OR REPLACE FUNCTION "cleanup_waiter_assignments_on_membership_change"()
RETURNS TRIGGER AS $$
DECLARE
  v_old_has_active_membership boolean := false;
  v_old_has_floor_membership boolean := false;
  v_new_is_eligible boolean := false;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT EXISTS (
      SELECT 1 FROM "restaurant_users" ru
      WHERE ru."restaurant_id" = OLD."restaurant_id"
        AND ru."user_id" = OLD."user_id"
        AND COALESCE(ru."is_active", true) = true
    ) INTO v_old_has_active_membership;

    IF NOT v_old_has_active_membership THEN
      UPDATE "service_requests" sr
      SET "assigned_to" = NULL, "updated_at" = now()
      WHERE sr."id" IN (
        SELECT s."id" FROM "service_requests" s
        WHERE s."restaurant_id" = OLD."restaurant_id"
          AND s."assigned_to" = OLD."user_id"
          AND s."status" IN ('open', 'acknowledged')
        ORDER BY s."id"
        FOR UPDATE
      );
    END IF;

    SELECT EXISTS (
      SELECT 1 FROM "restaurant_users" ru
      JOIN "roles" r ON r."id" = ru."role_id"
      WHERE ru."restaurant_id" = OLD."restaurant_id"
        AND ru."user_id" = OLD."user_id"
        AND r."restaurant_id" = OLD."restaurant_id"
        AND COALESCE(ru."is_active", true) = true
        AND LOWER(r."name") IN ('server', 'manager', 'admin')
    ) INTO v_old_has_floor_membership;

    IF NOT v_old_has_floor_membership THEN
      UPDATE "dining_tables" dt
      SET "assigned_server_id" = NULL, "updated_at" = now()
      WHERE dt."id" IN (
        SELECT d."id" FROM "dining_tables" d
        WHERE d."restaurant_id" = OLD."restaurant_id"
          AND d."assigned_server_id" = OLD."user_id"
        ORDER BY d."id"
        FOR UPDATE
      );
    END IF;

    RETURN OLD;
  END IF;

  -- If membership moved across restaurants, clean up OLD.restaurant_id first
  IF OLD."restaurant_id" IS DISTINCT FROM NEW."restaurant_id" THEN
    SELECT EXISTS (
      SELECT 1 FROM "restaurant_users" ru
      WHERE ru."restaurant_id" = OLD."restaurant_id"
        AND ru."user_id" = OLD."user_id"
        AND COALESCE(ru."is_active", true) = true
    ) INTO v_old_has_active_membership;

    IF NOT v_old_has_active_membership THEN
      UPDATE "service_requests" sr
      SET "assigned_to" = NULL, "updated_at" = now()
      WHERE sr."id" IN (
        SELECT s."id" FROM "service_requests" s
        WHERE s."restaurant_id" = OLD."restaurant_id"
          AND s."assigned_to" = OLD."user_id"
          AND s."status" IN ('open', 'acknowledged')
        ORDER BY s."id"
        FOR UPDATE
      );
    END IF;

    SELECT EXISTS (
      SELECT 1 FROM "restaurant_users" ru
      JOIN "roles" r ON r."id" = ru."role_id"
      WHERE ru."restaurant_id" = OLD."restaurant_id"
        AND ru."user_id" = OLD."user_id"
        AND r."restaurant_id" = OLD."restaurant_id"
        AND COALESCE(ru."is_active", true) = true
        AND LOWER(r."name") IN ('server', 'manager', 'admin')
    ) INTO v_old_has_floor_membership;

    IF NOT v_old_has_floor_membership THEN
      UPDATE "dining_tables" dt
      SET "assigned_server_id" = NULL, "updated_at" = now()
      WHERE dt."id" IN (
        SELECT d."id" FROM "dining_tables" d
        WHERE d."restaurant_id" = OLD."restaurant_id"
          AND d."assigned_server_id" = OLD."user_id"
        ORDER BY d."id"
        FOR UPDATE
      );
    END IF;
  END IF;

  IF COALESCE(NEW."is_active", true) = false
     AND (COALESCE(OLD."is_active", true) = true OR OLD."restaurant_id" IS DISTINCT FROM NEW."restaurant_id") THEN
    UPDATE "service_requests" sr
    SET "assigned_to" = NULL, "updated_at" = now()
    WHERE sr."id" IN (
      SELECT s."id" FROM "service_requests" s
      WHERE s."restaurant_id" = NEW."restaurant_id"
        AND s."assigned_to" = NEW."user_id"
        AND s."status" IN ('open', 'acknowledged')
      ORDER BY s."id"
      FOR UPDATE
    );
  END IF;

  IF COALESCE(NEW."is_active", true) = true THEN
    SELECT EXISTS (
      SELECT 1 FROM "roles" r
      WHERE r."id" = NEW."role_id"
        AND r."restaurant_id" = NEW."restaurant_id"
        AND LOWER(r."name") IN ('server', 'manager', 'admin')
    ) INTO v_new_is_eligible;
  END IF;

  IF NOT v_new_is_eligible
     AND (
       COALESCE(OLD."is_active", true) = true
       OR OLD."role_id" IS DISTINCT FROM NEW."role_id"
       OR OLD."restaurant_id" IS DISTINCT FROM NEW."restaurant_id"
     ) THEN
    UPDATE "dining_tables" dt
    SET "assigned_server_id" = NULL, "updated_at" = now()
    WHERE dt."id" IN (
      SELECT d."id" FROM "dining_tables" d
      WHERE d."restaurant_id" = NEW."restaurant_id"
        AND d."assigned_server_id" = NEW."user_id"
      ORDER BY d."id"
      FOR UPDATE
    );
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "trg_restaurant_users_cleanup_waiter_assignments" ON "restaurant_users";
CREATE TRIGGER "trg_restaurant_users_cleanup_waiter_assignments"
  AFTER UPDATE OF "is_active", "role_id", "restaurant_id" OR DELETE ON "restaurant_users"
  FOR EACH ROW
  EXECUTE FUNCTION "cleanup_waiter_assignments_on_membership_change"();

CREATE OR REPLACE FUNCTION "cleanup_waiter_assignments_on_user_deactivation"()
RETURNS TRIGGER AS $$
BEGIN
  IF COALESCE(NEW."is_active", true) = false AND COALESCE(OLD."is_active", true) = true THEN
    UPDATE "service_requests" sr
    SET "assigned_to" = NULL, "updated_at" = now()
    WHERE sr."id" IN (
      SELECT s."id" FROM "service_requests" s
      WHERE s."assigned_to" = NEW."id"
        AND s."status" IN ('open', 'acknowledged')
        AND s."restaurant_id" IN (
          SELECT ru."restaurant_id" FROM "restaurant_users" ru
          WHERE ru."user_id" = NEW."id"
        )
      ORDER BY s."id"
      FOR UPDATE
    );

    UPDATE "dining_tables" dt
    SET "assigned_server_id" = NULL, "updated_at" = now()
    WHERE dt."id" IN (
      SELECT d."id" FROM "dining_tables" d
      WHERE d."assigned_server_id" = NEW."id"
        AND d."restaurant_id" IN (
          SELECT ru."restaurant_id" FROM "restaurant_users" ru
          WHERE ru."user_id" = NEW."id"
        )
      ORDER BY d."id"
      FOR UPDATE
    );
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "trg_users_cleanup_waiter_assignments" ON "users";
CREATE TRIGGER "trg_users_cleanup_waiter_assignments"
  AFTER UPDATE OF "is_active" ON "users"
  FOR EACH ROW
  EXECUTE FUNCTION "cleanup_waiter_assignments_on_user_deactivation"();

-- 6. Prevent parent restaurant_id mutation if referenced by service_requests
CREATE OR REPLACE FUNCTION "prevent_parent_restaurant_reassignment_for_service_requests"()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD."restaurant_id" IS DISTINCT FROM NEW."restaurant_id" THEN
    IF TG_TABLE_NAME = 'dining_tables' AND EXISTS (
      SELECT 1 FROM "service_requests" sr WHERE sr."table_id" = OLD."id"
    ) THEN
      RAISE EXCEPTION 'Cannot change dining_tables.restaurant_id while referenced by service_requests';
    ELSIF TG_TABLE_NAME = 'orders' AND EXISTS (
      SELECT 1 FROM "service_requests" sr WHERE sr."order_id" = OLD."id"
    ) THEN
      RAISE EXCEPTION 'Cannot change orders.restaurant_id while referenced by service_requests';
    ELSIF TG_TABLE_NAME = 'qr_tokens' AND EXISTS (
      SELECT 1 FROM "service_requests" sr WHERE sr."qr_token_id" = OLD."id"
    ) THEN
      RAISE EXCEPTION 'Cannot change qr_tokens.restaurant_id while referenced by service_requests';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "trg_dining_tables_prevent_tenant_move" ON "dining_tables";
CREATE TRIGGER "trg_dining_tables_prevent_tenant_move"
  BEFORE UPDATE OF "restaurant_id" ON "dining_tables"
  FOR EACH ROW
  EXECUTE FUNCTION "prevent_parent_restaurant_reassignment_for_service_requests"();

DROP TRIGGER IF EXISTS "trg_orders_prevent_tenant_move" ON "orders";
CREATE TRIGGER "trg_orders_prevent_tenant_move"
  BEFORE UPDATE OF "restaurant_id" ON "orders"
  FOR EACH ROW
  EXECUTE FUNCTION "prevent_parent_restaurant_reassignment_for_service_requests"();

DROP TRIGGER IF EXISTS "trg_qr_tokens_prevent_tenant_move" ON "qr_tokens";
CREATE TRIGGER "trg_qr_tokens_prevent_tenant_move"
  BEFORE UPDATE OF "restaurant_id" ON "qr_tokens"
  FOR EACH ROW
  EXECUTE FUNCTION "prevent_parent_restaurant_reassignment_for_service_requests"();

COMMIT;
