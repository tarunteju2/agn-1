import test from 'node:test';
import assert from 'node:assert/strict';
import { createConcurrencyGate, createDispatcher, RetryableError, CapacityError } from '../src/dispatcher.js';

const logger = { error() {}, info() {} };

function queuedRun(overrides = {}) {
  return {
    id: '00000000-0000-4000-8000-000000000001',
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
  return {
    runs,
    completions,
    requeues: [],
    defers: [],
    heartbeats: 0,
    onHeartbeat: null,
    async recoverExpiredLeases() {
      const recovered = [];
      for (const run of runs.values()) {
        if (run.status !== 'running') continue;
        if (run.leaseExpiresAt && run.leaseExpiresAt > new Date().toISOString()) continue;
        if (run.cancelRequestedAt) run.status = 'canceled';
        else run.status = run.attempts >= run.maxAttempts ? 'interrupted' : 'queued';
        run.leaseExpiresAt = undefined;
        if (run.status === 'queued') run.nextAttemptAt = undefined;
        recovered.push(structuredClone(run));
      }
      return recovered;
    },
    async claimNext() {
      for (const run of runs.values()) {
        if (run.status !== 'queued' || run.cancelRequestedAt) continue;
        if (run.nextAttemptAt && run.nextAttemptAt > new Date().toISOString()) continue;
        if (run.attempts >= run.maxAttempts) continue;
        run.status = 'running';
        run.attempts += 1;
        run.workerId = 'test-worker';
        run.leaseExpiresAt = new Date(Date.now() + 60_000).toISOString();
        run.nextAttemptAt = undefined;
        return structuredClone(run);
      }
      return null;
    },
    async get(id) {
      const stored = runs.get(id);
      return stored ? structuredClone(stored) : null;
    },
    async heartbeat(id, claim) {
      this.heartbeats += 1;
      const stored = runs.get(id);
      if (!stored || stored.status !== 'running') return null;
      if (!claim || claim.workerId !== stored.workerId || claim.attempts !== stored.attempts) return null;
      stored.leaseExpiresAt = new Date(Date.now() + 60_000).toISOString();
      this.onHeartbeat?.(stored);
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
      this.requeues.push({ id, error, delayMs, claim: structuredClone(claim) });
      stored.status = 'queued';
      stored.error = error;
      stored.nextAttemptAt = new Date(Date.now() + delayMs).toISOString();
      stored.leaseExpiresAt = undefined;
      return true;
    },
    async defer(id, delayMs, claim) {
      const stored = runs.get(id);
      if (!stored || stored.status !== 'running' || stored.cancelRequestedAt) return false;
      this.defers.push({ id, delayMs, claim: structuredClone(claim) });
      stored.status = 'queued';
      stored.error = undefined;
      stored.finishedAt = undefined;
      stored.nextAttemptAt = new Date(Date.now() + delayMs).toISOString();
      stored.leaseExpiresAt = undefined;
      stored.attempts = Math.max(0, stored.attempts - 1);
      return true;
    },
  };
}

async function waitFor(check, timeout = 500) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for dispatcher');
}

test('tenant dispatchers share one process-wide concurrency gate', async (t) => {
  const firstStore = createStore([queuedRun({ id: '00000000-0000-4000-8000-000000000001' })]);
  const secondStore = createStore([queuedRun({ id: '00000000-0000-4000-8000-000000000002' })]);
  const gate = createConcurrencyGate(1);
  let active = 0;
  let peak = 0;
  const dispatchers = [firstStore, secondStore].map((store) => createDispatcher({
    store,
    claimGate: gate,
    logger,
    pollIntervalMs: 5,
    execute: async (run) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      run.status = 'passed';
      active -= 1;
    },
  }));
  t.after(() => dispatchers.forEach((dispatcher) => dispatcher.stop()));
  for (const dispatcher of dispatchers) dispatcher.start();
  await waitFor(() => firstStore.completions.length === 1 && secondStore.completions.length === 1);
  assert.equal(peak, 1);
  assert.equal(firstStore.runs.values().next().value.status, 'passed');
  assert.equal(secondStore.runs.values().next().value.status, 'passed');
});

test('dispatcher retries transient failures and completes the run', async (t) => {
  const run = queuedRun();
  const store = createStore([run]);
  let calls = 0;
  const finished = [];
  const dispatcher = createDispatcher({
    store,
    logger,
    retryDelayMs: 1,
    pollIntervalMs: 5,
    onFinished: async (value) => { finished.push(value.status); },
    execute: async (claimed) => {
      calls += 1;
      if (calls === 1) throw new RetryableError('worker unavailable');
      claimed.status = 'passed';
    },
  });
  t.after(() => dispatcher.stop());
  dispatcher.start();
  await waitFor(() => store.completions.length === 1);
  assert.equal(calls, 2);
  assert.equal(store.runs.get(run.id).status, 'passed');
  assert.equal(store.runs.get(run.id).attempts, 2);
  assert.equal(store.requeues.length, 1);
  assert.equal(store.requeues[0].claim.id, run.id);
  assert.equal(store.requeues[0].claim.workerId, 'test-worker');
  assert.equal(store.requeues[0].claim.attempts, 1);
  assert.deepEqual(finished, ['passed']);
});

