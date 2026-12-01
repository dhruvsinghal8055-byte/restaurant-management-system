-- ============================================================================
-- Migration: 0003_payment_method_configuration.sql
-- Status: PREPARED FOR REVIEW (DO NOT APPLY - UNAPPLIED SCHEMA SPECIFICATION)
-- Database: PostgreSQL
-- Generated: 2026-11-30
-- Description: Payment method toggles, provider credentials storage, and audit keys
-- ============================================================================

-- 1. Configuration keys in restaurant_settings table:
-- Key 'cash_payments_enabled': Boolean JSONB ({ "value": true / false })
-- Key 'counter_payments_enabled': Boolean JSONB ({ "value": true / false })
-- Key 'online_payments_enabled': Boolean JSONB ({ "value": true / false })
-- Key 'stripe_enabled': Boolean JSONB ({ "value": true / false })
-- Key 'razorpay_enabled': Boolean JSONB ({ "value": true / false })
-- Key 'paypal_enabled': Boolean JSONB ({ "value": true / false })
-- Key 'upi_enabled': Boolean JSONB ({ "value": true / false })
-- Key 'stripe_credentials': Encrypted/Masked JSONB ({ "publishableKey": "...", "secretKey": "...", "webhookSecret": "..." })
-- Key 'paypal_credentials': Encrypted/Masked JSONB ({ "clientId": "...", "clientSecret": "...", "mode": "sandbox|live", "webhookId": "..." })
-- Key 'razorpay_credentials': Encrypted/Masked JSONB ({ "keyId": "...", "keySecret": "...", "webhookSecret": "..." })

-- 2. Optional dedicated relational table for high-scale structured payment configuration:
CREATE TABLE IF NOT EXISTS "restaurant_payment_configs" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  "restaurant_id" varchar NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "cash_payments_enabled" boolean NOT NULL DEFAULT true,
  "counter_payments_enabled" boolean NOT NULL DEFAULT true,
  "online_payments_enabled" boolean NOT NULL DEFAULT false,
  "stripe_enabled" boolean NOT NULL DEFAULT false,
  "razorpay_enabled" boolean NOT NULL DEFAULT false,
  "paypal_enabled" boolean NOT NULL DEFAULT false,
  "upi_enabled" boolean NOT NULL DEFAULT false,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "restaurant_payment_configs_restaurant_id_unique"
  ON "restaurant_payment_configs" ("restaurant_id");

-- 3. Default seeding for newly created restaurants:
-- Default configuration:
--   - cash_payments_enabled = true
--   - counter_payments_enabled = true
--   - online_payments_enabled = false
--   - stripe_enabled = false
--   - razorpay_enabled = false
--   - paypal_enabled = false
--   - upi_enabled = false
