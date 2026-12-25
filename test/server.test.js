import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApi, createConfiguredStore, executeOnWorker, parseApiPrincipals, parseGithubTenants, parseWorkerUrls, rateLimitKey, reconcileArtifacts, reconcileStatusReports, restoreRuns, startArtifactReconciliation } from '../src/server.js';
import { RetryableError } from '../src/dispatcher.js';
import { createRateLimiter } from '../src/rate-limiter.js';
import { createGitHubInstallationRegistry } from '../src/github-installations.js';

const token = 'a'.repeat(64);
const suite = 'smoke';
process.env.SUT_BASE_URL ||= 'http://127.0.0.1:4173';
process.env.WORKER_URL ||= 'http://127.0.0.1:4100';
process.env.NODE_ENV = 'test';

async function withApi(t, options = {}) {
  const persisted = [];
  const api = createApi({
    token,
    workerToken: 'b'.repeat(64),
    store: { persist: async (run) => persisted.push(structuredClone(run)) },
    execute: async () => {},
    logger: { error() {} },
    ...options,
  });
  await new Promise((resolve) => api.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => api.server.close(resolve)));
  const { port } = api.server.address();
  return { api, persisted, base: `http://127.0.0.1:${port}` };
}

const auth = { authorization: `Bearer ${token}` };

async function waitFor(check, timeout = 500) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for API state');
}

test('parses tenant-bound API principals and preserves the local fallback', () => {
  const parsed = parseApiPrincipals(JSON.stringify([{ token: 't'.repeat(32), tenantId: 'acme', role: 'admin' }]), null, 'acme');
  assert.deepEqual(parsed.get('t'.repeat(32)), { tenantId: 'acme', role: 'admin' });
  assert.throws(() => parseApiPrincipals('{', null), /valid JSON/);
  assert.throws(() => parseApiPrincipals('[]', token, 'local'), /non-empty/);
  assert.throws(() => parseApiPrincipals(JSON.stringify([{ token: 't'.repeat(32), tenantId: 'other tenant', role: 'admin' }]), null), /invalid/);
  assert.deepEqual(parseApiPrincipals(JSON.stringify([{ token: 't'.repeat(32), tenantId: 'other', role: 'admin' }]), null, 'local').get('t'.repeat(32)), { tenantId: 'other', role: 'admin' });
  assert.throws(() => parseApiPrincipals(JSON.stringify([{ token: 't'.repeat(32), tenantId: 'local', role: 'owner' }]), null), /invalid/);
  assert.throws(() => parseApiPrincipals(JSON.stringify([
    { token: 't'.repeat(32), tenantId: 'local', role: 'operator' },
    { token: 't'.repeat(32), tenantId: 'local', role: 'read-only' },
  ]), null), /duplicate tokens/);
  assert.deepEqual(parseApiPrincipals(null, token, 'local').get(token), { tenantId: 'local', role: 'operator' });
});

test('parses GitHub tenant repository mappings and rejects invalid configuration', () => {
  assert.equal(parseGithubTenants(undefined), null);
  assert.equal(parseGithubTenants(''), null);
  const parsed = parseGithubTenants(JSON.stringify([
    { tenantId: 'acme', repositories: ['acme/app', 'acme/web'], installationId: 77 },
    { tenantId: 'beta', repositories: ['beta/site'] },
  ]));
  assert.equal(parsed.size, 3);
  assert.deepEqual(parsed.get('acme/app'), { tenantId: 'acme', installationId: 77 });
  assert.deepEqual(parsed.get('acme/web'), { tenantId: 'acme', installationId: 77 });
  assert.deepEqual(parsed.get('beta/site'), { tenantId: 'beta' });
  assert.throws(() => parseGithubTenants('{'), /valid JSON/);
  assert.throws(() => parseGithubTenants('[]'), /non-empty/);
  assert.throws(() => parseGithubTenants(JSON.stringify([{ tenantId: 'acme' }])), /non-empty repositories/);
  assert.throws(() => parseGithubTenants(JSON.stringify([{ tenantId: 'acme', repositories: [] }])), /non-empty repositories/);
  assert.throws(() => parseGithubTenants(JSON.stringify([{ tenantId: 'a cme', repositories: ['acme/app'] }])), /tenantId is invalid/);
  assert.throws(() => parseGithubTenants(JSON.stringify([{ tenantId: 'acme', repositories: ['acme/a b'] }])), /repository name is invalid/);
  assert.throws(() => parseGithubTenants(JSON.stringify([{ tenantId: 'acme', repositories: ['../app'] }])), /repository name is invalid/);
  assert.throws(() => parseGithubTenants(JSON.stringify([{ tenantId: 'acme', repositories: ['acme/app'], installationId: 0 }])), /installationId must be a positive integer/);
  assert.throws(() => parseGithubTenants(JSON.stringify([
    { tenantId: 'acme', repositories: ['acme/app'] },
    { tenantId: 'acme', repositories: ['acme/web'] },
  ])), /duplicate tenant entries/);
  assert.throws(() => parseGithubTenants(JSON.stringify([
    { tenantId: 'acme', repositories: ['acme/app', 'acme/app'] },
  ])), /duplicate repositories/);
});

test('rejects GitHub repository routes without a configured tenant store', () => {
  const baseOptions = {
    token,
    workerToken: 'b'.repeat(64),
    execute: async () => {},
    logger: { error() {} },
  };
  assert.throws(() => createApi({
    ...baseOptions,
    stores: new Map([['local', { persist: async () => {} }]]),
    githubRepositories: new Map([['acme/app', { tenantId: 'acme' }]]),
  }), /GitHub repository acme\/app routes to tenant acme, which has no configured store/);
  assert.throws(() => createApi({
    ...baseOptions,
    stores: new Map([['local', { persist: async () => {} }]]),
    githubRepositories: new Map([['../escape', { tenantId: 'local' }]]),
  }), /GitHub repository mapping is invalid/);
  assert.throws(() => createApi({
    ...baseOptions,
    stores: new Map([['local', { persist: async () => {} }]]),
    githubRepositories: new Map([['acme/app', { tenantId: 'local', installationId: 0 }]]),
  }), /installation ID must be a positive integer/);
  createApi({
    ...baseOptions,
    stores: new Map([['local', { persist: async () => {} }]]),
    githubRepositories: parseGithubTenants(JSON.stringify([{ tenantId: 'local', repositories: ['acme/app'], installationId: 77 }])),
  });
});

test('uses configured API principals instead of the legacy fallback token', async (t) => {
  const principalToken = 'p'.repeat(64);
  const { base } = await withApi(t, {
    tenantId: 'local',
    apiPrincipals: new Map([[principalToken, { tenantId: 'local', role: 'operator' }]]),
  });
  assert.equal((await fetch(`${base}/health`, { headers: { authorization: `Bearer ${principalToken}` } })).status, 200);
  assert.equal((await fetch(`${base}/health`, { headers: auth })).status, 401);
});

test('validates API principal maps and rejects shared service credentials', () => {
  const options = {
    token,
    workerToken: 'b'.repeat(64),
    store: { persist: async () => {} },
    execute: async () => {},
  };
  assert.throws(() => createApi({
    ...options,
    tenantId: 'local',
    apiPrincipals: new Map([['p'.repeat(64), { tenantId: 'other', role: 'admin' }]]),
  }), /has no configured store/);
  assert.throws(() => createApi({
    ...options,
    tenantId: 'local',
    store: null,
    stores: new Map([['other', options.store]]),
    apiPrincipals: new Map([['p'.repeat(64), { tenantId: 'other', role: 'admin' }]]),
  }), /Configured default tenant local has no store/);
  assert.doesNotThrow(() => createApi({
    ...options,
    tenantId: 'local',
    stores: new Map([['local', options.store], ['other', options.store]]),
    apiPrincipals: new Map([['p'.repeat(64), { tenantId: 'other', role: 'admin' }]]),
  }));
  assert.throws(() => createApi({
    ...options,
    tenantId: 'local',
    apiPrincipals: new Map([['b'.repeat(64), { tenantId: 'local', role: 'operator' }]]),
  }), /must be distinct/);
  assert.throws(() => createApi({
    ...options,
    tenantId: 'local',
    apiPrincipals: new Map([['p'.repeat(64), { tenantId: 'local', role: 'owner' }]]),
  }), /invalid/);
});

test('enforces write access for read-only principals', async (t) => {
  const principalToken = 'r'.repeat(64);
  const { base } = await withApi(t, {
    tenantId: 'local',
    apiPrincipals: new Map([[principalToken, { tenantId: 'local', role: 'read-only' }]]),
  });
  for (const path of ['/runs', '/runs/00000000-0000-4000-8000-000000000001/cancel', '/runs/00000000-0000-4000-8000-000000000001/status-report/retry']) {
    const response = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${principalToken}`, 'content-type': 'application/json' },
      ...(path === '/runs' ? { body: JSON.stringify({ suite }) } : {}),
    });
    assert.equal(response.status, 403, `${path} should require a write-capable role`);
    assert.deepEqual(JSON.parse(await response.text()), { error: 'Forbidden' });
  }
});

test('isolates run creation, listing, and lookup by API principal tenant', async (t) => {
  const localToken = 'l'.repeat(64);
  const acmeToken = 'a'.repeat(64);
  const persisted = new Map([['local', []], ['acme', []]]);
  const cancellations = [];
  const stores = new Map([...persisted].map(([tenant]) => [tenant, {
    persist: async (run) => persisted.get(tenant).push(structuredClone(run)),
  }]));
  const { base } = await withApi(t, {
    tenantId: 'local',
    stores,
    cancelExecution: (runId, tenant) => cancellations.push([runId, tenant]),
    apiPrincipals: new Map([
      [localToken, { tenantId: 'local', role: 'operator' }],
      [acmeToken, { tenantId: 'acme', role: 'operator' }],
    ]),
    scheduleRuns: false,
  });
  const create = async (principalToken) => {
    const response = await fetch(`${base}/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${principalToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ suite }),
    });
    assert.equal(response.status, 202);
    return response.json();
  };
  const localRun = await create(localToken);
  const acmeRun = await create(acmeToken);
  const list = async (principalToken) => fetch(`${base}/runs`, {
    headers: { authorization: `Bearer ${principalToken}` },
  }).then((response) => response.json());
  assert.deepEqual((await list(localToken)).map((run) => run.id), [localRun.id]);
  assert.deepEqual((await list(acmeToken)).map((run) => run.id), [acmeRun.id]);
  assert.equal((await fetch(`${base}/runs/${localRun.id}`, { headers: { authorization: `Bearer ${localToken}` } })).status, 200);
  assert.equal((await fetch(`${base}/runs/${localRun.id}`, { headers: { authorization: `Bearer ${acmeToken}` } })).status, 404);
  assert.equal((await fetch(`${base}/runs/${acmeRun.id}`, { headers: { authorization: `Bearer ${acmeToken}` } })).status, 200);
  assert.equal((await fetch(`${base}/runs/${acmeRun.id}`, { headers: { authorization: `Bearer ${localToken}` } })).status, 404);
  assert.equal((await fetch(`${base}/runs/${localRun.id}/cancel`, { method: 'POST', headers: { authorization: `Bearer ${acmeToken}` } })).status, 404);
  assert.equal((await fetch(`${base}/runs/${acmeRun.id}/cancel`, { method: 'POST', headers: { authorization: `Bearer ${acmeToken}` } })).status, 202);
  assert.deepEqual(cancellations, [[acmeRun.id, 'acme']]);
  assert.deepEqual(persisted.get('local').map((run) => run.tenantId), ['local']);
  assert.deepEqual(persisted.get('acme').map((run) => run.tenantId), ['acme', 'acme']);
  assert.equal(persisted.get('acme').at(-1).status, 'canceled');
});

