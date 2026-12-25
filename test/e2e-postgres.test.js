import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { applyMigrations } from '../src/migrations.js';
import { createPostgresStore } from '../src/postgres-store.js';
import { createApi } from '../src/server.js';
import { createApiPrincipalResolver } from '../src/api-principals.js';
import { createDispatcher, RetryableError, CapacityError } from '../src/dispatcher.js';
import { ensureAppRole } from '../src/db-role.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const skip = databaseUrl ? false : 'TEST_DATABASE_URL not set';
const token = 'a'.repeat(64);
const workerToken = 'b'.repeat(64);
const auth = { authorization: `Bearer ${token}` };

let adminPool;
let migrations;

function getAdminPool() {
  adminPool ??= new pg.Pool({ connectionString: databaseUrl, max: 4 });
  return adminPool;
}

function ensureMigrations() {
  migrations ??= applyMigrations(getAdminPool(), { logger: { log() {} } });
  return migrations;
}

test.after(async () => {
  await adminPool?.end();
});

async function clearTenant(tenant) {
  const client = await getAdminPool().connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
    await client.query('DELETE FROM runs WHERE tenant_id = $1', [tenant]);
    await client.query('DELETE FROM audit_events WHERE tenant_id = $1', [tenant]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function waitFor(check, timeout = 10_000, label = 'condition') {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out after ${timeout}ms waiting for ${label}`);
}

async function setup(t, { execute, retryDelayMs = 50, pollIntervalMs = 25, leaseMs = 30_000 }) {
  await ensureMigrations();
  const suffix = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
  const tenant = `e2e-${suffix}`;
  const store = createPostgresStore({
    connectionString: databaseUrl,
    tenantId: tenant,
    max: 4,
    workerId: `e2e-${suffix}`,
    leaseMs,
    logger: { error() {} },
  });
  const finished = [];
  const dispatcher = createDispatcher({
    store,
    execute,
    concurrency: 1,
    retryDelayMs,
    pollIntervalMs,
    onFinished: async (run) => {
      finished.push({ id: run.id, status: run.status, attempts: run.attempts });
    },
    logger: { error() {}, info() {} },
  });
  const api = createApi({
    token,
    workerToken,
    store,
    execute,
    scheduleRuns: false,
    logger: { error() {}, info() {} },
  });
  await new Promise((resolve) => api.server.listen(0, '127.0.0.1', resolve));
  const { port } = api.server.address();
  t.after(async () => {
    dispatcher.stop();
    await new Promise((resolve) => api.server.close(resolve));
    await store.close().catch(() => {});
    await clearTenant(tenant).catch(() => {});
  });
  return { tenant, store, dispatcher, finished, base: `http://127.0.0.1:${port}` };
}

async function postRun(base) {
  const response = await fetch(`${base}/runs`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ suite: 'smoke' }),
  });
  assert.equal(response.status, 202);
  const run = await response.json();
  assert.equal(run.status, 'queued');
  return run;
}

