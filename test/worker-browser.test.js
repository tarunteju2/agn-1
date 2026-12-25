import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchWithSafeEnvironment } from '../src/browser-environment.js';

const enabled = process.env.WORKER_BROWSER_TEST === '1';

test('browser launch passes only minimal platform environment', async () => {
  const common = { PATH: '/safe/bin', HOME: '/safe/home', TMPDIR: '/safe/tmp', LANG: 'en_US.UTF-8' };
  const secrets = {
    DATABASE_URL: 'sentinel-database-url',
    ADMIN_DATABASE_URL: 'sentinel-admin-database-url',
    API_TOKEN: 'sentinel-api-token',
    GITHUB_WEBHOOK_SECRET: 'sentinel-github-secret',
    OPENAI_API_KEY: 'sentinel-provider-key',
    WORKER_TOKEN: 'sentinel-worker-token-0123456789abcdef',
    SUT_BASE_URL: 'http://127.0.0.1:4173',
  };
  for (const [platform, runtime] of [
    ['darwin', { DYLD_LIBRARY_PATH: '/safe/dyld' }],
    ['linux', { LD_LIBRARY_PATH: '/safe/lib', DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_RUNTIME_DIR: '/safe/runtime' }],
    ['win32', { SYSTEMROOT: '/safe/windows', WINDIR: '/safe/windows', USERPROFILE: '/safe/profile', HOMEDRIVE: 'C:', HOMEPATH: '\\\\safe\\profile', APPDATA: 'C:\\\\safe\\appdata', LOCALAPPDATA: 'C:\\\\safe\\local' }],
  ]) {
    let captured;
    await launchWithSafeEnvironment({ launch: async (options) => { captured = options; } }, { headless: true }, { ...common, ...runtime, ...secrets }, platform);
    assert.deepEqual(captured.env, { ...common, ...runtime });
    for (const name of Object.keys(secrets)) assert.equal(captured.env[name], undefined, `${name} must not reach Chromium`);
    assert.equal(captured.headless, true);
  }
});

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

