-- BEGFLOW 2.0 — Migration 0008: Seed RBAC Roles & Role Permissions
-- Fixes missing seed rows for roles(key) referenced by tenant_memberships(role_key).
-- Safe and idempotent: uses ON CONFLICT DO NOTHING so re-running never fails or overwrites.
-- Execute as begflow_admin / migrator during bootstrap.

INSERT INTO roles (key, description) VALUES
  ('SUPER_ADMIN', 'Isolated platform administrator (AI SaaS Doctor, backups, tenant metadata only)'),
  ('OWNER', 'Restaurant owner with full tenant settings, staff, menu, table, payment, and audit control'),
  ('MANAGER', 'Restaurant manager with menu, table, order, kitchen, printer, and audit read access'),
  ('CASHIER', 'Front-counter cashier for orders, assignment, stock toggles, reprints, and payment reads'),
  ('WAITER', 'Floor staff with read-only menu/orders/table view and order serving permissions'),
  ('KITCHEN_STAFF', 'Kitchen display staff with ticket status updates, stock toggles, and KOT reprints')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_key, permission_key) VALUES
  -- SUPER_ADMIN
  ('SUPER_ADMIN', 'platform:tenants:read'),
  ('SUPER_ADMIN', 'platform:ai_doctor:run'),
  ('SUPER_ADMIN', 'platform:backups:read'),
  ('SUPER_ADMIN', 'audit:read'),

  -- OWNER
  ('OWNER', 'tenant:settings:manage'),
  ('OWNER', 'staff:manage'),
  ('OWNER', 'menu:manage'),
  ('OWNER', 'menu:stock:toggle'),
  ('OWNER', 'tables:manage'),
  ('OWNER', 'tables:qr:rotate'),
  ('OWNER', 'orders:create'),
  ('OWNER', 'orders:read'),
  ('OWNER', 'orders:assign'),
  ('OWNER', 'orders:serve'),
  ('OWNER', 'kitchen:read'),
  ('OWNER', 'kitchen:update'),
  ('OWNER', 'printers:manage'),
  ('OWNER', 'printers:reprint'),
  ('OWNER', 'payments:read'),
  ('OWNER', 'payments:refund'),
  ('OWNER', 'audit:read'),

  -- MANAGER
  ('MANAGER', 'menu:manage'),
  ('MANAGER', 'menu:stock:toggle'),
  ('MANAGER', 'tables:manage'),
  ('MANAGER', 'tables:qr:rotate'),
  ('MANAGER', 'orders:create'),
  ('MANAGER', 'orders:read'),
  ('MANAGER', 'orders:assign'),
  ('MANAGER', 'orders:serve'),
  ('MANAGER', 'kitchen:read'),
  ('MANAGER', 'kitchen:update'),
  ('MANAGER', 'printers:manage'),
  ('MANAGER', 'printers:reprint'),
  ('MANAGER', 'payments:read'),
  ('MANAGER', 'audit:read'),

  -- CASHIER
  ('CASHIER', 'menu:stock:toggle'),
  ('CASHIER', 'orders:create'),
  ('CASHIER', 'orders:read'),
  ('CASHIER', 'orders:assign'),
  ('CASHIER', 'kitchen:read'),
  ('CASHIER', 'printers:reprint'),
  ('CASHIER', 'payments:read'),

  -- WAITER
  ('WAITER', 'orders:read'),
  ('WAITER', 'orders:serve'),
  ('WAITER', 'kitchen:read'),

  -- KITCHEN_STAFF
  ('KITCHEN_STAFF', 'menu:stock:toggle'),
  ('KITCHEN_STAFF', 'kitchen:read'),
  ('KITCHEN_STAFF', 'kitchen:update'),
  ('KITCHEN_STAFF', 'printers:reprint')
ON CONFLICT (role_key, permission_key) DO NOTHING;
