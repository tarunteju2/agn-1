import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { applyMigrations } from '../src/migrations.js';
import { createApiPrincipalResolver } from '../src/api-principals.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const skip = databaseUrl ? false : 'TEST_DATABASE_URL not set';
const appRole = 'agnos_app';

let adminPool;
const tenantIds = [];
const principalIds = [];

function getAdminPool() {
  adminPool ??= new pg.Pool({ connectionString: databaseUrl, max: 3 });
  return adminPool;
}

async function ensureAppRole() {
  await getAdminPool().query(`DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${appRole}') THEN
      CREATE ROLE ${appRole} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION;
    END IF;
  END
  $$`);
}

async function newTenant(status = 'active') {
  const id = `lookup-${randomUUID().slice(0, 8)}`;
  tenantIds.push(id);
  await getAdminPool().query(
    'INSERT INTO tenants (id, display_name, status) VALUES ($1, $2, $3)',
    [id, id, status],
  );
  return id;
}

async function insertPrincipal({ tenantId, digest, scopes = ['runs:read'], role = 'read-only', revokedAt = null, expiresAt = null }) {
  const id = randomUUID();
  principalIds.push(id);
  await getAdminPool().query(
    `INSERT INTO api_principals (id, tenant_id, key_prefix, token_digest, principal_role, scopes, revoked_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [id, tenantId, 'agn_test_', digest, role, scopes, revokedAt, expiresAt],
  );
  return id;
}

async function ensureMigrations() {
  await ensureAppRole();
  await applyMigrations(getAdminPool(), { logger: { log() {} } });
  await getAdminPool().query('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE runs TO agnos_app');
}

test.before(async () => {
  if (!databaseUrl) return;
  await ensureMigrations();
  const acl = await getAdminPool().query(`
    SELECT
      proc.prosecdef,
      proc.proconfig,
      COALESCE(bool_or(acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'), false) AS public_execute,
      COALESCE(
        array_agg(role.rolname::text ORDER BY role.rolname::text)
          FILTER (WHERE acl.grantee NOT IN (0, proc.proowner) AND acl.privilege_type = 'EXECUTE'),
        ARRAY[]::text[]
      ) AS grantees
    FROM pg_catalog.pg_proc AS proc
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(proc.proacl, pg_catalog.acldefault('f', proc.proowner))
    ) AS acl
    LEFT JOIN pg_catalog.pg_roles AS role ON role.oid = acl.grantee
    WHERE proc.oid = 'public.lookup_api_principal(bytea)'::regprocedure
    GROUP BY proc.prosecdef, proc.proconfig
  `);
  assert.deepEqual(acl.rows, [{
    prosecdef: true,
    proconfig: ['search_path=pg_catalog, public'],
    public_execute: false,
    grantees: [appRole],
  }]);
});

test.after(async () => {
  if (!databaseUrl) return;
  if (tenantIds.length) await getAdminPool().query('DELETE FROM tenants WHERE id = ANY($1::text[])', [tenantIds]).catch(() => {});
  await adminPool?.end();
});

test('pre-auth lookup returns minimal principal claims without token material', { skip }, async () => {
  const tenantId = await newTenant();
  const token = randomBytes(32);
  const digest = createHash('sha256').update(token).digest();
  const principalId = await insertPrincipal({ tenantId, digest, scopes: ['runs:read', 'runs:write'], role: 'operator' });
  const client = await getAdminPool().connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${appRole}`);
    const attributes = await client.query(
      'SELECT rolsuper, rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = current_user',
    );
    assert.deepEqual(attributes.rows, [{ rolsuper: false, rolbypassrls: false }]);

    await client.query('SAVEPOINT direct_principal_table_access');
    await assert.rejects(
      client.query('SELECT token_digest FROM public.api_principals'),
      (error) => error.code === '42501',
    );
    await client.query('ROLLBACK TO SAVEPOINT direct_principal_table_access');

    const { rows } = await client.query('SELECT * FROM public.lookup_api_principal($1)', [digest]);
    assert.deepEqual(rows, [{
      tenant_id: tenantId,
      principal_id: principalId,
      principal_role: 'operator',
      scopes: ['runs:read', 'runs:write'],
      status: 'active',
    }]);
    assert.equal(JSON.stringify(rows).includes(token.toString('hex')), false);
    assert.deepEqual(Object.keys(rows[0]).sort(), ['principal_id', 'principal_role', 'scopes', 'status', 'tenant_id']);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
});