test('authenticates persisted API principals through a store factory and keeps static principals first', async (t) => {
  const persistedToken = 'd'.repeat(64);
  const principalId = '11111111-1111-4111-8111-111111111111';
  const resolvedTokens = [];
  const storesCreated = [];
  const createdStores = [];
  const persisted = [];
  const dynamicStore = { persist: async (run) => persisted.push(structuredClone(run)) };
  const { base } = await withApi(t, {
    principalResolver: {
      async resolve(resolvedToken) {
        resolvedTokens.push(resolvedToken);
        if (resolvedToken !== persistedToken) return null;
        return { tenantId: 'acme', principalId, role: 'operator', scopes: ['runs:write'], status: 'active' };
      },
    },
    storeFactory: async (scopedTenantId) => {
      storesCreated.push(scopedTenantId);
      return dynamicStore;
    },
    onStoreCreated: async (scopedTenantId, createdStore) => { createdStores.push([scopedTenantId, createdStore]); },
    scheduleRuns: false,
  });

  assert.equal((await fetch(`${base}/metrics`, { headers: auth })).status, 200);
  assert.deepEqual(resolvedTokens, []);

  const created = await fetch(`${base}/runs`, {
    method: 'POST',
    headers: { authorization: `Bearer ${persistedToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ suite }),
  });
  assert.equal(created.status, 202);
  const run = await created.json();
  assert.deepEqual(persisted.map((stored) => stored.tenantId), ['acme']);
  assert.deepEqual(storesCreated, ['acme']);
  assert.deepEqual(createdStores, [['acme', dynamicStore]]);

  const listed = await fetch(`${base}/runs`, { headers: { authorization: `Bearer ${persistedToken}` } });
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json()).map((entry) => entry.id), [run.id]);
  assert.deepEqual(storesCreated, ['acme']);
  assert.deepEqual(createdStores, [['acme', dynamicStore]]);
  assert.deepEqual(resolvedTokens, [persistedToken, persistedToken]);
});

test('fails closed for non-active or invalid persisted principal claims', async (t) => {
  const tokens = {
    unknown: 'u'.repeat(64),
    suspended: 's'.repeat(64),
    archived: 'h'.repeat(64),
    invalidRole: 'r'.repeat(64),
    invalidStatus: 'i'.repeat(64),
    invalidTenant: 't'.repeat(64),
    malformed: 'm'.repeat(64),
    unavailable: 'e'.repeat(64),
    active: 'v'.repeat(64),
  };
  const activeClaim = { tenantId: 'acme', principalId: '11111111-1111-4111-8111-111111111111', role: 'operator', scopes: [], status: 'active' };
  const { base } = await withApi(t, {
    principalResolver: {
      async resolve(resolvedToken) {
        if (resolvedToken === tokens.unavailable) throw new Error('database unavailable');
        if (resolvedToken === tokens.suspended) return { ...activeClaim, status: 'suspended' };
        if (resolvedToken === tokens.archived) return { ...activeClaim, status: 'archived' };
        if (resolvedToken === tokens.invalidRole) return { ...activeClaim, role: 'owner' };
        if (resolvedToken === tokens.invalidStatus) return { ...activeClaim, status: 'pending' };
        if (resolvedToken === tokens.invalidTenant) return { ...activeClaim, tenantId: '../acme' };
        if (resolvedToken === tokens.malformed) return {};
        if (resolvedToken === tokens.active) return activeClaim;
        return null;
      },
    },
    authRateLimit: 100,
  });
  const call = (resolvedToken) => fetch(`${base}/audit-events`, {
    headers: { authorization: `Bearer ${resolvedToken}` },
  });
  assert.equal((await call(tokens.unknown)).status, 401);
  assert.equal((await call(tokens.suspended)).status, 403);
  assert.equal((await call(tokens.archived)).status, 403);
  assert.equal((await call(tokens.invalidRole)).status, 503);
  assert.equal((await call(tokens.invalidStatus)).status, 503);
  assert.equal((await call(tokens.invalidTenant)).status, 503);
  assert.equal((await call(tokens.malformed)).status, 503);
  const unavailable = await call(tokens.unavailable);
  assert.equal(unavailable.status, 503);
  const body = await unavailable.text();
  assert.deepEqual(JSON.parse(body), { error: 'Authentication unavailable' });
  assert.equal(body.includes(tokens.unavailable), false);
  assert.equal((await call(tokens.active)).status, 503);
});

test('retries dynamic tenant store creation after runtime wiring fails', async (t) => {
  const persistedToken = 'q'.repeat(64);
  let factoryCalls = 0;
  let wiringCalls = 0;
  let closeCalls = 0;
  const persisted = [];
  const { base } = await withApi(t, {
    principalResolver: {
      async resolve(resolvedToken) {
        if (resolvedToken !== persistedToken) return null;
        return { tenantId: 'acme', principalId: '11111111-1111-4111-8111-111111111111', role: 'operator', scopes: [], status: 'active' };
      },
    },
    storeFactory: async () => {
      factoryCalls += 1;
      return { persist: async (run) => persisted.push(run), close: async () => { closeCalls += 1; } };
    },
    onStoreCreated: async () => {
      wiringCalls += 1;
      if (wiringCalls === 1) throw new Error('runtime wiring failed');
    },
    scheduleRuns: false,
  });
  const create = () => fetch(`${base}/runs`, {
    method: 'POST',
    headers: { authorization: `Bearer ${persistedToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ suite }),
  });
  assert.equal((await create()).status, 503);
  assert.equal(factoryCalls, 1);
  assert.equal(wiringCalls, 1);
  assert.equal(closeCalls, 1);
  assert.equal((await create()).status, 202);
  assert.equal(factoryCalls, 2);
  assert.equal(wiringCalls, 2);
  assert.equal(persisted.length, 1);
});

test('rate limits invalid bearer attempts before persisted principal lookup', async (t) => {
  const attempts = [];
  const { base } = await withApi(t, {
    principalResolver: {
      async resolve(resolvedToken) {
        attempts.push(resolvedToken);
        return null;
      },
    },
    authRateLimit: 1,
    rateLimitWindowMs: 10_000,
  });
  const call = (resolvedToken) => fetch(`${base}/audit-events`, {
    headers: { authorization: `Bearer ${resolvedToken}` },
  });
  assert.equal((await call('x'.repeat(64))).status, 401);
  assert.equal((await call('y'.repeat(64))).status, 429);
  assert.deepEqual(attempts, ['x'.repeat(64)]);
});

test('parses a worker fleet URL list and rejects unsafe entries', () => {
  assert.deepEqual(parseWorkerUrls(undefined, 'http://127.0.0.1:4100'), ['http://127.0.0.1:4100']);
  assert.deepEqual(parseWorkerUrls(' http://127.0.0.1:4100, https://worker.internal:4100/ ', 'http://ignored'), ['http://127.0.0.1:4100', 'https://worker.internal:4100']);
  assert.deepEqual(parseWorkerUrls('http://127.0.0.1:4100,http://127.0.0.1:4100/'), ['http://127.0.0.1:4100']);
  assert.throws(() => parseWorkerUrls('ftp://127.0.0.1:4100'));
  assert.throws(() => parseWorkerUrls('http://user:pass@127.0.0.1:4100'));
  assert.throws(() => parseWorkerUrls('http://127.0.0.1:4100/?x=1'));
  assert.throws(() => parseWorkerUrls('not a url'));
});

test('rejects plain HTTP worker URLs in production but allows HTTPS', () => {
  assert.deepEqual(parseWorkerUrls('https://worker.internal:4100', 'http://ignored', 'production'), ['https://worker.internal:4100']);
  assert.throws(() => parseWorkerUrls('http://127.0.0.1:4100', 'http://ignored', 'production'), /HTTPS in production/);
  assert.throws(() => parseWorkerUrls('http://127.0.0.1:4100,https://worker.internal:4100', 'http://ignored', 'production'), /HTTPS in production/);
});

test('allows plain HTTP worker URLs outside production', () => {
  assert.deepEqual(parseWorkerUrls('http://127.0.0.1:4100', 'http://ignored', 'test'), ['http://127.0.0.1:4100']);
  assert.deepEqual(parseWorkerUrls('http://127.0.0.1:4100', 'http://ignored', undefined), ['http://127.0.0.1:4100']);
});

test('explicitly allows HTTP worker URLs in a trusted local production stack', () => {
  assert.deepEqual(parseWorkerUrls('http://worker:4100', 'http://ignored', 'production', false), ['http://worker:4100']);
});

test('WORKER_REQUIRE_HTTPS=1 enforces HTTPS and invalid overrides are rejected', () => {
  assert.throws(() => parseWorkerUrls('http://127.0.0.1:4100', 'http://ignored', 'test', '1'), /HTTPS in production/);
  assert.deepEqual(parseWorkerUrls('https://worker.internal:4100', 'http://ignored', 'test', '1'), ['https://worker.internal:4100']);
  assert.throws(() => parseWorkerUrls('https://worker.internal:4100', 'http://ignored', 'test', 'true'), /WORKER_REQUIRE_HTTPS/);
});

test('executeOnWorker refuses plain HTTP worker URLs in production', async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    await assert.rejects(
      executeOnWorker({ id: '44444444-4444-4444-8444-444444444444', suite }, 'w'.repeat(64), null, 'http://127.0.0.1:4100', 5_000),
      /HTTPS in production/,
    );
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
});

test('audits run creation, cancellation, and artifact access', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agnos-audit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const events = [];
  const store = {
    persist: async () => {},
    recordAudit: async (event) => { events.push(structuredClone(event)); },
  };
  const { base, api } = await withApi(t, { store, artifactDir: directory, scheduleRuns: false });
  const created = await fetch(`${base}/runs`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json', 'x-request-id': 'req_audit_0001' },
    body: JSON.stringify({ suite }),
  });
  assert.equal(created.status, 202);
  const run = await created.json();
  assert.deepEqual(events[0], { operation: 'run.create', resourceType: 'run', resourceId: run.id, requestId: 'req_audit_0001', outcome: 'accepted', detail: { trigger: 'api' } });
  const canceled = await fetch(`${base}/runs/${run.id}/cancel`, { method: 'POST', headers: { ...auth, 'x-request-id': 'req_audit_0002' } });
  assert.equal(canceled.status, 202);
  assert.deepEqual(events[1], { operation: 'run.cancel', resourceType: 'run', resourceId: run.id, requestId: 'req_audit_0002', outcome: 'accepted', detail: { previousStatus: 'queued' } });
  const deniedCancel = await fetch(`${base}/runs/${run.id}/cancel`, { method: 'POST', headers: auth });
  assert.equal(deniedCancel.status, 409);
  assert.equal(events[2].outcome, 'denied');
  assert.deepEqual(events[2].detail, { reason: 'terminal', status: 'canceled' });
  const missing = await fetch(`${base}/runs/${run.id}/artifacts/trace.zip`, { headers: auth });
  assert.equal(missing.status, 404);
  assert.equal(events[3].operation, 'artifact.download');
  assert.equal(events[3].outcome, 'denied');
  assert.equal(events[3].detail.reason, 'not_listed');
  const localRun = api.runs.get(run.id);
  localRun.artifacts = ['result.json'];
  await mkdir(join(directory, run.id));
  await writeFile(join(directory, run.id, 'result.json'), '{"status":"canceled"}\n');
  const download = await fetch(`${base}/runs/${run.id}/artifacts/result.json`, { headers: auth });
  assert.equal(download.status, 200);
  assert.deepEqual(events[4].detail, { name: 'result.json' });
  assert.equal(events[4].outcome, 'succeeded');
  store.recordAudit = async () => { throw new Error('audit store unavailable'); };
  const unavailable = await fetch(`${base}/runs/${run.id}/artifacts/result.json`, { headers: auth });
  assert.equal(unavailable.status, 503);
  const unavailableBody = await unavailable.text();
  assert.deepEqual(JSON.parse(unavailableBody), { error: 'Audit unavailable' });
  assert.ok(!unavailableBody.includes('canceled'));
});

test('fails closed when the run creation audit fails', async (t) => {
  const persisted = [];
  const executed = [];
  const store = {
    persist: async (run) => { persisted.push(structuredClone(run)); },
    recordAudit: async () => { throw new Error('audit store unavailable'); },
  };
  const { base, api } = await withApi(t, { store, execute: async (run) => { executed.push(run.id); } });
  const response = await fetch(`${base}/runs`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json', 'x-request-id': 'req_audit_denied' },
    body: JSON.stringify({ suite }),
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'Audit unavailable' });
  assert.deepEqual(persisted, []);
  assert.equal(api.runs.size, 0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(executed, []);
  assert.deepEqual(await (await fetch(`${base}/runs`, { headers: auth })).json(), []);
});