test('dispatcher defers capacity failures without consuming an attempt', async (t) => {
  const run = queuedRun();
  const store = createStore([run]);
  let calls = 0;
  const finished = [];
  const dispatcher = createDispatcher({
    store,
    logger,
    retryDelayMs: 60_000,
    pollIntervalMs: 5,
    onFinished: async (value) => { finished.push(value.status); },
    execute: async () => {
      calls += 1;
      throw new CapacityError('No worker capacity available');
    },
  });
  t.after(() => dispatcher.stop());
  dispatcher.start();
  await waitFor(() => store.defers.length === 1 && store.runs.get(run.id).attempts === 0);
  assert.equal(calls, 1);
  assert.equal(store.defers[0].id, run.id);
  assert.equal(store.defers[0].delayMs, 60_000);
  assert.equal(store.defers[0].claim.workerId, 'test-worker');
  assert.equal(store.defers[0].claim.attempts, 1);
  assert.equal(store.runs.get(run.id).status, 'queued');
  assert.equal(store.runs.get(run.id).error, undefined);
  assert.ok(store.runs.get(run.id).nextAttemptAt);
  assert.equal(store.requeues.length, 0);
  assert.equal(store.completions.length, 0);
  assert.deepEqual(finished, []);
});

test('dispatcher does not busy-loop capacity deferral when the retry base is zero', async (t) => {
  const run = queuedRun();
  const store = createStore([run]);
  const dispatcher = createDispatcher({
    store,
    logger,
    retryDelayMs: 0,
    pollIntervalMs: 50,
    execute: async () => { throw new CapacityError('No worker capacity available'); },
  });
  t.after(() => dispatcher.stop());
  dispatcher.start();
  await waitFor(() => store.defers.length === 1);
  assert.equal(store.defers[0].delayMs, 50);
});

test('dispatcher recovers a completion whose acknowledgement was lost', async (t) => {
  const run = queuedRun();
  const store = createStore([run]);
  const complete = store.complete.bind(store);
  let completions = 0;
  store.complete = async (claimed) => {
    const stored = await complete(claimed);
    completions += 1;
    if (completions === 1) throw new Error('connection reset after commit');
    return stored;
  };
  const finished = [];
  const dispatcher = createDispatcher({
    store,
    logger,
    pollIntervalMs: 5,
    onFinished: async (value) => { finished.push(value.status); },
    execute: async (claimed) => { claimed.status = 'passed'; },
  });
  t.after(() => dispatcher.stop());
  dispatcher.start();
  await waitFor(() => finished.length === 1);
  assert.equal(completions, 1);
  assert.equal(store.runs.get(run.id).status, 'passed');
  assert.equal(store.runs.get(run.id).completionAttempt, 1);
  assert.deepEqual(finished, ['passed']);
});

test('dispatcher fails the run when retry attempts are exhausted', async (t) => {
  const run = queuedRun();
  const store = createStore([run]);
  let calls = 0;
  const dispatcher = createDispatcher({
    store,
    logger,
    retryDelayMs: 1,
    pollIntervalMs: 5,
    execute: async () => {
      calls += 1;
      throw new RetryableError('worker unavailable');
    },
  });
  t.after(() => dispatcher.stop());
  dispatcher.start();
  await waitFor(() => store.completions.length === 1);
  assert.equal(calls, 2);
  assert.equal(store.runs.get(run.id).status, 'failed');
  assert.equal(store.runs.get(run.id).error, 'worker unavailable');
});

test('dispatcher recovers an expired lease and resumes execution', async (t) => {
  const run = queuedRun({
    status: 'running',
    attempts: 1,
    startedAt: new Date(Date.now() - 10_000).toISOString(),
    leaseExpiresAt: new Date(Date.now() - 1_000).toISOString(),
  });
  const store = createStore([run]);
  let calls = 0;
  const recovered = [];
  const dispatcher = createDispatcher({
    store,
    logger,
    retryDelayMs: 1,
    pollIntervalMs: 5,
    onRecovered: (value) => { recovered.push(value.status); },
    execute: async (claimed) => {
      calls += 1;
      claimed.status = 'passed';
    },
  });
  t.after(() => dispatcher.stop());
  dispatcher.start();
  await waitFor(() => store.completions.length === 1);
  assert.equal(calls, 1);
  assert.equal(store.runs.get(run.id).status, 'passed');
  assert.equal(store.runs.get(run.id).attempts, 2);
  assert.deepEqual(recovered, ['queued']);
});

