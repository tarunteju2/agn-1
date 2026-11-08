import { Context } from '@temporalio/activity';

const TERMINAL = new Set(['passed', 'failed', 'interrupted', 'canceled']);

function messageOf(error) {
  return String(error?.message || error || 'Run execution failed').slice(0, 1000);
}

export function createActivities({
  store,
  execute,
  onFinished = null,
  logger = console,
  heartbeatIntervalMs = 30_000,
  retryBaseMs = 1_000,
  capacityDelayMs = Math.max(retryBaseMs, 1_000),
}) {
  if (!store || typeof store.claimRun !== 'function' || typeof store.complete !== 'function' || typeof store.requeue !== 'function' || typeof store.get !== 'function') throw new Error('Temporal run store with claimRun is required');
  if (typeof execute !== 'function') throw new Error('Run executor is required');
  if (onFinished !== null && typeof onFinished !== 'function') throw new Error('onFinished must be a function');
  if (!Number.isSafeInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 1) throw new Error('heartbeatIntervalMs must be a positive integer');
  if (!Number.isSafeInteger(retryBaseMs) || retryBaseMs < 0) throw new Error('retryBaseMs must be a non-negative integer');
  if (!Number.isSafeInteger(capacityDelayMs) || capacityDelayMs < 1) throw new Error('capacityDelayMs must be a positive integer');

  const notifyFinished = async (run) => {
    if (!onFinished) return;
    try { await onFinished(run); } catch (error) { logger.error?.(error); }
  };

  const markCanceled = (run) => {
    run.status = 'canceled';
    run.error = 'Canceled';
    run.result = undefined;
    run.finishedAt ||= new Date().toISOString();
  };

  const refresh = async (run) => {
    let stored;
    try { stored = await store.get(run.id); } catch (error) { logger.error?.(error); return null; }
    if (!stored) return null;
    if (stored.cancelRequestedAt) run.cancelRequestedAt = stored.cancelRequestedAt;
    if (TERMINAL.has(stored.status)) Object.assign(run, stored);
    return stored;
  };

  const complete = async (run) => {
    let stored;
    try {
      stored = await store.complete(run);
    } catch (error) {
      const current = await store.get(run.id).catch(() => null);
      if (!current || !TERMINAL.has(current.status) || current.completionAttempt !== run.attempts) throw error;
      logger.error?.(`Run ${run.id} completion response was lost; using stored terminal state`);
      Object.assign(run, current);
      await notifyFinished(run);
      return run;
    }
    if (!stored) {
      const current = await store.get(run.id).catch(() => null);
      if (current && TERMINAL.has(current.status)) {
        Object.assign(run, current);
        return run;
      }
      logger.error?.(`Run ${run.id} was not completed; lease may have expired`);
      return null;
    }
    if (typeof stored === 'object') Object.assign(run, stored);
    await notifyFinished(run);
    return run;
  };

  const finishCanceled = async (run) => {
    if (!TERMINAL.has(run.status)) markCanceled(run);
    const stored = await complete(run);
    return { status: stored?.status ?? 'canceled' };
  };

  const startHeartbeat = (run, context, controller) => {
    if (typeof store.heartbeat !== 'function') return () => {};
    let active = true;
    let inFlight = false;
    let timer = null;
    const stop = () => {
      active = false;
      if (timer) clearInterval(timer);
    };
    const tick = async () => {
      if (!active || inFlight) return;
      if (controller.signal.aborted) {
        stop();
        return;
      }
      inFlight = true;
      try {
        try { context.heartbeat({ runId: run.id, attempt: run.attempts }); } catch (error) { logger.error?.(error); }
        const stored = await store.heartbeat(run.id, run);
        if (!active) return;
        if (!stored) {
          stop();
          controller.abort(new Error('Run lease lost'));
          return;
        }
        run.leaseExpiresAt = stored.leaseExpiresAt;
        if (stored.cancelRequestedAt && !run.cancelRequestedAt) {
          run.cancelRequestedAt = stored.cancelRequestedAt;
          stop();
          controller.abort(new Error('Run canceled'));
        }
      } catch (error) {
        logger.error?.(error);
      } finally {
        inFlight = false;
      }
    };
    timer = setInterval(() => { void tick(); }, heartbeatIntervalMs);
    timer.unref?.();
    return stop;
  };

  async function fail(run, error) {
    const message = messageOf(error);
    const current = await refresh(run);
    if (current && TERMINAL.has(current.status)) return { status: current.status };
    if (run.cancelRequestedAt) return finishCanceled(run);
    if (error?.capacity && typeof store.defer === 'function') {
      if (!await store.defer(run.id, capacityDelayMs, run)) {
        await refresh(run);
        if (run.cancelRequestedAt) return finishCanceled(run);
        throw new Error(`Run ${run.id} could not be deferred; lease may have expired`);
      }
      run.status = 'queued';
      run.error = undefined;
      run.finishedAt = undefined;
      run.nextAttemptAt = new Date(Date.now() + capacityDelayMs).toISOString();
      run.attempts = Math.max(0, run.attempts - 1);
      logger.info?.(`Run ${run.id} deferred for worker capacity; retrying in ${capacityDelayMs}ms`);
      return { status: 'retry', delayMs: capacityDelayMs };
    }
    if (error?.retryable && run.attempts < run.maxAttempts) {
      const delay = retryBaseMs * 2 ** Math.max(0, run.attempts - 1);
      run.status = 'queued';
      run.error = message;
      run.finishedAt = undefined;
      run.nextAttemptAt = new Date(Date.now() + delay).toISOString();
      if (!await store.requeue(run.id, message, delay, run)) {
        await refresh(run);
        if (run.cancelRequestedAt) return finishCanceled(run);
        throw new Error(`Run ${run.id} could not be requeued; lease may have expired`);
      }
      logger.error?.(`Run ${run.id} attempt ${run.attempts} failed; retrying in ${delay}ms`);
      return { status: 'retry', delayMs: delay };
    }
    run.status = 'failed';
    run.error = message;
    run.finishedAt = new Date().toISOString();
    const stored = await complete(run);
    return { status: stored?.status ?? 'failed' };
  }

  async function runAttempt(input = {}) {
    const runId = input.runId;
    if (typeof runId !== 'string' || !runId) throw new Error('runId is required');
    const context = Context.current();
    const controller = new AbortController();
    let canceledByTemporal = false;
    const abort = () => {
      canceledByTemporal = true;
      controller.abort(new Error('Run canceled'));
    };
    if (context.cancellationSignal.aborted) abort();
    else context.cancellationSignal.addEventListener('abort', abort, { once: true });

    let run = null;
    if (!canceledByTemporal) run = await store.claimRun(runId);
    if (canceledByTemporal) return { status: await finalizeCanceled({ runId }) };

    if (!run) {
      const stored = await store.get(runId);
      if (!stored) return { status: 'failed' };
      if (TERMINAL.has(stored.status)) return { status: stored.status };
      if (stored.cancelRequestedAt) return { status: await finalizeCanceled({ runId }) };
      if (stored.status === 'queued') {
        if (stored.attempts >= stored.maxAttempts) {
          logger.error?.(`Run ${runId} exhausted its attempts while queued`);
          return { status: 'interrupted' };
        }
        const next = stored.nextAttemptAt ? Date.parse(stored.nextAttemptAt) : 0;
        return { status: 'retry', delayMs: Number.isFinite(next) ? Math.max(1, next - Date.now()) : 1 };
      }
      // Another attempt still holds the lease. Do not busy-loop; re-check shortly.
      return { status: 'retry', delayMs: Math.max(1, Math.min(heartbeatIntervalMs, 1_000)) };
    }

    if (run.cancelRequestedAt || canceledByTemporal) return finishCanceled(run);

    const stopHeartbeat = startHeartbeat(run, context, controller);
    let executionError = null;
    try {
      await execute(run, controller.signal);
    } catch (error) {
      executionError = error;
    } finally {
      stopHeartbeat();
    }

    const current = await refresh(run);
    if (current && TERMINAL.has(current.status)) return { status: current.status };
    if (canceledByTemporal || run.cancelRequestedAt) return finishCanceled(run);
    if (controller.signal.aborted && controller.signal.reason?.message === 'Run lease lost') {
      throw new Error(`Run ${runId} lease was lost during execution`);
    }
    if (executionError) return fail(run, executionError);
    if (!TERMINAL.has(run.status)) return fail(run, new Error('Executor did not finalize run'));
    run.finishedAt ||= new Date().toISOString();
    const stored = await complete(run);
    if (!stored) throw new Error(`Run ${runId} completion was not acknowledged`);
    return { status: stored.status };
  }

  async function finalizeCanceled(input = {}) {
    const runId = input.runId;
    if (typeof runId !== 'string' || !runId) throw new Error('runId is required');
    let run = await store.get(runId);
    if (!run) return 'canceled';
    if (TERMINAL.has(run.status)) return run.status;
    if (typeof store.requestCancel === 'function') {
      try { run = (await store.requestCancel(runId)) ?? run; } catch (error) { logger.error?.(error); }
      if (TERMINAL.has(run.status)) return run.status;
    }
    if (run.cancelRequestedAt) {
      if (!TERMINAL.has(run.status)) markCanceled(run);
      const stored = await complete(run);
      if (!stored) logger.error?.(`Run ${runId} cancellation could not be finalized; lease may have expired`);
      return stored?.status ?? 'canceled';
    }
    return 'canceled';
  }

  return { runAttempt, finalizeCanceled };
}