async function freePort() {
  const socket = createNetServer();
  await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

test('worker runs an isolated browser with service workers, WebSockets, and cross-origin requests blocked', { skip: enabled ? false : 'WORKER_BROWSER_TEST not set' }, async (t) => {
  const runId = '11111111-1111-4111-8111-111111111111';
  const artifactDir = await mkdtemp(join(tmpdir(), 'agnos-worker-browser-'));
  const staleDir = join(artifactDir, 'stale-run');
  await mkdir(staleDir);
  await writeFile(join(staleDir, 'result.json'), '{}\n');
  const old = new Date(Date.now() - 2 * 86_400_000);
  await utimes(staleDir, old, old);
  const oversizedDir = join(artifactDir, 'oversized-run');
  await mkdir(oversizedDir);
  await writeFile(join(oversizedDir, 'result.json'), 'x'.repeat(4_096));
  const previousAttemptDir = join(artifactDir, runId);
  await mkdir(previousAttemptDir);
  await writeFile(join(previousAttemptDir, 'failure.png'), 'stale evidence from an earlier attempt');
  const requests = [];
  const other = createServer((request, response) => {
    requests.push(`other:${request.url}`);
    response.writeHead(200).end();
  });
  const otherPort = await listen(other);
  const fixture = createServer((request, response) => {
    requests.push(`fixture:${request.url}`);
    if (request.url === '/sw.js') {
      response.writeHead(200, { 'content-type': 'text/javascript' }).end('self.addEventListener("fetch", () => {});');
      return;
    }
    if (request.url !== '/') {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`<!doctype html><html><head><title>Hardened worker fixture</title>
      <script>
        navigator.serviceWorker?.register('/sw.js').catch(() => {});
        try { new WebSocket('ws://127.0.0.1:${otherPort}/ws').close(); } catch {}
      </script></head><body><img src="http://127.0.0.1:${otherPort}/pixel" alt=""></body></html>`);
  });
  let upgrades = 0;
  fixture.on('upgrade', (request, socket) => {
    upgrades += 1;
    socket.destroy();
  });
  const fixturePort = await listen(fixture);
  const workerPort = await freePort();
  const token = 'w'.repeat(64);
  const child = spawn(process.execPath, ['src/worker.js'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      WORKER_TOKEN: token,
      WORKER_PORT: String(workerPort),
      SUT_BASE_URL: `http://127.0.0.1:${fixturePort}`,
      ARTIFACT_DIR: artifactDir,
      ARTIFACT_RETENTION_DAYS: '1',
      ARTIFACT_MAX_BYTES: '1024',
    },
    stdio: 'ignore',
  });
  t.after(async () => {
    child.kill('SIGTERM');
    await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 2_000))]);
    await new Promise((resolve) => fixture.close(resolve));
    await new Promise((resolve) => other.close(resolve));
    await rm(artifactDir, { recursive: true, force: true });
  });
  let ready = false;
  for (let i = 0; i < 100; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${workerPort}/execute/invalid`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
      ready = response.status === 404;
      break;
    } catch { await new Promise((resolve) => setTimeout(resolve, 20)); }
  }
  assert.equal(ready, true);
  const response = await fetch(`http://127.0.0.1:${workerPort}/execute/smoke`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ runId }),
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.status, 'passed', result.error);
  assert.equal(result.title, 'Hardened worker fixture');
  assert.equal(result.finalUrl, `http://127.0.0.1:${fixturePort}/`);
  assert.equal(result.httpStatus, 200);
  assert.equal(result.readyState, 'complete');
  assert.deepEqual(result.consoleErrors, []);
  assert.deepEqual(result.pageErrors, []);
  assert.deepEqual(result.artifacts, ['result.json']);
  assert.deepEqual((await readdir(join(artifactDir, runId))).sort(), ['result.json', 'trace.zip']);
  assert.deepEqual(await readdir(artifactDir), [runId]);
  assert.equal(upgrades, 0);
  assert.equal(requests.includes('fixture:/sw.js'), false);
  assert.equal(requests.some((entry) => entry.startsWith('other:')), false);
});

test('worker age retention is evaluated at prune time, not worker startup', { skip: enabled ? false : 'WORKER_BROWSER_TEST not set' }, async (t) => {
  const runId = '55555555-5555-4555-8555-555555555555';
  const artifactDir = await mkdtemp(join(tmpdir(), 'agnos-worker-age-'));
  const fixture = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><html><head><title>Age fixture</title></head><body>ok</body></html>');
  });
  const fixturePort = await listen(fixture);
  const workerPort = await freePort();
  const token = 'a'.repeat(64);
  const child = spawn(process.execPath, ['src/worker.js'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      WORKER_TOKEN: token,
      WORKER_PORT: String(workerPort),
      SUT_BASE_URL: `http://127.0.0.1:${fixturePort}`,
      ARTIFACT_DIR: artifactDir,
      ARTIFACT_RETENTION_DAYS: '0.000001',
    },
    stdio: 'ignore',
  });
  t.after(async () => {
    child.kill('SIGTERM');
    await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 2_000))]);
    await new Promise((resolve) => fixture.close(resolve));
    await rm(artifactDir, { recursive: true, force: true });
  });
  let ready = false;
  for (let i = 0; i < 100; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${workerPort}/health`, { headers: { authorization: `Bearer ${token}` } });
      ready = response.status === 200;
      break;
    } catch { await new Promise((resolve) => setTimeout(resolve, 20)); }
  }
  assert.equal(ready, true);
  const lateDir = join(artifactDir, 'late-run');
  await mkdir(lateDir);
  await writeFile(join(lateDir, 'result.json'), '{}\n');
  await new Promise((resolve) => setTimeout(resolve, 250));
  const response = await fetch(`http://127.0.0.1:${workerPort}/execute/smoke`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ runId }),
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.status, 'passed', result.error);
  assert.deepEqual(await readdir(artifactDir), [runId]);
});