test('lists and retries dead-lettered GitHub status reports', async (t) => {
  const finishedAt = new Date().toISOString();
  const dead = {
    id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    status: 'failed',
    repository: 'acme/app',
    pullNumber: 7,
    headSha: 'a'.repeat(40),
    finishedAt,
    statusReportAttempts: 5,
    statusReportDeadLetteredAt: finishedAt,
    statusReportLastError: 'GitHub status failed with HTTP 504',
  };
  const other = { ...dead, id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', statusReportDeadLetteredAt: undefined, statusReportLastError: undefined, statusReportAttempts: 0 };
  const retried = [];
  const finished = [];
  const store = {
    persist: async () => {},
    listStatusReportDeadLetters: async () => [dead],
    retryStatusReport: async (runId) => { retried.push(runId); return runId === dead.id; },
    get: async (runId) => runId === dead.id ? { ...other, id: dead.id } : runId === other.id ? { ...other } : null,
  };
  const { base } = await withApi(t, { store, onFinished: async (run) => { finished.push(run.id); } });
  assert.equal((await fetch(`${base}/github/status-reports/dead-letters`)).status, 401);
  const listed = await fetch(`${base}/github/status-reports/dead-letters`, { headers: auth });
  assert.equal(listed.status, 200);
  assert.deepEqual(await listed.json(), [dead]);
  const retry = await fetch(`${base}/runs/${dead.id}/status-report/retry`, { method: 'POST', headers: auth });
  assert.equal(retry.status, 202);
  assert.deepEqual(retried, [dead.id]);
  assert.deepEqual(finished, [dead.id]);
  const conflict = await fetch(`${base}/runs/${other.id}/status-report/retry`, { method: 'POST', headers: auth });
  assert.equal(conflict.status, 409);
  assert.equal((await fetch(`${base}/runs/${dead.id}/status-report/retry`, { method: 'POST' })).status, 401);
});

test('lists audit events and degrades to an empty list without a store', async (t) => {
  const events = [{ id: 1, operation: 'run.create', resourceType: 'run', outcome: 'accepted', createdAt: new Date().toISOString() }];
  const store = { persist: async () => {}, listAuditEvents: async () => events };
  const first = await withApi(t, { store });
  assert.equal((await fetch(`${first.base}/audit-events`)).status, 401);
  const listed = await fetch(`${first.base}/audit-events`, { headers: auth });
  assert.equal(listed.status, 200);
  assert.deepEqual(await listed.json(), events);

  const second = await withApi(t);
  const empty = await fetch(`${second.base}/audit-events`, { headers: auth });
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), []);
});

test('reconciles on-disk artifacts for terminal runs whose result was lost', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agnos-reconcile-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const terminalId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const keepId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const runningId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const missingId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const canceledId = '99999999-9999-4999-8999-999999999999';
  await mkdir(join(directory, terminalId));
  await writeFile(join(directory, terminalId, 'trace.zip'), 'PK');
  await writeFile(join(directory, terminalId, 'result.json'), '{}');
  await mkdir(join(directory, terminalId, 'nested'));
  await symlink(join(directory, terminalId, 'result.json'), join(directory, terminalId, 'linked.json'));
  const runs = new Map([
    [terminalId, { id: terminalId, status: 'failed', artifacts: [] }],
    [keepId, { id: keepId, status: 'passed', artifacts: ['result.json'] }],
    [runningId, { id: runningId, status: 'running', artifacts: [] }],
    [missingId, { id: missingId, status: 'interrupted', artifacts: [] }],
    [canceledId, { id: canceledId, status: 'canceled', artifacts: [] }],
  ]);
  await mkdir(join(directory, canceledId));
  await writeFile(join(directory, canceledId, 'result.json'), '{"status":"canceled"}');
  const persisted = [];
  const store = { persist: async (run) => persisted.push(structuredClone(run)) };
  const count = await reconcileArtifacts({
    store,
    runs,
    artifactDir: directory,
    logger: { error() {} },
  });
  assert.equal(count, 1);
  assert.deepEqual(runs.get(terminalId).artifacts, ['result.json', 'trace.zip']);
  assert.deepEqual(persisted.map((run) => run.id), [terminalId]);
  assert.deepEqual(runs.get(runningId).artifacts, []);
  assert.deepEqual(runs.get(missingId).artifacts, []);
  assert.deepEqual(runs.get(canceledId).artifacts, []);
  assert.equal(persisted.some((run) => run.id === canceledId), false);
  assert.deepEqual(runs.get(keepId).artifacts, ['result.json']);

  const periodicId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const reconciler = startArtifactReconciliation({ store, runs, artifactDir: directory, intervalMs: 25, logger: { info() {}, error() {} } });
  runs.set(periodicId, { id: periodicId, status: 'failed', artifacts: [] });
  await mkdir(join(directory, periodicId));
  await writeFile(join(directory, periodicId, 'result.json'), '{}');
  await waitFor(() => persisted.some((run) => run.id === periodicId), 2_000);
  reconciler.stop();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const afterStopId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  runs.set(afterStopId, { id: afterStopId, status: 'failed', artifacts: [] });
  await mkdir(join(directory, afterStopId));
  await writeFile(join(directory, afterStopId, 'trace.zip'), 'PK');
  await new Promise((resolve) => setTimeout(resolve, 75));
  assert.equal(persisted.some((run) => run.id === afterStopId), false);
});

test('rejects missing and weak API tokens', () => {
  assert.throws(() => createApi({ token: '', workerToken: 'b'.repeat(64), store: {}, execute() {} }));
  assert.throws(() => createApi({ token: 'short', workerToken: 'b'.repeat(64), store: {}, execute() {} }));
});

test('production storage requires a nonblank PostgreSQL URL', () => {
  let fileSelections = 0;
  const file = () => { fileSelections += 1; return { type: 'jsonl' }; };
  const postgres = (connectionString) => ({ type: 'postgres', connectionString });

  for (const databaseUrl of [undefined, '', '   ']) {
    assert.throws(
      () => createConfiguredStore(databaseUrl, { postgres, file }, 'production'),
      /production/,
    );
  }
  assert.equal(fileSelections, 0);

  assert.equal(createConfiguredStore(undefined, { postgres, file }, 'test').type, 'jsonl');
  assert.equal(createConfiguredStore('', { postgres, file }, 'test').type, 'jsonl');
  assert.equal(createConfiguredStore('   ', { postgres, file }, 'test').type, 'jsonl');

  const store = createConfiguredStore(' postgres://user:password@db.invalid/agnos ', { postgres, file }, 'production');
  assert.deepEqual(store, { type: 'postgres', connectionString: 'postgres://user:password@db.invalid/agnos' });
});

test('createApi rejects production mode without a nonblank PostgreSQL URL', () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousDatabaseUrl = process.env.DATABASE_URL;
  process.env.NODE_ENV = 'production';
  process.env.DATABASE_URL = '   ';
  try {
    assert.throws(
      () => createApi({ token, workerToken: 'b'.repeat(64), store: { persist: async () => {} }, execute: async () => {} }),
      /production/,
    );
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  }
});

test('requires bearer token for all routes', async (t) => {
  const { base } = await withApi(t);
  const response = await fetch(`${base}/health`);
  assert.equal(response.status, 401);
  assert.match(response.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
  const echoed = await fetch(`${base}/health`, { headers: { ...auth, 'x-request-id': 'trace_12345678' } });
  assert.equal(echoed.status, 200);
  assert.equal(echoed.headers.get('x-request-id'), 'trace_12345678');
  const invalid = await fetch(`${base}/health`, { headers: { ...auth, 'x-request-id': 'bad id' } });
  assert.match(invalid.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
});

test('requires an exact Bearer authorization header', async (t) => {
  const { base } = await withApi(t);
  assert.equal((await fetch(`${base}/health`, { headers: { authorization: token } })).status, 401);
  assert.equal((await fetch(`${base}/health`, { headers: { authorization: `Bearer ${'c'.repeat(8)}` } })).status, 401);
  assert.equal((await fetch(`${base}/health`, { headers: { authorization: `Bearer ${token}x` } })).status, 401);
  assert.equal((await fetch(`${base}/health`, { headers: { authorization: `Bearer  ${token}` } })).status, 401);
  assert.equal((await fetch(`${base}/health`, { headers: auth })).status, 200);
});

test('logs one structured line per request with its request ID', async (t) => {
  const entries = [];
  const { base } = await withApi(t, { logger: { error() {}, info: (message, fields) => entries.push({ message, ...fields }) } });
  const response = await fetch(`${base}/health`, { headers: { ...auth, 'x-request-id': 'log_req_1234' } });
  assert.equal(response.status, 200);
  await waitFor(() => entries.some((entry) => entry.message === 'request'));
  const line = entries.find((entry) => entry.message === 'request');
  assert.equal(line.requestId, 'log_req_1234');
  assert.equal(line.method, 'GET');
  assert.equal(line.path, '/health');
  assert.equal(line.status, 200);
  assert.equal(typeof line.durationMs, 'number');
});

test('accepts authorized health check', async (t) => {
  const { base } = await withApi(t);
  const response = await fetch(`${base}/health`, { headers: auth });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok' });
  assert.equal(response.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()');
});

test('reports degraded health when the durable store is unavailable', async (t) => {
  const { base } = await withApi(t, {
    store: { persist: async () => {}, ping: async () => { throw new Error('database unavailable'); } },
  });
  const response = await fetch(`${base}/health`, { headers: auth });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { status: 'degraded' });
});

test('serves authenticated Prometheus metrics', async (t) => {
  const { base, api } = await withApi(t, { execute: async (run) => { run.status = 'passed'; } });
  assert.equal((await fetch(`${base}/metrics`)).status, 401);
  const accepted = await fetch(`${base}/runs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ suite }) });
  assert.equal(accepted.status, 202);
  const { id } = await accepted.json();
  await waitFor(() => api.runs.get(id)?.status === 'passed');
  const response = await fetch(`${base}/metrics`, { headers: auth });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/plain; version=0.0.4; charset=utf-8');
  const body = await response.text();
  assert.match(body, /^agnos_runs_accepted_total 1$/m);
  assert.match(body, /^agnos_runs_completed_total\{status="passed"\} 1$/m);
  assert.match(body, /^agnos_runs_completed_total\{status="failed"\} 0$/m);
  assert.match(body, /^agnos_run_duration_seconds_count 1$/m);
  assert.match(body, /^agnos_uptime_seconds \d+(\.\d+)?$/m);
});

test('exposes durable queue gauges when the store supports them', async (t) => {
  const { base } = await withApi(t, {
    store: {
      persist: async () => {},
      queueStats: async () => ({
        counts: { queued: 2, running: 1, passed: 3 },
        oldestQueuedAt: new Date(Date.now() - 5_000).toISOString(),
        statusReports: { pending: 4, exhausted: 1 },
      }),
    },
  });
  const response = await fetch(`${base}/metrics`, { headers: auth });
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /^agnos_runs_current\{status="queued"\} 2$/m);
  assert.match(body, /^agnos_runs_current\{status="running"\} 1$/m);
  assert.match(body, /^agnos_runs_current\{status="passed"\} 3$/m);
  assert.match(body, /^agnos_runs_current\{status="failed"\} 0$/m);
  assert.match(body, /^agnos_oldest_queued_run_age_seconds [4-9](\.\d+)?$/m);
  assert.match(body, /^agnos_github_status_reports_pending 4$/m);
  assert.match(body, /^agnos_github_status_reports_exhausted 1$/m);
});

test('reconciles missed GitHub status reports and records failures', async () => {
  const passed = { id: 'a'.repeat(36), status: 'passed', trigger: 'github' };
  const failed = { id: 'b'.repeat(36), status: 'failed', trigger: 'github' };
  const marked = [];
  const recorded = [];
  const reported = [];
  const store = {
    listRunsNeedingStatusReport: async (limit) => {
      assert.equal(limit, 20);
      return [passed, failed];
    },
    markStatusReported: async (id) => { marked.push(id); return true; },
    recordStatusReportFailure: async (id) => { recorded.push(id); return true; },
  };
  const count = await reconcileStatusReports({
    store,
    report: async (run) => {
      if (run === failed) throw new Error('GitHub unavailable');
      reported.push(run.id);
    },
    logger: { error() {} },
  });
  assert.equal(count, 1);
  assert.deepEqual(reported, [passed.id]);
  assert.deepEqual(marked, [passed.id]);
  assert.deepEqual(recorded, [failed.id]);
});

test('exposes cancellation listener gauges when the store reports them', async (t) => {
  const { base } = await withApi(t, {
    store: {
      persist: async () => {},
      listenerStats: () => ({ connected: true, reconnects: 3, subscribed: true }),
    },
  });
  const response = await fetch(`${base}/metrics`, { headers: auth });
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /^agnos_cancel_listener_connected 1$/m);
  assert.match(body, /^agnos_cancel_listener_reconnects_total 3$/m);
});

test('serves process metrics when durable queue stats are unavailable', async (t) => {
  const { base } = await withApi(t, {
    store: { persist: async () => {}, queueStats: async () => { throw new Error('database unavailable'); } },
  });
  const response = await fetch(`${base}/metrics`, { headers: auth });
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /^agnos_runs_accepted_total 0$/m);
  assert.doesNotMatch(body, /agnos_runs_current/);
});

test('serves public landing, login, and console assets without exposing authenticated routes', async (t) => {
  const publicDir = await mkdtemp(join(tmpdir(), 'Agnos-public-'));
  t.after(() => rm(publicDir, { recursive: true, force: true }));
  const pageShell = '<!doctype html><title>Agnos Console</title><body><div id="app-root"></div><script type="module" src="/client.js"></script></body>';
  await writeFile(join(publicDir, 'index.html'), pageShell);
  await writeFile(join(publicDir, 'login.html'), pageShell);
  await writeFile(join(publicDir, 'console.html'), pageShell);
  await writeFile(join(publicDir, 'styles.css'), 'body{}');
  await writeFile(join(publicDir, 'theme.css'), ':root{}');
  await writeFile(join(publicDir, 'client.js'), 'void 0;');
  await writeFile(join(publicDir, 'tailwind.generated.css'), 'body{}');
  const { base } = await withApi(t, { publicDir });

  const landing = await fetch(`${base}/`);
  assert.equal(landing.status, 200);
  assert.equal(landing.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.match(landing.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(landing.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()');
  const landingHtml = await landing.text();
  assert.match(landingHtml, /id="app-root"/);
  assert.match(landingHtml, /src="\/client\.js"/);
  assert.equal((await fetch(`${base}/login`)).status, 200);
  const consolePage = await fetch(`${base}/console`);
  assert.equal(consolePage.status, 200);
  assert.equal(consolePage.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.match(await consolePage.text(), /Console/);
  assert.equal((await fetch(`${base}/styles.css`)).status, 200);
  const theme = await fetch(`${base}/theme.css`);
  assert.equal(theme.status, 200);
  assert.equal(theme.headers.get('content-type'), 'text/css; charset=utf-8');
  const client = await fetch(`${base}/client.js`);
  assert.equal(client.status, 200);
  assert.equal(client.headers.get('content-type'), 'text/javascript; charset=utf-8');
  const tailwind = await fetch(`${base}/tailwind.generated.css`);
  assert.equal(tailwind.status, 200);
  assert.equal(tailwind.headers.get('content-type'), 'text/css; charset=utf-8');
  assert.equal((await fetch(`${base}/app.js`)).status, 401);
  assert.equal((await fetch(`${base}/health`)).status, 401);
});

test('rejects arbitrary target URLs and unsupported suites', async (t) => {
  const { base } = await withApi(t);
  const response = await fetch(`${base}/runs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ target: 'http://127.0.0.1:5432' }) });
  assert.equal(response.status, 400);
  const unsupported = await fetch(`${base}/runs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ suite: 'arbitrary-command' }) });
  assert.equal(unsupported.status, 400);
});

test('accepts bounded conversation context without exposing raw text', async (t) => {
  const persisted = [];
  const events = [];
  const store = {
    persist: async (run) => persisted.push(structuredClone(run)),
    recordAudit: async (event) => events.push(structuredClone(event)),
  };
  const { base } = await withApi(t, { store, scheduleRuns: false });
  const response = await fetch(`${base}/runs`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ suite, conversationContext: `  first line\r\nsecond line  ` }),
  });
  assert.equal(response.status, 202);
  const publicRun = await response.json();
  assert.equal(publicRun.conversationContextPresent, true);
  assert.equal('conversationContext' in publicRun, false);
  assert.equal(persisted[0].conversationContext, `first line\nsecond line`);
  assert.deepEqual(events[0].detail, { trigger: 'api', contextProvided: true, contextLength: 22 });
});

test('rejects invalid conversation context values', async (t) => {
  const { base } = await withApi(t, { scheduleRuns: false });
  for (const conversationContext of [{ text: 'x' }, ['x'], 3, true, 'x\u0000y', 'x'.repeat(8001)]) {
    const response = await fetch(`${base}/runs`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ suite, conversationContext }),
    });
    assert.equal(response.status, 400);
  }
});

test('accepts only checked-in smoke suite', async (t) => {
  const { base, persisted } = await withApi(t);
  const response = await fetch(`${base}/runs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ suite }) });
  assert.equal(response.status, 202);
  assert.equal((await response.json()).suite, suite);
  assert.ok(persisted.length >= 1);
  assert.equal(new Set(persisted.map((run) => run.id)).size, 1);
});

