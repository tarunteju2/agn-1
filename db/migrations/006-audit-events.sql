-- Durable audit trail for control-plane actions and artifact access. Append-only for the app role.

CREATE TABLE IF NOT EXISTS audit_events (
  id uuid PRIMARY KEY,
  tenant_id text NOT NULL CHECK (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'),
  operation text NOT NULL CHECK (operation ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  resource_type text NOT NULL CHECK (resource_type ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  resource_id text CHECK (resource_id IS NULL OR char_length(resource_id) <= 128),
  outcome text NOT NULL CHECK (outcome IN ('accepted', 'denied', 'succeeded', 'failed')),
  request_id text CHECK (request_id IS NULL OR request_id ~ '^[A-Za-z0-9_-]{8,64}$'),
  detail jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS audit_events_tenant_isolation ON audit_events;
CREATE POLICY audit_events_tenant_isolation ON audit_events
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

CREATE INDEX IF NOT EXISTS audit_events_tenant_created_idx
  ON audit_events (tenant_id, created_at DESC, id);
