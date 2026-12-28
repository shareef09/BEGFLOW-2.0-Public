-- BEGFLOW 2.0 — Migration 0009: Phase 3 Authentication, Refresh Rotation, Lockout, Password Resets & Expanded RBAC
-- Strictly additive & idempotent. Preserves all Phase 1 & Phase 2 tables, composite keys, and FORCE RLS policies.

-- 1. Expand RBAC role CHECK constraint to include ADMIN and ORDER_MANAGER
DO $$
DECLARE
  chk_name TEXT;
BEGIN
  SELECT conname INTO chk_name
  FROM pg_constraint
  WHERE conrelid = 'roles'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%OWNER%';

  IF chk_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE roles DROP CONSTRAINT %I;', chk_name);
  END IF;

  ALTER TABLE roles
    ADD CONSTRAINT roles_key_allowed_chk
    CHECK (key IN ('SUPER_ADMIN','OWNER','ADMIN','MANAGER','ORDER_MANAGER','CASHIER','WAITER','KITCHEN_STAFF'));
END
$$;

-- Seed new roles & permissions idempotently (parity with shared/constants/domain.ts)
INSERT INTO roles (key, description) VALUES
  ('ADMIN', 'Restaurant administrator with settings, staff, menu, table, order, kitchen, printer, payment, and audit control'),
  ('ORDER_MANAGER', 'Order operations lead managing order flow, assignment, serving, stock toggles, kitchen read, and reprints')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_key, permission_key) VALUES
  -- ADMIN
  ('ADMIN', 'tenant:settings:manage'),
  ('ADMIN', 'staff:manage'),
  ('ADMIN', 'menu:manage'),
  ('ADMIN', 'menu:stock:toggle'),
  ('ADMIN', 'tables:manage'),
  ('ADMIN', 'tables:qr:rotate'),
  ('ADMIN', 'orders:create'),
  ('ADMIN', 'orders:read'),
  ('ADMIN', 'orders:assign'),
  ('ADMIN', 'orders:serve'),
  ('ADMIN', 'kitchen:read'),
  ('ADMIN', 'kitchen:update'),
  ('ADMIN', 'printers:manage'),
  ('ADMIN', 'printers:reprint'),
  ('ADMIN', 'payments:read'),
  ('ADMIN', 'payments:refund'),
  ('ADMIN', 'audit:read'),

  -- ORDER_MANAGER
  ('ORDER_MANAGER', 'menu:stock:toggle'),
  ('ORDER_MANAGER', 'orders:create'),
  ('ORDER_MANAGER', 'orders:read'),
  ('ORDER_MANAGER', 'orders:assign'),
  ('ORDER_MANAGER', 'orders:serve'),
  ('ORDER_MANAGER', 'kitchen:read'),
  ('ORDER_MANAGER', 'printers:reprint'),
  ('ORDER_MANAGER', 'payments:read')
ON CONFLICT (role_key, permission_key) DO NOTHING;

-- 2. Account lockout and login metadata on users
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS failed_login_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;

-- 3. Session revocation reason & composite lookup index for instant staff/user revocation
ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS revoked_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_sessions_tenant_user_active
  ON sessions(tenant_id, user_id)
  WHERE revoked_at IS NULL;

-- 4. One-time password reset tokens (SHA-256 hash ONLY — raw token never stored in DB)
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_password_reset_user_active
  ON password_reset_tokens(user_id)
  WHERE used_at IS NULL;

GRANT SELECT, INSERT, UPDATE ON password_reset_tokens TO begflow_app;