test('rate limits run creation with bounded per-client memory and deterministic expiry', async (t) => {
  let clock = 1_000;
  const persisted = [];
  const { base } = await withApi(t, {
    store: { persist: async (run) => persisted.push(run.id) },
    scheduleRuns: false,
    runCreateRateLimit: 1,
    rateLimitWindowMs: 1_000,
    now: () => clock,
  });
  const create = () => fetch(`${base}/runs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ suite }) });
  assert.equal((await create()).status, 202);
  clock += 250;
  const limited = await create();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '1');
  assert.equal(persisted.length, 1);
  clock += 750;
  assert.equal((await create()).status, 202);
  assert.equal(persisted.length, 2);
});

test('rate limits signed GitHub webhook ingress before body processing', async (t) => {
  let clock = 1_000;
  const { base, api } = await withApi(t, {
    githubWebhookSecret: webhookSecret,
    webhookRateLimit: 1,
    rateLimitWindowMs: 1_000,
    now: () => clock,
  });
  assert.equal((await postWebhook(base)).status, 202);
  const limited = await postWebhook(base, { delivery: 'second' });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '1');
  assert.equal(api.runs.size, 1);
  clock += 1_000;
  assert.equal((await postWebhook(base, { delivery: 'third' })).status, 202);
  assert.equal(api.runs.size, 2);
});

test('rate limits costly authenticated routes while exempting unauthenticated, static, and polling paths', async (t) => {
  let clock = 60_000;
  const persisted = [];
  const { base, api } = await withApi(t, {
    store: { persist: async (run) => persisted.push(run.id) },
    scheduleRuns: false,
    authRateLimit: 3,
    runCreateRateLimit: 100,
    rateLimitWindowMs: 10_000,
    now: () => clock,
  });
  const health = () => fetch(`${base}/health`, { headers: auth });
  const list = () => fetch(`${base}/runs`, { headers: auth });

  // Unauthenticated calls and the public landing shell do not consume the bucket.
  assert.equal((await fetch(`${base}/runs`)).status, 401);
  assert.equal((await fetch(`${base}/audit-events`)).status, 401);
  assert.equal((await fetch(`${base}/`)).status, 200);

  // Console-polling routes (health and run listing/lookup) stay outside the budget.
  // Lookup exemption covers well-formed run ids; anything else stays throttled.
  for (let index = 0; index < 5; index += 1) assert.equal((await health()).status, 200);
  for (let index = 0; index < 5; index += 1) assert.equal((await list()).status, 200);
  const unknownRunId = '00000000-0000-4000-8000-000000000000';
  assert.equal((await fetch(`${base}/runs/${unknownRunId}`, { headers: auth })).status, 404);

  // Costly authenticated reads share one bounded budget across methods and routes.
  const metrics = () => fetch(`${base}/metrics`, { headers: auth });
  assert.equal((await metrics()).status, 200);
  assert.equal((await metrics()).status, 200);
  assert.equal((await metrics()).status, 200);
  const limited = await metrics();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '10');
  assert.equal(api.runs.size, 0);

  // The same budget covers every remaining authenticated route across methods.
  clock += 10_000;
  const created = await fetch(`${base}/runs`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ suite }),
  });
  assert.equal(created.status, 202);
  const { id } = await created.json();
  assert.equal((await fetch(`${base}/audit-events`, { headers: auth })).status, 200);
  assert.equal((await fetch(`${base}/github/status-reports/dead-letters`, { headers: auth })).status, 200);
  const throttledRead = await fetch(`${base}/runs/${id}/artifacts/result.json`, { headers: auth });
  assert.equal(throttledRead.status, 429);
  assert.equal(throttledRead.headers.get('retry-after'), '10');
  const throttledCancel = await fetch(`${base}/runs/${id}/cancel`, { method: 'POST', headers: auth });
  assert.equal(throttledCancel.status, 429);

  // Polling paths remain untouched even while the write budget is exhausted...
  assert.equal((await health()).status, 200);
  assert.equal((await list()).status, 200);

  // ...and the budget resets deterministically when its window expires.
  clock += 10_000;
  assert.equal(persisted.length, 1);
  assert.equal((await fetch(`${base}/runs/${id}/cancel`, { method: 'POST', headers: auth })).status, 202);
});

test('rejects invalid rate-limit configuration', () => {
  const baseOptions = { token, workerToken: 'b'.repeat(64), store: { persist: async () => {} }, execute() {} };
  assert.throws(() => createApi({ ...baseOptions, runCreateRateLimit: 0 }), /Rate limit settings/);
  assert.throws(() => createApi({ ...baseOptions, webhookRateLimit: 0 }), /Rate limit settings/);
  assert.throws(() => createApi({ ...baseOptions, authRateLimit: 0 }), /Rate limit settings/);
  assert.throws(() => createApi({ ...baseOptions, authRateLimit: 1.5 }), /Rate limit settings/);
  assert.throws(() => createApi({ ...baseOptions, rateLimiter: 'shared' }), /rateLimiter must be a function/);
});

test('enforces a shared injected rate limiter across API instances with standard headers', async (t) => {
  let clock = 1_000;
  const sharedLimiter = createRateLimiter({ valkeyUrl: '', windowMs: 10_000, now: () => clock });
  const sharedOptions = {
    rateLimiter: sharedLimiter,
    rateLimitWindowMs: 10_000,
    runCreateRateLimit: 1,
    authRateLimit: 100,
  };
  const first = await withApi(t, sharedOptions);
  const second = await withApi(t, sharedOptions);
  const create = (base) => fetch(`${base}/runs`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ suite }),
  });

  const accepted = await create(first.base);
  assert.equal(accepted.status, 202);
  assert.equal(accepted.headers.get('x-ratelimit-limit'), '1');
  assert.equal(accepted.headers.get('x-ratelimit-remaining'), '0');
  assert.equal(accepted.headers.get('x-ratelimit-reset'), '11');

  const limited = await create(second.base);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '10');
  assert.equal(limited.headers.get('x-ratelimit-limit'), '1');
  assert.equal(limited.headers.get('x-ratelimit-remaining'), '0');
  assert.equal((await limited.json()).error, 'Too many requests');

  clock += 10_000;
  assert.equal((await create(first.base)).status, 202);
});

test('fails closed when the injected rate limiter throws or returns an invalid result', async (t) => {
  const failing = await withApi(t, {
    rateLimiter: async () => { throw new Error('Valkey unavailable'); },
    logger: { error() {} },
  });
  const failed = await fetch(`${failing.base}/runs`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ suite }),
  });
  assert.equal(failed.status, 503);
  assert.equal((await failed.json()).error, 'Rate limit unavailable');
  assert.equal(failing.persisted.length, 0);

  const invalid = await withApi(t, {
    rateLimiter: async () => ({ allowed: false }),
    logger: { error() {} },
  });
  const rejected = await fetch(`${invalid.base}/runs`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ suite }),
  });
  assert.equal(rejected.status, 503);
  assert.equal(invalid.persisted.length, 0);
});

test('passes tenant and installation key overrides to the injected rate limiter', async (t) => {
  const calls = [];
  const { base } = await withApi(t, {
    githubWebhookSecret: webhookSecret,
    githubInstallationId: 77,
    rateLimiter: async (scope, request, limit, keyOverride) => {
      calls.push({ scope, limit, keyOverride });
      return { allowed: true };
    },
  });
  assert.equal((await fetch(`${base}/runs`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ suite }),
  })).status, 202);
  assert.deepEqual(calls.filter((call) => call.scope === 'run-create'), [{ scope: 'run-create', limit: 10, keyOverride: 'tenant:local' }]);
  assert.deepEqual(calls.filter((call) => call.scope === 'tenant-api'), [{ scope: 'tenant-api', limit: 300, keyOverride: 'tenant:local' }]);

  const body = JSON.stringify({ ...pullRequestPayload, installation: { id: 77 } });
  assert.equal((await postWebhook(base, { body })).status, 202);
  assert.deepEqual(calls.filter((call) => call.scope === 'webhook'), [{ scope: 'webhook', limit: 60, keyOverride: undefined }]);
  assert.deepEqual(calls.filter((call) => call.scope === 'webhook-installation'), [{ scope: 'webhook-installation', limit: 60, keyOverride: 'installation:77' }]);
});

test('rejects oversized request body', async (t) => {
  const { base } = await withApi(t);
  const response = await fetch(`${base}/runs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ suite, filler: 'x'.repeat(20_000) }) });
  assert.equal(response.status, 413);
});

test('rejects non-object JSON input', async (t) => {
  const { base } = await withApi(t);
  const response = await fetch(`${base}/runs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: 'null' });
  assert.equal(response.status, 400);
});


test('persists and returns accepted run', async (t) => {
  const { base, api, persisted } = await withApi(t);
  const response = await fetch(`${base}/runs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ suite }) });
  assert.equal(response.status, 202);
  const run = await response.json();
  assert.equal(run.status, 'queued');
  assert.ok(persisted.some((entry) => entry.id === run.id));
  const poll = await fetch(`${base}/runs/${run.id}`, { headers: auth });
  assert.equal((await poll.json()).id, run.id);
  assert.equal(api.runs.size, 1);
});