test('lookup rejects unknown, malformed, expired, and revoked credentials', { skip }, async () => {
  const tenantId = await newTenant();
  const expiredDigest = createHash('sha256').update(randomBytes(32)).digest();
  const revokedDigest = createHash('sha256').update(randomBytes(32)).digest();
  await insertPrincipal({ tenantId, digest: expiredDigest, expiresAt: new Date(Date.now() - 60_000) });
  await insertPrincipal({ tenantId, digest: revokedDigest, revokedAt: new Date() });

  const client = await getAdminPool().connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${appRole}`);
    for (const digest of [Buffer.alloc(32, 7), Buffer.alloc(31, 7), Buffer.alloc(33, 7), expiredDigest, revokedDigest]) {
      const { rows } = await client.query('SELECT * FROM public.lookup_api_principal($1)', [digest]);
      assert.deepEqual(rows, []);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
});

test('lookup surfaces suspended tenant lifecycle state for caller rejection', { skip }, async () => {
  const tenantId = await newTenant('suspended');
  const digest = createHash('sha256').update(randomBytes(32)).digest();
  const principalId = await insertPrincipal({ tenantId, digest });
  const client = await getAdminPool().connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${appRole}`);
    const { rows } = await client.query('SELECT * FROM public.lookup_api_principal($1)', [digest]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].principal_id, principalId);
    assert.equal(rows[0].status, 'suspended');
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
});

