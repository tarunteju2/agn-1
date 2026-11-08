import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createTemporalOrchestrator } from '../src/temporal/orchestrator.js';
import { RetryableError, CapacityError } from '../src/dispatcher.js';

const TEMPORAL_ADDRESS = process.env.TEMPORAL_ADDRESS;
const skip = TEMPORAL_ADDRESS ? false : 'set TEMPORAL_ADDRESS to run Temporal integration tests';
const logger = { error() {}, info() {}, warn() {}, debug() {} };

function queuedRun(overrides = {}) {
  return {
    id: randomUUID(),
    suite: 'smoke',
    status: 'queued',
    createdAt: new Date().toISOString(),
    attempts: 0,
    maxAttempts: 2,
    ...overrides,
  };
}

function createStore(initial) {
  const runs = new Map(initial.map((run) => [run.id, structuredClone(run)]));
  const completions = [];
  const requeues = [];
  const defers = [];
  const claims = [];
  let heartbeats = 0;
  return {
    runs,
    completions,
    requeues,
    defers,
    claims,
    get heartbeats() { return heartbeats; },
    async persist(run) {
      runs.set(run.id, structuredClone(run));
    },
    async get(id) {
      const stored = runs.get(id);
      return stored ? structuredClone(stored) : null;
    },
    async attachWorkflow(id, workflowId) {
      const stored = runs.get(id);
      if (!stored) return false;
      stored.workflowId = workflowId;
      return true;
    },
    async claimRun(id) {
      const stored = runs.get(id);
      if (!stored || stored.status !== 'queued' || stored.cancelRequestedAt) return null;
      if (stored.nextAttemptAt && stored.nextAttemptAt > new Date().toISOString()) return null;
      if (stored.attempts >= stored.maxAttempts) return null;
      stored.status = 'running';
      stored.attempts += 1;
      stored.workerId = 'test-worker';
      stored.leaseExpiresAt = new Date(Date.now() + 60_000).toISOString();
      stored.nextAttemptAt = undefined;
      claims.push(id);
      return structuredClone(stored);
    },
    async heartbeat(id, claim) {
      heartbeats += 1;
      const stored = runs.get(id);
      if (!stored || stored.status !== 'running') return null;
      if (!claim || claim.workerId !== stored.workerId || claim.attempts !== stored.attempts) return null;
      stored.leaseExpiresAt = new Date(Date.now() + 60_000).toISOString();
      return structuredClone(stored);
    },
    async complete(run) {
      const stored = runs.get(run.id);
      if (!stored || stored.status !== 'running') return null;
      Object.assign(stored, structuredClone(run));
      if (stored.cancelRequestedAt) {
        stored.status = 'canceled';
        stored.error = 'Canceled';
        stored.result = undefined;
      }
      stored.completionAttempt = stored.attempts;
      completions.push(run.id);
      return structuredClone(stored);
    },
    async requeue(id, error, delayMs, claim) {
      const stored = runs.get(id);
      if (!stored || stored.status !== 'running' || stored.cancelRequestedAt) return false;
      requeues.push({ id, error, delayMs, claim: structuredClone(claim) });
      stored.status = 'queued';
      stored.error = error;
      stored.finishedAt = undefined;
      stored.nextAttemptAt = new Date(Date.now() + delayMs).toISOString();
      stored.leaseExpiresAt = undefined;
      stored.workerId = undefined;
      return true;
    },
    async defer(id, delayMs, claim) {
      const stored = runs.get(id);
      if (!stored || stored.status !== 'running' || stored.cancelRequestedAt) return false;
      defers.push({ id, delayMs, claim: structuredClone(claim) });
      stored.status = 'queued';
      stored.error = undefined;
      stored.finishedAt = undefined;
      stored.nextAttemptAt = new Date(Date.now() + delayMs).toISOString();
      stored.leaseExpiresAt = undefined;
      stored.workerId = undefined;
      stored.attempts = Math.max(0, stored.attempts - 1);
      return true;
    },
    async requestCancel(id) {
      const stored = runs.get(id);
      if (!stored || !['queued', 'running'].includes(stored.status)) return null;
      stored.cancelRequestedAt ||= new Date().toISOString();
      if (stored.status === 'queued') {
        stored.status = 'canceled';
        stored.error = 'Canceled';
        stored.result = undefined;
        stored.finishedAt ||= new Date().toISOString();
        stored.nextAttemptAt = undefined;
      }
      return structuredClone(stored);
    },
    async close() {},
  };
}

