-- BEGFLOW 2.0 — Migration 0007: Phase 2 Restaurant Profile, Menu Archive/Order & QR Revocation
-- Additive migration preserving all Phase 1 tables, composite keys, and FORCE RLS policies.

-- 1. Restaurant profile, contact, address, GST settings
ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS address_line TEXT,
  ADD COLUMN IF NOT EXISTS city TEXT,
  ADD COLUMN IF NOT EXISTS state TEXT,
  ADD COLUMN IF NOT EXISTS postal_code TEXT,
  ADD COLUMN IF NOT EXISTS contact_email TEXT,
  ADD COLUMN IF NOT EXISTS contact_phone TEXT,
  ADD COLUMN IF NOT EXISTS gst_registered BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS default_tax_rate_bps INTEGER NOT NULL DEFAULT 500
    CHECK (default_tax_rate_bps BETWEEN 0 AND 2800),
  ADD COLUMN IF NOT EXISTS settings JSONB NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'tenants_gstin_format_chk'
  ) THEN
    ALTER TABLE tenants
      ADD CONSTRAINT tenants_gstin_format_chk
      CHECK (gstin IS NULL OR gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$');
  END IF;
END
$$;

-- 2. Category description & soft archive + unique active category name per tenant
ALTER TABLE menu_categories
  ADD COLUMN IF NOT EXISTS description TEXT,
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS idx_menu_categories_tenant_active_name
  ON menu_categories (tenant_id, lower(name))
  WHERE archived_at IS NULL;

-- 3. Menu item image URL, display ordering, and soft archive (preserves historical order snapshots)
ALTER TABLE menu_items
  ADD COLUMN IF NOT EXISTS image_url TEXT,
  ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_menu_items_tenant_order
  ON menu_items (tenant_id, category_id, sort_order, created_at)
  WHERE archived_at IS NULL;

-- 4. Explicit table QR revocation timestamp
ALTER TABLE dining_tables
  ADD COLUMN IF NOT EXISTS qr_revoked_at TIMESTAMPTZ;

-- Note: RLS policies from 0006_rls_policies.sql remain enforced on tenants,
-- menu_categories, menu_items, dining_tables, and audit_logs.
