-- BEGFLOW 2.0 — Migration 0017: Phase 6A Kitchen Display System (KDS) Foundation
-- Strictly additive & idempotent. Does NOT modify migrations 0001..0016 or weaken FORCE RLS.
--
-- Reuses existing public.kitchen_tickets (from 0004, already ENABLE + FORCE ROW LEVEL SECURITY
-- in 0006 with least-privilege SELECT, INSERT, UPDATE grants to begflow_app).
--
-- Adds:
--   1. Preparation milestone timestamps (accepted_at, preparing_started_at, ready_at).
--   2. accepted_by_membership_id with composite tenant-scoped FK (ON DELETE SET NULL).
--   3. Optimistic concurrency version column (default 1, >= 1).
--   4. Composite index for tenant-scoped KDS queue queries ordered by created_at ASC.
--
-- Does NOT add any printing, print bridge, or hardware tables (deferred to later phase).

ALTER TABLE public.kitchen_tickets
  ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS preparing_started_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ready_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS accepted_by_membership_id UUID,
  ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'kitchen_tickets_version_positive_chk'
      AND conrelid = 'public.kitchen_tickets'::regclass
  ) THEN
    ALTER TABLE public.kitchen_tickets
      ADD CONSTRAINT kitchen_tickets_version_positive_chk CHECK (version >= 1);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'kitchen_tickets_tenant_accepted_by_fk'
      AND conrelid = 'public.kitchen_tickets'::regclass
  ) THEN
    ALTER TABLE public.kitchen_tickets
      ADD CONSTRAINT kitchen_tickets_tenant_accepted_by_fk
      FOREIGN KEY (tenant_id, accepted_by_membership_id)
      REFERENCES public.tenant_memberships(tenant_id, id)
      ON DELETE SET NULL (accepted_by_membership_id);
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_kitchen_tickets_tenant_status_created
  ON public.kitchen_tickets (tenant_id, status, created_at ASC);

-- Defensive reminder: ensure RLS & FORCE RLS remain active on kitchen_tickets.
ALTER TABLE public.kitchen_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.kitchen_tickets FORCE ROW LEVEL SECURITY;
