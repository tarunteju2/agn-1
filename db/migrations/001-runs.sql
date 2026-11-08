-- Agnos run store baseline.

CREATE TABLE IF NOT EXISTS runs (
  id uuid PRIMARY KEY,
  tenant_id text NOT NULL CHECK (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'),
  suite text NOT NULL CHECK (suite = 'smoke'),
  status text NOT NULL CHECK (status IN ('queued', 'running', 'passed', 'failed', 'interrupted')),
  created_at timestamptz NOT NULL,
  started_at timestamptz,
  finished_at timestamptz,
  trigger_kind text CHECK (trigger_kind IN ('api', 'github')),
  delivery text,
  event text,
  action text,
  repository text,
  pull_number integer CHECK (pull_number IS NULL OR pull_number > 0),
  head_sha text CHECK (head_sha IS NULL OR head_sha ~* '^[0-9a-f]{40}$'),
  installation_id bigint CHECK (installation_id IS NULL OR installation_id > 0),
  error text,
  result jsonb,
  artifacts text[] NOT NULL DEFAULT '{}',
  idempotency_key text,
  workflow_id text,
  environment_lease text,
  cost_budget_cents integer CHECK (cost_budget_cents IS NULL OR cost_budget_cents >= 0),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 2 CHECK (max_attempts >= 1 AND max_attempts <= 10),
  next_attempt_at timestamptz,
  lease_expires_at timestamptz,
  worker_id text CHECK (worker_id IS NULL OR length(worker_id) BETWEEN 1 AND 128),
  CHECK (trigger_kind IS DISTINCT FROM 'github' OR (delivery IS NOT NULL AND repository IS NOT NULL AND pull_number IS NOT NULL AND head_sha IS NOT NULL))
);

ALTER TABLE runs ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0);
ALTER TABLE runs ADD COLUMN IF NOT EXISTS max_attempts integer NOT NULL DEFAULT 2 CHECK (max_attempts >= 1 AND max_attempts <= 10);
ALTER TABLE runs ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS worker_id text CHECK (worker_id IS NULL OR length(worker_id) BETWEEN 1 AND 128);

CREATE UNIQUE INDEX IF NOT EXISTS runs_tenant_delivery_key ON runs (tenant_id, delivery) WHERE delivery IS NOT NULL;
CREATE INDEX IF NOT EXISTS runs_tenant_created_idx ON runs (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS runs_tenant_dispatch_idx ON runs (tenant_id, created_at) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS runs_tenant_lease_idx ON runs (tenant_id, lease_expires_at) WHERE status = 'running';

ALTER TABLE runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE runs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS runs_tenant_isolation ON runs;
CREATE POLICY runs_tenant_isolation ON runs
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