test('does not publish internal run fields', async (t) => {
  const { base } = await withApi(t);
  const response = await fetch(`${base}/runs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ suite }) });
  const run = await response.json();
  assert.equal(Object.hasOwn(run, 'target'), false);
  assert.equal(Object.hasOwn(run, 'workerToken'), false);
});

test('does not accept extraneous request fields', async (t) => {
  const { base } = await withApi(t);
  const response = await fetch(`${base}/runs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ suite, target: 'http://127.0.0.1:5432' }) });
  assert.equal(response.status, 400);
});

test('does not report accepted run when persistence fails', async (t) => {
  const { base } = await withApi(t, { store: { persist: async () => { throw new Error('disk full'); } } });
  const response = await fetch(`${base}/runs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ suite }) });
  assert.equal(response.status, 500);
});

test('does not leave queued run after executor failure', async (t) => {
  const { base, api } = await withApi(t, { execute: async () => { throw new Error('worker call failed'); } });
  const response = await fetch(`${base}/runs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ suite }) });
  const { id } = await response.json();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(api.runs.get(id).status, 'failed');
});

test('retries transient executor failures within the attempt limit', async (t) => {
  let calls = 0;
  const { base, api } = await withApi(t, {
    retryDelayMs: 1,
    maxAttempts: 2,
    execute: async (run) => {
      calls += 1;
      if (calls === 1) throw new RetryableError('worker unavailable');
      run.status = 'passed';
    },
  });
  const response = await fetch(`${base}/runs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ suite }) });
  const { id } = await response.json();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls, 2);
  assert.equal(api.runs.get(id).status, 'passed');
  assert.equal(api.runs.get(id).attempts, 2);
});

test('stops retrying transient failures at the attempt limit', async (t) => {
  let calls = 0;
  const { base, api } = await withApi(t, {
    retryDelayMs: 1,
    maxAttempts: 2,
    execute: async () => {
      calls += 1;
      throw new RetryableError('worker unavailable');
    },
  });
  const response = await fetch(`${base}/runs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ suite }) });
  const { id } = await response.json();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(calls, 2);
  assert.equal(api.runs.get(id).status, 'failed');
  assert.equal(api.runs.get(id).error, 'worker unavailable');
});

test('classifies a worker capacity rejection as a deferrable failure', async (t) => {
  const worker = createServer((request, response) => {
    response.writeHead(429, { 'retry-after': '1' }).end('{"error":"Worker is at capacity"}');
  });
  await new Promise((resolve) => worker.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => worker.close(resolve)));
  const { port } = worker.address();
  await assert.rejects(
    executeOnWorker({ id: '11111111-1111-4111-8111-111111111111', suite }, 'w'.repeat(64), null, `http://127.0.0.1:${port}`, 5_000),
    (error) => error.capacity === true && error.retryable === true,
  );
});

test('keeps worker server errors retryable but not deferrable', async (t) => {
  const worker = createServer((request, response) => {
    response.writeHead(500).end('{"error":"Internal error"}');
  });
  await new Promise((resolve) => worker.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => worker.close(resolve)));
  const { port } = worker.address();
  await assert.rejects(
    executeOnWorker({ id: '22222222-2222-4222-8222-222222222222', suite }, 'w'.repeat(64), null, `http://127.0.0.1:${port}`, 5_000),
    (error) => error.retryable === true && error.capacity === undefined,
  );
});

test('cancels a queued run and rejects repeat cancellation', async (t) => {
  const finished = [];
  const { base, persisted } = await withApi(t, { scheduleRuns: false, onFinished: async (run) => { finished.push(run.status); } });
  const accepted = await fetch(`${base}/runs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ suite }) });
  const run = await accepted.json();
  const canceled = await fetch(`${base}/runs/${run.id}/cancel`, { method: 'POST', headers: auth });
  assert.equal(canceled.status, 202);
  const body = await canceled.json();
  assert.equal(body.status, 'canceled');
  assert.equal(body.error, 'Canceled');
  assert.ok(body.cancelRequestedAt);
  assert.ok(body.finishedAt);
  assert.equal(persisted.at(-1).status, 'canceled');
  await waitFor(() => finished.length === 1);
  assert.deepEqual(finished, ['canceled']);
  const metrics = await (await fetch(`${base}/metrics`, { headers: auth })).text();
  assert.match(metrics, /^agnos_runs_completed_total\{status="canceled"\} 1$/m);
  assert.equal((await fetch(`${base}/runs/${run.id}`, { headers: auth })).status, 200);
  assert.equal((await fetch(`${base}/runs/${run.id}/cancel`, { method: 'POST', headers: auth })).status, 409);
  assert.equal((await fetch(`${base}/runs/00000000-0000-4000-8000-000000000000/cancel`, { method: 'POST', headers: auth })).status, 404);
  assert.equal((await fetch(`${base}/runs/${run.id}/cancel`, { method: 'POST' })).status, 401);
});

test('accounts for terminal completions reported by the durable dispatcher', async (t) => {
  const { api, base } = await withApi(t, { scheduleRuns: false });
  const startedAt = new Date(Date.now() - 1_000).toISOString();
  await api.notifyFinished({
    id: '44444444-4444-4444-8444-444444444444',
    status: 'passed',
    createdAt: startedAt,
    startedAt,
    finishedAt: new Date().toISOString(),
  });
  const metrics = await (await fetch(`${base}/metrics`, { headers: auth })).text();
  assert.match(metrics, /^agnos_runs_completed_total\{status="passed"\} 1$/m);
  assert.match(metrics, /^agnos_run_duration_seconds_count 1$/m);
});

test('reads and cancels runs through a durable store', async (t) => {
  const external = {
    id: '11111111-1111-4111-8111-111111111111',
    suite,
    status: 'running',
    createdAt: new Date().toISOString(),
    attempts: 1,
    maxAttempts: 2,
  };
  const calls = [];
  let listLimit;
  const store = {
    persist: async () => {},
    async get(id) { return id === external.id ? structuredClone(external) : null; },
    async listRuns(limit) { listLimit = limit; return [structuredClone(external)]; },
    async requestCancel(id) {
      calls.push(id);
      return { ...structuredClone(external), cancelRequestedAt: new Date().toISOString() };
    },
  };
  const { api, base } = await withApi(t, { store, scheduleRuns: false });
  assert.equal(api.runs.has(external.id), false);

  const listed = await fetch(`${base}/runs`, { headers: auth });
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json()).map((run) => run.id), [external.id]);
  assert.equal(listLimit, 100);

  const read = await fetch(`${base}/runs/${external.id}`, { headers: auth });
  assert.equal(read.status, 200);
  assert.equal((await read.json()).status, 'running');
  assert.equal((await fetch(`${base}/runs/00000000-0000-4000-8000-000000000000`, { headers: auth })).status, 404);

  const canceled = await fetch(`${base}/runs/${external.id}/cancel`, { method: 'POST', headers: auth });
  assert.equal(canceled.status, 202);
  const body = await canceled.json();
  assert.equal(body.status, 'running');
  assert.ok(body.cancelRequestedAt);
  assert.deepEqual(calls, [external.id]);
});

test('cancels and audits in one store transaction when the store supports it', async (t) => {
  const external = {
    id: '22222222-2222-4222-8222-222222222222',
    suite,
    status: 'running',
    createdAt: new Date().toISOString(),
    attempts: 1,
    maxAttempts: 2,
  };
  const calls = [];
  let failure = null;
  const store = {
    persist: async () => {},
    async get(id) { return id === external.id ? structuredClone(external) : null; },
    async cancelRunWithAudit(id, event) {
      calls.push({ id, event });
      if (failure === 'audit') throw new Error('audit store unavailable');
      if (failure === 'missing') return null;
      return { ...structuredClone(external), cancelRequestedAt: new Date().toISOString() };
    },
    recordAudit: async () => { throw new Error('server must not write a second audit outside the transaction'); },
  };
  const { base } = await withApi(t, { store, scheduleRuns: false });

  const canceled = await fetch(`${base}/runs/${external.id}/cancel`, { method: 'POST', headers: { ...auth, 'x-request-id': 'req_atomic_0001' } });
  assert.equal(canceled.status, 202);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].event.operation, 'run.cancel');
  assert.equal(calls[0].event.outcome, 'accepted');
  assert.equal(calls[0].event.requestId, 'req_atomic_0001');
  assert.deepEqual(calls[0].event.detail, { previousStatus: 'running' });

  failure = 'audit';
  const failed = await fetch(`${base}/runs/${external.id}/cancel`, { method: 'POST', headers: auth });
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { error: 'Audit unavailable' });

  failure = 'missing';
  const missing = await fetch(`${base}/runs/${external.id}/cancel`, { method: 'POST', headers: auth });
  assert.equal(missing.status, 409);
});

test('retries and audits a dead-lettered status report in one store transaction when supported', async (t) => {
  const dead = {
    id: '33333333-3333-4333-8333-333333333333',
    status: 'failed',
    repository: 'acme/app',
    pullNumber: 7,
    headSha: 'a'.repeat(40),
    finishedAt: new Date().toISOString(),
    statusReportAttempts: 5,
    statusReportDeadLetteredAt: new Date().toISOString(),
    statusReportLastError: 'GitHub status failed with HTTP 504',
  };
  const calls = [];
  let failure = null;
  const store = {
    persist: async () => {},
    async get(runId) { return runId === dead.id ? structuredClone(dead) : null; },
    async retryStatusReportWithAudit(runId, event) {
      calls.push({ runId, event });
      if (failure === 'audit') throw new Error('audit store unavailable');
      return true;
    },
    recordAudit: async () => { throw new Error('server must not write a second audit outside the transaction'); },
  };
  const { base } = await withApi(t, { store });

  const retried = await fetch(`${base}/runs/${dead.id}/status-report/retry`, { method: 'POST', headers: { ...auth, 'x-request-id': 'req_atomic_0002' } });
  assert.equal(retried.status, 202);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].event.operation, 'status_report.retry');
  assert.equal(calls[0].event.outcome, 'accepted');
  assert.equal(calls[0].event.requestId, 'req_atomic_0002');

  failure = 'audit';
  const failed = await fetch(`${base}/runs/${dead.id}/status-report/retry`, { method: 'POST', headers: auth });
  assert.equal(failed.status, 503);
});

test('cooperatively cancels and aborts a running run', async (t) => {
  let signalRef;
  const { base, api, persisted } = await withApi(t, {
    execute: async (run, signal) => {
      signalRef = signal;
      await new Promise((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', resolve, { once: true });
      });
      run.status = 'passed';
    },
  });
  const accepted = await fetch(`${base}/runs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ suite }) });
  const run = await accepted.json();
  await waitFor(() => api.runs.get(run.id)?.status === 'running' && signalRef);
  const canceled = await fetch(`${base}/runs/${run.id}/cancel`, { method: 'POST', headers: auth });
  assert.equal(canceled.status, 202);
  assert.equal((await canceled.json()).status, 'running');
  assert.ok(api.runs.get(run.id).cancelRequestedAt);
  await waitFor(() => api.runs.get(run.id).status === 'canceled');
  assert.equal(signalRef.aborted, true);
  assert.equal(api.runs.get(run.id).error, 'Canceled');
  assert.equal(persisted.at(-1).status, 'canceled');
});

