-- Migration 0021: Promotions, Discount Codes & Happy Hour Pricing
-- Additive only. Does not modify existing orders or payments.

CREATE TABLE IF NOT EXISTS promotions (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id varchar NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text,
  promo_type text NOT NULL DEFAULT 'coupon',
  code text,
  discount_type text NOT NULL,
  discount_value decimal(10, 2) NOT NULL,
  max_discount_amount decimal(10, 2),
  min_order_amount decimal(10, 2) NOT NULL DEFAULT 0.00,
  scope text NOT NULL DEFAULT 'order',
  eligible_item_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  eligible_category_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  eligible_channels jsonb NOT NULL DEFAULT '["pos","qr","online"]'::jsonb,
  days_of_week jsonb NOT NULL DEFAULT '[]'::jsonb,
  happy_hour_start text,
  happy_hour_end text,
  starts_at timestamp,
  ends_at timestamp,
  max_uses integer,
  used_count integer NOT NULL DEFAULT 0,
  is_active boolean NOT NULL DEFAULT true,
  created_by varchar REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT promotions_promo_type_check CHECK (promo_type IN ('coupon', 'happy_hour', 'auto')),
  CONSTRAINT promotions_discount_type_check CHECK (discount_type IN ('percentage', 'fixed')),
  CONSTRAINT promotions_discount_value_check CHECK (discount_value > 0),
  CONSTRAINT promotions_min_order_check CHECK (min_order_amount >= 0),
  CONSTRAINT promotions_scope_check CHECK (scope IN ('order', 'item', 'category')),
  CONSTRAINT promotions_max_uses_check CHECK (max_uses IS NULL OR max_uses > 0),
  CONSTRAINT promotions_used_count_check CHECK (used_count >= 0)
);

CREATE INDEX IF NOT EXISTS promotions_restaurant_id_idx
  ON promotions (restaurant_id);

CREATE INDEX IF NOT EXISTS promotions_active_type_idx
  ON promotions (restaurant_id, is_active, promo_type);

CREATE UNIQUE INDEX IF NOT EXISTS promotions_restaurant_code_unique_idx
  ON promotions (restaurant_id, upper(code))
  WHERE code IS NOT NULL;

CREATE TABLE IF NOT EXISTS promotion_redemptions (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id varchar NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  promotion_id varchar NOT NULL REFERENCES promotions(id) ON DELETE CASCADE,
  order_id varchar NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  code text,
  channel text NOT NULL,
  discount_amount decimal(10, 2) NOT NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT promotion_redemptions_channel_check CHECK (channel IN ('pos', 'qr', 'online')),
  CONSTRAINT promotion_redemptions_discount_check CHECK (discount_amount >= 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS promotion_redemptions_order_unique_idx
  ON promotion_redemptions (order_id);

CREATE INDEX IF NOT EXISTS promotion_redemptions_restaurant_created_idx
  ON promotion_redemptions (restaurant_id, created_at);

CREATE INDEX IF NOT EXISTS promotion_redemptions_promotion_id_idx
  ON promotion_redemptions (promotion_id);
