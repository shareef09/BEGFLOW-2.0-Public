-- BEGFLOW 2.0 — Migration 0018: Phase 6B Local Print Bridge & Kitchen Printing Foundation
-- Strictly additive & idempotent. Does NOT modify migrations 0001..0017 or weaken FORCE RLS.
--
-- Reuses existing tenant-scoped tables from migration 0005 (already ENABLE + FORCE ROW LEVEL SECURITY
-- in 0006 with least-privilege SELECT, INSERT, UPDATE grants to begflow_app; zero DELETE grants):
--   - public.print_bridge_devices
--   - public.printers
--   - public.print_jobs
--
-- Adds:
--   1. Device token prefix/expiry/rotation metadata, agent version, and health reporting fields.
--   2. Printer driver protocol, locale, copies, default kitchen printer flag, and health fields.
--   3. Print job lifecycle expansion (QUEUED, PROCESSING, CLAIMED, PRINTED, FAILED, CANCELLED),
--      order_id, max_attempts, driver_protocol, paper_width_mm, ticket_text, ticket_payload,
--      job_type, requested_by_membership_id, acknowledged_by_device_id, retry backoff timestamps.
--   4. Single default kitchen printer partial unique index per tenant.
--   5. Queue index supporting atomic claiming (status, next_retry_at, created_at).
--   6. Narrowly scoped SECURITY DEFINER helper public.bf_resolve_print_bridge_device(p_token_hash)
--      returning ONLY (device_id, tenant_id, revoked_at, token_expires_at) so bridge agents can
--      bind app.tenant_id strictly from their verified SHA-256 token hash before RLS queries.

-- 1. Extend public.print_bridge_devices
ALTER TABLE public.print_bridge_devices
  ADD COLUMN IF NOT EXISTS token_prefix TEXT,
  ADD COLUMN IF NOT EXISTS token_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS token_rotated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS agent_version TEXT,
  ADD COLUMN IF NOT EXISTS health_status TEXT NOT NULL DEFAULT 'UNKNOWN',
  ADD COLUMN IF NOT EXISTS health_details JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'print_bridge_devices_health_status_chk'
      AND conrelid = 'public.print_bridge_devices'::regclass
  ) THEN
    ALTER TABLE public.print_bridge_devices
      ADD CONSTRAINT print_bridge_devices_health_status_chk
      CHECK (health_status IN ('ONLINE','DEGRADED','OFFLINE','UNKNOWN'));
  END IF;
END
$$;

-- 2. Extend public.printers
ALTER TABLE public.printers
  ADD COLUMN IF NOT EXISTS driver_protocol TEXT NOT NULL DEFAULT 'ESCPOS',
  ADD COLUMN IF NOT EXISTS locale TEXT,
  ADD COLUMN IF NOT EXISTS copies INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS is_default_kitchen BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS health_status TEXT NOT NULL DEFAULT 'UNKNOWN',
  ADD COLUMN IF NOT EXISTS last_health_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_error TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'printers_driver_protocol_chk'
      AND conrelid = 'public.printers'::regclass
  ) THEN
    ALTER TABLE public.printers
      ADD CONSTRAINT printers_driver_protocol_chk
      CHECK (driver_protocol IN ('ESCPOS','PLAIN_TEXT','STAR_PRNT','NETWORK_RAW_9100','IPP_PDF'));
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'printers_copies_range_chk'
      AND conrelid = 'public.printers'::regclass
  ) THEN
    ALTER TABLE public.printers
      ADD CONSTRAINT printers_copies_range_chk
      CHECK (copies BETWEEN 1 AND 5);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'printers_health_status_chk'
      AND conrelid = 'public.printers'::regclass
  ) THEN
    ALTER TABLE public.printers
      ADD CONSTRAINT printers_health_status_chk
      CHECK (health_status IN ('ONLINE','DEGRADED','OFFLINE','UNKNOWN'));
  END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_printers_one_default_kitchen_per_tenant
  ON public.printers (tenant_id)
  WHERE is_default_kitchen = true AND is_active = true;

-- 3. Extend public.print_jobs
ALTER TABLE public.print_jobs
  ADD COLUMN IF NOT EXISTS order_id UUID,
  ADD COLUMN IF NOT EXISTS max_attempts INTEGER NOT NULL DEFAULT 3,
  ADD COLUMN IF NOT EXISTS driver_protocol TEXT NOT NULL DEFAULT 'ESCPOS',
  ADD COLUMN IF NOT EXISTS paper_width_mm INTEGER NOT NULL DEFAULT 80,
  ADD COLUMN IF NOT EXISTS ticket_text TEXT,
  ADD COLUMN IF NOT EXISTS ticket_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS job_type TEXT NOT NULL DEFAULT 'KOT',
  ADD COLUMN IF NOT EXISTS requested_by_membership_id UUID,
  ADD COLUMN IF NOT EXISTS processing_started_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS failed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS acknowledged_by_device_id UUID,
  ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

DO $$
DECLARE
  v_conname TEXT;