test('worker serializes duplicate requests for the same run ID', { skip: enabled ? false : 'WORKER_BROWSER_TEST not set' }, async (t) => {
  const runId = '66666666-6666-4666-8666-666666666666';
  const artifactDir = await mkdtemp(join(tmpdir(), 'agnos-worker-duplicate-'));
  let inFlight = 0;
  let maxInFlight = 0;
  const fixture = createServer((request, response) => {
    if (request.url !== '/') {
      response.writeHead(404).end();
      return;
    }
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    setTimeout(() => {
      inFlight -= 1;
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><html><head><title>Duplicate run fixture</title></head><body>ok</body></html>');
    }, 500);
  });
  const fixturePort = await listen(fixture);
  const workerPort = await freePort();
  const token = 'd'.repeat(64);
  const child = spawn(process.execPath, ['src/worker.js'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      WORKER_TOKEN: token,
      WORKER_PORT: String(workerPort),
      SUT_BASE_URL: `http://127.0.0.1:${fixturePort}`,
      ARTIFACT_DIR: artifactDir,
      WORKER_MAX_CONCURRENCY: '2',
    },
    stdio: 'ignore',
  });
  t.after(async () => {
    child.kill('SIGTERM');
    await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 2_000))]);
    await new Promise((resolve) => fixture.close(resolve));
    await rm(artifactDir, { recursive: true, force: true });
  });
  let ready = false;
  for (let i = 0; i < 100; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${workerPort}/health`, { headers: { authorization: `Bearer ${token}` } });
      ready = response.status === 200;
      break;
    } catch { await new Promise((resolve) => setTimeout(resolve, 20)); }
  }
  assert.equal(ready, true);
  const execute = () => fetch(`http://127.0.0.1:${workerPort}/execute/smoke`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ runId }),
  });
  const responses = await Promise.all([execute(), execute()]);
  for (const response of responses) {
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.status, 'passed', result.error);
  }
  assert.equal(maxInFlight, 1);
  assert.deepEqual(await readdir(artifactDir), [runId]);
});

test('worker bounds waiters for duplicate requests on a run ID', { skip: enabled ? false : 'WORKER_BROWSER_TEST not set' }, async (t) => {
  const runId = '77777777-7777-4777-8777-777777777777';
  const artifactDir = await mkdtemp(join(tmpdir(), 'agnos-worker-lock-waiters-'));
  let inFlight = 0;
  let maxInFlight = 0;
  let holderStarted;
  const started = new Promise((resolve) => { holderStarted = resolve; });
  const fixture = createServer((request, response) => {
    if (request.url !== '/') {
      response.writeHead(404).end();
      return;
    }
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    holderStarted();
    setTimeout(() => {
      inFlight -= 1;
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><html><head><title>Lock waiter fixture</title></head><body>ok</body></html>');
    }, 500);
  });
  const fixturePort = await listen(fixture);
  const workerPort = await freePort();
  const token = 'l'.repeat(64);
  const child = spawn(process.execPath, ['src/worker.js'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      WORKER_TOKEN: token,
      WORKER_PORT: String(workerPort),
      SUT_BASE_URL: `http://127.0.0.1:${fixturePort}`,
      ARTIFACT_DIR: artifactDir,
      WORKER_MAX_CONCURRENCY: '1',
      WORKER_MAX_LOCK_WAITERS: '1',
    },
    stdio: 'ignore',
  });
  t.after(async () => {
    child.kill('SIGTERM');
    await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 2_000))]);
    await new Promise((resolve) => fixture.close(resolve));
    await rm(artifactDir, { recursive: true, force: true });
  });
  let ready = false;
  for (let i = 0; i < 100; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${workerPort}/health`, { headers: { authorization: `Bearer ${token}` } });
      ready = response.status === 200;
      break;
    } catch { await new Promise((resolve) => setTimeout(resolve, 20)); }
  }
  assert.equal(ready, true);
  const execute = () => fetch(`http://127.0.0.1:${workerPort}/execute/smoke`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ runId }),
  });
  const holder = execute();
  const reachedFixture = await Promise.race([
    started.then(() => true),
    holder.then(() => false),
  ]);
  assert.equal(reachedFixture, true, 'worker finished the first run without requesting the fixture');
  const responses = await Promise.all([execute(), execute(), execute()]);
  assert.equal((await holder).status, 200);
  const statuses = responses.map((response) => response.status).sort();
  assert.deepEqual(statuses, [200, 429, 429]);
  const accepted = responses.find((response) => response.status === 200);
  const acceptedResult = await accepted.json();
  assert.equal(acceptedResult.status, 'passed', acceptedResult.error);
  for (const rejected of responses.filter((response) => response.status === 429)) {
    assert.equal(rejected.headers.get('retry-after'), '1');
    assert.deepEqual(await rejected.json(), { error: 'Worker is at capacity' });
  }
  assert.equal(maxInFlight, 1);
  assert.deepEqual(await readdir(artifactDir), [runId]);
  const metrics = await (await fetch(`http://127.0.0.1:${workerPort}/metrics`, { headers: { authorization: `Bearer ${token}` } })).text();
  assert.match(metrics, /^agnos_worker_runs_total\{status="passed"\} 2$/m);
  assert.match(metrics, /^agnos_worker_admission_rejected_total 2$/m);
  assert.match(metrics, /^agnos_worker_active_runs 0$/m);
});

