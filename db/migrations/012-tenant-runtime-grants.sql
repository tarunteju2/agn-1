-- Apply tenant registry and pre-auth lookup privileges to already-provisioned
-- runtime roles. Fresh environments receive the same grants from
-- src/db-role.js during role provisioning.

REVOKE ALL PRIVILEGES ON TABLE public.tenants FROM PUBLIC;

DO $$
DECLARE
  runtime_role text;
  role_exists boolean;
BEGIN
  FOREACH runtime_role IN ARRAY ARRAY['agnos_app', 'agn_app']
  LOOP
    SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = runtime_role) INTO role_exists;
    CONTINUE WHEN NOT role_exists;

    EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', runtime_role);
    EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE public.tenants FROM %I', runtime_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.tenants TO %I', runtime_role);
    EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE public.api_principals FROM %I', runtime_role);
    EXECUTE format('REVOKE ALL ON FUNCTION public.lookup_api_principal(bytea) FROM %I', runtime_role);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.lookup_api_principal(bytea) TO %I', runtime_role);
  END LOOP;
END
$$;
