-- BEGFLOW 2.0 — Migration 0010: Strictly Scoped Pre-Auth & Invite RLS Helper Functions
-- Additive & idempotent. Does NOT modify migrations 0001..0009, table schemas, grants, or FORCE RLS policies.
--
-- Execution requirement:
--   Apply as the privileged migration owner (e.g., begflow_admin in local Docker PostgreSQL 16),
--   NEVER as unprivileged begflow_app.
--
-- Security design:
--   - Every helper uses SECURITY DEFINER with fixed SET search_path = pg_catalog.
--   - Every object and function reference is fully schema-qualified.
--   - EXECUTE is revoked from PUBLIC and granted strictly to begflow_app.
--   - Zero generic tenant-isolation bypasses; zero audit_logs RLS bypasses.
--   - Raw passwords, session tokens, refresh tokens, and invite token hashes are NEVER returned.

-- 1. Pre-auth login membership lookup (single user_id, optional exact tenant slug, LIMIT 1)
CREATE OR REPLACE FUNCTION public.bf_lookup_active_membership_for_login(
  p_user_id UUID,
  p_tenant_slug TEXT DEFAULT NULL
)
RETURNS TABLE (
  membership_id UUID,
  tenant_id UUID,
  role_key TEXT,
  tenant_slug TEXT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT m.id, m.tenant_id, m.role_key, t.slug
  FROM public.tenant_memberships AS m
  JOIN public.tenants AS t ON t.id = m.tenant_id
  WHERE p_user_id IS NOT NULL
    AND m.user_id = p_user_id
    AND m.is_active = true
    AND m.role_key <> 'SUPER_ADMIN'
    AND (
      p_tenant_slug IS NULL
      OR pg_catalog.btrim(p_tenant_slug) = ''
      OR t.slug = pg_catalog.lower(pg_catalog.btrim(p_tenant_slug))
    )
  ORDER BY m.created_at ASC
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.bf_lookup_active_membership_for_login(UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.bf_lookup_active_membership_for_login(UUID, TEXT) TO begflow_app;

-- 2. Public staff invitation preview lookup (exact 64-char hex SHA-256 hash only; excludes expired/revoked/accepted)
--    Never returns invite_token_hash, tenant_id, invite id, or inviter membership id.
CREATE OR REPLACE FUNCTION public.bf_lookup_public_invite_preview(
  p_token_hash TEXT
)
RETURNS TABLE (
  tenant_slug TEXT,
  display_name TEXT,
  email TEXT,
  full_name TEXT,
  role_key TEXT,
  expires_at TIMESTAMPTZ
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT t.slug, t.display_name, i.email, i.full_name, i.role_key, i.expires_at
  FROM public.staff_invites AS i
  JOIN public.tenants AS t ON t.id = i.tenant_id
  WHERE p_token_hash IS NOT NULL
    AND pg_catalog.length(p_token_hash) = 64
    AND p_token_hash ~ '^[a-f0-9]{64}$'
    AND i.invite_token_hash = p_token_hash
    AND i.accepted_at IS NULL
    AND i.revoked_at IS NULL
    AND i.expires_at > pg_catalog.now()
    AND i.role_key <> 'SUPER_ADMIN'
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.bf_lookup_public_invite_preview(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.bf_lookup_public_invite_preview(TEXT) TO begflow_app;

-- 3. Minimal invite tenant resolver for acceptStaffInvite (exact 64-char hex SHA-256 hash only).
--    Returns ONLY (invite_id, tenant_id) so the caller immediately binds set_config('app.tenant_id', ..., true)
--    and performs the locked read, expiry/revocation validation, user creation, membership insert,
--    invite acceptance update, and audit insert strictly under normal FORCE RLS.
CREATE OR REPLACE FUNCTION public.bf_resolve_invite_tenant(
  p_token_hash TEXT
)
RETURNS TABLE (
  invite_id UUID,
  tenant_id UUID
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT i.id, i.tenant_id
  FROM public.staff_invites AS i
  WHERE p_token_hash IS NOT NULL
    AND pg_catalog.length(p_token_hash) = 64
    AND p_token_hash ~ '^[a-f0-9]{64}$'
    AND i.invite_token_hash = p_token_hash
    AND i.role_key <> 'SUPER_ADMIN'
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.bf_resolve_invite_tenant(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.bf_resolve_invite_tenant(TEXT) TO begflow_app;
