-- BEGFLOW 2.0 — Migration 0003: Dining Tables (Signed QR Version) & Digital Menus

CREATE TABLE IF NOT EXISTS dining_tables (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  table_code TEXT NOT NULL CHECK (table_code ~ '^[A-Za-z0-9-]{1,24}$'),
  display_name TEXT NOT NULL,
  seating_capacity INTEGER NOT NULL DEFAULT 4 CHECK (seating_capacity BETWEEN 1 AND 40),
  qr_version INTEGER NOT NULL DEFAULT 1 CHECK (qr_version >= 1),
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, table_code)
);

CREATE TABLE IF NOT EXISTS menu_categories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS menu_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  category_id UUID NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  price_paise BIGINT NOT NULL CHECK (price_paise >= 0 AND price_paise <= 100000000),
  tax_rate_bps INTEGER NOT NULL DEFAULT 500 CHECK (tax_rate_bps BETWEEN 0 AND 2800),
  is_veg BOOLEAN NOT NULL DEFAULT true,
  is_available BOOLEAN NOT NULL DEFAULT true,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, category_id) REFERENCES menu_categories(tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS menu_item_variants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  menu_item_id UUID NOT NULL,
  label TEXT NOT NULL,
  price_delta_paise BIGINT NOT NULL DEFAULT 0 CHECK (price_delta_paise BETWEEN -10000000 AND 100000000),
  is_available BOOLEAN NOT NULL DEFAULT true,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, menu_item_id) REFERENCES menu_items(tenant_id, id) ON DELETE CASCADE
);
