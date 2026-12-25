-- Workstream 1A: dynamic tenant registry.
--
-- Replaces static configuration (API_TOKENS, GITHUB_TENANTS, TENANT_ID) with
-- PostgreSQL-owned tenant state so onboarding, quota edits and revocation no
-- longer require a redeploy.
--
-- Scope note: this migration ships the registry and its lifecycle state. It
-- intentionally does not add RLS here — cross-tenant discovery is exactly what
-- pre-authentication lookups need, and RLS on this table would block the
-- bootstrap path until the SECURITY DEFINER lookup functions land.

CREATE TABLE IF NOT EXISTS tenants (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'),
  display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 128),
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suspended', 'archived')),
  tier text NOT NULL DEFAULT 'default'
    CHECK (tier IN ('default', 'enterprise')),
  -- Admission and quota knobs consumed by capacity/rate-limit enforcement.
  max_queued_runs integer CHECK (max_queued_runs IS NULL OR max_queued_runs > 0),
  api_requests_per_minute integer
    CHECK (api_requests_per_minute IS NULL OR api_requests_per_minute > 0),
  artifact_retention_days integer
    CHECK (artifact_retention_days IS NULL OR artifact_retention_days > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS tenants_status_idx ON tenants (status);

-- Keep updated_at honest without trusting callers.
CREATE OR REPLACE FUNCTION tenants_touch_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tenants_touch_updated_at ON tenants;
CREATE TRIGGER tenants_touch_updated_at
  BEFORE UPDATE ON tenants
  FOR EACH ROW
  EXECUTE FUNCTION tenants_touch_updated_at();