test('api_principals RLS hides rows without tenant context and across tenants', { skip }, async () => {
  await ensureMigrations();
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const role = `agnos_principal_rls_${suffix}`;
  const password = randomBytes(24).toString('base64url');
  const tenantA = await newTenant();
  const tenantB = await newTenant();
  const principalA = await insertPrincipal({ tenantId: tenantA, digest: randomBytes(32) });
  const principalB = await insertPrincipal({ tenantId: tenantB, digest: randomBytes(32) });
  let rolePool;
  let client;
  let transactionOpen = false;

  try {
    await getAdminPool().query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS`);
    await getAdminPool().query(`GRANT SELECT ON TABLE public.api_principals TO "${role}"`);

    const roleUrl = new URL(databaseUrl);
    roleUrl.username = role;
    roleUrl.password = password;
    rolePool = new pg.Pool({ connectionString: roleUrl.toString(), max: 1 });
    client = await rolePool.connect();
    await client.query('BEGIN');
    transactionOpen = true;

    const attributes = await client.query(
      'SELECT rolsuper, rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = current_user',
    );
    assert.deepEqual(attributes.rows, [{ rolsuper: false, rolbypassrls: false }]);
    assert.deepEqual((await client.query('SELECT id FROM public.api_principals')).rows, []);

    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
    assert.deepEqual(
      (await client.query('SELECT id FROM public.api_principals ORDER BY id')).rows,
      [{ id: principalA }],
    );
    assert.deepEqual(
      (await client.query('SELECT id FROM public.api_principals WHERE id = $1', [principalB])).rows,
      [],
    );
    await client.query('COMMIT');
    transactionOpen = false;
  } finally {
    if (transactionOpen) await client?.query('ROLLBACK').catch(() => {});
    client?.release();
    await rolePool?.end();
    await getAdminPool().query(`DROP OWNED BY "${role}"`).catch(() => {});
    await getAdminPool().query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
  }
});


test('resolver returns minimal active claims and observes revocation immediately', { skip }, async () => {
  const tenantId = await newTenant();
  const token = randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(token).digest();
  const principalId = await insertPrincipal({ tenantId, digest, scopes: ['runs:read', 'runs:write'], role: 'operator' });
  const expiredToken = randomBytes(32).toString('base64url');
  await insertPrincipal({
    tenantId,
    digest: createHash('sha256').update(expiredToken).digest(),
    expiresAt: new Date(Date.now() - 60_000),
  });
  const resolver = createApiPrincipalResolver({ connectionString: databaseUrl, logger: { error() {} } });
  try {
    const claims = await resolver.resolve(token);
    assert.deepEqual(claims, {
      tenantId,
      principalId,
      role: 'operator',
      scopes: ['runs:read', 'runs:write'],
      status: 'active',
    });
    assert.equal(JSON.stringify(claims).includes(token), false);
    assert.equal(await resolver.resolve('unknown'), null);
    assert.equal(await resolver.resolve(''), null);
    assert.equal(await resolver.resolve('x'.repeat(4097)), null);
    assert.equal(await resolver.resolve(expiredToken), null);

    await getAdminPool().query('UPDATE api_principals SET revoked_at = now() WHERE id = $1', [principalId]);
    assert.equal(await resolver.resolve(token), null);
  } finally {
    await resolver.close();
  }
  await assert.rejects(() => resolver.resolve(token));
});

test('resolver surfaces suspended and archived tenant lifecycle states', { skip }, async () => {
  const suspendedTenant = await newTenant('suspended');
  const archivedTenant = await newTenant('archived');
  const suspendedToken = randomBytes(32).toString('base64url');
  const archivedToken = randomBytes(32).toString('base64url');
  const suspendedId = await insertPrincipal({
    tenantId: suspendedTenant,
    digest: createHash('sha256').update(suspendedToken).digest(),
  });
  const archivedId = await insertPrincipal({
    tenantId: archivedTenant,
    digest: createHash('sha256').update(archivedToken).digest(),
  });
  const resolver = createApiPrincipalResolver({ connectionString: databaseUrl, logger: { error() {} } });
  try {
    assert.deepEqual(await resolver.resolve(suspendedToken), {
      tenantId: suspendedTenant,
      principalId: suspendedId,
      role: 'read-only',
      scopes: ['runs:read'],
      status: 'suspended',
    });
    assert.deepEqual(await resolver.resolve(archivedToken), {
      tenantId: archivedTenant,
      principalId: archivedId,
      role: 'read-only',
      scopes: ['runs:read'],
      status: 'archived',
    });
  } finally {
    await resolver.close();
  }
});

test('resolver works through a provisioned runtime role and rejects invalid database URLs', { skip }, async () => {
  assert.throws(() => createApiPrincipalResolver({ connectionString: 'mysql://localhost/db' }), /DATABASE_URL/);
  assert.throws(() => createApiPrincipalResolver({ connectionString: '' }), /DATABASE_URL/);

  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const role = `agnos_resolver_${suffix}`;
  const password = randomBytes(32).toString('hex');
  const tenantId = await newTenant();
  const token = randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(token).digest();
  const principalId = await insertPrincipal({ tenantId, digest });
  let resolver;
  try {
    const setup = await getAdminPool().connect();
    try {
      const { ensureAppRole } = await import('../src/db-role.js');
      await ensureAppRole(setup, { role, password });
    } finally {
      setup.release();
    }
    const roleUrl = new URL(databaseUrl);
    roleUrl.username = role;
    roleUrl.password = password;
    resolver = createApiPrincipalResolver({ connectionString: roleUrl.toString(), logger: { error() {} } });
    assert.deepEqual(await resolver.resolve(token), {
      tenantId,
      principalId,
      role: 'read-only',
      scopes: ['runs:read'],
      status: 'active',
    });
  } finally {
    await resolver?.close();
    await getAdminPool().query(`DROP OWNED BY "${role}"`).catch(() => {});
    await getAdminPool().query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
  }
});
