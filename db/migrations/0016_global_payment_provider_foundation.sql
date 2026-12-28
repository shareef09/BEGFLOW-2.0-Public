-- BEGFLOW 2.0 — Migration 0016: Step 5B Global Multi-Provider Payment Foundation
-- Strictly additive & idempotent. Does NOT modify migrations 0001..0015 or weaken FORCE RLS.
--
-- Goals:
--   1. Add tenant-scoped public.tenant_payment_settings storing non-sensitive provider
--      selection preferences (preferred_provider, enabled_providers).
--      Provider API keys, webhook secrets, and signing credentials are NEVER stored in this table.
--   2. Enable + FORCE ROW LEVEL SECURITY with strict tenant_id isolation and least-privilege grants.
--   3. Add provider-scoped SECURITY DEFINER webhook tenant resolver
--      public.bf_resolve_payment_tenant_by_provider(p_provider, p_provider_order_id)
--      so webhooks from Cashfree, Stripe, Adyen, or PayPal cannot collide across providers.
--   4. Add composite index for provider-scoped order lookups.
--   5. ZERO Phase 6 tables or changes (no kitchen_tickets or print_jobs side effects).

-- 1. Tenant payment provider preferences (non-sensitive configuration ONLY — NO secrets)
CREATE TABLE IF NOT EXISTS public.tenant_payment_settings (
  tenant_id UUID PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
  preferred_provider TEXT,
  enabled_providers TEXT[] NOT NULL DEFAULT '{}'::TEXT[],
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT tenant_payment_settings_preferred_provider_chk
    CHECK (preferred_provider IS NULL OR preferred_provider ~ '^[A-Z0-9_]{2,32}$')
);

GRANT SELECT, INSERT, UPDATE ON public.tenant_payment_settings TO begflow_app;
REVOKE DELETE, TRUNCATE ON public.tenant_payment_settings FROM begflow_app;

ALTER TABLE public.tenant_payment_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_payment_settings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_payment_settings_tenant_isolation ON public.tenant_payment_settings;
CREATE POLICY tenant_payment_settings_tenant_isolation ON public.tenant_payment_settings
  FOR ALL TO begflow_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- 2. Composite index for provider-scoped payment order lookups (prevents cross-provider scans)
CREATE INDEX IF NOT EXISTS idx_payments_provider_order_lookup
  ON public.payments(provider, cf_order_id);

-- 3. Strictly scoped SECURITY DEFINER tenant resolver for multi-provider webhook ingress.
--    Matches exact (provider, cf_order_id) so one provider's webhook can NEVER resolve
--    another provider's payment record. Returns ONLY (payment_id, tenant_id, order_id) so
--    the caller immediately sets transaction-local set_config('app.tenant_id', ..., true)
--    and executes all payment/order/history/audit mutations strictly under FORCE RLS.
CREATE OR REPLACE FUNCTION public.bf_resolve_payment_tenant_by_provider(
  p_provider TEXT,
  p_provider_order_id TEXT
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
  WHERE p_provider IS NOT NULL
    AND p_provider_order_id IS NOT NULL
    AND pg_catalog.upper(pg_catalog.btrim(p_provider)) ~ '^[A-Z0-9_]{2,32}$'
    AND pg_catalog.length(pg_catalog.btrim(p_provider_order_id)) BETWEEN 4 AND 128
    AND p.provider = pg_catalog.upper(pg_catalog.btrim(p_provider))
    AND p.cf_order_id = pg_catalog.btrim(p_provider_order_id)
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.bf_resolve_payment_tenant_by_provider(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.bf_resolve_payment_tenant_by_provider(TEXT, TEXT) TO begflow_app;
