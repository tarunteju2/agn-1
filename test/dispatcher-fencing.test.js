import test from 'node:test';
import assert from 'node:assert/strict';
import { createDispatcher } from '../src/dispatcher.js';

test('dispatcher aborts the execution when the heartbeat loses the lease', { timeout: 5000 }, async () => {
  const run = { id: 'run-1', status: 'running', attempts: 1, maxAttempts: 2 };
  let heartbeatCalls = 0;
  let claimNextCalled = false;
  const store = {
    async claimNext() {
      if (claimNextCalled) return null;
      claimNextCalled = true;
      return run;
    },
    async complete(stored) { return stored; },
    async requeue() { return true; },
    async heartbeat() {
      heartbeatCalls += 1;
      if (heartbeatCalls === 1) return { leaseExpiresAt: 'later' };
      return null;
    },
  };

  let executeSignal = null;
  let abortedDuringExecute = false;
  let abortReason = null;
  let finishExecute;
  const executeDone = new Promise((resolve) => { finishExecute = resolve; });

  const dispatcher = createDispatcher({
    store,
    execute: async (_run, signal) => {
      executeSignal = signal;
      await new Promise((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener('abort', resolve, { once: true });
      });
      abortedDuringExecute = signal.aborted;
      abortReason = signal.reason;
      _run.status = 'failed';
      finishExecute();
    },
    logger: { error() {}, info() {} },
    heartbeatIntervalMs: 1,
    pollIntervalMs: 1,
  });

  await dispatcher.tick();
  await executeDone;
  dispatcher.stop();

  assert.ok(executeSignal, 'execute should receive an AbortSignal');
  assert.equal(abortedDuringExecute, true);
  assert.match(String(abortReason?.message), /lease lost/i);
  assert.ok(heartbeatCalls >= 2, 'heartbeat should have been attempted more than once');
});
