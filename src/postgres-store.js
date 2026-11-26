import pg from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import { normalizeConversationContext } from './run-context.js';

const { Pool } = pg;
const TENANT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const COLUMNS = `id, tenant_id, suite, status, created_at, started_at, finished_at, trigger_kind, delivery, event, action,
  repository, pull_number, head_sha, installation_id, error, result, artifacts, idempotency_key, workflow_id,
  environment_lease, cost_budget_cents, attempts, max_attempts, next_attempt_at, lease_expires_at, worker_id,
  cancel_requested_at, completion_attempt, status_reported_at, status_report_attempts,
  status_report_dead_lettered_at, status_report_last_error, conversation_context`;
const TERMINAL = new Set(['passed', 'failed', 'interrupted', 'canceled']);
const AUDIT_NAME = /^[a-z][a-z0-9_.-]{0,63}$/;
const AUDIT_OUTCOMES = new Set(['accepted', 'denied', 'succeeded', 'failed']);
const AUDIT_REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;
const RLS_TABLES = {
  runs: 'runs_tenant_isolation',
  audit_events: 'audit_events_tenant_isolation',
  webhook_deliveries: 'webhook_deliveries_tenant_isolation',
};

export function createPostgresStore({ connectionString, tenantId = 'local', max = 5, leaseMs = 120_000, connectionTimeoutMs = 5_000, statementTimeoutMs = 15_000, idleTimeoutMs = 30_000, workerId = `api-${process.pid}-${randomUUID()}`, logger = console }) {
  const url = new URL(connectionString);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname) throw new Error('DATABASE_URL must be a PostgreSQL URL');
  if (!TENANT.test(tenantId)) throw new Error('TENANT_ID must be 1-64 alphanumeric, underscore, or hyphen characters');
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new Error('RUN_LEASE_MS must be a positive integer');
  if (!Number.isSafeInteger(connectionTimeoutMs) || connectionTimeoutMs < 1_000 || connectionTimeoutMs > 30_000) throw new Error('DB_CONNECTION_TIMEOUT_MS must be an integer from 1000 to 30000');
  if (!Number.isSafeInteger(statementTimeoutMs) || statementTimeoutMs < 1_000 || statementTimeoutMs > 300_000) throw new Error('DB_STATEMENT_TIMEOUT_MS must be an integer from 1000 to 300000');
  if (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 1_000 || idleTimeoutMs > 600_000) throw new Error('DB_IDLE_TIMEOUT_MS must be an integer from 1000 to 600000');
  if (typeof workerId !== 'string' || !workerId.trim() || workerId.length > 128) throw new Error('workerId must be 1-128 characters');
  const pool = new Pool({
    connectionString,
    max,
    connectionTimeoutMillis: connectionTimeoutMs,
    idleTimeoutMillis: idleTimeoutMs,
    statement_timeout: statementTimeoutMs,
    query_timeout: statementTimeoutMs,
    application_name: 'agnos-api',
  });
  const cancelChannel = `agnos_cancel_${createHash('sha256').update(tenantId).digest('hex').slice(0, 32)}`;
  let cancellationHandler = null;
  let cancellationClient = null;
  let cancellationReconnect = null;
  let cancellationStopped = true;
  let listenerConnected = false;
  let listenerReconnects = 0;

  pool.on('error', (error) => logger.error(error));

  const stopCancellationListener = () => {
    cancellationStopped = true;
    cancellationHandler = null;
    listenerConnected = false;
    clearTimeout(cancellationReconnect);
    cancellationReconnect = null;
    const client = cancellationClient;
    cancellationClient = null;
    client?.end().catch(() => {});
  };

  async function listenForCancellations() {
    if (cancellationStopped) return;
    const client = new pg.Client({ connectionString, connectionTimeoutMillis: connectionTimeoutMs, application_name: 'agnos-cancel-listener' });
    let closed = false;
    const reconnect = () => {
      if (closed) return;
      closed = true;
      if (cancellationClient === client) cancellationClient = null;
      listenerConnected = false;
      client.end().catch(() => {});
      if (cancellationStopped) return;
      listenerReconnects += 1;
      cancellationReconnect = setTimeout(listenForCancellations, 5_000);
      cancellationReconnect.unref?.();
    };
    client.on('error', (error) => { logger.error(error); reconnect(); });
    client.on('end', reconnect);
    client.on('notification', (message) => {
      if (message.channel !== cancelChannel || !message.payload || !cancellationHandler) return;
      try {
        Promise.resolve(cancellationHandler(message.payload)).catch((error) => logger.error(error));
      } catch (error) {
        logger.error(error);
      }
    });
    try {
      await client.connect();
      await client.query(`LISTEN ${cancelChannel}`);
      if (cancellationStopped) {
        await client.end();
        return;
      }
      cancellationClient = client;
      listenerConnected = true;
    } catch (error) {
      logger.error(error);
      reconnect();
    }
  }

  async function withTenant(work) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function insertAudit(client, { operation, resourceType, resourceId = null, outcome, requestId = null, detail = null } = {}) {
    if (typeof operation !== 'string' || !AUDIT_NAME.test(operation)) throw new Error('Audit operation must be 1-64 lowercase characters starting with a letter');
    if (typeof resourceType !== 'string' || !AUDIT_NAME.test(resourceType)) throw new Error('Audit resource type must be 1-64 lowercase characters starting with a letter');
    if (resourceId !== null && (typeof resourceId !== 'string' || resourceId.length > 128)) throw new Error('Audit resource ID must be at most 128 characters');
    if (!AUDIT_OUTCOMES.has(outcome)) throw new Error('Audit outcome must be accepted, denied, succeeded, or failed');
    if (requestId !== null && (typeof requestId !== 'string' || !AUDIT_REQUEST_ID.test(requestId))) throw new Error('Audit request ID must match [A-Za-z0-9_-]{8,64}');
    const payload = detail === null ? null : JSON.stringify(detail);
    if (payload !== null && payload.length > 4096) throw new Error('Audit detail must be at most 4096 characters');
    await client.query(
      `INSERT INTO audit_events (id, tenant_id, operation, resource_type, resource_id, outcome, request_id, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
      [randomUUID(), tenantId, operation, resourceType, resourceId, outcome, requestId, payload],
    );
  }

  return {
    async restore() {
      const { rows } = await withTenant((client) => client.query(
        `SELECT ${COLUMNS} FROM runs WHERE tenant_id = $1 ORDER BY created_at ASC`,
        [tenantId],
      ));
      return rows.map(toRun);
    },

    async persist(run) {
      if (run.delivery !== undefined && run.delivery !== null
        && (typeof run.delivery !== 'string' || !run.delivery || run.delivery.length > 100)) {
        throw new Error('Delivery ID must be a non-empty string of at most 100 characters');
      }
      await withTenant(async (client) => {
        const { rowCount } = await client.query(
          `INSERT INTO runs (
             id, tenant_id, suite, status, created_at, started_at, finished_at, trigger_kind, delivery, event, action,
             repository, pull_number, head_sha, installation_id, error, result, artifacts, idempotency_key, workflow_id,
             environment_lease, cost_budget_cents, attempts, max_attempts, next_attempt_at, lease_expires_at, worker_id,
             cancel_requested_at, completion_attempt, conversation_context
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30)
           ON CONFLICT (id) DO UPDATE SET
             status = EXCLUDED.status,
             started_at = EXCLUDED.started_at,
             finished_at = EXCLUDED.finished_at,
             error = EXCLUDED.error,
             result = EXCLUDED.result,
             artifacts = EXCLUDED.artifacts,
             workflow_id = EXCLUDED.workflow_id,
             environment_lease = EXCLUDED.environment_lease,
             cost_budget_cents = EXCLUDED.cost_budget_cents,
             attempts = EXCLUDED.attempts,
             max_attempts = EXCLUDED.max_attempts,
             next_attempt_at = EXCLUDED.next_attempt_at,
             lease_expires_at = EXCLUDED.lease_expires_at,
             worker_id = EXCLUDED.worker_id,
             cancel_requested_at = EXCLUDED.cancel_requested_at,
             completion_attempt = EXCLUDED.completion_attempt,
             conversation_context = EXCLUDED.conversation_context
           WHERE runs.tenant_id = EXCLUDED.tenant_id`,
          [
            run.id,
            tenantId,
            run.suite,
            run.status,
            run.createdAt,
            run.startedAt ?? null,
            run.finishedAt ?? null,
            run.trigger ?? null,
            run.delivery ?? null,
            run.event ?? null,
            run.action ?? null,
            run.repository ?? null,
            run.pullNumber ?? null,
            run.headSha ?? null,
            run.installationId ?? null,
            run.error ?? null,
            run.result ?? null,
            Array.isArray(run.artifacts) ? run.artifacts : [],
            run.idempotencyKey ?? null,
            run.workflowId ?? null,
            run.environmentLease ?? null,
            run.costBudgetCents ?? null,
            run.attempts ?? 0,
            run.maxAttempts ?? 2,
            run.nextAttemptAt ?? null,
            run.leaseExpiresAt ?? null,
            run.workerId ?? null,
            run.cancelRequestedAt ?? null,
            run.completionAttempt ?? null,
            normalizeConversationContext(run.conversationContext) ?? null,
          ],
        );
        if (rowCount !== 1) throw new Error('Run not persisted');
      });
    },

    async claimNext() {
      return withTenant(async (client) => {
        const { rows } = await client.query(
          `WITH candidate AS (
             SELECT id FROM runs
              WHERE tenant_id = $1
                AND status = 'queued'
                AND cancel_requested_at IS NULL
                AND attempts < max_attempts
                AND (next_attempt_at IS NULL OR next_attempt_at <= now())
              ORDER BY created_at ASC
              LIMIT 1
              FOR UPDATE SKIP LOCKED
           )
           UPDATE runs AS r
              SET status = 'running',
                  attempts = r.attempts + 1,
                  started_at = COALESCE(r.started_at, now()),
                  finished_at = NULL,
                  next_attempt_at = NULL,
                  lease_expires_at = now() + ($2::integer * interval '1 millisecond'),
                  worker_id = $3
             FROM candidate
            WHERE r.id = candidate.id
           RETURNING r.*`,
          [tenantId, leaseMs, workerId],
        );
        return rows[0] ? toRun(rows[0]) : null;
      });
    },

    async claimRun(runId) {
      assertRunId(runId);
      return withTenant(async (client) => {
        const { rows } = await client.query(
          `UPDATE runs AS r
              SET status = 'running',
                  attempts = r.attempts + 1,
                  started_at = COALESCE(r.started_at, now()),
                  finished_at = NULL,
                  next_attempt_at = NULL,
                  lease_expires_at = now() + ($3::integer * interval '1 millisecond'),
                  worker_id = $4
            WHERE r.id = $1 AND r.tenant_id = $2
              AND r.status = 'queued'
              AND r.cancel_requested_at IS NULL
              AND r.attempts < r.max_attempts
              AND (r.next_attempt_at IS NULL OR r.next_attempt_at <= now())
           RETURNING r.*`,
          [runId, tenantId, leaseMs, workerId],
        );
        return rows[0] ? toRun(rows[0]) : null;
      });
    },

    async attachWorkflow(runId, workflowId) {
      assertRunId(runId);
      if (typeof workflowId !== 'string' || !workflowId || workflowId.length > 255) throw new Error('Workflow ID must be 1-255 characters');
      const { rowCount } = await withTenant((client) => client.query(
        `UPDATE runs SET workflow_id = $3 WHERE id = $1 AND tenant_id = $2`,
        [runId, tenantId, workflowId],
      ));
      return rowCount === 1;
    },

    async get(runId) {
      assertRunId(runId);
      const { rows } = await withTenant((client) => client.query(
        `SELECT ${COLUMNS} FROM runs WHERE id = $1 AND tenant_id = $2`,
        [runId, tenantId],
      ));
      return rows[0] ? toRun(rows[0]) : null;
    },

    async findByDelivery(delivery) {
      if (typeof delivery !== 'string' || !delivery) throw new Error('Delivery ID is required');
      const { rows } = await withTenant((client) => client.query(
        `SELECT ${COLUMNS} FROM runs WHERE tenant_id = $1 AND delivery = $2 LIMIT 1`,
        [tenantId, delivery],
      ));
      return rows[0] ? toRun(rows[0]) : null;
    },

    async seenDeliveryId(delivery) {
      if (typeof delivery !== 'string' || !delivery) throw new Error('Delivery ID is required');
      if (delivery.length > 100) throw new Error('Delivery ID must be at most 100 characters');
      const { rows } = await withTenant((client) => client.query(
        `INSERT INTO webhook_deliveries (id, tenant_id, delivery_id) VALUES ($1, $2, $3)
         ON CONFLICT (tenant_id, delivery_id) DO NOTHING RETURNING id`,
        [randomUUID(), tenantId, delivery],
      ));
      return rows.length > 0;
    },

    async removeDeliveryId(delivery) {
      if (typeof delivery !== 'string' || !delivery) throw new Error('Delivery ID is required');
      await withTenant((client) => client.query(
        'DELETE FROM webhook_deliveries WHERE tenant_id = $1 AND delivery_id = $2',
        [tenantId, delivery],
      ));
    },

    async listRuns(limit = 100) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('Run list limit must be an integer from 1 to 1000');
      const { rows } = await withTenant((client) => client.query(
        `SELECT ${COLUMNS} FROM (
           SELECT ${COLUMNS} FROM runs
            WHERE tenant_id = $1
            ORDER BY created_at DESC, id DESC
            LIMIT $2
         ) recent
         ORDER BY created_at ASC, id ASC`,
        [tenantId, limit],
      ));
      return rows.map(toRun);
    },

    async requestCancel(runId) {
      assertRunId(runId);
      return withTenant(async (client) => {
        const { rows } = await client.query(
          `UPDATE runs
              SET cancel_requested_at = COALESCE(cancel_requested_at, now()),
                  status = CASE WHEN status = 'queued' THEN 'canceled' ELSE status END,
                  error = CASE WHEN status = 'queued' THEN 'Canceled' ELSE error END,
                  finished_at = CASE WHEN status = 'queued' THEN now() ELSE finished_at END,
                  next_attempt_at = CASE WHEN status = 'queued' THEN NULL ELSE next_attempt_at END,
                  lease_expires_at = CASE WHEN status = 'queued' THEN NULL ELSE lease_expires_at END,
                  worker_id = CASE WHEN status = 'queued' THEN NULL ELSE worker_id END
            WHERE id = $1 AND tenant_id = $2 AND status IN ('queued', 'running')
            RETURNING *`,
          [runId, tenantId],
        );
        if (rows[0]) await client.query('SELECT pg_notify($1, $2)', [cancelChannel, runId]);
        return rows[0] ? toRun(rows[0]) : null;
      });
    },

    async subscribeCancellations(handler) {
      if (typeof handler !== 'function') throw new Error('Cancellation handler must be a function');
      if (cancellationHandler) throw new Error('Cancellation listener already subscribed');
      cancellationHandler = handler;
      cancellationStopped = false;
      await listenForCancellations();
      return stopCancellationListener;
    },

    async heartbeat(runId, claim) {
      assertRunId(runId);
      const fence = claimFence(claim);
      const { rows } = await withTenant((client) => client.query(
        `UPDATE runs
            SET lease_expires_at = now() + ($3::integer * interval '1 millisecond')
          WHERE id = $1 AND tenant_id = $2 AND status = 'running' AND worker_id = $4
            AND attempts = $5
            AND lease_expires_at > now()
          RETURNING *`,
        [runId, tenantId, leaseMs, fence.workerId, fence.attempts],
      ));
      return rows[0] ? toRun(rows[0]) : null;
    },

    async requeue(runId, error, delayMs, claim) {
      if (typeof runId !== 'string' || !runId) throw new Error('Run ID is required');
      if (!Number.isSafeInteger(delayMs) || delayMs < 0) throw new Error('Retry delay must be a non-negative integer');
      const fence = claimFence(claim);
      const { rowCount } = await withTenant((client) => client.query(
        `UPDATE runs
            SET status = 'queued',
                error = $3,
                finished_at = NULL,
                next_attempt_at = now() + ($4::integer * interval '1 millisecond'),
                lease_expires_at = NULL,
                worker_id = NULL
          WHERE id = $1 AND tenant_id = $2 AND status = 'running'
            AND cancel_requested_at IS NULL
            AND worker_id = $5 AND attempts = $6
            AND lease_expires_at > now()`,
        [runId, tenantId, String(error ?? 'Run execution failed').slice(0, 1000), delayMs, fence.workerId, fence.attempts],
      ));
      return rowCount === 1;
    },

    async defer(runId, delayMs, claim) {
      assertRunId(runId);
      if (!Number.isSafeInteger(delayMs) || delayMs < 0) throw new Error('Retry delay must be a non-negative integer');
      const fence = claimFence(claim);
      const { rowCount } = await withTenant((client) => client.query(
        `UPDATE runs
            SET status = 'queued',
                error = NULL,
                finished_at = NULL,
                next_attempt_at = now() + ($3::integer * interval '1 millisecond'),
                lease_expires_at = NULL,
                worker_id = NULL,
                attempts = attempts - 1
          WHERE id = $1 AND tenant_id = $2 AND status = 'running'
            AND cancel_requested_at IS NULL
            AND worker_id = $4 AND attempts = $5
            AND lease_expires_at > now()`,
        [runId, tenantId, delayMs, fence.workerId, fence.attempts],
      ));
      return rowCount === 1;
    },

    async complete(run) {
      if (!TERMINAL.has(run.status)) throw new Error('Run status must be terminal');
      const fence = claimFence(run);
      const { rows } = await withTenant(async (client) => {
        const updated = await client.query(
          `UPDATE runs
              SET status = CASE WHEN cancel_requested_at IS NOT NULL THEN 'canceled' ELSE $3 END,
                  finished_at = $4,
                  error = CASE WHEN cancel_requested_at IS NOT NULL THEN 'Canceled' ELSE $5 END,
                  result = CASE WHEN cancel_requested_at IS NOT NULL THEN NULL ELSE $6::jsonb END,
                  artifacts = $7,
                  next_attempt_at = NULL,
                  lease_expires_at = NULL,
                  worker_id = NULL,
                  completion_attempt = $10
            WHERE id = $1 AND tenant_id = $2 AND status = 'running'
              AND worker_id = $8 AND attempts = $9
              AND lease_expires_at > now()
            RETURNING *`,
          [
            run.id,
            tenantId,
            run.status,
            run.finishedAt ?? new Date().toISOString(),
            run.error ?? null,
            run.result ?? null,
            Array.isArray(run.artifacts) ? run.artifacts : [],
            fence.workerId,
            fence.attempts,
            fence.attempts,
          ],
        );
        if (updated.rows[0]) return updated;
        return client.query(
          `SELECT ${COLUMNS} FROM runs
            WHERE id = $1 AND tenant_id = $2 AND attempts = $3 AND completion_attempt = $4
              AND status IN ('passed', 'failed', 'interrupted', 'canceled')`,
          [run.id, tenantId, fence.attempts, fence.attempts],
        );
      });
      return rows[0] ? toRun(rows[0]) : null;
    },

    async recoverExpiredLeases() {
      return withTenant(async (client) => {
        const expired = await client.query(
          `UPDATE runs
              SET status = CASE
                    WHEN cancel_requested_at IS NOT NULL THEN 'canceled'
                    WHEN attempts >= max_attempts THEN 'interrupted'
                    ELSE 'queued' END,
                  error = CASE
                    WHEN cancel_requested_at IS NOT NULL THEN 'Canceled'
                    WHEN attempts >= max_attempts THEN 'Run lease expired after ' || attempts || ' attempts'
                    ELSE error END,
                  finished_at = CASE WHEN cancel_requested_at IS NOT NULL OR attempts >= max_attempts THEN now() ELSE NULL END,
                  next_attempt_at = CASE WHEN cancel_requested_at IS NOT NULL OR attempts >= max_attempts THEN NULL ELSE now() END,
                  lease_expires_at = NULL,
                  worker_id = NULL
            WHERE tenant_id = $1
              AND status = 'running'
              AND (lease_expires_at IS NULL OR lease_expires_at <= now())
            RETURNING *`,
          [tenantId],
        );
        const unclaimable = await client.query(
          `UPDATE runs
              SET status = CASE WHEN cancel_requested_at IS NOT NULL THEN 'canceled' ELSE 'interrupted' END,
                  error = CASE WHEN cancel_requested_at IS NOT NULL THEN 'Canceled' ELSE 'Retry limit reached' END,
                  finished_at = now(),
                  next_attempt_at = NULL,
                  lease_expires_at = NULL,
                  worker_id = NULL
            WHERE tenant_id = $1
              AND status = 'queued'
              AND (attempts >= max_attempts OR cancel_requested_at IS NOT NULL)
            RETURNING *`,
          [tenantId],
        );
        return [...expired.rows, ...unclaimable.rows].map(toRun);
      });
    },

    async ping() {
      await withTenant((client) => client.query('SELECT 1'));
      return { status: 'ok' };
    },

    async queueStats() {
      const { rows } = await withTenant((client) => client.query(
        `SELECT status,
                count(*)::int AS count,
                MIN(created_at) FILTER (WHERE status = 'queued') AS oldest_queued_at,
                count(*) FILTER (
                  WHERE trigger_kind = 'github' AND status_reported_at IS NULL
                    AND status IN ('passed', 'failed', 'interrupted', 'canceled')
                    AND status_report_attempts < 5
                    AND status_report_dead_lettered_at IS NULL
                )::int AS status_pending,
                count(*) FILTER (
                  WHERE trigger_kind = 'github' AND status_reported_at IS NULL
                    AND status IN ('passed', 'failed', 'interrupted', 'canceled')
                    AND status_report_dead_lettered_at IS NOT NULL
                )::int AS status_exhausted
           FROM runs
          WHERE tenant_id = $1
          GROUP BY status`,
        [tenantId],
      ));
      const counts = {};
      let statusPending = 0;
      let statusExhausted = 0;
      for (const row of rows) {
        counts[row.status] = row.count;
        statusPending += row.status_pending;
        statusExhausted += row.status_exhausted;
      }
      const queued = rows.find((row) => row.status === 'queued');
      return {
        counts,
        oldestQueuedAt: queued?.oldest_queued_at ? new Date(queued.oldest_queued_at).toISOString() : null,
        statusReports: { pending: statusPending, exhausted: statusExhausted },
      };
    },

    listenerStats() {
      return { connected: listenerConnected, reconnects: listenerReconnects, subscribed: cancellationHandler !== null };
    },

    async listRunsNeedingStatusReport(limit = 20) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Status report limit must be an integer from 1 to 100');
      const { rows } = await withTenant((client) => client.query(
        `SELECT ${COLUMNS} FROM runs
          WHERE tenant_id = $1
            AND trigger_kind = 'github'
            AND status_reported_at IS NULL
            AND status IN ('passed', 'failed', 'interrupted', 'canceled')
            AND status_report_attempts < 5
            AND status_report_dead_lettered_at IS NULL
          ORDER BY created_at ASC
          LIMIT $2`,
        [tenantId, limit],
      ));
      return rows.map(toRun);
    },

    async markStatusReported(runId) {
      assertRunId(runId);
      const { rowCount } = await withTenant((client) => client.query(
        `UPDATE runs
            SET status_reported_at = now()
          WHERE id = $1 AND tenant_id = $2 AND status_reported_at IS NULL
            AND status IN ('passed', 'failed', 'interrupted', 'canceled')`,
        [runId, tenantId],
      ));
      return rowCount === 1;
    },

    async recordStatusReportFailure(runId, error = null) {
      assertRunId(runId);
      const message = error === null || error === undefined ? null : String(error).slice(0, 1000);
      const { rowCount } = await withTenant((client) => client.query(
        `UPDATE runs
            SET status_report_attempts = status_report_attempts + 1,
                status_report_last_error = COALESCE($3, status_report_last_error),
                status_report_dead_lettered_at = CASE
                  WHEN status_report_attempts + 1 >= 5 THEN COALESCE(status_report_dead_lettered_at, now())
                  ELSE status_report_dead_lettered_at END
          WHERE id = $1 AND tenant_id = $2 AND status_reported_at IS NULL
            AND status IN ('passed', 'failed', 'interrupted', 'canceled')`,
        [runId, tenantId, message],
      ));
      return rowCount === 1;
    },

    async listStatusReportDeadLetters(limit = 100) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('Dead-letter limit must be an integer from 1 to 1000');
      const { rows } = await withTenant((client) => client.query(
        `SELECT ${COLUMNS} FROM runs
          WHERE tenant_id = $1
            AND status_report_dead_lettered_at IS NOT NULL
            AND status_reported_at IS NULL
          ORDER BY status_report_dead_lettered_at ASC, created_at ASC
          LIMIT $2`,
        [tenantId, limit],
      ));
      return rows.map(toRun);
    },

    async retryStatusReport(runId) {
      assertRunId(runId);
      const { rowCount } = await withTenant((client) => client.query(
        `UPDATE runs
            SET status_report_attempts = 0,
                status_report_dead_lettered_at = NULL,
                status_report_last_error = NULL
          WHERE id = $1 AND tenant_id = $2
            AND status_reported_at IS NULL
            AND status_report_dead_lettered_at IS NOT NULL`,
        [runId, tenantId],
      ));
      return rowCount === 1;
    },

    async recordAudit(event = {}) {
      await withTenant((client) => insertAudit(client, event));
    },

    // Cancellation and status-report retry are state mutations whose accepted audit event is
    // written in the same transaction: if the audit insert fails, the mutation rolls back.
    async cancelRunWithAudit(runId, auditEvent) {
      assertRunId(runId);
      return withTenant(async (client) => {
        const { rows } = await client.query(
          `UPDATE runs
              SET cancel_requested_at = COALESCE(cancel_requested_at, now()),
                  status = CASE WHEN status = 'queued' THEN 'canceled' ELSE status END,
                  error = CASE WHEN status = 'queued' THEN 'Canceled' ELSE error END,
                  finished_at = CASE WHEN status = 'queued' THEN now() ELSE finished_at END,
                  next_attempt_at = CASE WHEN status = 'queued' THEN NULL ELSE next_attempt_at END,
                  lease_expires_at = CASE WHEN status = 'queued' THEN NULL ELSE lease_expires_at END,
                  worker_id = CASE WHEN status = 'queued' THEN NULL ELSE worker_id END
            WHERE id = $1 AND tenant_id = $2 AND status IN ('queued', 'running')
            RETURNING *`,
          [runId, tenantId],
        );
        if (!rows[0]) return null;
        await insertAudit(client, auditEvent);
        await client.query('SELECT pg_notify($1, $2)', [cancelChannel, runId]);
        return toRun(rows[0]);
      });
    },

    async retryStatusReportWithAudit(runId, auditEvent) {
      assertRunId(runId);
      return withTenant(async (client) => {
        const { rowCount } = await client.query(
          `UPDATE runs
              SET status_report_attempts = 0,
                  status_report_dead_lettered_at = NULL,
                  status_report_last_error = NULL
            WHERE id = $1 AND tenant_id = $2
              AND status_reported_at IS NULL
              AND status_report_dead_lettered_at IS NOT NULL`,
          [runId, tenantId],
        );
        if (rowCount !== 1) return false;
        await insertAudit(client, auditEvent);
        return true;
      });
    },

    async listAuditEvents(limit = 100) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('Audit list limit must be an integer from 1 to 1000');
      const { rows } = await withTenant((client) => client.query(
        `SELECT id, operation, resource_type, resource_id, outcome, request_id, detail, created_at
           FROM audit_events
          WHERE tenant_id = $1
          ORDER BY created_at DESC, id DESC
          LIMIT $2`,
        [tenantId, limit],
      ));
      return rows.map((row) => {
        const event = {
          id: row.id,
          operation: row.operation,
          resourceType: row.resource_type,
          outcome: row.outcome,
          createdAt: toIso(row.created_at),
        };
        if (row.resource_id !== null) event.resourceId = row.resource_id;
        if (row.request_id !== null) event.requestId = row.request_id;
        if (row.detail !== null) event.detail = row.detail;
        return event;
      });
    },

    async assertSafeRole() {
      const { rows } = await withTenant((client) => client.query(
        `SELECT current_user AS role,
                r.rolsuper,
                r.rolbypassrls,
                EXISTS (
                  SELECT 1 FROM pg_auth_members m
                  JOIN pg_roles p ON p.oid = m.roleid
                  WHERE m.member = r.oid AND (p.rolsuper OR p.rolbypassrls)
                ) AS privileged_membership,
                EXISTS (
                  SELECT 1 FROM pg_class c
                  JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = 'public' AND c.relname IN ('runs', 'audit_events', 'webhook_deliveries') AND c.relowner = r.oid
                ) AS owns_tables,
                COALESCE((
                  SELECT json_agg(json_build_object(
                    'table', c.relname,
                    'rls', c.relrowsecurity,
                    'forced', c.relforcerowsecurity,
                    'policy', EXISTS (
                      SELECT 1 FROM pg_policy p
                      WHERE p.polrelid = c.oid AND p.polname = c.relname || '_tenant_isolation'
                    )
                  ))
                  FROM pg_class c
                  JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = 'public' AND c.relname IN ('runs', 'audit_events', 'webhook_deliveries')
                ), '[]'::json) AS rls_checks
           FROM pg_roles r
          WHERE r.rolname = current_user`,
      ));
      const role = rows[0];
      if (!role) throw new Error('Application database role not found');
      if (role.rolsuper || role.rolbypassrls || role.privileged_membership || role.owns_tables) {
        throw new Error('DATABASE_URL must use a non-owner, non-superuser role without BYPASSRLS or privileged memberships');
      }
      const checks = new Map(role.rls_checks.map((check) => [check.table, check]));
      for (const [table, policy] of Object.entries(RLS_TABLES)) {
        const check = checks.get(table);
        if (!check) throw new Error(`Required table ${table} was not found for RLS verification`);
        if (!check.rls) throw new Error(`${table} is missing ROW LEVEL SECURITY`);
        if (!check.forced) throw new Error(`${table} is missing FORCE ROW LEVEL SECURITY`);
        if (!check.policy) throw new Error(`${table} is missing tenant isolation policy ${policy}`);
      }
      return { role: role.role };
    },

    async close() {
      stopCancellationListener();
      await pool.end();
    },
  };
}

function assertRunId(runId) {
  if (typeof runId !== 'string' || !runId) throw new Error('Run ID is required');
}

function claimFence(claim) {
  if (!claim || typeof claim.workerId !== 'string' || !claim.workerId || !Number.isSafeInteger(claim.attempts) || claim.attempts < 1) {
    throw new Error('Claimed run fencing metadata is required');
  }
  return { workerId: claim.workerId, attempts: claim.attempts };
}

function toIso(value) {
  return value instanceof Date ? value.toISOString() : String(value);
}

function toRun(row) {
  const run = {
    id: row.id,
    suite: row.suite,
    status: row.status,
    createdAt: toIso(row.created_at),
    artifacts: row.artifacts ?? [],
    attempts: Number(row.attempts ?? 0),
    maxAttempts: Number(row.max_attempts ?? 2),
  };
  if (row.started_at) run.startedAt = toIso(row.started_at);
  if (row.finished_at) run.finishedAt = toIso(row.finished_at);
  if (row.trigger_kind) run.trigger = row.trigger_kind;
  if (row.delivery) run.delivery = row.delivery;
  if (row.event) run.event = row.event;
  if (row.action) run.action = row.action;
  if (row.repository) run.repository = row.repository;
  if (row.pull_number !== null) run.pullNumber = row.pull_number;
  if (row.head_sha) run.headSha = row.head_sha;
  if (row.installation_id !== null) run.installationId = Number(row.installation_id);
  if (row.error) run.error = row.error;
  if (row.result !== null) run.result = row.result;
  if (row.idempotency_key) run.idempotencyKey = row.idempotency_key;
  if (row.workflow_id) run.workflowId = row.workflow_id;
  if (row.environment_lease) run.environmentLease = row.environment_lease;
  if (row.cost_budget_cents !== null) run.costBudgetCents = row.cost_budget_cents;
  if (row.next_attempt_at) run.nextAttemptAt = toIso(row.next_attempt_at);
  if (row.lease_expires_at) run.leaseExpiresAt = toIso(row.lease_expires_at);
  if (row.worker_id) run.workerId = row.worker_id;
  if (row.cancel_requested_at) run.cancelRequestedAt = toIso(row.cancel_requested_at);
  if (row.completion_attempt !== null && row.completion_attempt !== undefined) run.completionAttempt = Number(row.completion_attempt);
  if (row.status_reported_at) run.statusReportedAt = toIso(row.status_reported_at);
  if (row.status_report_attempts) run.statusReportAttempts = Number(row.status_report_attempts);
  if (row.status_report_dead_lettered_at) run.statusReportDeadLetteredAt = toIso(row.status_report_dead_lettered_at);
  if (row.status_report_last_error) run.statusReportLastError = row.status_report_last_error;
  if (row.conversation_context) run.conversationContext = normalizeConversationContext(row.conversation_context);
  return run;
}