test('worker admits parallel runs up to its concurrency limit and rejects excess work', { skip: enabled ? false : 'WORKER_BROWSER_TEST not set' }, async (t) => {
  const artifactDir = await mkdtemp(join(tmpdir(), 'agnos-worker-capacity-'));
  const fixture = createServer((request, response) => {
    setTimeout(() => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><html><head><title>Parallel fixture</title></head><body>ok</body></html>');
    }, 800);
  });
  const fixturePort = await listen(fixture);
  const workerPort = await freePort();
  const token = 'c'.repeat(64);
  const child = spawn(process.execPath, ['src/worker.js'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      WORKER_TOKEN: token,
      WORKER_PORT: String(workerPort),
      SUT_BASE_URL: `http://127.0.0.1:${fixturePort}`,
      ARTIFACT_DIR: artifactDir,
      WORKER_MAX_CONCURRENCY: '2',
      WORKER_MAX_QUEUE: '0',
    },
    stdio: 'ignore',
  });
  t.after(async () => {
    child.kill('SIGTERM');
    await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 2_000))]);
    await new Promise((resolve) => fixture.close(resolve));
    await rm(artifactDir, { recursive: true, force: true });
  });
  let ready = false;
  for (let i = 0; i < 100; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${workerPort}/health`, { headers: { authorization: `Bearer ${token}` } });
      ready = response.status === 200;
      break;
    } catch { await new Promise((resolve) => setTimeout(resolve, 20)); }
  }
  assert.equal(ready, true);
  const execute = (runId) => fetch(`http://127.0.0.1:${workerPort}/execute/smoke`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ runId }),
  });
  const first = execute('22222222-2222-4222-8222-222222222222');
  const second = execute('33333333-3333-4333-8333-333333333333');
  await new Promise((resolve) => setTimeout(resolve, 250));
  const active = await (await fetch(`http://127.0.0.1:${workerPort}/health`, { headers: { authorization: `Bearer ${token}` } })).json();
  assert.equal(active.active, 2);
  assert.equal(active.queued, 0);
  const excess = await execute('44444444-4444-4444-8444-444444444444');
  assert.equal(excess.status, 429);
  assert.equal(excess.headers.get('retry-after'), '1');
  for (const response of [await first, await second]) {
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.status, 'passed', result.error);
  }
  assert.deepEqual((await readdir(artifactDir)).sort(), ['22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333']);
  const metrics = await (await fetch(`http://127.0.0.1:${workerPort}/metrics`, { headers: { authorization: `Bearer ${token}` } })).text();
  assert.match(metrics, /^agnos_worker_runs_total\{status="passed"\} 2$/m);
  assert.match(metrics, /^agnos_worker_admission_rejected_total 1$/m);
  assert.match(metrics, /^agnos_worker_active_runs 0$/m);
});

