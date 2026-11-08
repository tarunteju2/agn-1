import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkerPool } from '../src/worker-pool.js';

const token = 'w'.repeat(64);
const logger = { error() {} };

function healthFetch(responses) {
  return async (url) => {
    const found = responses[url];
    if (!found) throw new Error('unreachable');
    return { ok: true, async json() { return found; } };
  };
}

test('worker pool validates configuration', () => {
  assert.throws(() => createWorkerPool([], { token }), /At least one/);
  assert.throws(() => createWorkerPool(['ftp://worker'], { token }), /HTTP endpoints/);
  assert.throws(() => createWorkerPool(['http://user:pass@worker'], { token }), /credentials/);
  assert.throws(() => createWorkerPool(['http://worker'], {}), /token/);
  assert.throws(() => createWorkerPool(['http://worker'], { token, refreshMs: 10 }), /interval/);
  assert.throws(() => createWorkerPool(['http://worker'], { token, timeoutMs: 10 }), /timeout/);
});

test('worker pool selects the least-loaded healthy worker and reserves it', async () => {
  const responses = {
    'http://a:4100/health': { active: 1, maxConcurrency: 2 },
    'http://b:4100/health': { active: 0, maxConcurrency: 2 },
  };
  const pool = createWorkerPool(['http://a:4100', 'http://b:4100'], { token, fetchImpl: healthFetch(responses), logger });
  await pool.refresh();
  const first = pool.pick();
  assert.equal(first.url, 'http://b:4100');
  const second = pool.pick();
  assert.equal(second.url, 'http://a:4100');
  const third = pool.pick();
  assert.equal(third.url, 'http://b:4100');
  second.release();
  second.release();
  assert.deepEqual(pool.stats().map(({ url, reserved }) => [url, reserved]), [['http://a:4100', 0], ['http://b:4100', 2]]);
  first.release();
  third.release();
  assert.deepEqual(pool.stats().map(({ reserved }) => reserved), [0, 0]);
});

test('worker pool prefers a healthy worker and falls back when all are unhealthy', async () => {
  const responses = { 'http://b:4100/health': { active: 0, maxConcurrency: 1 } };
  const pool = createWorkerPool(['http://a:4100', 'http://b:4100'], { token, fetchImpl: healthFetch(responses), logger });
  await pool.refresh();
  assert.deepEqual(pool.stats().map(({ url, healthy }) => [url, healthy]), [['http://a:4100', false], ['http://b:4100', true]]);
  const lease = pool.pick();
  assert.equal(lease.url, 'http://b:4100');
  lease.release();

  const down = createWorkerPool(['http://a:4100', 'http://b:4100'], {
    token,
    fetchImpl: async () => { throw new Error('connection refused'); },
    logger,
  });
  await down.refresh();
  const fallback = down.pick();
  assert.equal(fallback.url, 'http://a:4100');
  fallback.release();
});

test('worker pool returns null when every healthy worker is at capacity', async () => {
  const responses = {
    'http://a:4100/health': { active: 2, maxConcurrency: 2 },
    'http://b:4100/health': { active: 1, maxConcurrency: 1 },
  };
  const pool = createWorkerPool(['http://a:4100', 'http://b:4100'], { token, fetchImpl: healthFetch(responses), logger });
  await pool.refresh();
  assert.equal(pool.pick(), null);
  assert.deepEqual(pool.stats().map(({ reserved }) => reserved), [0, 0]);
});

test('worker pool avoids a full healthy worker when another has capacity', async () => {
  const responses = {
    'http://a:4100/health': { active: 2, maxConcurrency: 2 },
    'http://b:4100/health': { active: 0, maxConcurrency: 2 },
  };
  const pool = createWorkerPool(['http://a:4100', 'http://b:4100'], { token, fetchImpl: healthFetch(responses), logger });
  await pool.refresh();
  const lease = pool.pick();
  assert.equal(lease.url, 'http://b:4100');
  lease.release();
});
