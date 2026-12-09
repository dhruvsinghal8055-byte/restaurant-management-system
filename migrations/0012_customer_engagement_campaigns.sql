-- ============================================================================
-- Migration: 0012_customer_engagement_campaigns.sql
-- Status: PREPARED FOR REVIEW (DO NOT APPLY WITHOUT APPROVAL)
-- Database: PostgreSQL
-- Description: Customer consent/opt-out preferences, tenant-scoped segments,
--              campaigns (draft/scheduled/completed), and delivery history
-- ============================================================================

BEGIN;

-- 1. Customer communication consent & opt-out columns (safe defaults: opted-out)
ALTER TABLE "customers"
  ADD COLUMN IF NOT EXISTS "email_opt_in" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "whatsapp_opt_in" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "preferred_channel" text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS "consent_updated_at" timestamp,
  ADD COLUMN IF NOT EXISTS "unsubscribed_at" timestamp;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'customers_preferred_channel_chk'
  ) THEN
    ALTER TABLE "customers"
      ADD CONSTRAINT "customers_preferred_channel_chk"
      CHECK ("preferred_channel" IN ('none', 'email', 'whatsapp', 'both'));
  END IF;
END $$;

-- 2. Customer segments
CREATE TABLE IF NOT EXISTS "customer_segments" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "restaurant_id" varchar NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "description" text,
  "rules" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "customer_segments_restaurant_idx"
  ON "customer_segments" ("restaurant_id");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'customer_segments_restaurant_id_id_uq'
  ) THEN
    ALTER TABLE "customer_segments"
      ADD CONSTRAINT "customer_segments_restaurant_id_id_uq" UNIQUE ("restaurant_id", "id");
  END IF;
END $$;

-- 3. Campaigns
CREATE TABLE IF NOT EXISTS "campaigns" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "restaurant_id" varchar NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "segment_id" varchar REFERENCES "customer_segments"("id") ON DELETE SET NULL,
  "name" text NOT NULL,
  "channel" text NOT NULL CHECK ("channel" IN ('email', 'whatsapp')),
  "status" text NOT NULL DEFAULT 'draft' CHECK ("status" IN ('draft', 'scheduled', 'completed')),
  "subject" text,
  "message_body" text NOT NULL,
  "scheduled_at" timestamp,
  "completed_at" timestamp,
  "recipient_count" integer NOT NULL DEFAULT 0,
  "sent_count" integer NOT NULL DEFAULT 0,
  "skipped_opt_out_count" integer NOT NULL DEFAULT 0,
  "created_by" varchar REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "campaigns_restaurant_status_idx"
  ON "campaigns" ("restaurant_id", "status");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'campaigns_restaurant_id_id_uq'
  ) THEN
    ALTER TABLE "campaigns"
      ADD CONSTRAINT "campaigns_restaurant_id_id_uq" UNIQUE ("restaurant_id", "id");
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'campaigns_segment_tenant_fk'
  ) THEN
    ALTER TABLE "campaigns"
      ADD CONSTRAINT "campaigns_segment_tenant_fk"
      FOREIGN KEY ("restaurant_id", "segment_id")
      REFERENCES "customer_segments" ("restaurant_id", "id")
      ON UPDATE NO ACTION
      ON DELETE NO ACTION
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
END $$;

-- 4. Campaign delivery history
CREATE TABLE IF NOT EXISTS "campaign_deliveries" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "restaurant_id" varchar NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "campaign_id" varchar NOT NULL REFERENCES "campaigns"("id") ON DELETE CASCADE,
  "customer_id" varchar NOT NULL REFERENCES "customers"("id") ON DELETE CASCADE,
  "channel" text NOT NULL CHECK ("channel" IN ('email', 'whatsapp')),
  "recipient_address" text,
  "status" text NOT NULL CHECK ("status" IN ('queued', 'sent', 'skipped_opt_out', 'skipped_missing_contact', 'failed')),
  "provider_name" text,
  "provider_message_id" text,
  "error_message" text,
  "sent_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "campaign_deliveries_campaign_idx"
  ON "campaign_deliveries" ("restaurant_id", "campaign_id");

CREATE UNIQUE INDEX IF NOT EXISTS "campaign_deliveries_campaign_customer_uq"
  ON "campaign_deliveries" ("campaign_id", "customer_id");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'campaign_deliveries_campaign_tenant_fk'
  ) THEN
    ALTER TABLE "campaign_deliveries"
      ADD CONSTRAINT "campaign_deliveries_campaign_tenant_fk"
      FOREIGN KEY ("restaurant_id", "campaign_id")
      REFERENCES "campaigns" ("restaurant_id", "id")
      ON UPDATE NO ACTION
      ON DELETE NO ACTION
      DEFERRABLE INITIALLY DEFERRED;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'campaign_deliveries_customer_tenant_fk'
  ) THEN
    ALTER TABLE "campaign_deliveries"
      ADD CONSTRAINT "campaign_deliveries_customer_tenant_fk"
      FOREIGN KEY ("restaurant_id", "customer_id")
      REFERENCES "customers" ("restaurant_id", "id")
      ON UPDATE NO ACTION
      ON DELETE NO ACTION
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
END $$;

COMMIT;