async function startOrchestrator(t, store, execute, options = {}) {
  const orchestrator = await createTemporalOrchestrator({
    store,
    execute,
    address: TEMPORAL_ADDRESS,
    taskQueue: `agnos-test-${randomUUID()}`,
    retryBaseMs: options.retryBaseMs ?? 10,
    capacityDelayMs: options.capacityDelayMs ?? 20,
    heartbeatIntervalMs: 100,
    maxAttempts: options.maxAttempts ?? 2,
    logger,
  });
  orchestrator.start();
  t.after(() => orchestrator.stop());
  return orchestrator;
}

async function waitFor(check, timeout = 15_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for Temporal workflow');
}

test('temporal workflow drives a passing run to passed', { skip }, async (t) => {
  const run = queuedRun();
  const store = createStore([run]);
  let calls = 0;
  const orchestrator = await startOrchestrator(t, store, async (claimed) => {
    calls += 1;
    claimed.status = 'passed';
    claimed.result = { status: 'passed' };
  });
  await orchestrator.startRun(run);
  await waitFor(() => store.runs.get(run.id)?.status === 'passed');
  assert.equal(calls, 1);
  assert.equal(store.claims.length, 1);
  assert.equal(store.completions.length, 1);
  assert.equal(store.runs.get(run.id).workflowId, run.id);
  assert.equal(await orchestrator.result(run.id), 'passed');
});

test('temporal workflow requeues a RetryableError once and then passes', { skip }, async (t) => {
  const run = queuedRun();
  const store = createStore([run]);
  let calls = 0;
  const orchestrator = await startOrchestrator(t, store, async (claimed) => {
    calls += 1;
    if (calls === 1) throw new RetryableError('worker unavailable');
    claimed.status = 'passed';
    claimed.result = { status: 'passed' };
  });
  await orchestrator.startRun(run);
  await waitFor(() => store.runs.get(run.id)?.status === 'passed');
  assert.equal(calls, 2);
  assert.equal(store.requeues.length, 1);
  assert.equal(store.requeues[0].claim.workerId, 'test-worker');
  assert.equal(store.requeues[0].claim.attempts, 1);
  assert.equal(store.runs.get(run.id).attempts, 2);
  assert.equal(await orchestrator.result(run.id), 'passed');
});

test('temporal workflow defers a CapacityError without consuming an attempt', { skip }, async (t) => {
  const run = queuedRun();
  const store = createStore([run]);
  let calls = 0;
  const orchestrator = await startOrchestrator(t, store, async (claimed) => {
    calls += 1;
    if (calls === 1) throw new CapacityError('No worker capacity available');
    claimed.status = 'passed';
    claimed.result = { status: 'passed' };
  });
  await orchestrator.startRun(run);
  await waitFor(() => store.runs.get(run.id)?.status === 'passed');
  assert.equal(calls, 2);
  assert.equal(store.defers.length, 1);
  assert.equal(store.defers[0].claim.attempts, 1);
  assert.equal(store.requeues.length, 0);
  assert.equal(store.runs.get(run.id).attempts, 1);
  assert.equal(await orchestrator.result(run.id), 'passed');
});

test('temporal workflow finalizes a mid-execution cancellation', { skip }, async (t) => {
  const run = queuedRun();
  const store = createStore([run]);
  let calls = 0;
  const orchestrator = await startOrchestrator(t, store, async (claimed, signal) => {
    calls += 1;
    await new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('Run canceled')), { once: true });
    });
  });
  await orchestrator.startRun(run);
  await waitFor(() => store.claims.length === 1);
  await store.requestCancel(run.id);
  await waitFor(() => store.runs.get(run.id)?.status === 'canceled');
  assert.equal(calls, 1);
  assert.equal(store.claims.length, 1);
  assert.equal(store.completions.length, 1);
  assert.equal(store.runs.get(run.id).error, 'Canceled');
  assert.ok(store.runs.get(run.id).cancelRequestedAt);
  assert.equal(await orchestrator.result(run.id), 'canceled');
});

test('temporal workflow leaves a pre-attempt cancellation canceled without executing', { skip }, async (t) => {
  const run = queuedRun();
  const store = createStore([run]);
  await store.requestCancel(run.id);
  let calls = 0;
  const orchestrator = await startOrchestrator(t, store, async (claimed) => {
    calls += 1;
    claimed.status = 'passed';
  });
  await orchestrator.startRun(run);
  assert.equal(await orchestrator.result(run.id), 'canceled');
  assert.equal(calls, 0);
  assert.equal(store.claims.length, 0);
  assert.equal(store.runs.get(run.id).status, 'canceled');
  assert.equal(store.runs.get(run.id).error, 'Canceled');
});
