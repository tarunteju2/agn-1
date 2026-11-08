import test from 'node:test';
import assert from 'node:assert/strict';
import { createCapacityGate } from '../src/capacity.js';

test('capacity gate validates its bounds', () => {
  assert.throws(() => createCapacityGate({ maxConcurrency: 0, maxQueue: 0 }));
  assert.throws(() => createCapacityGate({ maxConcurrency: 65, maxQueue: 0 }));
  assert.throws(() => createCapacityGate({ maxConcurrency: 1, maxQueue: -1 }));
  assert.throws(() => createCapacityGate({ maxConcurrency: 1, maxQueue: 1025 }));
  assert.throws(() => createCapacityGate({ maxConcurrency: 1.5, maxQueue: 0 }));
});

test('capacity gate admits work up to the concurrency limit and queues the rest', async () => {
  const gate = createCapacityGate({ maxConcurrency: 2, maxQueue: 2 });
  const first = await gate.acquire();
  const second = await gate.acquire();
  assert.equal(typeof first, 'function');
  assert.equal(typeof second, 'function');
  assert.deepEqual(gate.stats(), { active: 2, queued: 0, maxConcurrency: 2, maxQueue: 2 });
  let admitted = false;
  const third = gate.acquire().then((release) => { admitted = true; return release; });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(admitted, false);
  assert.deepEqual(gate.stats(), { active: 2, queued: 1, maxConcurrency: 2, maxQueue: 2 });
  first();
  const thirdRelease = await third;
  assert.equal(typeof thirdRelease, 'function');
  assert.deepEqual(gate.stats(), { active: 2, queued: 0, maxConcurrency: 2, maxQueue: 2 });
  first();
  assert.deepEqual(gate.stats(), { active: 2, queued: 0, maxConcurrency: 2, maxQueue: 2 });
  thirdRelease();
  second();
  assert.deepEqual(gate.stats(), { active: 0, queued: 0, maxConcurrency: 2, maxQueue: 2 });
});

test('capacity gate rejects work beyond the queue bound', async () => {
  const gate = createCapacityGate({ maxConcurrency: 1, maxQueue: 1 });
  const release = await gate.acquire();
  const queued = gate.acquire();
  assert.equal(await gate.acquire(), null);
  assert.deepEqual(gate.stats(), { active: 1, queued: 1, maxConcurrency: 1, maxQueue: 1 });
  release();
  assert.equal(typeof await queued, 'function');
});

test('capacity gate releases a queued slot when the client aborts', async () => {
  const gate = createCapacityGate({ maxConcurrency: 1, maxQueue: 2 });
  const release = await gate.acquire();
  const controller = new AbortController();
  const waiting = gate.acquire(controller.signal);
  assert.equal(gate.stats().queued, 1);
  controller.abort();
  assert.equal(await waiting, null);
  assert.deepEqual(gate.stats(), { active: 1, queued: 0, maxConcurrency: 1, maxQueue: 2 });
  release();
  assert.equal(gate.stats().active, 0);
  const recycled = await gate.acquire();
  assert.equal(typeof recycled, 'function');
  recycled();
});