test('worker fails on an uncaught page error and redacts the bearer token it carried', { skip: enabled ? false : 'WORKER_BROWSER_TEST not set' }, async (t) => {
  const runId = '88888888-8888-4888-8888-888888888888';
  const artifactDir = await mkdtemp(join(tmpdir(), 'agnos-worker-pageerror-'));
  const secret = 'abcdef1234567890secretbearer';
  const fixture = createServer((request, response) => {
    if (request.url !== '/') {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`<!doctype html><html><head><title>Page error fixture</title></head>
      <body><script>throw new Error('Bearer ${secret}');</script></body></html>`);
  });
  const fixturePort = await listen(fixture);
  const workerPort = await freePort();
  const token = 'p'.repeat(64);
  const child = spawn(process.execPath, ['src/worker.js'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      WORKER_TOKEN: token,
      WORKER_PORT: String(workerPort),
      SUT_BASE_URL: `http://127.0.0.1:${fixturePort}`,
      ARTIFACT_DIR: artifactDir,
    },
    stdio: 'ignore',
  });
  t.after(async () => {
    child.kill('SIGTERM');
    await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 2_000))]);
    await new Promise((resolve) => fixture.close(resolve));
    await rm(artifactDir, { recursive: true, force: true });
  });
  let ready = false;
  for (let i = 0; i < 100; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${workerPort}/health`, { headers: { authorization: `Bearer ${token}` } });
      ready = response.status === 200;
      break;
    } catch { await new Promise((resolve) => setTimeout(resolve, 20)); }
  }
  assert.equal(ready, true);
  const response = await fetch(`http://127.0.0.1:${workerPort}/execute/smoke`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ runId }),
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.status, 'failed');
  assert.ok(Array.isArray(result.pageErrors));
  assert.ok(result.pageErrors.length > 0);
  assert.equal(result.pageErrors[0].includes(secret), false);
  assert.ok(result.pageErrors[0].includes('Bearer [redacted]'));
  assert.equal(result.error.includes(secret), false);
  assert.match(result.error, /\[redacted\]/);
  assert.equal(JSON.stringify(result).includes(secret), false);
  const onDisk = await readFile(join(artifactDir, runId, 'result.json'), 'utf8');
  assert.equal(onDisk.includes(secret), false);
  assert.ok(onDisk.includes('[redacted]'));
  assert.equal(JSON.parse(onDisk).status, 'failed');
});

test('worker records console errors without failing the run', { skip: enabled ? false : 'WORKER_BROWSER_TEST not set' }, async (t) => {
  const runId = '99999999-9999-4999-8999-999999999999';
  const artifactDir = await mkdtemp(join(tmpdir(), 'agnos-worker-console-'));
  const fixture = createServer((request, response) => {
    if (request.url !== '/') {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`<!doctype html><html><head><title>Console fixture</title></head>
      <body><script>console.error('boom');</script></body></html>`);
  });
  const fixturePort = await listen(fixture);
  const workerPort = await freePort();
  const token = 'e'.repeat(64);
  const child = spawn(process.execPath, ['src/worker.js'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      WORKER_TOKEN: token,
      WORKER_PORT: String(workerPort),
      SUT_BASE_URL: `http://127.0.0.1:${fixturePort}`,
      ARTIFACT_DIR: artifactDir,
    },
    stdio: 'ignore',
  });
  t.after(async () => {
    child.kill('SIGTERM');
    await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 2_000))]);
    await new Promise((resolve) => fixture.close(resolve));
    await rm(artifactDir, { recursive: true, force: true });
  });
  let ready = false;
  for (let i = 0; i < 100; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${workerPort}/health`, { headers: { authorization: `Bearer ${token}` } });
      ready = response.status === 200;
      break;
    } catch { await new Promise((resolve) => setTimeout(resolve, 20)); }
  }
  assert.equal(ready, true);
  const response = await fetch(`http://127.0.0.1:${workerPort}/execute/smoke`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ runId }),
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.status, 'passed', result.error);
  assert.ok(result.consoleErrors.some((entry) => entry.includes('boom')));
  assert.deepEqual(result.pageErrors, []);
});
