-- BEGFLOW 2.0 — Migration 0014: Menu Item Variant Groups, Configurable Add-ons & Order Snapshots
-- Strictly additive migration. Does NOT modify migrations 0001–0013.
-- Enforces ENABLE + FORCE ROW LEVEL SECURITY, composite tenant foreign keys,
-- and fail-closed tenant isolation matching migration 0006.

-- 1. Optional grouping & ordering for existing menu_item_variants
ALTER TABLE public.menu_item_variants
  ADD COLUMN IF NOT EXISTS option_group TEXT,
  ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0;

-- Allow tenant-scoped cleanup of obsolete variants (still strictly gated by FORCE RLS)
GRANT DELETE ON public.menu_item_variants TO begflow_app;

-- 2. Configurable menu item add-ons / extras (non-negative minor units; supports 0/2/3-decimal currencies)
CREATE TABLE IF NOT EXISTS public.menu_item_addons (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE RESTRICT,
  menu_item_id UUID NOT NULL,
  name TEXT NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 80),
  price_paise BIGINT NOT NULL DEFAULT 0 CHECK (price_paise >= 0 AND price_paise <= 100000000),
  is_available BOOLEAN NOT NULL DEFAULT true,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, menu_item_id) REFERENCES public.menu_items(tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_menu_item_addons_tenant_item
  ON public.menu_item_addons (tenant_id, menu_item_id, sort_order);

-- Least-privilege runtime grant (tenant-scoped via FORCE RLS below)
GRANT SELECT, INSERT, UPDATE, DELETE ON public.menu_item_addons TO begflow_app;

-- Enable + FORCE Row Level Security with fail-closed tenant isolation
ALTER TABLE public.menu_item_addons ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.menu_item_addons FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS menu_item_addons_tenant_isolation ON public.menu_item_addons;
CREATE POLICY menu_item_addons_tenant_isolation ON public.menu_item_addons
  FOR ALL TO begflow_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- 3. Immutable add-on snapshot array stored on order line items at checkout
ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS addons_snapshot JSONB NOT NULL DEFAULT '[]'::jsonb;