test('skips execution when cancellation lands between persist and execute', async (t) => {
  let persists = 0;
  let executed = 0;
  const store = {
    persist: async (run) => {
      persists += 1;
      if (persists === 2) run.cancelRequestedAt = new Date().toISOString();
    },
  };
  const { base, api } = await withApi(t, { store, execute: async () => { executed += 1; } });
  const accepted = await fetch(`${base}/runs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ suite }) });
  const { id } = await accepted.json();
  await waitFor(() => api.runs.get(id)?.status === 'canceled' && persists >= 3);
  assert.equal(executed, 0);
  assert.equal(api.runs.get(id).error, 'Canceled');
});

const webhookSecret = 'c'.repeat(64);
const pullRequestPayload = {
  action: 'opened',
  repository: { full_name: 'acme/app' },
  pull_request: { number: 42, head: { sha: 'd'.repeat(40) } },
};

function sign(secret, body) {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

async function postWebhook(base, { delivery = 'delivery-1', event = 'pull_request', body = JSON.stringify(pullRequestPayload), signature = sign(webhookSecret, body) } = {}) {
  return fetch(`${base}/webhooks/github`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-github-delivery': delivery, 'x-hub-signature-256': signature },
    body,
  });
}

test('rejects webhook payloads with traversing repository names', async (t) => {
  const { base, api } = await withApi(t, { githubWebhookSecret: webhookSecret });
  for (const fullName of ['../..', 'acme/..', './app']) {
    const body = JSON.stringify({ ...pullRequestPayload, repository: { full_name: fullName } });
    const response = await postWebhook(base, { body });
    assert.equal(response.status, 400, fullName);
  }
  assert.equal(api.runs.size, 0);
});

test('webhook route is disabled without a configured secret', async (t) => {
  const { base } = await withApi(t, { githubWebhookSecret: null });
  assert.equal((await postWebhook(base)).status, 404);
});

test('rejects unsigned and tampered webhook requests', async (t) => {
  const { base, api } = await withApi(t, { githubWebhookSecret: webhookSecret });
  const unsigned = await fetch(`${base}/webhooks/github`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(pullRequestPayload) });
  assert.equal(unsigned.status, 401);
  const tampered = await postWebhook(base, { signature: sign(webhookSecret, '{"action":"opened"}') });
  assert.equal(tampered.status, 401);
  assert.equal(api.runs.size, 0);
});

test('accepts signed pull_request webhooks and deduplicates deliveries', async (t) => {
  const { base, api, persisted } = await withApi(t, { githubWebhookSecret: webhookSecret });
  const first = await postWebhook(base);
  assert.equal(first.status, 202);
  const run = await first.json();
  assert.equal(run.trigger, 'github');
  assert.equal(run.repository, 'acme/app');
  assert.equal(run.pullNumber, 42);
  assert.equal(run.status, 'queued');
  const replay = await postWebhook(base);
  assert.equal(replay.status, 202);
  assert.equal((await replay.json()).id, run.id);
  assert.equal(api.runs.size, 1);
  assert.equal(new Set(persisted.map((entry) => entry.id)).size, 1);
});

test('notifies pending status for webhook runs only', async (t) => {
  const queued = [];
  const { base } = await withApi(t, {
    githubWebhookSecret: webhookSecret,
    scheduleRuns: false,
    onQueued: async (run) => queued.push(run),
  });
  const response = await postWebhook(base, { delivery: 'delivery-pending' });
  assert.equal(response.status, 202);
  const run = await response.json();
  await waitFor(() => queued.length === 1);
  assert.equal(queued[0].id, run.id);
  assert.equal(queued[0].status, 'queued');
  assert.equal(queued[0].trigger, 'github');
  const manual = await fetch(`${base}/runs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ suite }) });
  assert.equal(manual.status, 202);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(queued.length, 1);
});

test('ignores unsupported webhook events and actions', async (t) => {
  const { base, api } = await withApi(t, { githubWebhookSecret: webhookSecret });
  const otherEvent = await postWebhook(base, { event: 'push' });
  assert.equal(otherEvent.status, 202);
  assert.equal((await otherEvent.json()).status, 'ignored');
  const closed = await postWebhook(base, { delivery: 'delivery-2', body: JSON.stringify({ ...pullRequestPayload, action: 'closed' }) });
  assert.equal(closed.status, 202);
  assert.equal((await closed.json()).status, 'ignored');
  assert.equal(api.runs.size, 0);
});

test('rejects malformed webhook pull request payloads', async (t) => {
  const { base, api } = await withApi(t, { githubWebhookSecret: webhookSecret });
  const body = JSON.stringify({ action: 'opened', repository: { full_name: 'acme/app' }, pull_request: { number: 0, head: { sha: 'nope' } } });
  const response = await postWebhook(base, { body });
  assert.equal(response.status, 400);
  assert.equal(api.runs.size, 0);
});

test('does not report webhook run when persistence fails', async (t) => {
  const { base } = await withApi(t, { githubWebhookSecret: webhookSecret, store: { persist: async () => { throw new Error('disk full'); } } });
  assert.equal((await postWebhook(base)).status, 500);
});

test('fails closed when the webhook run creation audit fails and deduplicates after recovery', async (t) => {
  const persisted = [];
  const events = [];
  let auditFails = true;
  const deliveryMarkers = new Set();
  const store = {
    persist: async (run) => { persisted.push(structuredClone(run)); },
    seenDeliveryId: async (delivery) => {
      if (deliveryMarkers.has(delivery)) return false;
      deliveryMarkers.add(delivery);
      return true;
    },
    recordAudit: async (event) => {
      if (auditFails) throw new Error('audit store unavailable');
      events.push(structuredClone(event));
    },
  };
  const { base, api } = await withApi(t, { githubWebhookSecret: webhookSecret, store, scheduleRuns: false });
  const delivery = 'delivery-audit-failure';
  const failed = await postWebhook(base, { delivery });
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { error: 'Audit unavailable' });
  assert.equal(api.runs.size, 0);
  assert.deepEqual(persisted, []);

  auditFails = false;
  const recovered = await postWebhook(base, { delivery });
  assert.equal(recovered.status, 202);
  const run = await recovered.json();
  assert.equal(run.trigger, 'github');
  assert.equal(api.runs.get(run.id).delivery, delivery);
  assert.equal(api.runs.size, 1);
  assert.equal(persisted.length, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].operation, 'run.create');
  assert.equal(events[0].resourceId, run.id);
  assert.deepEqual(events[0].detail, { trigger: 'github', repository: 'acme/app', pullNumber: 42 });

  const replay = await postWebhook(base, { delivery });
  assert.equal(replay.status, 202);
  assert.equal((await replay.json()).id, run.id);
  assert.equal(api.runs.size, 1);
  assert.equal(persisted.length, 1);
  assert.equal(events.length, 1);
});

test('binds webhook runs to the configured GitHub installation', async (t) => {
  const { base, api } = await withApi(t, { githubWebhookSecret: webhookSecret, githubInstallationId: 77 });
  const wrong = await postWebhook(base, { body: JSON.stringify({ ...pullRequestPayload, installation: { id: 88 } }) });
  assert.equal(wrong.status, 403);
  const missing = await postWebhook(base, { delivery: 'delivery-no-installation' });
  assert.equal(missing.status, 403);
  assert.equal(api.runs.size, 0);
  const accepted = await postWebhook(base, { delivery: 'delivery-installation', body: JSON.stringify({ ...pullRequestPayload, installation: { id: 77 } }) });
  assert.equal(accepted.status, 202);
  const run = await accepted.json();
  assert.equal(api.runs.get(run.id).installationId, 77);
});

test('routes webhook pull requests through mapped tenant repositories', async (t) => {
  const persisted = new Map([['local', []], ['acme', []], ['beta', []]]);
  const stores = new Map([...persisted].map(([tenant]) => [tenant, {
    persist: async (run) => persisted.get(tenant).push(structuredClone(run)),
  }]));
  const { base, api } = await withApi(t, {
    tenantId: 'local',
    stores,
    githubWebhookSecret: webhookSecret,
    githubRepositories: parseGithubTenants(JSON.stringify([
      { tenantId: 'acme', repositories: ['acme/app'], installationId: 77 },
      { tenantId: 'beta', repositories: ['beta/site'] },
    ])),
    scheduleRuns: false,
  });
  const deliver = async ({ repository, installationId, delivery }) => {
    const body = JSON.stringify({
      action: 'opened',
      repository: { full_name: repository },
      ...(installationId === undefined ? {} : { installation: { id: installationId } }),
      pull_request: { number: 42, head: { sha: 'd'.repeat(40) } },
    });
    return postWebhook(base, { delivery, body });
  };
  const acmeResponse = await deliver({ repository: 'acme/app', installationId: 77, delivery: 'delivery-acme-route' });
  assert.equal(acmeResponse.status, 202);
  const acmeRun = await acmeResponse.json();
  const betaResponse = await deliver({ repository: 'beta/site', delivery: 'delivery-beta-route' });
  assert.equal(betaResponse.status, 202);
  const betaRun = await betaResponse.json();
  const localResponse = await deliver({ repository: 'other/system', delivery: 'delivery-local-route' });
  assert.equal(localResponse.status, 202);
  const localRun = await localResponse.json();

  const routeEntry = ({ tenantId, trigger, repository, installationId }) => ({ tenantId, trigger, repository, ...(installationId === undefined ? {} : { installationId }) });
  assert.equal(api.runs.size, 3);
  assert.deepEqual(
    persisted.get('acme').map(routeEntry),
    [{ tenantId: 'acme', trigger: 'github', repository: 'acme/app', installationId: 77 }],
  );
  assert.deepEqual(
    persisted.get('beta').map(routeEntry),
    [{ tenantId: 'beta', trigger: 'github', repository: 'beta/site' }],
  );
  assert.deepEqual(
    persisted.get('local').map(routeEntry),
    [{ tenantId: 'local', trigger: 'github', repository: 'other/system' }],
  );

  const wrongInstallation = await deliver({ repository: 'acme/app', installationId: 88, delivery: 'delivery-acme-wrong-installation' });
  assert.equal(wrongInstallation.status, 403);
  const missingInstallation = await deliver({ repository: 'acme/app', delivery: 'delivery-acme-missing-installation' });
  assert.equal(missingInstallation.status, 403);
  assert.equal(api.runs.size, 3);
  assert.equal(persisted.get('acme').length, 1);

  const acmeReplay = await deliver({ repository: 'acme/app', installationId: 77, delivery: 'delivery-acme-route' });
  assert.equal(acmeReplay.status, 202);
  assert.equal((await acmeReplay.json()).id, acmeRun.id);
  const sharedAcrossTenants = await deliver({ repository: 'beta/site', delivery: 'delivery-acme-route' });
  assert.equal(sharedAcrossTenants.status, 202);
  assert.notEqual((await sharedAcrossTenants.json()).id, acmeRun.id);
  assert.equal(persisted.get('acme').length, 1);
  assert.equal(persisted.get('beta').length, 2);

  const unmappedWrongInstallation = await deliver({ repository: 'unmapped/system', installationId: 99, delivery: 'delivery-unmapped-wrong-installation' });
  assert.equal(unmappedWrongInstallation.status, 202);
  assert.notEqual((await unmappedWrongInstallation.json()).id, localRun.id);
  assert.deepEqual(
    persisted.get('local').map(({ tenantId, trigger, repository }) => ({ tenantId, trigger, repository })),
    [{ tenantId: 'local', trigger: 'github', repository: 'other/system' }, { tenantId: 'local', trigger: 'github', repository: 'unmapped/system' }],
  );
});

test('enforces the global GitHub installation for routes without a route-level ID', async (t) => {
  const persisted = new Map([['local', []], ['acme', []]]);
  const stores = new Map([...persisted].map(([tenant]) => [tenant, {
    persist: async (run) => persisted.get(tenant).push(structuredClone(run)),
  }]));
  const { base } = await withApi(t, {
    tenantId: 'local',
    stores,
    githubWebhookSecret: webhookSecret,
    githubInstallationId: 77,
    githubRepositories: parseGithubTenants(JSON.stringify([{ tenantId: 'acme', repositories: ['acme/app'] }])),
    scheduleRuns: false,
  });
  const post = async ({ payload, delivery }) => postWebhook(base, {
    delivery,
    body: JSON.stringify({
      action: 'opened',
      pull_request: { number: 42, head: { sha: 'd'.repeat(40) } },
      ...payload,
    }),
  });
  const rejected = await post({
    payload: { repository: { full_name: 'acme/app' }, installation: { id: 88 } },
    delivery: 'delivery-acme-global-rejected',
  });
  assert.equal(rejected.status, 403);
  const accepted = await post({
    payload: { repository: { full_name: 'acme/app' }, installation: { id: 77 } },
    delivery: 'delivery-acme-global-accepted',
  });
  assert.equal(accepted.status, 202);
  await accepted.json();
  const routeEntry = ({ tenantId, trigger, repository, installationId }) => ({ tenantId, trigger, repository, ...(installationId === undefined ? {} : { installationId }) });
  assert.deepEqual(
    persisted.get('acme').map(routeEntry),
    [{ tenantId: 'acme', trigger: 'github', repository: 'acme/app', installationId: 77 }],
  );
  assert.deepEqual([...persisted.values()].map((entries) => entries.length), [0, 1]);
});

test('deduplicates concurrent webhook deliveries', async (t) => {
  const persisted = [];
  const store = { persist: async (run) => { await new Promise((resolve) => setTimeout(resolve, 20)); persisted.push(structuredClone(run)); } };
  const { base, api } = await withApi(t, { githubWebhookSecret: webhookSecret, store });
  const [first, second] = await Promise.all([postWebhook(base, { delivery: 'delivery-concurrent' }), postWebhook(base, { delivery: 'delivery-concurrent' })]);
  assert.equal(first.status, 202);
  assert.equal(second.status, 202);
  assert.equal(api.runs.size, 1);
  assert.equal(new Set(persisted.map((entry) => entry.id)).size, 1);
});

