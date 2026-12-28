-- BEGFLOW 2.0 — Migration 0012: Worldwide Restaurant Registration Foundation
-- Additive & idempotent. Does NOT modify migrations 0001..0011, existing tenant data, grants, or RLS policies.
--
-- Goals:
--   1. Add country_code (ISO 3166-1 alpha-2), address_line_2, time_zone (IANA),
--      tax_registered, tax_name, tax_id, and tax_inclusive on public.tenants.
--   2. Remove India-only hardcoded defaults ('INR' and 500 bps GST) from future inserts
--      WITHOUT modifying or converting any existing tenant rows.
--   3. Relax tenants.currency_code CHECK from (= 'INR') to ISO 4217 uppercase 3-letter code.
--   4. Widen tenants.default_tax_rate_bps CHECK from (0..2800) to (0..10000).
--   5. Preserve legacy gstin / gst_registered columns and tenants_gstin_format_chk untouched.

ALTER TABLE public.tenants
  ADD COLUMN IF NOT EXISTS country_code CHAR(2),
  ADD COLUMN IF NOT EXISTS address_line_2 TEXT,
  ADD COLUMN IF NOT EXISTS time_zone TEXT,
  ADD COLUMN IF NOT EXISTS tax_registered BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS tax_name TEXT,
  ADD COLUMN IF NOT EXISTS tax_id TEXT,
  ADD COLUMN IF NOT EXISTS tax_inclusive BOOLEAN NOT NULL DEFAULT false;

-- Remove hardcoded global defaults for new rows while leaving all existing row values untouched.
ALTER TABLE public.tenants
  ALTER COLUMN currency_code DROP DEFAULT,
  ALTER COLUMN currency_code DROP NOT NULL,
  ALTER COLUMN default_tax_rate_bps SET DEFAULT 0;

-- Replace tenants currency_code CHECK (= 'INR') with generic ISO 4217 3-letter uppercase check.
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
      AND rel.relname = 'tenants'
      AND c.contype = 'c'
      AND pg_catalog.pg_get_constraintdef(c.oid) ILIKE '%currency_code%'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.tenants DROP CONSTRAINT %I', v_chk);
  END LOOP;

  ALTER TABLE public.tenants
    ADD CONSTRAINT tenants_currency_code_iso_chk
    CHECK (currency_code IS NULL OR currency_code ~ '^[A-Z]{3}$');
END
$$;

-- Replace tenants default_tax_rate_bps CHECK (0..2800) with global 0..10000 bps (0%..100%).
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
      AND rel.relname = 'tenants'
      AND c.contype = 'c'
      AND pg_catalog.pg_get_constraintdef(c.oid) ILIKE '%default_tax_rate_bps%'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.tenants DROP CONSTRAINT %I', v_chk);
  END LOOP;

  ALTER TABLE public.tenants
    ADD CONSTRAINT tenants_default_tax_rate_bps_chk
    CHECK (default_tax_rate_bps BETWEEN 0 AND 10000);
END
$$;

-- Add ISO 3166-1 alpha-2 format constraint on country_code idempotently.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'tenants_country_code_iso_chk'
  ) THEN
    ALTER TABLE public.tenants
      ADD CONSTRAINT tenants_country_code_iso_chk
      CHECK (country_code IS NULL OR country_code ~ '^[A-Z]{2}$');
  END IF;
END
$$;

-- Backfill tax_registered from legacy gst_registered ONLY where tax_registered is still false and gst_registered is true.
UPDATE public.tenants
SET
  tax_registered = true,
  tax_name = COALESCE(tax_name, 'GST'),
  tax_id = COALESCE(tax_id, gstin)
WHERE gst_registered = true
  AND tax_registered = false;
