-- BEGFLOW 2.0 — Migration 0006: Strict Multi-Tenant Row Level Security (RLS) & Least-Privilege Grants
-- Fail-closed rule: if app.tenant_id is empty/unset, NULLIF(..., '') evaluates to NULL => ZERO rows accessible.

-- 1. Least-privilege table grants to runtime role begflow_app
GRANT SELECT, INSERT, UPDATE ON
  tenants, users, tenant_memberships, sessions, refresh_tokens, staff_invites,
  dining_tables, menu_categories, menu_items, menu_item_variants,
  orders, order_items, order_status_history, payments,
  kitchen_tickets, print_bridge_devices, printers, print_jobs
TO begflow_app;

GRANT SELECT ON roles, role_permissions TO begflow_app;
GRANT SELECT, INSERT ON payment_webhook_events TO begflow_app;

-- Append-only audit logs: explicitly prohibit UPDATE and DELETE at DB privilege layer.
GRANT SELECT, INSERT ON audit_logs TO begflow_app;
REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs FROM begflow_app;

-- 2. Enable + FORCE RLS on every tenant-scoped table
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenants_isolation ON tenants;
CREATE POLICY tenants_isolation ON tenants
  FOR ALL TO begflow_app
  USING (id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

DO $$
DECLARE
  tbl TEXT;
  tenant_tables TEXT[] := ARRAY[
    'tenant_memberships',
    'staff_invites',
    'dining_tables',
    'menu_categories',
    'menu_items',
    'menu_item_variants',
    'orders',
    'order_items',
    'order_status_history',
    'payments',
    'kitchen_tickets',
    'print_bridge_devices',
    'printers',
    'print_jobs'
  ];
BEGIN
  FOREACH tbl IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I;', tbl || '_tenant_isolation', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON %I FOR ALL TO begflow_app
       USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)
       WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid);',
      tbl || '_tenant_isolation',
      tbl
    );
  END LOOP;
END
$$;

-- Audit logs: tenants see only their own rows; inserts must match active tenant_id.
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS audit_logs_tenant_select ON audit_logs;
CREATE POLICY audit_logs_tenant_select ON audit_logs
  FOR SELECT TO begflow_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
DROP POLICY IF EXISTS audit_logs_tenant_insert ON audit_logs;
CREATE POLICY audit_logs_tenant_insert ON audit_logs
  FOR INSERT TO begflow_app
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- Platform-only tables (NO access for regular tenant runtime role begflow_app).
ALTER TABLE backup_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE backup_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_diagnostic_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_diagnostic_reports FORCE ROW LEVEL SECURITY;
REVOKE ALL ON backup_runs FROM begflow_app;
REVOKE ALL ON ai_diagnostic_reports FROM begflow_app;