test('returns the winning run when a delivery insert races another process', async (t) => {
  const winner = {
    id: '22222222-2222-4222-8222-222222222222',
    suite,
    status: 'queued',
    createdAt: new Date().toISOString(),
    delivery: 'delivery-process-race',
    trigger: 'github',
    repository: 'acme/app',
    pullNumber: 42,
    headSha: 'd'.repeat(40),
    artifacts: [],
  };
  let lookups = 0;
  const store = {
    async findByDelivery() { lookups += 1; return lookups === 1 ? null : structuredClone(winner); },
    async persist() { const error = new Error('duplicate key'); error.code = '23505'; throw error; },
  };
  const { api, base } = await withApi(t, { githubWebhookSecret: webhookSecret, store });
  const response = await postWebhook(base, { delivery: winner.delivery });
  assert.equal(response.status, 202);
  assert.equal((await response.json()).id, winner.id);
  assert.equal(lookups, 2);
  assert.equal(api.runs.get(winner.id).delivery, winner.delivery);
});

test('rejects malformed run IDs without querying the store', async (t) => {
  let lookups = 0;
  const store = {
    persist: async () => {},
    get: async () => { lookups += 1; return null; },
    requestCancel: async () => { lookups += 1; return null; },
  };
  const { base } = await withApi(t, { store, scheduleRuns: false });
  const malformed = '-'.repeat(36);
  assert.equal((await fetch(`${base}/runs/${malformed}`, { headers: auth })).status, 404);
  assert.equal((await fetch(`${base}/runs/${malformed}/cancel`, { method: 'POST', headers: auth })).status, 404);
  assert.equal((await fetch(`${base}/runs/${malformed}/artifacts/result.json`, { headers: auth })).status, 404);
  assert.equal((await fetch(`${base}/runs/${malformed}/status-report/retry`, { method: 'POST', headers: auth })).status, 404);
  assert.equal(lookups, 0);
});

test('serves only listed artifacts over an authenticated download', async (t) => {
  const artifactDir = await mkdtemp(join(tmpdir(), 'Agnos-artifacts-'));
  t.after(() => rm(artifactDir, { recursive: true, force: true }));
  const { base } = await withApi(t, {
    artifactDir,
    execute: async (run) => {
      await mkdir(join(artifactDir, run.id), { recursive: true });
      await writeFile(join(artifactDir, run.id, 'result.json'), '{"status":"passed"}\n');
      await symlink('/etc/passwd', join(artifactDir, run.id, 'secret.txt'));
      run.artifacts = ['result.json', 'secret.txt'];
      run.status = 'passed';
    },
  });
  const accepted = await fetch(`${base}/runs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ suite }) });
  const run = await accepted.json();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const polled = await (await fetch(`${base}/runs/${run.id}`, { headers: auth })).json();
  assert.deepEqual(polled.artifacts, ['result.json', 'secret.txt']);
  assert.equal(polled.status, 'passed');
  const download = await fetch(`${base}/runs/${run.id}/artifacts/result.json`, { headers: auth });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(download.headers.get('content-disposition'), 'attachment; filename="result.json"');
  assert.equal(await download.text(), '{"status":"passed"}\n');
  assert.equal((await fetch(`${base}/runs/${run.id}/artifacts/result.json`)).status, 401);
  assert.equal((await fetch(`${base}/runs/${run.id}/artifacts/other.txt`, { headers: auth })).status, 404);
  assert.equal((await fetch(`${base}/runs/${run.id}/artifacts/secret.txt`, { headers: auth })).status, 404);
  assert.equal((await fetch(`${base}/runs/${run.id}/artifacts/..%2F..%2Fetc%2Fpasswd`, { headers: auth })).status, 404);
});


test('rejects artifacts from symlinked run directories', async (t) => {
  const artifactDir = await mkdtemp(join(tmpdir(), 'agnos-artifacts-'));
  const outside = await mkdtemp(join(tmpdir(), 'agnos-outside-'));
  t.after(() => rm(artifactDir, { recursive: true, force: true }));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const events = [];
  const store = { persist: async () => {}, recordAudit: async (event) => { events.push(structuredClone(event)); } };
  const { base, api } = await withApi(t, { store, artifactDir, scheduleRuns: false });
  const accepted = await fetch(`${base}/runs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ suite }) });
  const run = await accepted.json();
  api.runs.get(run.id).artifacts = ['result.json'];
  await writeFile(join(outside, 'result.json'), 'outside-secret');
  await symlink(outside, join(artifactDir, run.id));
  const download = await fetch(`${base}/runs/${run.id}/artifacts/result.json`, { headers: auth });
  assert.equal(download.status, 404);
  assert.ok(!(await download.text()).includes('outside-secret'));
  const denied = events.find((event) => event.operation === 'artifact.download');
  assert.equal(denied.outcome, 'denied');
  assert.equal(denied.detail.reason, 'run_dir_unsafe');
  const runs = new Map([[run.id, { id: run.id, status: 'failed', artifacts: [] }]]);
  const persisted = [];
  const reconciled = await reconcileArtifacts({ store: { persist: async (entry) => persisted.push(entry) }, runs, artifactDir, logger: { error() {} } });
  assert.equal(reconciled, 0);
  assert.deepEqual(runs.get(run.id).artifacts, []);
  assert.deepEqual(persisted, []);
});

test('marks running runs interrupted and keeps queued runs for resume on restore', async () => {
  const persisted = [];
  const runs = new Map();
  await restoreRuns({
    restore: async () => [
      { id: 'running', status: 'running' },
      { id: 'cancel-requested', status: 'running', cancelRequestedAt: new Date().toISOString() },
      { id: 'queued', status: 'queued' },
      { id: 'passed', status: 'passed' },
    ],
    persist: async (run) => persisted.push(structuredClone(run)),
  }, runs);
  assert.equal(runs.get('running').status, 'interrupted');
  assert.equal(runs.get('running').tenantId, 'local');
  assert.equal(runs.get('cancel-requested').status, 'canceled');
  assert.equal(runs.get('cancel-requested').error, 'Canceled');
  assert.equal(runs.get('queued').status, 'queued');
  assert.equal(runs.get('queued').tenantId, 'local');
  assert.equal(runs.get('passed').status, 'passed');
  assert.equal(persisted.length, 2);
  assert.equal(persisted[0].id, 'running');
  assert.ok(persisted[0].finishedAt);
  assert.equal(persisted[1].id, 'cancel-requested');
});

test('rejects restored runs assigned to a different tenant store', async () => {
  await assert.rejects(restoreRuns({
    restore: async () => [{ id: 'misbound', tenantId: 'tenant-a', status: 'queued' }],
    persist: async () => {},
  }, new Map(), { tenantId: 'tenant-b' }), /Restored run tenant does not match its store/);
});

test('resumes queued runs through the serialized dispatch queue', async (t) => {
  const executed = [];
  let active = 0;
  let peak = 0;
  const { api } = await withApi(t, {
    execute: async (run) => {
      active += 1;
      peak = Math.max(peak, active);
      executed.push(run.id);
      await new Promise((resolve) => setTimeout(resolve, 5));
      run.status = 'passed';
      active -= 1;
    },
  });
  const base = { suite: 'smoke', status: 'queued', createdAt: new Date().toISOString() };
  const first = { ...base, id: '00000000-0000-4000-8000-000000000001' };
  const second = { ...base, id: '00000000-0000-4000-8000-000000000002' };
  api.runs.set(first.id, first);
  api.runs.set(second.id, second);
  api.resume(first);
  api.resume(second);
  await waitFor(() => executed.length === 2, 2_000);
  await waitFor(() => first.status === 'passed' && second.status === 'passed', 2_000);
  assert.deepEqual(executed, [first.id, second.id]);
  assert.equal(peak, 1);
  assert.equal(first.status, 'passed');
  assert.equal(second.status, 'passed');
});

test('rejects malformed JSON and unknown run IDs', async (t) => {
  const { base } = await withApi(t);
  const badJson = await fetch(`${base}/runs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{' });
  assert.equal(badJson.status, 400);
  const missing = await fetch(`${base}/runs/00000000-0000-0000-0000-000000000000`, { headers: auth });
  assert.equal(missing.status, 404);
});

test('rejects run creation when the queue is at capacity', async (t) => {
  const { base, persisted } = await withApi(t, {
    store: {
      persist: async (run) => persisted.push(run.id),
      queueStats: async () => ({ counts: { queued: 2 } }),
    },
    maxQueuedRuns: 2,
    scheduleRuns: false,
  });
  const response = await fetch(`${base}/runs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ suite }) });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '60');
  assert.deepEqual(await response.json(), { error: 'Too many queued runs' });
  assert.equal(persisted.length, 0);
});

