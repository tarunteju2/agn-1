export function createCapacityGate({ maxConcurrency, maxQueue }) {
  if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 64) throw new Error('maxConcurrency must be an integer from 1 to 64');
  if (!Number.isSafeInteger(maxQueue) || maxQueue < 0 || maxQueue > 1024) throw new Error('maxQueue must be an integer from 0 to 1024');
  let active = 0;
  const waiters = [];

  const lease = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseSlot();
    };
  };

  const releaseSlot = () => {
    if (active > 0) active -= 1;
    while (waiters.length) {
      const waiter = waiters.shift();
      if (waiter.done) continue;
      waiter.done = true;
      waiter.cleanup();
      active += 1;
      waiter.resolve(lease());
      return;
    }
  };

  return {
    stats() {
      return { active, queued: waiters.length, maxConcurrency, maxQueue };
    },

    acquire(signal = null) {
      if (signal?.aborted) return Promise.resolve(null);
      if (active < maxConcurrency) {
        active += 1;
        return Promise.resolve(lease());
      }
      if (waiters.length >= maxQueue) return Promise.resolve(null);
      return new Promise((resolve) => {
        const waiter = { done: false, resolve, cleanup: () => {} };
        if (signal) {
          const onAbort = () => {
            if (waiter.done) return;
            waiter.done = true;
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            signal.removeEventListener('abort', onAbort);
            resolve(null);
          };
          waiter.cleanup = () => signal.removeEventListener('abort', onAbort);
          signal.addEventListener('abort', onAbort, { once: true });
        }
        waiters.push(waiter);
      });
    },
  };
}
