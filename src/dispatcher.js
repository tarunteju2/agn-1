import { markCanceled } from './run-state.js';

const TERMINAL = new Set(['passed', 'failed', 'interrupted', 'canceled']);

export class RetryableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RetryableError';
    this.retryable = true;
  }
}

export class CapacityError extends RetryableError {
  constructor(message) {
    super(message);
    this.name = 'CapacityError';
    this.capacity = true;
  }
}

export function createConcurrencyGate(limit) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64) throw new Error('Concurrency gate limit must be an integer from 1 to 64');
  let active = 0;
  const waiters = [];
  return {
    async acquire() {
      if (active < limit) {
        active += 1;
        return;
      }
      await new Promise((resolve) => waiters.push(resolve));
    },
    release() {
      if (active < 1) throw new Error('Concurrency gate released without an active slot');
      const next = waiters.shift();
      if (next) next();
      else active -= 1;
    },
  };
}

export function createDispatcher({ store, execute, onClaim, onRecovered, onFinished, onCancelRequested = null, claimGate = null, logger = console, retryDelayMs = 1_000, pollIntervalMs = 500, heartbeatIntervalMs = 30_000, concurrency = 1 }) {
  if (!store || typeof store.claimNext !== 'function' || typeof store.complete !== 'function' || typeof store.requeue !== 'function') throw new Error('Durable run store is required');
  if (typeof execute !== 'function') throw new Error('Run executor is required');
  if (onCancelRequested !== null && typeof onCancelRequested !== 'function') throw new Error('onCancelRequested must be a function');
  if (claimGate !== null && (typeof claimGate.acquire !== 'function' || typeof claimGate.release !== 'function')) throw new Error('claimGate must provide acquire and release functions');
  if (!Number.isSafeInteger(retryDelayMs) || retryDelayMs < 0) throw new Error('retryDelayMs must be a non-negative integer');
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 1) throw new Error('pollIntervalMs must be a positive integer');
  if (!Number.isSafeInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 1) throw new Error('heartbeatIntervalMs must be a positive integer');
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 64) throw new Error('concurrency must be an integer from 1 to 64');
  let timer = null;
  let stopped = false;
  let claiming = false;
  let inFlight = 0;

  const later = (delay) => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(tick, delay);
    timer.unref?.();
  };

  const notifyFinished = async (run) => {
    if (!onFinished) return;
    try { await onFinished(run); } catch (error) { logger.error(error); }
  };

  const complete = async (run) => {
    let stored;
    try {
      stored = await store.complete(run);
    } catch (error) {
      const current = typeof store.get === 'function' ? await store.get(run.id).catch(() => null) : null;
      if (!current || !TERMINAL.has(current.status) || current.completionAttempt !== run.attempts) throw error;
      logger.error(`Run ${run.id} completion response was lost; using stored terminal state`);
      Object.assign(run, current);
      await notifyFinished(run);
      return true;
    }
    if (!stored) {
      logger.error(`Run ${run.id} was not completed; lease may have expired`);
      return false;
    }
    if (typeof stored === 'object') Object.assign(run, stored);
    await notifyFinished(run);
    return true;
  };

  const refresh = async (run) => {
    if (typeof store.get !== 'function') return;
    try {
      const stored = await store.get(run.id);
      if (!stored) return;
      if (stored.cancelRequestedAt) run.cancelRequestedAt = stored.cancelRequestedAt;
      if (TERMINAL.has(stored.status)) Object.assign(run, stored);
    } catch (error) {
      logger.error(error);
    }
  };

  const cancel = async (run) => {
    if (!TERMINAL.has(run.status)) markCanceled(run);
    if (!run.finishedAt) run.finishedAt = new Date().toISOString();
    return complete(run);
  };

  async function fail(run, error) {
    const message = String(error?.message || 'Run execution failed').slice(0, 1000);
    await refresh(run);
    if (TERMINAL.has(run.status)) return;
    if (run.cancelRequestedAt) return cancel(run);
    if (error?.capacity && typeof store.defer === 'function') {
      const delay = Math.max(retryDelayMs, pollIntervalMs);
      if (!await store.defer(run.id, delay, run)) {
        await refresh(run);
        if (run.cancelRequestedAt) return cancel(run);
        logger.error(`Run ${run.id} was not deferred; lease may have expired`);
        return;
      }
      run.status = 'queued';
      run.error = undefined;
      run.finishedAt = undefined;
      run.nextAttemptAt = new Date(Date.now() + delay).toISOString();
      run.attempts = Math.max(0, run.attempts - 1);
      logger.info?.(`Run ${run.id} deferred for worker capacity; retrying in ${delay}ms`);
      return;
    }
    if (error?.retryable && run.attempts < run.maxAttempts) {
      const delay = retryDelayMs * 2 ** Math.max(0, run.attempts - 1);
      run.status = 'queued';
      run.error = message;
      run.finishedAt = undefined;
      run.nextAttemptAt = new Date(Date.now() + delay).toISOString();
      if (!await store.requeue(run.id, message, delay, run)) {
        await refresh(run);
        if (run.cancelRequestedAt) return cancel(run);
        logger.error(`Run ${run.id} was not requeued; lease may have expired`);
      } else {
        logger.error(`Run ${run.id} attempt ${run.attempts} failed; retrying in ${delay}ms`);
      }
      return;
    }
    run.status = 'failed';
    run.error = message;
    run.finishedAt = new Date().toISOString();
    await complete(run);
  }

  const startHeartbeat = (run, controller) => {
    if (typeof store.heartbeat !== 'function') return () => {};
    let active = true;
    let inFlight = false;
    const heartbeat = setInterval(async () => {
      if (!active || inFlight) return;
      inFlight = true;
      try {
        const stored = await store.heartbeat(run.id, run);
        if (!active) return;
        if (!stored) {
          logger.error(`Run ${run.id} heartbeat lost; lease may have expired`);
          controller.abort(new Error('Run lease lost'));
          return;
        }
        run.leaseExpiresAt = stored.leaseExpiresAt;
        if (stored.cancelRequestedAt) {
          const newlyRequested = !run.cancelRequestedAt;
          run.cancelRequestedAt = stored.cancelRequestedAt;
          if (newlyRequested) {
            try { await onCancelRequested?.(run.id); } catch (error) { logger.error(error); }
          }
        }
      } catch (error) {
        logger.error(error);
      } finally {
        inFlight = false;
      }
    }, heartbeatIntervalMs);
    return () => {
      active = false;
      clearInterval(heartbeat);
    };
  };

  async function executeRun(run) {
    const controller = new AbortController();
    const stopHeartbeat = startHeartbeat(run, controller);
    try {
      await execute(run, controller.signal);
    } finally {
      stopHeartbeat();
    }
    if (run.cancelRequestedAt) {
      markCanceled(run);
      return;
    }
    if (!TERMINAL.has(run.status)) throw new Error('Executor did not finalize run');
    run.finishedAt ||= new Date().toISOString();
  }

  async function runClaimed(run) {
    try {
      await executeRun(run);
      await complete(run);
    } catch (error) {
      await fail(run, error);
    } finally {
      inFlight -= 1;
      claimGate?.release();
      if (!stopped) tick();
    }
  }

  async function tick() {
    if (stopped || claiming) return;
    if (timer) clearTimeout(timer);
    timer = null;
    claiming = true;
    try {
      if (typeof store.recoverExpiredLeases === 'function') {
        const recovered = await store.recoverExpiredLeases();
        if (Array.isArray(recovered)) for (const run of recovered) onRecovered?.(run);
      }
      while (!stopped && inFlight < concurrency) {
        if (claimGate) await claimGate.acquire();
        let slotTransferred = false;
        try {
          if (stopped) break;
          const run = await store.claimNext();
          if (!run) break;
          inFlight += 1;
          slotTransferred = true;
          try { onClaim?.(run); } catch (error) { logger.error(error); }
          void runClaimed(run).catch((error) => logger.error(error));
        } finally {
          if (claimGate && !slotTransferred) claimGate.release();
        }
      }
      if (!stopped && inFlight < concurrency) later(pollIntervalMs);
    } catch (error) {
      logger.error(error);
      later(pollIntervalMs);
    } finally {
      claiming = false;
    }
  }

  return {
    start() {
      if (!stopped && !timer && !claiming) tick();
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
    tick,
  };
}
