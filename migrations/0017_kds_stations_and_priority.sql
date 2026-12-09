-- KDS & Kitchen Operations Milestone 1:
-- Add kitchen_station routing on menu_items and priority on orders.

ALTER TABLE menu_items
  ADD COLUMN IF NOT EXISTS kitchen_station text NOT NULL DEFAULT 'main';

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS priority text NOT NULL DEFAULT 'normal';

CREATE INDEX IF NOT EXISTS menu_items_kitchen_station_idx
  ON menu_items (kitchen_station);

CREATE INDEX IF NOT EXISTS orders_priority_idx
  ON orders (priority);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'orders_priority_check'
  ) THEN
    ALTER TABLE orders
      ADD CONSTRAINT orders_priority_check
      CHECK (priority IN ('normal', 'high', 'rush'));
  END IF;
END $$;
