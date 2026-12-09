-- Staff Scheduling & Time Clock Milestone 1:
-- Add tenant-scoped staff_shifts and staff_time_clocks tables.

CREATE TABLE IF NOT EXISTS staff_shifts (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id varchar NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_name text,
  station text,
  starts_at timestamp NOT NULL,
  ends_at timestamp NOT NULL,
  hourly_rate numeric(10, 2) NOT NULL DEFAULT 0.00 CHECK (hourly_rate >= 0),
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'confirmed', 'completed', 'cancelled', 'missed')),
  notes text,
  created_by varchar REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);

CREATE INDEX IF NOT EXISTS staff_shifts_restaurant_id_idx
  ON staff_shifts (restaurant_id);
CREATE INDEX IF NOT EXISTS staff_shifts_user_id_idx
  ON staff_shifts (user_id);
CREATE INDEX IF NOT EXISTS staff_shifts_starts_at_idx
  ON staff_shifts (starts_at);

CREATE TABLE IF NOT EXISTS staff_time_clocks (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id varchar NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  shift_id varchar REFERENCES staff_shifts(id) ON DELETE SET NULL,
  clock_in_at timestamp NOT NULL DEFAULT now(),
  break_start_at timestamp,
  break_minutes integer NOT NULL DEFAULT 0 CHECK (break_minutes >= 0),
  clock_out_at timestamp,
  hourly_rate numeric(10, 2) NOT NULL DEFAULT 0.00 CHECK (hourly_rate >= 0),
  worked_minutes integer NOT NULL DEFAULT 0 CHECK (worked_minutes >= 0),
  labor_cost numeric(12, 2) NOT NULL DEFAULT 0.00 CHECK (labor_cost >= 0),
  status text NOT NULL DEFAULT 'clocked_in' CHECK (status IN ('clocked_in', 'on_break', 'clocked_out')),
  notes text,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS staff_time_clocks_restaurant_id_idx
  ON staff_time_clocks (restaurant_id);
CREATE INDEX IF NOT EXISTS staff_time_clocks_user_id_idx
  ON staff_time_clocks (user_id);
CREATE INDEX IF NOT EXISTS staff_time_clocks_clock_in_idx
  ON staff_time_clocks (clock_in_at);
CREATE INDEX IF NOT EXISTS staff_time_clocks_status_idx
  ON staff_time_clocks (status);
CREATE UNIQUE INDEX IF NOT EXISTS staff_time_clocks_one_active_per_user_idx
  ON staff_time_clocks (restaurant_id, user_id)
  WHERE status IN ('clocked_in', 'on_break');
