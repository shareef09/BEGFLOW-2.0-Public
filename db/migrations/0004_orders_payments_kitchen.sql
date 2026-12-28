-- BEGFLOW 2.0 — Migration 0004: Orders, Snapshots, Cashfree Prepaid Payments & Kitchen Tickets

CREATE TABLE IF NOT EXISTS orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  table_id UUID NOT NULL,
  order_number TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'DRAFT','PAYMENT_PENDING','PAID','ACCEPTED','PREPARING','READY',
    'SERVED','COMPLETED','PAYMENT_FAILED','PAYMENT_EXPIRED','CANCELLED',
    'REFUND_PENDING','REFUNDED'
  )),
  idempotency_key TEXT NOT NULL,
  customer_name TEXT,
  customer_phone TEXT,
  assigned_membership_id UUID,
  subtotal_paise BIGINT NOT NULL CHECK (subtotal_paise >= 0),
  cgst_paise BIGINT NOT NULL CHECK (cgst_paise >= 0),
  sgst_paise BIGINT NOT NULL CHECK (sgst_paise >= 0),
  total_paise BIGINT NOT NULL CHECK (total_paise = subtotal_paise + cgst_paise + sgst_paise),
  currency_code CHAR(3) NOT NULL DEFAULT 'INR' CHECK (currency_code = 'INR'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, order_number),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id, table_id) REFERENCES dining_tables(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, assigned_membership_id) REFERENCES tenant_memberships(tenant_id, id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_orders_tenant_status ON orders(tenant_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS order_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  order_id UUID NOT NULL,
  menu_item_id UUID NOT NULL,
  item_name_snapshot TEXT NOT NULL,
  variant_label_snapshot TEXT,
  unit_price_paise_snapshot BIGINT NOT NULL CHECK (unit_price_paise_snapshot >= 0),
  tax_rate_bps_snapshot INTEGER NOT NULL CHECK (tax_rate_bps_snapshot BETWEEN 0 AND 2800),
  quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 100),
  line_subtotal_paise BIGINT NOT NULL CHECK (line_subtotal_paise >= 0),
  line_tax_paise BIGINT NOT NULL CHECK (line_tax_paise >= 0),
  line_total_paise BIGINT NOT NULL CHECK (line_total_paise = line_subtotal_paise + line_tax_paise),
  notes TEXT,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, menu_item_id) REFERENCES menu_items(tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS order_status_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  order_id UUID NOT NULL,
  from_status TEXT,
  to_status TEXT NOT NULL,
  actor_membership_id UUID,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('CUSTOMER','STAFF','SYSTEM_WEBHOOK')),
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, actor_membership_id) REFERENCES tenant_memberships(tenant_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  order_id UUID NOT NULL,
  provider TEXT NOT NULL DEFAULT 'CASHFREE' CHECK (provider = 'CASHFREE'),
  cf_order_id TEXT NOT NULL UNIQUE,
  cf_payment_id TEXT UNIQUE,
  amount_paise BIGINT NOT NULL CHECK (amount_paise > 0),
  currency_code CHAR(3) NOT NULL DEFAULT 'INR' CHECK (currency_code = 'INR'),
  status TEXT NOT NULL CHECK (status IN ('PENDING','PAID','FAILED','EXPIRED','REFUND_PENDING','REFUNDED')),
  s2s_verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders(tenant_id, id) ON DELETE RESTRICT
);

-- Idempotent webhook event log prevents duplicate payment processing or double KOT printing.
CREATE TABLE IF NOT EXISTS payment_webhook_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider TEXT NOT NULL CHECK (provider = 'CASHFREE'),
  event_id TEXT NOT NULL,
  cf_order_id TEXT,
  event_type TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, event_id)
);

-- Kitchen ticket rows are strictly created ONLY after verified prepaid PAID state.
CREATE TABLE IF NOT EXISTS kitchen_tickets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  order_id UUID NOT NULL,
  kot_number TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED','PREPARING','READY','BUMPED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, order_id),
  UNIQUE (tenant_id, kot_number),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders(tenant_id, id) ON DELETE RESTRICT
);
