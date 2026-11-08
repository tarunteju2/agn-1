import test from 'node:test';
import assert from 'node:assert/strict';
import { startTemporalRecovery } from '../src/server.js';

const logger = { error() {}, info() {} };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, timeout = 2_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (check()) return;
    await sleep(5);
  }
  throw new Error('Timed out waiting for recovery state');
}

test('recovered queued run is stored and started', async (t) => {
  const recovered = { id: '11111111-1111-4111-8111-111111111111', status: 'queued' };
  const runs = new Map();
  const started = [];
  const terminal = [];
  const store = { recoverExpiredLeases: async () => [recovered] };
  const recovery = startTemporalRecovery({
    store,
    runs,
    onTerminal: (run) => terminal.push(run),
    startRun: (run) => started.push(run),
    intervalMs: 1_000,
    logger,
  });
  t.after(() => recovery.stop());
  await waitFor(() => started.length === 1);
  assert.equal(runs.get(recovered.id), recovered);
  assert.deepEqual(started, [recovered]);
  assert.deepEqual(terminal, []);
});

test('recovered terminal run goes to onTerminal, not startRun', async (t) => {
  const recovered = { id: '22222222-2222-4222-8222-222222222222', status: 'failed' };
  const runs = new Map();
  const started = [];
  const terminal = [];
  const store = { recoverExpiredLeases: async () => [recovered] };
  const recovery = startTemporalRecovery({
    store,
    runs,
    onTerminal: (run) => terminal.push(run),
    startRun: (run) => started.push(run),
    intervalMs: 1_000,
    logger,
  });
  t.after(() => recovery.stop());
  await waitFor(() => terminal.length === 1);
  assert.equal(runs.get(recovered.id), recovered);
  assert.deepEqual(terminal, [recovered]);
  assert.deepEqual(started, []);
});

test('runs one recovery immediately before any interval fires', async () => {
  let calls = 0;
  const store = { recoverExpiredLeases: async () => { calls += 1; return []; } };
  const recovery = startTemporalRecovery({
    store,
    runs: new Map(),
    onTerminal() {},
    startRun() {},
    intervalMs: 5_000,
    logger,
  });
  try {
    await waitFor(() => calls === 1);
    await sleep(30);
    assert.equal(calls, 1);
  } finally {
    recovery.stop();
  }
});

test('logs a store rejection without throwing and keeps recovering', async (t) => {
  const errors = [];
  const recovered = { id: '33333333-3333-4333-8333-333333333333', status: 'queued' };
  const started = [];
  let calls = 0;
  const store = {
    recoverExpiredLeases: async () => {
      calls += 1;
      if (calls === 1) throw new Error('store unavailable');
      return [recovered];
    },
  };
  const recovery = startTemporalRecovery({
    store,
    runs: new Map(),
    onTerminal() {},
    startRun: (run) => started.push(run),
    intervalMs: 20,
    logger: { error: (...args) => errors.push(args) },
  });
  t.after(() => recovery.stop());
  await waitFor(() => started.length === 1);
  assert.ok(errors.length >= 1);
  assert.match(String(errors[0][0]), /Temporal lease recovery failed/);
});

test('overlapping passes do not run concurrently', async (t) => {
  let calls = 0;
  let active = 0;
  let maxActive = 0;
  const pending = [];
  const store = {
    recoverExpiredLeases() {
      calls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise((resolve) => {
        pending.push(() => { active -= 1; resolve([]); });
      });
    },
  };
  const recovery = startTemporalRecovery({
    store,
    runs: new Map(),
    onTerminal() {},
    startRun() {},
    intervalMs: 20,
    logger,
  });
  t.after(() => {
    recovery.stop();
    for (const release of pending.splice(0)) release();
  });
  await waitFor(() => calls === 1);
  await sleep(100);
  assert.equal(calls, 1);
  assert.equal(maxActive, 1);
  pending.shift()();
  await waitFor(() => calls === 2);
  assert.equal(maxActive, 1);
});

test('stop clears the interval', async () => {
  let calls = 0;
  const store = { recoverExpiredLeases: async () => { calls += 1; return []; } };
  const recovery = startTemporalRecovery({
    store,
    runs: new Map(),
    onTerminal() {},
    startRun() {},
    intervalMs: 20,
    logger,
  });
  await waitFor(() => calls >= 2);
  recovery.stop();
  const callsAtStop = calls;
  await sleep(100);
  assert.equal(calls, callsAtStop);
});

test('missing store method returns a no-op stop without throwing', () => {
  for (const store of [null, {}, { recoverExpiredLeases: 'not-a-function' }]) {
    const recovery = startTemporalRecovery({
      store,
      runs: new Map(),
      onTerminal() {},
      startRun() {},
      intervalMs: 20,
      logger,
    });
    recovery.stop();
    recovery.stop();
  }
});

test('validates inputs', () => {
  assert.throws(() => startTemporalRecovery({ store: {}, runs: null, onTerminal() {}, startRun() {} }), /runs/);
  assert.throws(() => startTemporalRecovery({ store: {}, runs: new Map(), onTerminal: null, startRun() {} }), /onTerminal/);
  assert.throws(() => startTemporalRecovery({ store: {}, runs: new Map(), onTerminal() {}, startRun: null }), /startRun/);
  assert.throws(() => startTemporalRecovery({ store: {}, runs: new Map(), onTerminal() {}, startRun() {}, intervalMs: 0 }), /intervalMs/);
});
