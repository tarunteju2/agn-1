import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';

async function port() {
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const value = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  return value;
}

test('worker endpoint requires its own bearer token and fixed route', async (t) => {
  const workerPort = await port();
  const child = spawn(process.execPath, ['src/worker.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, WORKER_TOKEN: 'w'.repeat(64), WORKER_PORT: String(workerPort), SUT_BASE_URL: 'http://127.0.0.1:4173' },
    stdio: 'ignore',
  });
  t.after(() => child.kill('SIGTERM'));
  let ready = false;
  for (let i = 0; i < 50; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${workerPort}/execute/invalid`, { method: 'POST', headers: { authorization: `Bearer ${'w'.repeat(64)}` } });
      ready = response.status === 404;
      break;
    } catch { await new Promise((resolve) => setTimeout(resolve, 20)); }
  }
  assert.equal(ready, true);
  const denied = await fetch(`http://127.0.0.1:${workerPort}/execute/smoke`, { method: 'POST' });
  assert.equal(denied.status, 401);
  const invalid = await fetch(`http://127.0.0.1:${workerPort}/execute/smoke`, {
    method: 'POST',
    headers: { authorization: `Bearer ${'w'.repeat(64)}`, 'content-type': 'application/json' },
    body: JSON.stringify({ runId: '../escape' }),
  });
  assert.equal(invalid.status, 400);
});

test('worker reports capacity on an authenticated health route', async (t) => {
  const workerPort = await port();
  const token = 'h'.repeat(64);
  const child = spawn(process.execPath, ['src/worker.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, WORKER_TOKEN: token, WORKER_PORT: String(workerPort), SUT_BASE_URL: 'http://127.0.0.1:4173', WORKER_MAX_CONCURRENCY: '3', WORKER_MAX_QUEUE: '4' },
    stdio: 'ignore',
  });
  t.after(() => child.kill('SIGTERM'));
  let health;
  for (let i = 0; i < 50; i += 1) {
    health = await fetch(`http://127.0.0.1:${workerPort}/health`, { headers: { authorization: `Bearer ${token}` } }).catch(() => null);
    if (health) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal((await fetch(`http://127.0.0.1:${workerPort}/health`)).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${workerPort}/health`, { headers: { authorization: `Basic ${token}` } })).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${workerPort}/health`, { headers: { authorization: `Bearer ${token} extra` } })).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${workerPort}/health`, { headers: { authorization: `bearer ${token}` } })).status, 200);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok', active: 0, queued: 0, maxConcurrency: 3, maxQueue: 4, browserWarm: false });
  assert.equal((await fetch(`http://127.0.0.1:${workerPort}/metrics`)).status, 401);
  const metrics = await fetch(`http://127.0.0.1:${workerPort}/metrics`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(metrics.status, 200);
  const body = await metrics.text();
  assert.match(body, /^agnos_worker_runs_total\{status="passed"\} 0$/m);
  assert.match(body, /^agnos_worker_admission_rejected_total 0$/m);
  assert.match(body, /^agnos_worker_active_runs 0$/m);
  assert.match(body, /^agnos_worker_queued_requests 0$/m);
  assert.match(body, /^agnos_worker_browser_warm 0$/m);
});

test('worker rejects invalid concurrency and artifact quota configuration', async () => {
  for (const env of [{ WORKER_MAX_CONCURRENCY: '0' }, { WORKER_MAX_CONCURRENCY: '65' }, { WORKER_MAX_QUEUE: '-1' }, { WORKER_MAX_LOCK_WAITERS: '-1' }, { WORKER_MAX_LOCK_WAITERS: '1025' }, { WORKER_MAX_LOCK_WAITERS: '1.5' }, { ARTIFACT_MAX_BYTES: '-1' }, { ARTIFACT_MAX_BYTES: '1.5' }, { ARTIFACT_RETENTION_RUNS: '0' }, { ARTIFACT_RETENTION_RUNS: '1.5' }, { ARTIFACT_RETENTION_RUNS: 'abc' }, { ARTIFACT_RETENTION_DAYS: '-1' }, { BROWSER_LAUNCH_TIMEOUT_MS: '999' }, { BROWSER_LAUNCH_TIMEOUT_MS: '300001' }]) {
    const child = spawn(process.execPath, ['src/worker.js'], {
      cwd: new URL('..', import.meta.url),
      env: { ...process.env, WORKER_TOKEN: 'w'.repeat(64), WORKER_PORT: '0', SUT_BASE_URL: 'http://127.0.0.1:4173', ...env },
      stdio: 'ignore',
    });
    const [code] = await once(child, 'exit');
    assert.notEqual(code, 0, `expected startup rejection for ${JSON.stringify(env)}`);
  }
});

test('worker rejects non-local and credential-bearing configured SUT targets', async () => {
  for (const target of ['http://example.com', 'http://user:pass@127.0.0.1:4173']) {
    const child = spawn(process.execPath, ['src/worker.js'], {
      cwd: new URL('..', import.meta.url),
      env: { ...process.env, WORKER_TOKEN: 'w'.repeat(64), WORKER_PORT: '0', SUT_BASE_URL: target },
      stdio: 'ignore',
    });
    const [code] = await once(child, 'exit');
    assert.notEqual(code, 0, `expected startup rejection for ${target}`);
  }
});
