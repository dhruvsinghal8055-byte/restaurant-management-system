-- Multi-Location / Franchise Management Milestone 1:
-- Add organizations, organization_restaurants, and organization_members tables.

CREATE TABLE IF NOT EXISTS organizations (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text NOT NULL,
  owner_user_id varchar NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS organizations_slug_idx
  ON organizations (slug);
CREATE INDEX IF NOT EXISTS organizations_owner_user_id_idx
  ON organizations (owner_user_id);

CREATE TABLE IF NOT EXISTS organization_restaurants (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id varchar NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  restaurant_id varchar NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  location_code text,
  created_at timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS organization_restaurants_unique_idx
  ON organization_restaurants (organization_id, restaurant_id);
CREATE INDEX IF NOT EXISTS organization_restaurants_restaurant_id_idx
  ON organization_restaurants (restaurant_id);

CREATE TABLE IF NOT EXISTS organization_members (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id varchar NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'viewer' CHECK (role IN ('owner', 'admin', 'viewer')),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS organization_members_unique_idx
  ON organization_members (organization_id, user_id);
CREATE INDEX IF NOT EXISTS organization_members_user_id_idx
  ON organization_members (user_id);
