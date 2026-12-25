import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import { applyMigrations } from '../src/migrations.js';
import { ensureAppRole } from '../src/db-role.js';
import { createTenantRegistry } from '../src/tenant-registry.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const skip = databaseUrl ? false : 'TEST_DATABASE_URL not set';

let adminPool;
let migrations;
let registry;
const createdIds = [];

function getAdminPool() {
  adminPool ??= new pg.Pool({ connectionString: databaseUrl, max: 4 });
  return adminPool;
}

function ensureMigrations() {
  migrations ??= applyMigrations(getAdminPool(), { logger: { log() {} } });
  return migrations;
}

async function newId(prefix = 'tenant') {
  const id = `${prefix}-${randomUUID().slice(0, 8)}`;
  createdIds.push(id);
  return id;
}

test.before(async () => {
  if (!databaseUrl) return;
  await ensureMigrations();
  registry = createTenantRegistry({ connectionString: databaseUrl, logger: { error() {} } });
});

test.after(async () => {
  if (registry) {
    for (const id of createdIds) await getAdminPool().query('DELETE FROM tenants WHERE id = $1', [id]).catch(() => {});
    await registry.close();
  }
  await adminPool?.end();
});

test('registry rejects malformed connection strings', { skip }, () => {
  assert.throws(() => createTenantRegistry({ connectionString: 'mysql://localhost/db' }), /PostgreSQL/);
});

test('create returns a normalized tenant and rejects duplicates', { skip }, async () => {
  const id = await newId();
  const created = await registry.create({ id, displayName: '  Acme  ', tier: 'enterprise', maxQueuedRuns: 5 });
  assert.equal(created.id, id);
  assert.equal(created.displayName, 'Acme');
  assert.equal(created.tier, 'enterprise');
  assert.equal(created.status, 'active');
  assert.equal(created.maxQueuedRuns, 5);
  assert.equal(await registry.create({ id, displayName: 'Other' }), null);
});

test('create validates id, display name, status and tier', { skip }, async () => {
  const a = await newId();
  const b = await newId();
  const c = await newId();
  const d = await newId();
  await assert.rejects(() => registry.create({ id: 'bad id', displayName: 'x' }), /Tenant ID/);
  await assert.rejects(() => registry.create({ id: a, displayName: '   ' }), /display name/);
  await assert.rejects(() => registry.create({ id: b, displayName: 'x', status: 'gone' }), /status/);
  await assert.rejects(() => registry.create({ id: c, displayName: 'x', tier: 'gold' }), /tier/);
  await assert.rejects(() => registry.create({ id: d, displayName: 'x', maxQueuedRuns: 0 }), /max queued/);
});

test('update patches only supplied fields and bumps updated_at', { skip }, async () => {
  const id = await newId();
  const created = await registry.create({ id, displayName: 'Before' });
  const updated = await registry.update(id, { displayName: 'After', status: 'suspended' });
  assert.equal(updated.displayName, 'After');
  assert.equal(updated.status, 'suspended');
  assert.equal(updated.tier, created.tier);
  assert.ok(new Date(updated.updatedAt) >= new Date(created.updatedAt));
  assert.equal(await registry.update(await newId(), { status: 'active' }), null);
});

test('update with an empty patch returns the current row', { skip }, async () => {
  const id = await newId();
  await registry.create({ id, displayName: 'Stable' });
  const same = await registry.update(id, {});
  assert.equal(same.id, id);
  assert.equal(same.displayName, 'Stable');
});

test('get and list are scoped correctly', { skip }, async () => {
  const id = await newId();
  await registry.create({ id, displayName: 'Listed', status: 'suspended' });
  assert.equal((await registry.get(id)).displayName, 'Listed');
  assert.equal(await registry.get(await newId()), null);
  const suspended = await registry.list({ status: 'suspended' });
  assert.ok(suspended.some((tenant) => tenant.id === id));
  assert.ok(suspended.every((tenant) => tenant.status === 'suspended'));
  await assert.rejects(() => registry.list({ status: 'bogus' }), /status filter/);
});

test('seed is create-only and never clobbers operator edits', { skip }, async () => {
  const existing = await newId();
  const fresh = await newId();
  await registry.create({ id: existing, displayName: 'Operator Name' });
  const seeded = await registry.seed([existing, fresh, fresh]);
  assert.equal(seeded.length, 1);
  assert.equal(seeded[0].id, fresh);
  assert.equal((await registry.get(existing)).displayName, 'Operator Name');
});

