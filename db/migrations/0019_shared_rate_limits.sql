-- BEGFLOW 2.0 — Migration 0019: Shared PostgreSQL rate-limit buckets
-- Keys are HMAC-SHA-256 digests of limiter namespace + client address; raw IPs are never stored.
CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  key_hash CHAR(64) PRIMARY KEY CHECK (key_hash ~ '^[a-f0-9]{64}$'),
  request_count INTEGER NOT NULL CHECK (request_count >= 1),
  reset_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_rate_limit_buckets_reset_at
  ON rate_limit_buckets(reset_at);

GRANT SELECT, INSERT, UPDATE, DELETE ON rate_limit_buckets TO begflow_app;

ALTER TABLE rate_limit_buckets ENABLE ROW LEVEL SECURITY;
ALTER TABLE rate_limit_buckets FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rate_limit_buckets_runtime_access ON rate_limit_buckets;
CREATE POLICY rate_limit_buckets_runtime_access ON rate_limit_buckets
  FOR ALL TO begflow_app
  USING (true)
  WITH CHECK (true);
