import { fileURLToPath } from 'node:url';
import { Client, Connection, WorkflowIdConflictPolicy } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { createActivities } from './activities.js';
import { runWorkflow } from './workflows.js';

export const TASK_QUEUE = 'agnos-runs';
export const DEFAULT_NAMESPACE = 'default';

const WORKFLOWS_PATH = fileURLToPath(new URL('./workflows.js', import.meta.url));

export async function createTemporalOrchestrator({
  store,
  execute,
  address,
  namespace = DEFAULT_NAMESPACE,
  taskQueue = TASK_QUEUE,
  retryBaseMs = 1_000,
  maxAttempts = 2,
  heartbeatIntervalMs = 30_000,
  capacityDelayMs = Math.max(retryBaseMs, 1_000),
  onFinished = null,
  logger = console,
}) {
  if (!store || typeof store.claimRun !== 'function' || typeof store.complete !== 'function') throw new Error('PostgreSQL run store with claimRun is required');
  if (typeof execute !== 'function') throw new Error('Run executor is required');
  if (typeof address !== 'string' || !address.trim()) throw new Error('TEMPORAL_ADDRESS is required');
  if (typeof namespace !== 'string' || !namespace.trim()) throw new Error('TEMPORAL_NAMESPACE must be a non-empty string');
  if (typeof taskQueue !== 'string' || !taskQueue.trim()) throw new Error('Temporal task queue must be a non-empty string');
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) throw new Error('maxAttempts must be an integer from 1 to 10');

  const activities = createActivities({
    store,
    execute,
    onFinished,
    logger,
    // Temporal heartbeats are clamped so they always beat the workflow heartbeat timeout.
    heartbeatIntervalMs: Math.min(heartbeatIntervalMs, 30_000),
    retryBaseMs,
    capacityDelayMs,
  });

  const connection = await Connection.connect({ address });
  const nativeConnection = await NativeConnection.connect({ address });
  let worker;
  let client;
  let runPromise = null;
  let stopping = null;
  try {
    client = new Client({ connection, namespace });
    worker = await Worker.create({
      connection: nativeConnection,
      namespace,
      taskQueue,
      workflowsPath: WORKFLOWS_PATH,
      activities,
    });
  } catch (error) {
    await nativeConnection.close().catch(() => {});
    await connection.close().catch(() => {});
    throw error;
  }

  return {
    taskQueue,
    namespace,
    client,
    worker,

    async startRun(run) {
      const runId = run?.id;
      if (typeof runId !== 'string' || !runId) throw new Error('Run ID is required');
      const workflowId = runId;
      if (typeof store.attachWorkflow === 'function') {
        const attached = await store.attachWorkflow(runId, workflowId);
        if (attached === false) throw new Error(`Run ${runId} was not found`);
      } else {
        run.workflowId = workflowId;
        if (typeof store.persist === 'function') await store.persist(run);
      }
      try {
        return await client.workflow.start(runWorkflow, {
          taskQueue,
          workflowId,
          args: [{ runId }],
          workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
        });
      } catch (error) {
        if (error?.name === 'WorkflowExecutionAlreadyStartedError') return client.workflow.getHandle(workflowId);
        throw error;
      }
    },

    async cancelRun(runId) {
      if (typeof runId !== 'string' || !runId) return false;
      try {
        await client.workflow.getHandle(runId).cancel();
        return true;
      } catch (error) {
        logger.error?.(`Temporal cancellation was not delivered for run ${runId}`, { error });
        return false;
      }
    },

    async result(runId) {
      return client.workflow.getHandle(runId).result();
    },

    start() {
      if (runPromise) return;
      runPromise = worker.run();
      runPromise.catch((error) => logger.error?.('Temporal worker stopped', { error }));
    },

    async stop() {
      if (stopping) return stopping;
      stopping = (async () => {
        try { await worker.shutdown(); } catch (error) { logger.error?.(error); }
        try { await runPromise; } catch (error) { logger.error?.(error); }
        await nativeConnection.close().catch(() => {});
        await connection.close().catch(() => {});
      })();
      return stopping;
    },
  };
}
