-- BEGFLOW 2.0 — Migration 0005: Local Print Bridge, Immutable Audit Logs, Backups & Future AI Doctor

CREATE TABLE IF NOT EXISTS print_bridge_devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  device_name TEXT NOT NULL,
  os_platform TEXT NOT NULL CHECK (os_platform IN ('WINDOWS','LINUX','MACOS','ANDROID','IOS')),
  device_token_hash TEXT NOT NULL UNIQUE,
  last_seen_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS printers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  bridge_device_id UUID NOT NULL,
  name TEXT NOT NULL,
  transport TEXT NOT NULL CHECK (transport IN ('USB','BLUETOOTH','WIFI_LAN')),
  endpoint_hint TEXT NOT NULL,
  paper_width_mm INTEGER NOT NULL DEFAULT 80 CHECK (paper_width_mm IN (58, 80)),
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, bridge_device_id) REFERENCES print_bridge_devices(tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS print_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  printer_id UUID NOT NULL,
  kitchen_ticket_id UUID,
  idempotency_key TEXT NOT NULL,
  payload_escpos_base64 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED','CLAIMED','PRINTED','FAILED')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0 AND attempts <= 10),
  last_error TEXT,
  claimed_at TIMESTAMPTZ,
  printed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id, printer_id) REFERENCES printers(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, kitchen_ticket_id) REFERENCES kitchen_tickets(tenant_id, id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_print_jobs_queue ON print_jobs(tenant_id, status, created_at) WHERE status IN ('QUEUED','CLAIMED');

-- Append-only audit log (begflow_app receives INSERT + scoped SELECT only; UPDATE/DELETE revoked in 0006).
CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE RESTRICT,
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  actor_role TEXT,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  request_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_tenant_time ON audit_logs(tenant_id, created_at DESC);

-- Provider-independent encrypted backup ledger (NO cloud vendor committed yet).
CREATE TABLE IF NOT EXISTS backup_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_type TEXT NOT NULL CHECK (provider_type IN ('local_encrypted','s3_compatible_tbd')),
  storage_key TEXT NOT NULL,
  sha256_checksum TEXT NOT NULL,
  size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
  encrypted BOOLEAN NOT NULL DEFAULT true CHECK (encrypted = true),
  verified_at TIMESTAMPTZ,
  status TEXT NOT NULL CHECK (status IN ('COMPLETED','FAILED','VERIFIED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Future Phase 8: Strictly Super Admin-only sanitized diagnostic reports.
CREATE TABLE IF NOT EXISTS ai_diagnostic_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_by_user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  summary TEXT NOT NULL,
  sanitized_metrics JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
