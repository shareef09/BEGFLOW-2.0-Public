-- BEGFLOW 2.0 — Migration 0015: Phase 5 Prepaid Payments Foundation
-- Additive & idempotent. Does NOT modify migrations 0001..0014, existing rows, or weaken FORCE RLS.
--
-- Goals:
--   1. Keep payment provider schema extensible worldwide (relax provider CHECK from 'CASHFREE'-only
--      to validated uppercase provider code; orders/payments currency_code ISO 4217 check already
--      applied by migration 0013).
--   2. Add non-sensitive payment attempt & session metadata columns to public.payments.
--   3. Add tenant/order reference & processing outcome columns to public.payment_webhook_events
--      (preserving UNIQUE (provider, event_id) idempotency and append-only grants).
--   4. Add strictly scoped SECURITY DEFINER helper public.bf_resolve_payment_tenant(p_cf_order_id)
--      matching migration 0010 so verified webhook ingress can bind app.tenant_id before any
--      tenant-scoped read/write under FORCE RLS.
--   5. ZERO Phase 6 tables or changes (no kitchen_tickets or print_jobs side effects).

-- 1. Relax provider CHECK constraints so PaymentProviderAdapter stays globally extensible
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
      AND pg_catalog.pg_get_constraintdef(c.oid) ILIKE '%provider%'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.payments DROP CONSTRAINT %I', v_chk);
  END LOOP;

  ALTER TABLE public.payments
    ADD CONSTRAINT payments_provider_code_chk
    CHECK (provider ~ '^[A-Z0-9_]{2,32}$');
END
$$;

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
      AND rel.relname = 'payment_webhook_events'
      AND c.contype = 'c'
      AND pg_catalog.pg_get_constraintdef(c.oid) ILIKE '%provider%'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.payment_webhook_events DROP CONSTRAINT %I', v_chk);
  END LOOP;

  ALTER TABLE public.payment_webhook_events
    ADD CONSTRAINT payment_webhook_events_provider_code_chk
    CHECK (provider ~ '^[A-Z0-9_]{2,32}$');
END
$$;

-- 2. Additive payment attempt / session metadata columns (NO secrets, NO PAN/CVV/raw card data)
ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS payment_session_id TEXT,
  ADD COLUMN IF NOT EXISTS payment_method_summary TEXT,
  ADD COLUMN IF NOT EXISTS failure_reason TEXT,
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_verified_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS attempt_number INTEGER NOT NULL DEFAULT 1;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint AS c
    JOIN pg_catalog.pg_class AS rel ON rel.oid = c.conrelid
    JOIN pg_catalog.pg_namespace AS ns ON ns.oid = rel.relnamespace
    WHERE ns.nspname = 'public'
      AND rel.relname = 'payments'
      AND c.conname = 'payments_attempt_number_chk'
  ) THEN
    ALTER TABLE public.payments
      ADD CONSTRAINT payments_attempt_number_chk CHECK (attempt_number >= 1);
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_payments_tenant_order_created
  ON public.payments(tenant_id, order_id, created_at DESC);

-- 3. Additive webhook event outcome columns (append-only; preserves UNIQUE (provider, event_id))
ALTER TABLE public.payment_webhook_events
  ADD COLUMN IF NOT EXISTS tenant_id UUID,
  ADD COLUMN IF NOT EXISTS order_id UUID,
  ADD COLUMN IF NOT EXISTS processing_status TEXT NOT NULL DEFAULT 'PROCESSED',
  ADD COLUMN IF NOT EXISTS signature_verified BOOLEAN NOT NULL DEFAULT true;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint AS c
    JOIN pg_catalog.pg_class AS rel ON rel.oid = c.conrelid
    JOIN pg_catalog.pg_namespace AS ns ON ns.oid = rel.relnamespace
    WHERE ns.nspname = 'public'
      AND rel.relname = 'payment_webhook_events'
      AND c.conname = 'payment_webhook_events_processing_status_chk'
  ) THEN
    ALTER TABLE public.payment_webhook_events
      ADD CONSTRAINT payment_webhook_events_processing_status_chk
      CHECK (processing_status IN ('PROCESSED','IGNORED_DUPLICATE','IGNORED_OUT_OF_ORDER','UNMATCHED','FAILED'));
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_payment_webhook_events_tenant_order
  ON public.payment_webhook_events(tenant_id, order_id, processed_at DESC);

-- 4. Strictly scoped SECURITY DEFINER tenant resolver for verified webhook ingress.
--    Returns ONLY (payment_id, tenant_id, order_id) for an exact cf_order_id match so the
--    caller immediately sets transaction-local set_config('app.tenant_id', ..., true)
--    and executes all payment/order/history/audit mutations strictly under FORCE RLS.
CREATE OR REPLACE FUNCTION public.bf_resolve_payment_tenant(
  p_cf_order_id TEXT
)
RETURNS TABLE (
  payment_id UUID,
  tenant_id UUID,
  order_id UUID
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT p.id, p.tenant_id, p.order_id
  FROM public.payments AS p
  WHERE p_cf_order_id IS NOT NULL
    AND pg_catalog.length(pg_catalog.btrim(p_cf_order_id)) BETWEEN 4 AND 128
    AND p.cf_order_id = pg_catalog.btrim(p_cf_order_id)
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.bf_resolve_payment_tenant(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.bf_resolve_payment_tenant(TEXT) TO begflow_app;