test('does not echo unexpected error statuses', async (t) => {
  const { base } = await withApi(t, {
    store: { persist: async () => { throw Object.assign(new Error('sensitive detail'), { status: 418 }); } },
  });
  const response = await fetch(`${base}/runs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ suite }) });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: 'Internal server error' });
});

test('sets HSTS only when TLS termination is expected', async (t) => {
  process.env.TRUST_TLS_PROXY = '1';
  const mod = await import(`../src/server.js?hsts=${Date.now()}`);
  const secure = mod.createApi({
    token,
    workerToken: 'b'.repeat(64),
    store: { persist: async () => {} },
    execute: async () => {},
    logger: { error() {} },
  });
  await new Promise((resolve) => secure.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => secure.server.close(resolve)));
  delete process.env.TRUST_TLS_PROXY;
  const port = secure.server.address().port;
  const response = await fetch(`http://127.0.0.1:${port}/health`, { headers: auth });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
});

test('artifact quota rejects oversized files and cumulative budget, and blocks traversal', async (t) => {
  const { MAX_ARTIFACT_FILE_BYTES, MAX_ARTIFACT_RUN_BYTES, enforceArtifactQuota, safeRunDir } = await import('../src/artifact-quota.js');
  const dir = await mkdtemp(join(tmpdir(), 'artifact-quota-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runId = 'run-1';
  await mkdir(join(dir, runId), { recursive: true });

  // Traversal rejected in safeRunDir.
  assert.throws(() => safeRunDir(dir, join('..', 'escape')));
  assert.throws(() => safeRunDir(dir, '/etc'));
  assert.equal(safeRunDir(dir, runId), join(dir, runId));

  // File over per-file limit rejected and removed.
  const bigPath = join(dir, runId, 'big.bin');
  await writeFile(bigPath, Buffer.alloc(MAX_ARTIFACT_FILE_BYTES + 1));
  let result = await enforceArtifactQuota(dir, runId, 'big.bin');
  assert.equal(result.kept, false);
  assert.equal(result.reason, 'file_over_limit');
  await assert.rejects(() => stat(bigPath));

  // Under-limit file kept.
  const okPath = join(dir, runId, 'ok.bin');
  await writeFile(okPath, Buffer.alloc(10));
  result = await enforceArtifactQuota(dir, runId, 'ok.bin');
  assert.equal(result.kept, true);

  // Cumulative budget exceeded: trim oldest/smallest until under budget.
  const filler = Buffer.alloc(MAX_ARTIFACT_RUN_BYTES - 10 + 1);
  await writeFile(join(dir, runId, 'filler.bin'), filler);
  result = await enforceArtifactQuota(dir, runId, 'ok.bin');
  assert.equal(result.kept, false);
  assert.equal(result.reason, 'run_over_budget');
  const remaining = (await readdir(join(dir, runId))).reduce(async (sum, name) => {
    const info = await stat(join(dir, runId, name));
    return (await sum) + info.size;
  }, Promise.resolve(0));
  assert.ok((await remaining) <= MAX_ARTIFACT_RUN_BYTES, 'run dir back under budget');
});

test('rateLimitKey ignores X-Forwarded-For when proxy not trusted', () => {
  const request = { socket: { remoteAddress: '10.0.0.1' }, headers: { 'x-forwarded-for': '203.0.113.5, 70.41.3.18' } };
  assert.equal(rateLimitKey(request, false), '10.0.0.1');
  assert.equal(rateLimitKey(request, undefined), '10.0.0.1');
});

test('rateLimitKey uses first X-Forwarded-For hop when TRUST_PROXY=1', () => {
  const request = { socket: { remoteAddress: '10.0.0.1' }, headers: { 'x-forwarded-for': '203.0.113.5, 70.41.3.18' } };
  assert.equal(rateLimitKey(request, true), '203.0.113.5');
});

test('rateLimitKey falls back to remoteAddress on malformed or missing XFF', () => {
  const remote = { socket: { remoteAddress: '10.0.0.1' } };
  assert.equal(rateLimitKey(remote, true), '10.0.0.1');
  assert.equal(rateLimitKey({ socket: { remoteAddress: '10.0.0.1' }, headers: { 'x-forwarded-for': '   ' } }, true), '10.0.0.1');
  assert.equal(rateLimitKey({ socket: { remoteAddress: '10.0.0.1' }, headers: { 'x-forwarded-for': ', 70.41.3.18' } }, true), '10.0.0.1');
  assert.equal(rateLimitKey({ socket: { remoteAddress: '10.0.0.1' }, headers: { 'x-forwarded-for': 42 } }, true), '10.0.0.1');
});

test('request log omits query string', async (t) => {
  const entries = [];
  const { base } = await withApi(t, { logger: { error() {}, info: (message, fields) => entries.push({ message, ...fields }) } });
  const response = await fetch(`${base}/health?token=secret-value`);
  await response.arrayBuffer();
  const logged = entries.filter((entry) => entry.message === 'request');
  assert.ok(logged.length > 0, 'request log entry emitted');
  for (const entry of logged) {
    assert.ok(!entry.path.includes('?'), 'path logged without query string');
    assert.ok(!entry.path.includes('secret-value'), 'token absent from log');
    assert.ok(entry.requestId, 'request id present');
  }
});

test('parses numeric GitHub repository routes and rejects duplicate IDs', () => {
  const parsed = parseGithubTenants(JSON.stringify([
    { tenantId: 'acme', installationId: 77, repositories: [{ name: 'acme/app', id: 1001 }] },
    { tenantId: 'beta', repositories: [{ fullName: 'beta/site', repositoryId: 2002 }] },
  ]));
  assert.deepEqual(parsed.get('acme/app'), { tenantId: 'acme', installationId: 77, repositoryId: 1001 });
  assert.deepEqual(parsed.get('beta/site'), { tenantId: 'beta', repositoryId: 2002 });
  assert.throws(() => parseGithubTenants(JSON.stringify([
    { tenantId: 'acme', repositories: [{ name: 'acme/app', id: 1001 }] },
    { tenantId: 'beta', repositories: [{ name: 'beta/site', id: 1001 }] },
  ])), /duplicate repository IDs/);
  assert.throws(() => parseGithubTenants(JSON.stringify([
    { tenantId: 'acme', repositories: [{ name: 'acme/app', id: 0 }] },
  ])), /repository ID must be a positive integer/);
  assert.throws(() => parseGithubTenants(JSON.stringify([
    { tenantId: 'acme', repositories: [{ id: 1001 }] },
  ])), /repository name is invalid/);
});

test('routes numeric GitHub webhooks by immutable installation and repository IDs', async (t) => {
  const persisted = new Map([['local', []], ['acme', []], ['beta', []]]);
  const stores = new Map([...persisted].map(([tenant]) => [tenant, {
    persist: async (run) => persisted.get(tenant).push(structuredClone(run)),
  }]));
  const registry = createGitHubInstallationRegistry();
  registry.bindSync({ installationId: 77, repositoryId: 1001, tenantId: 'acme' });
  registry.bindSync({ installationId: 88, repositoryId: 2002, tenantId: 'beta' });
  const { base, api } = await withApi(t, {
    tenantId: 'local',
    stores,
    githubWebhookSecret: webhookSecret,
    githubInstallationRegistry: registry,
    scheduleRuns: false,
  });
  const deliver = ({ delivery, installationId, repositoryId, fullName }) => {
    const repository = { ...(repositoryId === undefined ? {} : { id: repositoryId }), full_name: fullName };
    const body = JSON.stringify({
      action: 'opened',
      ...(installationId === undefined ? {} : { installation: { id: installationId } }),
      repository,
      pull_request: { number: 42, head: { sha: 'd'.repeat(40) } },
    });
    return postWebhook(base, { delivery, body });
  };

  const accepted = await deliver({ delivery: 'delivery-numeric-1', installationId: 77, repositoryId: 1001, fullName: 'acme/renamed' });
  assert.equal(accepted.status, 202);
  const run = await accepted.json();
  assert.equal(api.runs.get(run.id).tenantId, 'acme');
  assert.equal(api.runs.get(run.id).repositoryId, 1001);
  assert.equal(api.runs.get(run.id).repository, 'acme/renamed');
  assert.equal(persisted.get('acme').length, 1);
  assert.equal(persisted.get('acme')[0].repositoryId, 1001);
  assert.equal(persisted.get('beta').length, 0);
  assert.equal(persisted.get('local').length, 0);

  const wrongInstallation = await deliver({ delivery: 'delivery-numeric-2', installationId: 88, repositoryId: 1001, fullName: 'acme/renamed' });
  assert.equal(wrongInstallation.status, 403);
  const unbound = await deliver({ delivery: 'delivery-numeric-3', installationId: 77, repositoryId: 9999, fullName: 'acme/renamed' });
  assert.equal(unbound.status, 403);
  const missingRepositoryId = await deliver({ delivery: 'delivery-numeric-4', installationId: 77, fullName: 'acme/renamed' });
  assert.equal(missingRepositoryId.status, 403);
  const missingInstallation = await deliver({ delivery: 'delivery-numeric-5', repositoryId: 1001, fullName: 'acme/renamed' });
  assert.equal(missingInstallation.status, 403);
  assert.equal(api.runs.size, 1);
});

test('GitHub lifecycle webhooks disable bindings, invalidate tokens, and cancel queued runs', async (t) => {
  const persisted = new Map([['local', []], ['acme', []], ['beta', []]]);
  const stores = new Map([...persisted].map(([tenant]) => [tenant, {
    persist: async (run) => persisted.get(tenant).push(structuredClone(run)),
  }]));
  const deletedTokens = [];
  const registry = createGitHubInstallationRegistry({ tokenCache: { async delete(id) { deletedTokens.push(id); } } });
  registry.bindSync({ installationId: 41, repositoryId: 9001, tenantId: 'acme' });
  registry.bindSync({ installationId: 41, repositoryId: 9002, tenantId: 'acme' });
  registry.bindSync({ installationId: 82, repositoryId: 9100, tenantId: 'beta' });
  const { base, api } = await withApi(t, {
    tenantId: 'local',
    stores,
    githubWebhookSecret: webhookSecret,
    githubInstallationRegistry: registry,
    scheduleRuns: false,
  });
  const pull = ({ delivery, installationId, repositoryId }) => postWebhook(base, {
    delivery,
    body: JSON.stringify({
      action: 'opened',
      installation: { id: installationId },
      repository: { id: repositoryId, full_name: 'acme/app' },
      pull_request: { number: 42, head: { sha: 'd'.repeat(40) } },
    }),
  });
  const lifecycle = (delivery, event, payload) => postWebhook(base, { delivery, event, body: JSON.stringify(payload) });

  const first = await (await pull({ delivery: 'delivery-life-1', installationId: 41, repositoryId: 9001 })).json();
  const second = await (await pull({ delivery: 'delivery-life-2', installationId: 41, repositoryId: 9002 })).json();
  const beta = await (await pull({ delivery: 'delivery-life-3', installationId: 82, repositoryId: 9100 })).json();

  const suspended = await lifecycle('delivery-life-suspend', 'installation', { action: 'suspend', installation: { id: 41 } });
  assert.equal(suspended.status, 202);
  assert.deepEqual(await suspended.json(), { status: 'accepted', installationId: 41, canceledRuns: 2 });
  assert.equal(api.runs.get(first.id).status, 'canceled');
  assert.equal(api.runs.get(second.id).status, 'canceled');
  assert.equal(api.runs.get(beta.id).status, 'queued');
  assert.deepEqual(deletedTokens, [41]);
  assert.equal((await pull({ delivery: 'delivery-life-denied', installationId: 41, repositoryId: 9001 })).status, 403);

  const unsuspended = await lifecycle('delivery-life-unsuspend', 'installation', { action: 'unsuspend', installation: { id: 41 } });
  assert.deepEqual(await unsuspended.json(), { status: 'accepted', installationId: 41, canceledRuns: 0 });
  const third = await (await pull({ delivery: 'delivery-life-4', installationId: 41, repositoryId: 9001 })).json();
  const fourth = await (await pull({ delivery: 'delivery-life-5', installationId: 41, repositoryId: 9002 })).json();

  const removedRepository = await lifecycle('delivery-life-repo-removed', 'installation_repositories', {
    action: 'removed', installation: { id: 41 }, repositories_removed: [{ id: 9002, full_name: 'acme/renamed' }],
  });
  assert.deepEqual(await removedRepository.json(), { status: 'accepted', installationId: 41, canceledRuns: 1 });
  assert.equal(api.runs.get(fourth.id).status, 'canceled');
  assert.equal(api.runs.get(third.id).status, 'queued');
  assert.deepEqual(deletedTokens, [41, 41]);
  assert.equal((await pull({ delivery: 'delivery-life-repo-denied', installationId: 41, repositoryId: 9002 })).status, 403);
  assert.equal((await pull({ delivery: 'delivery-life-repo-ok', installationId: 41, repositoryId: 9001 })).status, 202);

  const deleted = await lifecycle('delivery-life-deleted', 'installation', { action: 'deleted', installation: { id: 41 } });
  const deletedBody = await deleted.json();
  assert.equal(deletedBody.status, 'accepted');
  assert.ok(deletedBody.canceledRuns >= 1);
  assert.ok(deletedTokens.includes(41));
  assert.equal(api.runs.get(third.id).status, 'canceled');
  assert.equal(api.runs.get(beta.id).status, 'queued');
  assert.equal((await pull({ delivery: 'delivery-life-deleted-denied', installationId: 41, repositoryId: 9001 })).status, 403);

  const ignored = await lifecycle('delivery-life-created', 'installation', { action: 'created', installation: { id: 99 } });
  assert.equal(ignored.status, 202);
  assert.deepEqual(await ignored.json(), { status: 'ignored' });
});

test('GitHub lifecycle webhooks abort and cancel active runs', async (t) => {
  const registry = createGitHubInstallationRegistry();
  registry.bindSync({ installationId: 51, repositoryId: 9501, tenantId: 'local' });
  const canceledCallbacks = [];
  const aborted = [];
  let started;
  const startedRun = new Promise((resolve) => { started = resolve; });
  const { base, api } = await withApi(t, {
    githubWebhookSecret: webhookSecret,
    githubInstallationRegistry: registry,
    cancelExecution: (runId) => canceledCallbacks.push(runId),
    execute: (run, signal) => new Promise((resolve) => {
      started(run.id);
      signal.addEventListener('abort', () => { aborted.push(run.id); resolve(); });
    }),
  });
  const accepted = await postWebhook(base, {
    delivery: 'delivery-active-1',
    body: JSON.stringify({
      action: 'opened',
      installation: { id: 51 },
      repository: { id: 9501, full_name: 'acme/app' },
      pull_request: { number: 42, head: { sha: 'd'.repeat(40) } },
    }),
  });
  assert.equal(accepted.status, 202);
  const { id } = await accepted.json();
  await startedRun;
  await waitFor(() => api.runs.get(id)?.status === 'running');
  const suspended = await postWebhook(base, {
    delivery: 'delivery-active-suspend',
    event: 'installation',
    body: JSON.stringify({ action: 'suspend', installation: { id: 51 } }),
  });
  assert.equal(suspended.status, 202);
  assert.equal((await suspended.json()).canceledRuns, 1);
  await waitFor(() => api.runs.get(id)?.status === 'canceled');
  assert.ok(canceledCallbacks.includes(id));
  assert.ok(aborted.includes(id));
});

test('GitHub webhook accepts primary or previous signature secrets without logging them', async (t) => {
  const previousSecret = 'e'.repeat(64);
  const logs = [];
  const logger = {
    info: (...args) => logs.push(JSON.stringify(args)),
    error: (...args) => logs.push(JSON.stringify(args)),
  };
  const { base, api } = await withApi(t, {
    githubWebhookSecret: [webhookSecret, previousSecret],
    logger,
    scheduleRuns: false,
  });
  const body = JSON.stringify(pullRequestPayload);
  assert.equal((await postWebhook(base, { delivery: 'delivery-rotate-1', body, signature: sign(webhookSecret, body) })).status, 202);
  assert.equal((await postWebhook(base, { delivery: 'delivery-rotate-2', body, signature: sign(previousSecret, body) })).status, 202);
  assert.equal((await postWebhook(base, { delivery: 'delivery-rotate-3', body, signature: sign('f'.repeat(64), body) })).status, 401);
  assert.equal(api.runs.size, 2);
  const serialized = JSON.stringify([...api.runs.values()]);
  for (const secret of [webhookSecret, previousSecret]) {
    assert.equal(logs.join('').includes(secret), false);
    assert.equal(serialized.includes(secret), false);
  }
  assert.throws(() => createApi({
    token,
    workerToken: 'b'.repeat(64),
    store: { persist: async () => {} },
    execute: async () => {},
    githubWebhookSecret: [webhookSecret, previousSecret, 'g'.repeat(64)],
  }), /GITHUB_WEBHOOK_SECRET/);
  assert.throws(() => createApi({
    token,
    workerToken: 'b'.repeat(64),
    store: { persist: async () => {} },
    execute: async () => {},
    githubWebhookSecret: [webhookSecret, webhookSecret],
  }), /distinct/);
});
