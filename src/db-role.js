const rolePattern = /^[a-z_][a-z0-9_]{0,62}$/;

export function validateAppRole({ role = 'agnos_app', password } = {}) {
  if (!rolePattern.test(role)) throw new Error('App role must be 1-63 lowercase letters, digits, or underscores');
  if (typeof password !== 'string' || password.length < 32 || password.length > 128) {
    throw new Error('APP_DATABASE_PASSWORD must be 32-128 characters');
  }
}

export async function ensureAppRole(client, options = {}) {
  const { role = 'agnos_app', password } = options;
  validateAppRole(options);
  const admin = await client.query("SELECT rolsuper OR rolbypassrls AS privileged FROM pg_roles WHERE rolname = current_user");
  if (!admin.rows[0]?.privileged) throw new Error('Role setup requires a superuser or BYPASSRLS database role');
  const existing = await client.query('SELECT oid FROM pg_roles WHERE rolname = $1', [role]);
  if (existing.rowCount) {
    const memberships = await client.query(
      'SELECT 1 FROM pg_auth_members WHERE member = (SELECT oid FROM pg_roles WHERE rolname = $1)',
      [role],
    );
    if (memberships.rowCount) throw new Error('App role must not be a member of other database roles');
  }
  const attributes = `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS PASSWORD ${literal(password)}`;
  if (existing.rowCount) await client.query(`ALTER ROLE ${identifier(role)} WITH ${attributes}`);
  else await client.query(`CREATE ROLE ${identifier(role)} WITH ${attributes}`);
  for (const tableName of ['runs', 'audit_events', 'webhook_deliveries', 'api_principals']) {
    const table = await client.query(
      `SELECT pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c WHERE c.oid = to_regclass('public.${tableName}')`,
    );
    if (!table.rowCount) throw new Error(`${tableName} table missing; apply migrations first`);
    const { owner, relrowsecurity: rls, relforcerowsecurity: forcedRls } = table.rows[0];
    if (owner === role) throw new Error(`App role must not own the ${tableName} table`);
    if (!rls || !forcedRls) throw new Error(`${tableName} table must have forced row-level security`);
  }
  const tenants = await client.query(
    `SELECT pg_get_userbyid(c.relowner) AS owner
       FROM pg_class c WHERE c.oid = to_regclass('public.tenants')`,
  );
  if (!tenants.rowCount) throw new Error('tenants table missing; apply migrations first');
  if (tenants.rows[0].owner === role) throw new Error('App role must not own the tenants table');
  const principalPolicy = await client.query(
    `SELECT 1 FROM pg_policy
      WHERE polrelid = to_regclass('public.api_principals')
        AND polname = 'api_principals_tenant_isolation'`,
  );
  if (!principalPolicy.rowCount) throw new Error('api_principals is missing tenant isolation policy api_principals_tenant_isolation');
  const lookup = await client.query(
    `SELECT proc.prosecdef,
            'search_path=pg_catalog, public' = ANY(COALESCE(proc.proconfig, ARRAY[]::text[])) AS pinned_search_path
       FROM pg_proc proc
      WHERE proc.oid = to_regprocedure('public.lookup_api_principal(bytea)')`,
  );
  if (!lookup.rowCount) throw new Error('lookup_api_principal(bytea) function missing; apply migrations first');
  if (!lookup.rows[0].prosecdef || !lookup.rows[0].pinned_search_path) {
    throw new Error('lookup_api_principal(bytea) must be SECURITY DEFINER with a pinned search_path');
  }
  await client.query(`GRANT USAGE ON SCHEMA public TO ${identifier(role)}`);
  await client.query(`REVOKE ALL PRIVILEGES ON TABLE public.runs FROM ${identifier(role)}`);
  await client.query(`GRANT SELECT, INSERT, UPDATE ON TABLE public.runs TO ${identifier(role)}`);
  await client.query(`REVOKE ALL PRIVILEGES ON TABLE public.audit_events FROM ${identifier(role)}`);
  await client.query(`GRANT SELECT, INSERT ON TABLE public.audit_events TO ${identifier(role)}`);
  await client.query(`REVOKE ALL PRIVILEGES ON TABLE public.webhook_deliveries FROM ${identifier(role)}`);
  await client.query(`GRANT SELECT, INSERT, DELETE ON TABLE public.webhook_deliveries TO ${identifier(role)}`);
  await client.query(`REVOKE ALL PRIVILEGES ON TABLE public.tenants FROM ${identifier(role)}`);
  await client.query(`GRANT SELECT, INSERT, UPDATE ON TABLE public.tenants TO ${identifier(role)}`);
  await client.query(`REVOKE ALL PRIVILEGES ON TABLE public.api_principals FROM ${identifier(role)}`);
  await client.query(`GRANT EXECUTE ON FUNCTION public.lookup_api_principal(bytea) TO ${identifier(role)}`);
  await client.query(`REVOKE ALL PRIVILEGES ON TABLE public.schema_migrations FROM ${identifier(role)}`);
  return role;
}

function identifier(value) {
  return `"${value.replaceAll('"', '""')}"`;
}

function literal(value) {
  return `'${value.replaceAll("'", "''")}'`;
}
