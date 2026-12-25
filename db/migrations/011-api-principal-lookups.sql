-- Tenant-scoped API principals and a narrowly scoped pre-authentication lookup.
-- The migration runner must use the trusted migration owner (agn_migrator in
-- production), not the runtime app role.

CREATE TABLE IF NOT EXISTS api_principals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  key_prefix text NOT NULL CHECK (char_length(key_prefix) BETWEEN 1 AND 32),
  token_digest bytea NOT NULL UNIQUE CHECK (octet_length(token_digest) = 32),
  principal_role text NOT NULL CHECK (principal_role IN ('read-only', 'operator', 'admin')),
  scopes text[] NOT NULL DEFAULT ARRAY[]::text[],
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS api_principals_tenant_id_idx
  ON api_principals (tenant_id, id);

ALTER TABLE api_principals ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_principals FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS api_principals_tenant_isolation ON api_principals;
CREATE POLICY api_principals_tenant_isolation ON api_principals
  USING (
    tenant_id = current_setting('app.tenant_id', true)
    OR current_user = 'agn_migrator'
  )
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

CREATE OR REPLACE FUNCTION public.lookup_api_principal(p_token_digest bytea)
RETURNS TABLE (
  tenant_id text,
  principal_id uuid,
  principal_role text,
  scopes text[],
  status text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
  SELECT p.tenant_id, p.id, p.principal_role, p.scopes, t.status
  FROM public.api_principals AS p
  JOIN public.tenants AS t ON t.id = p.tenant_id
  WHERE p_token_digest IS NOT NULL
    AND octet_length(p_token_digest) = 32
    AND p.token_digest = p_token_digest
    AND p.revoked_at IS NULL
    AND (p.expires_at IS NULL OR p.expires_at > statement_timestamp())
$function$;

REVOKE ALL ON FUNCTION public.lookup_api_principal(bytea) FROM PUBLIC;

-- Role provisioning precedes this migration in production. Conditional grant
-- keeps local test databases without pre-provisioned runtime roles migratable.
-- Canonical runtime role name is `agnos_app` (see src/db-role.js,
-- docker-compose.yml DATABASE_URL, .env.example). Grants cover both spellings
-- during the rename window so already-provisioned environments don't break.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'agnos_app') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.lookup_api_principal(bytea) TO agnos_app';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'agn_app') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.lookup_api_principal(bytea) TO agn_app';
  END IF;
END
$$;

-- TODO: Set role-level statement_timeout separately for API (30s) and
-- background workers (5m); current runtime role provisioning is out of scope.