BEGIN
  -- Safely replace the original status CHECK constraint from migration 0005 so both legacy
  -- CLAIMED and Phase 6B PROCESSING / CANCELLED statuses are accepted.
  FOR v_conname IN
    SELECT c.conname
    FROM pg_constraint c
    WHERE c.conrelid = 'public.print_jobs'::regclass
      AND c.contype = 'c'
      AND c.conname <> 'print_jobs_status_phase6b_chk'
      AND pg_get_constraintdef(c.oid) ILIKE '%status%'
      AND pg_get_constraintdef(c.oid) ILIKE '%CLAIMED%'
  LOOP
    EXECUTE format('ALTER TABLE public.print_jobs DROP CONSTRAINT %I', v_conname);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'print_jobs_status_phase6b_chk'
      AND conrelid = 'public.print_jobs'::regclass
  ) THEN
    ALTER TABLE public.print_jobs
      ADD CONSTRAINT print_jobs_status_phase6b_chk
      CHECK (status IN ('QUEUED','PROCESSING','CLAIMED','PRINTED','FAILED','CANCELLED'));
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'print_jobs_max_attempts_chk'
      AND conrelid = 'public.print_jobs'::regclass
  ) THEN
    ALTER TABLE public.print_jobs
      ADD CONSTRAINT print_jobs_max_attempts_chk
      CHECK (max_attempts BETWEEN 1 AND 10);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'print_jobs_driver_protocol_chk'
      AND conrelid = 'public.print_jobs'::regclass
  ) THEN
    ALTER TABLE public.print_jobs
      ADD CONSTRAINT print_jobs_driver_protocol_chk
      CHECK (driver_protocol IN ('ESCPOS','PLAIN_TEXT','STAR_PRNT','NETWORK_RAW_9100','IPP_PDF'));
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'print_jobs_paper_width_chk'
      AND conrelid = 'public.print_jobs'::regclass
  ) THEN
    ALTER TABLE public.print_jobs
      ADD CONSTRAINT print_jobs_paper_width_chk
      CHECK (paper_width_mm IN (58, 80));
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'print_jobs_job_type_chk'
      AND conrelid = 'public.print_jobs'::regclass
  ) THEN
    ALTER TABLE public.print_jobs
      ADD CONSTRAINT print_jobs_job_type_chk
      CHECK (job_type IN ('KOT','KOT_REPRINT','TEST_SLIP'));
  END IF;

  -- Column-targeted composite foreign keys keep tenant_id NOT NULL safe on parent deletion.
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'print_jobs_tenant_order_fk'
      AND conrelid = 'public.print_jobs'::regclass
  ) THEN
    ALTER TABLE public.print_jobs
      ADD CONSTRAINT print_jobs_tenant_order_fk
      FOREIGN KEY (tenant_id, order_id)
      REFERENCES public.orders(tenant_id, id)
      ON DELETE SET NULL (order_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'print_jobs_tenant_requested_by_fk'
      AND conrelid = 'public.print_jobs'::regclass
  ) THEN
    ALTER TABLE public.print_jobs
      ADD CONSTRAINT print_jobs_tenant_requested_by_fk
      FOREIGN KEY (tenant_id, requested_by_membership_id)
      REFERENCES public.tenant_memberships(tenant_id, id)
      ON DELETE SET NULL (requested_by_membership_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'print_jobs_tenant_ack_device_fk'
      AND conrelid = 'public.print_jobs'::regclass
  ) THEN
    ALTER TABLE public.print_jobs
      ADD CONSTRAINT print_jobs_tenant_ack_device_fk
      FOREIGN KEY (tenant_id, acknowledged_by_device_id)
      REFERENCES public.print_bridge_devices(tenant_id, id)
      ON DELETE SET NULL (acknowledged_by_device_id);
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_print_jobs_tenant_claim_queue
  ON public.print_jobs (tenant_id, status, next_retry_at, created_at ASC)
  WHERE status IN ('QUEUED','PROCESSING','CLAIMED');

CREATE INDEX IF NOT EXISTS idx_print_jobs_tenant_order
  ON public.print_jobs (tenant_id, order_id, created_at DESC)
  WHERE order_id IS NOT NULL;

-- 4. Narrowly scoped SECURITY DEFINER lookup helper for pre-tenant bridge device token authentication.
-- Returns ONLY routing/validity metadata for an exact 64-char lowercase hex SHA-256 hash.
-- Never returns device_token_hash, device_name, health_details, or any printer configuration.
CREATE OR REPLACE FUNCTION public.bf_resolve_print_bridge_device(p_token_hash TEXT)
RETURNS TABLE (
  device_id UUID,
  tenant_id UUID,
  revoked_at TIMESTAMPTZ,
  token_expires_at TIMESTAMPTZ
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = pg_catalog
AS $$
  SELECT d.id, d.tenant_id, d.revoked_at, d.token_expires_at
  FROM public.print_bridge_devices d
  WHERE p_token_hash ~ '^[a-f0-9]{64}$'
    AND d.device_token_hash = p_token_hash
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.bf_resolve_print_bridge_device(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.bf_resolve_print_bridge_device(TEXT) TO begflow_app;

-- 5. Defensive reaffirmation of ENABLE + FORCE RLS & least-privilege grants (no DELETE).
ALTER TABLE public.print_bridge_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.print_bridge_devices FORCE ROW LEVEL SECURITY;
ALTER TABLE public.printers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.printers FORCE ROW LEVEL SECURITY;
ALTER TABLE public.print_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.print_jobs FORCE ROW LEVEL SECURITY;

REVOKE DELETE ON public.print_bridge_devices, public.printers, public.print_jobs FROM begflow_app;
GRANT SELECT, INSERT, UPDATE ON public.print_bridge_devices, public.printers, public.print_jobs TO begflow_app;
