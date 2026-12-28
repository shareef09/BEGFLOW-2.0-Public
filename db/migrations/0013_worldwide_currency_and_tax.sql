-- BEGFLOW 2.0 — Migration 0013: Worldwide Currency & Tax Rate Compatibility
-- Additive & idempotent. Does NOT modify migrations 0001..0012, existing data, grants, or RLS policies.
--
-- Goals:
--   1. Remove hardcoded India-only 5% GST default on public.menu_items.tax_rate_bps (sets DEFAULT 0)
--      and widen CHECK from (0..2800) to (0..10000) bps (0%..100%).
--   2. Widen public.order_items.tax_rate_bps_snapshot CHECK from (0..2800) to (0..10000) bps.
--   3. Remove hardcoded 'INR' DEFAULT and (= 'INR') CHECK on public.orders.currency_code and
--      public.payments.currency_code, replacing with generic ISO 4217 uppercase 3-letter code CHECK.
--   4. Preserve ALL existing rows, monetary values, constraints, indexes, and FORCE RLS policies untouched.

ALTER TABLE public.menu_items
  ALTER COLUMN tax_rate_bps SET DEFAULT 0;

ALTER TABLE public.orders
  ALTER COLUMN currency_code DROP DEFAULT;

ALTER TABLE public.payments
  ALTER COLUMN currency_code DROP DEFAULT;

-- Widen menu_items.tax_rate_bps CHECK to 0..10000 bps (0%..100%)
DO $$
DECLARE
  v_chk TEXT;
BEGIN
  FOR v_chk IN
    SELECT c.conname
    FROM pg_catalog.pg_constraint AS c
    JOIN pg_catalog.pg_class AS rel ON rel.oid = c.conrelid
    JOIN pg_catalog.pg_namespace AS ns ON ns.oid = rel.relnamespace
    WHERE ns.nspname = 'public'
      AND rel.relname = 'menu_items'
      AND c.contype = 'c'
      AND pg_catalog.pg_get_constraintdef(c.oid) ILIKE '%tax_rate_bps%'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.menu_items DROP CONSTRAINT %I', v_chk);
  END LOOP;

  ALTER TABLE public.menu_items
    ADD CONSTRAINT menu_items_tax_rate_bps_chk
    CHECK (tax_rate_bps BETWEEN 0 AND 10000);
END
$$;

-- Widen order_items.tax_rate_bps_snapshot CHECK to 0..10000 bps (0%..100%)
DO $$
DECLARE
  v_chk TEXT;
BEGIN
  FOR v_chk IN
    SELECT c.conname
    FROM pg_catalog.pg_constraint AS c
    JOIN pg_catalog.pg_class AS rel ON rel.oid = c.conrelid
    JOIN pg_catalog.pg_namespace AS ns ON ns.oid = rel.relnamespace
    WHERE ns.nspname = 'public'
      AND rel.relname = 'order_items'
      AND c.contype = 'c'
      AND pg_catalog.pg_get_constraintdef(c.oid) ILIKE '%tax_rate_bps_snapshot%'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.order_items DROP CONSTRAINT %I', v_chk);
  END LOOP;

  ALTER TABLE public.order_items
    ADD CONSTRAINT order_items_tax_rate_bps_snapshot_chk
    CHECK (tax_rate_bps_snapshot BETWEEN 0 AND 10000);
END
$$;

-- Replace orders.currency_code (= 'INR') CHECK with ISO 4217 3-letter uppercase check
DO $$
DECLARE
  v_chk TEXT;
BEGIN
  FOR v_chk IN
    SELECT c.conname
    FROM pg_catalog.pg_constraint AS c
    JOIN pg_catalog.pg_class AS rel ON rel.oid = c.conrelid
    JOIN pg_catalog.pg_namespace AS ns ON ns.oid = rel.relnamespace
    WHERE ns.nspname = 'public'
      AND rel.relname = 'orders'
      AND c.contype = 'c'
      AND pg_catalog.pg_get_constraintdef(c.oid) ILIKE '%currency_code%'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.orders DROP CONSTRAINT %I', v_chk);
  END LOOP;

  ALTER TABLE public.orders
    ADD CONSTRAINT orders_currency_code_iso_chk
    CHECK (currency_code ~ '^[A-Z]{3}$');
END
$$;

-- Replace payments.currency_code (= 'INR') CHECK with ISO 4217 3-letter uppercase check
DO $$
DECLARE
  v_chk TEXT;
BEGIN
  FOR v_chk IN
    SELECT c.conname
    FROM pg_catalog.pg_constraint AS c
    JOIN pg_catalog.pg_class AS rel ON rel.oid = c.conrelid
    JOIN pg_catalog.pg_namespace AS ns ON ns.oid = rel.relnamespace
    WHERE ns.nspname = 'public'
      AND rel.relname = 'payments'
      AND c.contype = 'c'
      AND pg_catalog.pg_get_constraintdef(c.oid) ILIKE '%currency_code%'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.payments DROP CONSTRAINT %I', v_chk);
  END LOOP;

  ALTER TABLE public.payments
    ADD CONSTRAINT payments_currency_code_iso_chk
    CHECK (currency_code ~ '^[A-Z]{3}$');
END
$$;
