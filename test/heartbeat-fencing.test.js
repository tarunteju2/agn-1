import test from 'node:test';
import assert from 'node:assert/strict';
import { createDispatcher } from '../src/dispatcher.js';

// Stub store that mirrors the PostgreSQL heartbeat guard:
// the lease is only renewed while it has not expired and the
// claiming worker still owns the row.
function createLeaseStore({ leaseMs = 50, stealAfterMs = null }) {
  const claimedAt = Date.now();
  let owner = 'worker-a';
  let heartbeatCalls = 0;
  return {
    async claimNext() {
      if (stealAfterMs !== null && Date.now() - claimedAt >= stealAfterMs) {
        owner = 'worker-b';
        return { id: 'run-1', status: 'running', attempts: 1, maxAttempts: 2, workerId: owner };
      }
      return { id: 'run-1', status: 'running', attempts: 1, maxAttempts: 2, workerId: owner };
    },
    async complete(stored) { return stored; },
    async requeue() { return true; },
    async heartbeat(runId, claim) {
      heartbeatCalls += 1;
      const expired = Date.now() - claimedAt > leaseMs;
      // Mirrors SQL: worker_id must still match the current lease owner.
      if (expired || owner !== 'worker-a') return null;
      return { leaseExpiresAt: new Date(Date.now() + leaseMs).toISOString() };
    },
    get heartbeatCallCount() { return heartbeatCalls; },
  };
}

function runDispatcher(store, { onAbort = null } = {}) {
  let abortedDuringExecute = false;
  let finished;
  const executeDone = new Promise((resolve) => { finished = resolve; });
  const dispatcher = createDispatcher({
    store,
    execute: async (_run, signal) => {
      await new Promise((resolve) => {
        const onAbort = () => resolve();
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
        setTimeout(() => resolve(), 50);
      });
      abortedDuringExecute = signal.aborted;
      onAbort?.(signal);
      finished();
    },
    logger: { error() {}, info() {} },
    heartbeatIntervalMs: 1,
    pollIntervalMs: 1,
  });
  return { dispatcher, executeDone, aborted: () => abortedDuringExecute };
}

test('heartbeat is accepted while the lease is valid', { timeout: 5000 }, async () => {
  const store = createLeaseStore({ leaseMs: 60_000 });
  const { dispatcher, executeDone, aborted } = runDispatcher(store);
  await dispatcher.tick();
  await new Promise((resolve) => setTimeout(resolve, 30));
  dispatcher.stop();
  await executeDone;
  assert.ok(store.heartbeatCallCount >= 1, 'heartbeat should have been attempted');
  assert.equal(aborted(), false, 'execution should not be aborted while the lease is valid');
});

test('heartbeat is rejected after the lease expires', { timeout: 5000 }, async () => {
  const store = createLeaseStore({ leaseMs: 10 });
  const { dispatcher, executeDone, aborted } = runDispatcher(store);
  await dispatcher.tick();
  await executeDone;
  dispatcher.stop();
  assert.ok(store.heartbeatCallCount >= 1);
  assert.equal(aborted(), true, 'execution should be aborted once the expired lease cannot be renewed');
});

test('heartbeat does not renew a lease re-granted to another worker', { timeout: 5000 }, async () => {
  const store = createLeaseStore({ leaseMs: 60_000, stealAfterMs: 0 });
  const { dispatcher, executeDone, aborted } = runDispatcher(store);
  await dispatcher.tick();
  await executeDone;
  dispatcher.stop();
  assert.equal(aborted(), true, 'execution should be aborted when another worker owns the lease');
});
