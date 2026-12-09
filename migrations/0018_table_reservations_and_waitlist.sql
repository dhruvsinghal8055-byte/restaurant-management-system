-- Table Reservations & Waitlist Management Milestone 1:
-- Add tenant-scoped table_reservations and waitlist_entries tables.

CREATE TABLE IF NOT EXISTS table_reservations (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id varchar NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  table_id varchar REFERENCES dining_tables(id) ON DELETE SET NULL,
  customer_id varchar REFERENCES customers(id) ON DELETE SET NULL,
  customer_name text NOT NULL,
  customer_phone text,
  customer_email text,
  party_size integer NOT NULL CHECK (party_size > 0),
  reserved_for timestamp NOT NULL,
  duration_minutes integer NOT NULL DEFAULT 90 CHECK (duration_minutes > 0),
  status text NOT NULL DEFAULT 'confirmed' CHECK (status IN ('pending', 'confirmed', 'seated', 'completed', 'cancelled', 'no_show')),
  notes text,
  seated_at timestamp,
  cancelled_at timestamp,
  cancel_reason text,
  created_by varchar REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS table_reservations_restaurant_id_idx
  ON table_reservations (restaurant_id);
CREATE INDEX IF NOT EXISTS table_reservations_table_id_idx
  ON table_reservations (table_id);
CREATE INDEX IF NOT EXISTS table_reservations_reserved_for_idx
  ON table_reservations (reserved_for);
CREATE INDEX IF NOT EXISTS table_reservations_status_idx
  ON table_reservations (status);

CREATE TABLE IF NOT EXISTS waitlist_entries (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id varchar NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  customer_id varchar REFERENCES customers(id) ON DELETE SET NULL,
  customer_name text NOT NULL,
  customer_phone text,
  customer_email text,
  party_size integer NOT NULL CHECK (party_size > 0),
  estimated_wait_minutes integer NOT NULL DEFAULT 15 CHECK (estimated_wait_minutes >= 0),
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'notified', 'seated', 'cancelled', 'expired')),
  assigned_table_id varchar REFERENCES dining_tables(id) ON DELETE SET NULL,
  notes text,
  notified_at timestamp,
  seated_at timestamp,
  cancelled_at timestamp,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS waitlist_entries_restaurant_id_idx
  ON waitlist_entries (restaurant_id);
CREATE INDEX IF NOT EXISTS waitlist_entries_status_idx
  ON waitlist_entries (status);
CREATE INDEX IF NOT EXISTS waitlist_entries_created_at_idx
  ON waitlist_entries (created_at);
