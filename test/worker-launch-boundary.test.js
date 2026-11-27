import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { browserEnvironment } from '../src/browser-environment.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function port() {
  return new Promise((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port: p } = server.address();
      server.close(() => resolve(p));
    });
  });
}

test('worker chromium.launch receives only the allowlisted environment', async (t) => {
  const artifactDir = await mkdtemp(join(tmpdir(), 'agnos-worker-launch-'));
  t.after(() => rm(artifactDir, { recursive: true, force: true }));
  const captureFile = join(artifactDir, 'launch-capture.json');
  const workerPort = await port();
  const token = 't'.repeat(64);
  const childEnv = {
    ...process.env,
    WORKER_TOKEN: token,
    WORKER_PORT: String(workerPort),
    SUT_BASE_URL: 'http://127.0.0.1:4173',
    ARTIFACT_DIR: artifactDir,
    WORKER_LAUNCH_CAPTURE: captureFile,
    // Sentinel secrets that must never reach Chromium.
    WORKER_TOKEN_SENTINEL: 'sentinel-worker-secret',
    DATABASE_URL: 'postgres://sentinel:secret@localhost/db',
    API_TOKEN: 'sentinel-api-token',
    GITHUB_WEBHOOK_SECRET: 'sentinel-github-secret',
    OPENAI_API_KEY: 'sentinel-openai-key',
    DISPLAY: ':99',
  };
  const child = spawn(process.execPath, ['--import', new URL('helpers/mock-playwright-register.mjs', import.meta.url).href, 'src/worker.js'], {
    cwd: repoRoot,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  t.after(() => child.kill('SIGTERM'));

  // Wait for the worker HTTP server, then trigger the lazy Playwright launch.
  let ready = false;
  for (let i = 0; i < 50 && !ready; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${workerPort}/health`, { headers: { authorization: `Bearer ${token}` } });
      ready = response.status === 200;
    } catch { await new Promise((resolve) => setTimeout(resolve, 100)); }
  }
  assert.equal(ready, true, `worker did not start: ${stderr}`);
  await fetch(`http://127.0.0.1:${workerPort}/execute/smoke`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ runId: randomUUID() }),
  }).catch(() => {});

  // The mock launch records the options Chromium would receive, then throws.
  for (let waited = 0; waited < 10_000; waited += 100) {
    if (await readFile(captureFile, 'utf8').then(() => true, () => false)) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const captured = JSON.parse(await readFile(captureFile, 'utf8'));
  const expected = browserEnvironment(childEnv, process.platform);
  assert.deepEqual(captured.options.env, expected);
  for (const sentinel of ['WORKER_TOKEN_SENTINEL', 'DATABASE_URL', 'API_TOKEN', 'GITHUB_WEBHOOK_SECRET', 'OPENAI_API_KEY']) {
    assert.equal(captured.options.env[sentinel], undefined, `${sentinel} must not reach Chromium`);
  }
  assert.equal(captured.options.env.WORKER_TOKEN, undefined, 'WORKER_TOKEN must not reach Chromium');
  if (process.platform === 'linux') assert.equal(captured.options.env.DISPLAY, ':99', 'allowlisted DISPLAY must be preserved');
  assert.equal(captured.options.headless, true);
  assert.equal(captured.options.timeout, 30_000);
});