test('registry reads across tenants with no app.tenant_id set', { skip }, async () => {
  const a = await newId('iso-a');
  const b = await newId('iso-b');
  await registry.create({ id: a, displayName: 'A' });
  await registry.create({ id: b, displayName: 'B' });
  const all = await registry.list();
  assert.ok(all.some((tenant) => tenant.id === a));
  assert.ok(all.some((tenant) => tenant.id === b));
});

test('runtime role gets zero rows without tenant context and cannot probe another tenant', { skip }, async () => {
  await ensureMigrations();
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const role = `agnos_test_${suffix}`;
  const password = randomBytes(32).toString('hex');
  const tenantA = await newId('rls-a');
  const tenantB = await newId('rls-b');
  await registry.create({ id: tenantA, displayName: 'RLS A' });
  await registry.create({ id: tenantB, displayName: 'RLS B' });
  const runA = randomUUID();
  const runB = randomUUID();
  let appPool;
  let appClient;
  let transactionOpen = false;

  try {
    const setup = await getAdminPool().connect();
    try {
      await ensureAppRole(setup, { role, password });
      await setup.query(`GRANT DELETE ON TABLE runs TO "${role}"`);
    } finally {
      setup.release();
    }
    await getAdminPool().query(
      `INSERT INTO runs (id, tenant_id, suite, status, created_at)
       VALUES ($1, $2, 'smoke', 'queued', now()), ($3, $4, 'smoke', 'queued', now())`,
      [runA, tenantA, runB, tenantB],
    );

    const appUrl = new URL(databaseUrl);
    appUrl.username = role;
    appUrl.password = password;
    appPool = new pg.Pool({ connectionString: appUrl.toString(), max: 1 });
    appClient = await appPool.connect();
    await appClient.query('BEGIN');
    transactionOpen = true;
    const attributes = await appClient.query(
      'SELECT rolsuper, rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = current_user',
    );
    assert.deepEqual(attributes.rows, [{ rolsuper: false, rolbypassrls: false }]);

    const unsetContext = await appClient.query('SELECT id FROM runs');
    assert.deepEqual(unsetContext.rows, []);

    await appClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
    const ownRows = await appClient.query('SELECT id FROM runs ORDER BY id');
    assert.deepEqual(ownRows.rows, [{ id: runA }]);
    const crossTenantSelect = await appClient.query('SELECT id FROM runs WHERE id = $1', [runB]);
    assert.deepEqual(crossTenantSelect.rows, []);

    await appClient.query('SAVEPOINT cross_tenant_insert');
    await assert.rejects(
      appClient.query(
        "INSERT INTO runs (id, tenant_id, suite, status, created_at) VALUES ($1, $2, 'smoke', 'queued', now())",
        [randomUUID(), tenantB],
      ),
      (error) => error.code === '42501' && /row-level security/i.test(error.message),
    );
    await appClient.query('ROLLBACK TO SAVEPOINT cross_tenant_insert');

    const crossTenantUpdate = await appClient.query("UPDATE runs SET status = 'failed' WHERE id = $1", [runB]);
    assert.equal(crossTenantUpdate.rowCount, 0);
    const crossTenantDelete = await appClient.query('DELETE FROM runs WHERE id = $1', [runB]);
    assert.equal(crossTenantDelete.rowCount, 0);
    await appClient.query('COMMIT');
    transactionOpen = false;

    const untouched = await getAdminPool().query('SELECT id, status FROM runs WHERE id = ANY($1::uuid[]) ORDER BY id', [[runA, runB]]);
    assert.deepEqual(untouched.rows.map((row) => row.id), [runA, runB].sort());
    assert.ok(untouched.rows.every((row) => row.status === 'queued'));
  } finally {
    if (transactionOpen) await appClient?.query('ROLLBACK').catch(() => {});
    appClient?.release();
    await appPool?.end();
    await getAdminPool().query('DELETE FROM runs WHERE id = ANY($1::uuid[])', [[runA, runB]]).catch(() => {});
    await getAdminPool().query(`DROP OWNED BY "${role}"`).catch(() => {});
    await getAdminPool().query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
  }
});