test('dispatcher heartbeats a running lease and completes a canceled run', async (t) => {
  const run = queuedRun();
  const store = createStore([run]);
  let release;
  const canceled = new Promise((resolve) => { release = resolve; });
  store.onHeartbeat = (stored) => {
    if (store.heartbeats >= 2) {
      stored.cancelRequestedAt ||= new Date().toISOString();
      release();
    }
  };
  const finished = [];
  const cancelRequests = [];
  const dispatcher = createDispatcher({
    store,
    logger,
    heartbeatIntervalMs: 5,
    pollIntervalMs: 5,
    onFinished: async (value) => { finished.push(value.status); },
    onCancelRequested: (id) => cancelRequests.push(id),
    execute: async () => { await canceled; },
  });
  t.after(() => dispatcher.stop());
  dispatcher.start();
  await waitFor(() => store.completions.length === 1);
  assert.ok(store.heartbeats >= 2);
  assert.equal(store.runs.get(run.id).status, 'canceled');
  assert.equal(store.runs.get(run.id).error, 'Canceled');
  assert.deepEqual(cancelRequests, [run.id]);
  assert.deepEqual(finished, ['canceled']);
});

test('dispatcher heartbeat does not overwrite executor results', async (t) => {
  const run = queuedRun();
  const store = createStore([run]);
  let release;
  const heartbeatSeen = new Promise((resolve) => { release = resolve; });
  store.onHeartbeat = () => release();
  const dispatcher = createDispatcher({
    store,
    logger,
    heartbeatIntervalMs: 5,
    pollIntervalMs: 5,
    execute: async (claimed) => {
      claimed.status = 'passed';
      claimed.artifacts = ['result.json'];
      await heartbeatSeen;
    },
  });
  t.after(() => dispatcher.stop());
  dispatcher.start();
  await waitFor(() => store.completions.length === 1);
  assert.equal(store.runs.get(run.id).status, 'passed');
  assert.deepEqual(store.runs.get(run.id).artifacts, ['result.json']);
});

test('dispatcher rejects an invalid concurrency limit', () => {
  assert.throws(() => createDispatcher({ store: createStore([]), execute: async () => {}, concurrency: 0 }));
  assert.throws(() => createDispatcher({ store: createStore([]), execute: async () => {}, concurrency: 65 }));
  assert.throws(() => createDispatcher({ store: createStore([]), execute: async () => {}, concurrency: 1.5 }));
});

test('dispatcher executes up to its concurrency limit and refills freed slots', async (t) => {
  const runs = [
    queuedRun({ id: '00000000-0000-4000-8000-000000000011' }),
    queuedRun({ id: '00000000-0000-4000-8000-000000000012' }),
    queuedRun({ id: '00000000-0000-4000-8000-000000000013' }),
  ];
  const store = createStore(runs);
  const started = [];
  const gates = new Map();
  const dispatcher = createDispatcher({
    store,
    logger,
    pollIntervalMs: 5,
    concurrency: 2,
    execute: async (claimed) => {
      started.push(claimed.id);
      await new Promise((resolve) => gates.set(claimed.id, resolve));
      claimed.status = 'passed';
    },
  });
  t.after(() => dispatcher.stop());
  dispatcher.start();
  await waitFor(() => started.length === 2);
  assert.deepEqual(started, [runs[0].id, runs[1].id]);
  assert.equal(store.runs.get(runs[2].id).status, 'queued');
  gates.get(runs[0].id)();
  await waitFor(() => started.length === 3);
  assert.equal(started[2], runs[2].id);
  gates.get(runs[1].id)();
  gates.get(runs[2].id)();
  await waitFor(() => store.completions.length === 3);
  assert.deepEqual(store.completions.sort(), runs.map((run) => run.id).sort());
  assert.equal(store.requeues.length, 0);
});

test('dispatcher does not retry a failed run after cancellation', async (t) => {
  const run = queuedRun();
  const store = createStore([run]);
  let calls = 0;
  store.onHeartbeat = (stored) => {
    if (store.heartbeats >= 2) stored.cancelRequestedAt ||= new Date().toISOString();
  };
  const dispatcher = createDispatcher({
    store,
    logger,
    heartbeatIntervalMs: 5,
    pollIntervalMs: 5,
    retryDelayMs: 1,
    execute: async () => {
      calls += 1;
      await waitFor(() => store.runs.get(run.id).cancelRequestedAt);
      throw new RetryableError('worker unavailable');
    },
  });
  t.after(() => dispatcher.stop());
  dispatcher.start();
  await waitFor(() => store.completions.length === 1);
  assert.equal(calls, 1);
  assert.equal(store.runs.get(run.id).status, 'canceled');
  assert.equal(store.runs.get(run.id).attempts, 1);
});