test('e2e API routes multiple principals through isolated PostgreSQL tenant stores', { skip }, async (t) => {
  await ensureMigrations();
  const suffix = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
  const tenantA = `e2e-a-${suffix}`;
  const tenantB = `e2e-b-${suffix}`;
  const tokenB = 'c'.repeat(64);
  const storeA = createPostgresStore({ connectionString: databaseUrl, tenantId: tenantA, max: 4 });
  const storeB = createPostgresStore({ connectionString: databaseUrl, tenantId: tenantB, max: 4 });
  const stores = new Map([[tenantA, storeA], [tenantB, storeB]]);
  const api = createApi({
    token,
    workerToken,
    tenantId: tenantA,
    stores,
    apiPrincipals: new Map([
      [token, { tenantId: tenantA, role: 'operator' }],
      [tokenB, { tenantId: tenantB, role: 'operator' }],
    ]),
    execute: async () => {},
    scheduleRuns: false,
    logger: { error() {}, info() {} },
  });
  await new Promise((resolve) => api.server.listen(0, '127.0.0.1', resolve));
  const { port } = api.server.address();
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await new Promise((resolve) => api.server.close(resolve));
    await Promise.all([storeA.close(), storeB.close()]);
    await Promise.all([clearTenant(tenantA), clearTenant(tenantB)]);
  });
  const create = async (principalToken) => {
    const response = await fetch(`${base}/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${principalToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ suite: 'smoke' }),
    });
    assert.equal(response.status, 202);
    return response.json();
  };
  const runA = await create(token);
  const runB = await create(tokenB);
  const list = async (principalToken) => {
    const response = await fetch(`${base}/runs`, { headers: { authorization: `Bearer ${principalToken}` } });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.deepEqual((await list(token)).map((run) => run.id), [runA.id]);
  assert.deepEqual((await list(tokenB)).map((run) => run.id), [runB.id]);
  assert.equal((await storeA.get(runA.id)).id, runA.id);
  assert.equal(await storeA.get(runB.id), null);
  assert.equal((await storeB.get(runB.id)).id, runB.id);
  assert.equal(await storeB.get(runA.id), null);
  assert.equal((await fetch(`${base}/runs/${runA.id}`, { headers: { authorization: `Bearer ${tokenB}` } })).status, 404);
  assert.equal((await fetch(`${base}/runs/${runB.id}`, { headers: { authorization: `Bearer ${token}` } })).status, 404);
});

test('e2e persisted principal authenticates into a dynamic PostgreSQL tenant store', { skip }, async (t) => {
  await ensureMigrations();
  const suffix = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
  const defaultTenant = `e2e-dyn-default-${suffix}`;
  const dynamicTenant = `e2e-dyn-${suffix}`;
  const principalId = randomUUID();
  const principalToken = randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(principalToken).digest();
  await getAdminPool().query(
    'INSERT INTO tenants (id, display_name) VALUES ($1, $2), ($3, $4)',
    [defaultTenant, defaultTenant, dynamicTenant, dynamicTenant],
  );
  await getAdminPool().query(
    `INSERT INTO api_principals (id, tenant_id, key_prefix, token_digest, principal_role, scopes)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [principalId, dynamicTenant, 'agn_test_', digest, 'operator', ['runs:read', 'runs:write']],
  );
  const defaultStore = createPostgresStore({ connectionString: databaseUrl, tenantId: defaultTenant, max: 2 });
  const dynamicStores = new Map();
  let factoryCalls = 0;
  const resolver = createApiPrincipalResolver({ connectionString: databaseUrl, logger: { error() {} } });
  const api = createApi({
    token,
    workerToken,
    tenantId: defaultTenant,
    store: defaultStore,
    principalResolver: resolver,
    storeFactory: async (tenantId) => {
      factoryCalls += 1;
      assert.equal(tenantId, dynamicTenant);
      assert.equal(dynamicStores.has(tenantId), false);
      const store = createPostgresStore({ connectionString: databaseUrl, tenantId, max: 2 });
      dynamicStores.set(tenantId, store);
      return store;
    },
    execute: async () => {},
    scheduleRuns: false,
    logger: { error() {}, info() {} },
  });
  await new Promise((resolve) => api.server.listen(0, '127.0.0.1', resolve));
  const { port } = api.server.address();
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await new Promise((resolve) => api.server.close(resolve));
    await resolver.close().catch(() => {});
    await Promise.all([
      defaultStore.close(),
      ...[...dynamicStores.values()].map((store) => store.close()),
    ]);
    await Promise.all([clearTenant(defaultTenant), clearTenant(dynamicTenant)]).catch(() => {});
    await getAdminPool().query(
      'DELETE FROM tenants WHERE id = ANY($1::text[])',
      [[defaultTenant, dynamicTenant]],
    ).catch(() => {});
  });

  const created = await fetch(`${base}/runs`, {
    method: 'POST',
    headers: { authorization: `Bearer ${principalToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ suite: 'smoke' }),
  });
  assert.equal(created.status, 202);
  const run = await created.json();
  assert.equal(factoryCalls, 1);
  assert.equal((await dynamicStores.get(dynamicTenant).get(run.id)).id, run.id);

  const listed = await fetch(`${base}/runs`, {
    headers: { authorization: `Bearer ${principalToken}` },
  });
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json()).map((entry) => entry.id), [run.id]);

  await getAdminPool().query('UPDATE api_principals SET revoked_at = now() WHERE id = $1', [principalId]);
  const revoked = await fetch(`${base}/runs`, {
    headers: { authorization: `Bearer ${principalToken}` },
  });
  assert.equal(revoked.status, 401);

  await getAdminPool().query('UPDATE api_principals SET revoked_at = NULL WHERE id = $1', [principalId]);
  await getAdminPool().query("UPDATE tenants SET status = 'suspended' WHERE id = $1", [dynamicTenant]);
  const suspended = await fetch(`${base}/runs`, {
    headers: { authorization: `Bearer ${principalToken}` },
  });
  assert.equal(suspended.status, 403);
});

test('e2e API + PostgreSQL dispatcher completes a queued run', { skip }, async (t) => {
  const executions = [];
  const { store, dispatcher, finished, base } = await setup(t, {
    execute: async (run) => {
      executions.push({ id: run.id, attempts: run.attempts });
      run.status = 'passed';
      run.result = { status: 'passed' };
      run.artifacts = ['result.json'];
    },
  });

  const accepted = await postRun(base);
  dispatcher.start();
  await waitFor(async () => (await store.get(accepted.id))?.status === 'passed', 10_000, 'run completion');

  const stored = await store.get(accepted.id);
  assert.equal(stored.status, 'passed');
  assert.equal(stored.attempts, 1);
  assert.deepEqual(executions, [{ id: accepted.id, attempts: 1 }]);

  const read = await fetch(`${base}/runs/${accepted.id}`, { headers: auth });
  assert.equal(read.status, 200);
  const body = await read.json();
  assert.equal(body.status, 'passed');
  assert.deepEqual(body.result, { status: 'passed' });

  const listed = await fetch(`${base}/runs`, { headers: auth });
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json()).map((run) => run.id), [accepted.id]);

  await waitFor(() => finished.length === 1, 5_000, 'dispatcher finish notification');
  assert.deepEqual(finished, [{ id: accepted.id, status: 'passed', attempts: 1 }]);
});

test('e2e RetryableError requeues once and the second attempt passes', { skip }, async (t) => {
  let calls = 0;
  const { store, dispatcher, base } = await setup(t, {
    retryDelayMs: 400,
    execute: async (run) => {
      calls += 1;
      if (calls === 1) throw new RetryableError('worker unavailable');
      run.status = 'passed';
      run.error = undefined;
    },
  });

  const requeues = [];
  const realRequeue = store.requeue.bind(store);
  store.requeue = async (id, message, delay, claim) => {
    requeues.push({ id, message, delay, claimAttempts: claim?.attempts, claimWorkerId: claim?.workerId });
    return realRequeue(id, message, delay, claim);
  };

  const accepted = await postRun(base);
  dispatcher.start();
  await waitFor(() => requeues.length === 1, 10_000, 'retryable failure to requeue');

  const { id, message, delay, claimAttempts, claimWorkerId } = requeues[0];
  assert.equal(id, accepted.id);
  assert.equal(message, 'worker unavailable');
  assert.equal(delay, 400);
  assert.equal(claimAttempts, 1);
  assert.ok(claimWorkerId);

  const requeued = await store.get(accepted.id);
  assert.equal(requeued.status, 'queued');
  assert.equal(requeued.attempts, 1);
  assert.equal(requeued.error, 'worker unavailable');
  assert.ok(requeued.nextAttemptAt);
  assert.ok(Date.parse(requeued.nextAttemptAt) > Date.now());
  assert.equal(requeued.leaseExpiresAt, undefined);
  assert.equal(requeued.workerId, undefined);

  await waitFor(async () => (await store.get(accepted.id))?.status === 'passed', 10_000, 'second attempt to pass');
  const stored = await store.get(accepted.id);
  assert.equal(stored.status, 'passed');
  assert.equal(stored.attempts, 2);
  assert.equal(stored.error, undefined);
  assert.equal(calls, 2);

  const read = await fetch(`${base}/runs/${accepted.id}`, { headers: auth });
  assert.equal(read.status, 200);
  assert.equal((await read.json()).status, 'passed');
});

test('e2e CapacityError defers through SQL without consuming an attempt', { skip }, async (t) => {
  let mode = 'capacity';
  const attemptsSeen = [];
  const { tenant, store, dispatcher, base } = await setup(t, {
    retryDelayMs: 500,
    pollIntervalMs: 25,
    execute: async (run) => {
      attemptsSeen.push(run.attempts);
      if (mode === 'capacity') throw new CapacityError('No worker capacity available');
      run.status = 'passed';
      run.error = undefined;
    },
  });

  const defers = [];
  const requeues = [];
  const realDefer = store.defer.bind(store);
  const realRequeue = store.requeue.bind(store);
  store.defer = async (id, delay, claim) => {
    defers.push({ id, delay, claimAttempts: claim?.attempts, claimWorkerId: claim?.workerId });
    return realDefer(id, delay, claim);
  };
  store.requeue = async (...args) => {
    requeues.push(args);
    return realRequeue(...args);
  };

  const accepted = await postRun(base);
  dispatcher.start();
  await waitFor(() => defers.length >= 1, 10_000, 'capacity defer');

  const { id, delay, claimAttempts, claimWorkerId } = defers[0];
  assert.equal(id, accepted.id);
  assert.equal(delay, 500);
  assert.equal(claimAttempts, 1);
  assert.ok(claimWorkerId);
  assert.equal(requeues.length, 0);

  const deferred = await store.get(accepted.id);
  assert.equal(deferred.status, 'queued');
  assert.equal(deferred.attempts, 0);
  assert.equal(deferred.error, undefined);
  assert.ok(deferred.nextAttemptAt);
  assert.equal(deferred.leaseExpiresAt, undefined);

  const persisted = await getAdminPool().query(
    'SELECT status, attempts, next_attempt_at, error, worker_id, lease_expires_at FROM runs WHERE id = $1 AND tenant_id = $2',
    [accepted.id, tenant],
  );
  assert.equal(persisted.rowCount, 1);
  assert.equal(persisted.rows[0].status, 'queued');
  assert.equal(persisted.rows[0].attempts, 0);
  assert.ok(persisted.rows[0].next_attempt_at);
  assert.equal(persisted.rows[0].error, null);
  assert.equal(persisted.rows[0].worker_id, null);
  assert.equal(persisted.rows[0].lease_expires_at, null);

  mode = 'pass';
  await waitFor(async () => (await store.get(accepted.id))?.status === 'passed', 10_000, 'deferred run to pass');
  const stored = await store.get(accepted.id);
  assert.equal(stored.status, 'passed');
  assert.equal(stored.attempts, 1);
  assert.equal(stored.error, undefined);
  assert.ok(attemptsSeen.length >= 2);
  assert.ok(attemptsSeen.every((value) => value === 1));
});

test('e2e cancelling a queued run before the dispatcher starts never executes', { skip }, async (t) => {
  let calls = 0;
  const { store, dispatcher, base } = await setup(t, {
    execute: async () => {
      calls += 1;
    },
  });

  let claims = 0;
  const realClaimNext = store.claimNext.bind(store);
  store.claimNext = async (...args) => {
    claims += 1;
    return realClaimNext(...args);
  };

  const accepted = await postRun(base);
  const canceled = await fetch(`${base}/runs/${accepted.id}/cancel`, { method: 'POST', headers: auth });
  assert.equal(canceled.status, 202);
  const canceledBody = await canceled.json();
  assert.equal(canceledBody.status, 'canceled');
  assert.equal(canceledBody.error, 'Canceled');
  assert.ok(canceledBody.cancelRequestedAt);
  assert.ok(canceledBody.finishedAt);
  assert.equal(calls, 0);

  dispatcher.start();
  await waitFor(() => claims >= 2, 5_000, 'dispatcher claim attempts');
  assert.equal(calls, 0);

  const stored = await store.get(accepted.id);
  assert.equal(stored.status, 'canceled');
  assert.equal(stored.attempts, 0);
  assert.ok(stored.cancelRequestedAt);
});

async function freePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

test('e2e server process starts with DATABASE_URL, seeds the configured tenant, and serves health', { skip, timeout: 60_000 }, async (t) => {
  await ensureMigrations();
  const suffix = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
  const tenant = `e2e-boot-${suffix}`;
  const role = `agnos_boot_${suffix.replaceAll('-', '_')}`;
  const password = randomBytes(24).toString('hex');
  const admin = await getAdminPool().connect();
  try {
    await ensureAppRole(admin, { role, password });
  } finally {
    admin.release();
  }

  const roleUrl = new URL(databaseUrl);
  roleUrl.username = role;
  roleUrl.password = password;
  const port = await freePort();
  const workerPort = await freePort();
  const scratch = await mkdtemp(join(tmpdir(), 'agnos-boot-'));
  const env = Object.fromEntries(Object.entries({
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: String(port),
    API_TOKEN: token,
    WORKER_TOKEN: workerToken,
    WORKER_URL: `http://127.0.0.1:${workerPort}`,
    DATABASE_URL: roleUrl.toString(),
    TENANT_ID: tenant,
    STATE_FILE: join(scratch, 'runs.jsonl'),
    ARTIFACT_DIR: join(scratch, 'artifacts'),
  }).filter(([, value]) => value !== undefined));

  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.js', import.meta.url))], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let exited = null;
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      exited = { code, signal };
      resolve(exited);
    });
  });
  t.after(async () => {
    if (!exited) {
      child.kill('SIGTERM');
      const killTimer = setTimeout(() => { if (!exited) child.kill('SIGKILL'); }, 5_000);
      await exitPromise;
      clearTimeout(killTimer);
    }
    await clearTenant(tenant).catch(() => {});
    await getAdminPool().query('DELETE FROM tenants WHERE id = $1', [tenant]).catch(() => {});
    await getAdminPool().query(`DROP OWNED BY "${role}"`).catch(() => {});
    await getAdminPool().query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  });

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  let healthy = false;
  while (Date.now() < deadline && !exited) {
    try {
      const response = await fetch(`${base}/health`, { headers: auth });
      if (response.status === 200) {
        healthy = true;
        break;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(healthy, `server did not become healthy (exit ${JSON.stringify(exited)})\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  await waitFor(() => stdout.includes(`Seeded tenant ${tenant} from configuration`), 5_000, 'tenant seed log line');
  assert.deepEqual(await (await fetch(`${base}/health`, { headers: auth })).json(), { status: 'ok' });
  const seeded = await getAdminPool().query('SELECT status FROM tenants WHERE id = $1', [tenant]);
  assert.deepEqual(seeded.rows, [{ status: 'active' }]);
});
