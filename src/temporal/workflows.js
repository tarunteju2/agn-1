import { CancellationScope, isCancellation, proxyActivities, sleep } from '@temporalio/workflow';

// One activity invocation is exactly one PostgreSQL-backed attempt. The workflow owns
// the attempt loop, backoff timers, capacity deferral, and cancellation finalization.
const { runAttempt } = proxyActivities({
  startToCloseTimeout: '15 minutes',
  heartbeatTimeout: '2 minutes',
  retry: { maximumAttempts: 1 },
});

// Cancellation finalization is idempotent and must still run after the workflow is canceled.
const { finalizeCanceled } = proxyActivities({
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 5, initialInterval: '200 milliseconds', maximumInterval: '5 seconds' },
});

export async function runWorkflow(input) {
  try {
    for (;;) {
      const outcome = await runAttempt(input);
      if (!outcome || outcome.status !== 'retry') return outcome?.status ?? 'failed';
      await sleep(Math.max(1, Number(outcome.delayMs) || 1));
    }
  } catch (error) {
    if (!isCancellation(error)) throw error;
  }
  return await CancellationScope.nonCancellable(() => finalizeCanceled(input));
}
