import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { createPostgresStore } from '../src/postgres-store.js';
import { ensureAppRole } from '../src/db-role.js';
import { applyMigrations } from '../src/migrations.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

async function waitFor(check, timeout = 2_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for PostgreSQL notification');
}

async function clearTenant(pool, tenant) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
    await client.query('DELETE FROM runs WHERE tenant_id = $1', [tenant]);
    await client.query('DELETE FROM audit_events WHERE tenant_id = $1', [tenant]);
    await client.query('DELETE FROM webhook_deliveries WHERE tenant_id = $1', [tenant]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

test('postgres store rejects invalid configuration', async () => {
  assert.throws(() => createPostgresStore({ connectionString: 'mysql://localhost/db' }), /PostgreSQL/);
  assert.throws(() => createPostgresStore({ connectionString: 'postgres://localhost/db', tenantId: 'bad tenant' }), /TENANT_ID/);
  assert.throws(() => createPostgresStore({ connectionString: 'postgres://localhost/db', leaseMs: 0 }), /RUN_LEASE_MS/);
  assert.throws(() => createPostgresStore({ connectionString: 'postgres://localhost/db', connectionTimeoutMs: 0 }), /DB_CONNECTION_TIMEOUT_MS/);
  assert.throws(() => createPostgresStore({ connectionString: 'postgres://localhost/db', statementTimeoutMs: 0 }), /DB_STATEMENT_TIMEOUT_MS/);
  assert.throws(() => createPostgresStore({ connectionString: 'postgres://localhost/db', idleTimeoutMs: 0 }), /DB_IDLE_TIMEOUT_MS/);
  assert.throws(() => createPostgresStore({ connectionString: 'postgres://localhost/db', workerId: '' }), /workerId/);
  const store = createPostgresStore({ connectionString: 'postgres://localhost/db', logger: { error() {} } });
  await assert.rejects(store.subscribeCancellations(null), /function/);
  await store.close();
});

test('postgres store persists, updates, deduplicates, and isolates tenants', { skip: databaseUrl ? false : 'TEST_DATABASE_URL not set' }, async () => {
  const admin = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const tenantA = `a-${suffix}`;
  const tenantB = `b-${suffix}`;
  const storeA = createPostgresStore({ connectionString: databaseUrl, tenantId: tenantA, max: 2, workerId: 'test-worker-a', leaseMs: 1_000, logger: { error() {} } });
  const storeB = createPostgresStore({ connectionString: databaseUrl, tenantId: tenantB, max: 2, workerId: 'test-worker-b', leaseMs: 1_000, logger: { error() {} } });
  const storeC = createPostgresStore({ connectionString: databaseUrl, tenantId: tenantA, max: 2, workerId: 'test-worker-c', leaseMs: 1_000, logger: { error() {} } });
  let stopNotificationsA;
  let stopNotificationsB;
  try {
    await applyMigrations(admin, { logger: { log() {} } });
    await assert.rejects(storeA.assertSafeRole(), /non-owner, non-superuser/);
    const notificationsA = [];
    const notificationsB = [];
    stopNotificationsA = await storeA.subscribeCancellations((id) => notificationsA.push(id));
    stopNotificationsB = await storeB.subscribeCancellations((id) => notificationsB.push(id));
    const listener = storeA.listenerStats();
    assert.equal(listener.connected, true);
    assert.equal(listener.subscribed, true);
    assert.ok(Number.isSafeInteger(listener.reconnects));
    const forced = await admin.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'runs'::regclass");
    assert.equal(forced.rows[0].relrowsecurity, true);
    assert.equal(forced.rows[0].relforcerowsecurity, true);
    const policy = await admin.query("SELECT polname FROM pg_policy WHERE polrelid = 'runs'::regclass AND polname = 'runs_tenant_isolation'");
    assert.equal(policy.rowCount, 1);

    const run = {
      id: randomUUID(),
      suite: 'smoke',
      status: 'queued',
      createdAt: new Date().toISOString(),
      trigger: 'github',
      delivery: `delivery-${suffix}`,
      event: 'pull_request',
      action: 'opened',
      installationId: 77,
      repository: 'acme/app',
      pullNumber: 42,
      headSha: 'd'.repeat(40),
      artifacts: [],
      attempts: 0,
      maxAttempts: 2,
    };
    await storeA.persist(run);
    const shortestDelivery = { ...run, id: randomUUID(), delivery: 'x', status: 'passed', finishedAt: new Date().toISOString(), createdAt: new Date(Date.now() + 1).toISOString() };
    const longestDelivery = { ...run, id: randomUUID(), delivery: 'x'.repeat(100), status: 'passed', finishedAt: new Date().toISOString(), createdAt: new Date(Date.now() + 2).toISOString() };
    await storeA.persist(shortestDelivery);
    await storeA.persist(longestDelivery);
    await assert.rejects(
      storeA.persist({ ...run, id: randomUUID(), delivery: '' }),
      /Delivery ID must be a non-empty string of at most 100 characters/,
    );
    await assert.rejects(
      storeA.persist({ ...run, id: randomUUID(), delivery: 'x'.repeat(101) }),
      /Delivery ID must be a non-empty string of at most 100 characters/,
    );
    await assert.rejects(
      storeA.persist({ ...run, id: randomUUID(), delivery: 123 }),
      /Delivery ID must be a non-empty string of at most 100 characters/,
    );
    await assert.rejects(
      admin.query(
        `INSERT INTO runs (id, tenant_id, suite, status, created_at, delivery)
         VALUES ($1, $2, 'smoke', 'queued', now(), $3)`,
        [randomUUID(), tenantA, 'x'.repeat(101)],
      ),
      /runs_delivery_length_check/,
    );
    const statsA = await storeA.queueStats();
    assert.equal(statsA.counts.queued, 1);
    assert.ok(statsA.oldestQueuedAt);
    assert.deepEqual((await storeB.queueStats()).counts, {});
    assert.deepEqual((await storeA.restore()).map((entry) => entry.id), [run.id, shortestDelivery.id, longestDelivery.id]);
    assert.deepEqual(await storeB.restore(), []);

    const runB = { ...run, id: randomUUID(), delivery: `delivery-b-${suffix}` };
    await storeB.persist(runB);
    assert.equal((await storeB.restore()).length, 1);
    assert.equal((await storeA.restore()).length, 3);
    assert.deepEqual((await storeA.listRuns(100)).map((entry) => entry.id), [run.id, shortestDelivery.id, longestDelivery.id]);
    assert.deepEqual((await storeB.listRuns(100)).map((entry) => entry.id), [runB.id]);
    assert.equal((await storeA.findByDelivery(run.delivery)).id, run.id);
    assert.equal(await storeB.findByDelivery(run.delivery), null);
    assert.equal(await storeA.findByDelivery(`missing-${suffix}`), null);
    await assert.rejects(storeA.listRuns(0), /limit/);

    const finished = {
      ...run,
      status: 'passed',
      startedAt: new Date(Date.now() - 1_000).toISOString(),
      finishedAt: new Date().toISOString(),
      result: { status: 'passed' },
      artifacts: ['result.json'],
    };
    await storeA.persist(finished);
    const [updated] = await storeA.restore();
    assert.equal(updated.status, 'passed');
    assert.deepEqual(updated.result, { status: 'passed' });
    assert.deepEqual(updated.artifacts, ['result.json']);
    assert.ok((await storeA.listRunsNeedingStatusReport(10)).some((entry) => entry.id === finished.id));
    assert.equal((await storeA.queueStats()).statusReports.pending, 3);
    assert.equal(await storeA.markStatusReported(finished.id), true);
    assert.equal((await storeA.listRunsNeedingStatusReport(10)).some((entry) => entry.id === finished.id), false);
    assert.equal((await storeA.queueStats()).statusReports.pending, 2);
    assert.deepEqual(await storeB.listRunsNeedingStatusReport(10), []);

    await assert.rejects(storeA.persist({ ...run, id: randomUUID() }), /duplicate key|unique/i);

    const queueRun = { ...run, id: randomUUID(), delivery: `delivery-queue-${suffix}`, attempts: 0, maxAttempts: 3 };
    await storeA.persist(queueRun);
    const first = await storeA.claimNext();
    assert.equal(first.id, queueRun.id);
    assert.equal(first.status, 'running');
    assert.equal(first.attempts, 1);
    assert.ok(first.leaseExpiresAt);
    assert.equal(first.workerId, 'test-worker-a');
    assert.ok((await storeA.heartbeat(queueRun.id, first)).leaseExpiresAt);

    const deferRun = { ...run, id: randomUUID(), delivery: `delivery-defer-${suffix}`, attempts: 0, maxAttempts: 2 };
    await storeA.persist(deferRun);
    const deferClaim = await storeA.claimNext();
    assert.equal(deferClaim.id, deferRun.id);
    assert.equal(deferClaim.attempts, 1);
    assert.equal(await storeA.defer(deferRun.id, 0, deferClaim), true);
    const deferredRow = await storeA.get(deferRun.id);
    assert.equal(deferredRow.status, 'queued');
    assert.equal(deferredRow.attempts, 0);
    const deferAgain = await storeC.claimNext();
    assert.equal(deferAgain.id, deferRun.id);
    assert.equal(deferAgain.attempts, deferClaim.attempts);
    assert.equal(await storeA.defer(deferRun.id, 0, deferClaim), false);
    deferAgain.status = 'passed';
    deferAgain.finishedAt = new Date().toISOString();
    assert.equal((await storeC.complete(deferAgain)).status, 'passed');

    assert.equal(await storeA.requeue(queueRun.id, 'transient worker failure', 60_000, first), true);
    assert.equal(await storeA.claimNext(), null);
    await admin.query('UPDATE runs SET next_attempt_at = now() WHERE id = $1', [queueRun.id]);
    const second = await storeA.claimNext();
    assert.equal(second.id, queueRun.id);
    assert.equal(second.attempts, 2);
    assert.equal(await storeA.heartbeat(queueRun.id, first), null);
    assert.ok((await storeA.heartbeat(queueRun.id, second)).leaseExpiresAt);

    assert.equal(await storeA.complete({ ...first, status: 'passed', finishedAt: new Date().toISOString() }), null);
    assert.equal(await storeA.requeue(queueRun.id, 'stale worker', 0, first), false);
    const stillRunning = await storeA.get(queueRun.id);
    assert.equal(stillRunning.status, 'running');
    assert.equal(stillRunning.attempts, 2);

    await admin.query("UPDATE runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [queueRun.id]);
    const recovered = await storeA.recoverExpiredLeases();
    assert.ok(recovered.some((entry) => entry.id === queueRun.id && entry.status === 'queued'));
    const third = await storeA.claimNext();
    assert.equal(third.attempts, 3);
    third.status = 'passed';
    third.finishedAt = new Date().toISOString();
    const completedThird = await storeA.complete(third);
    assert.equal(completedThird.status, 'passed');
    assert.equal(completedThird.completionAttempt, 3);
    const retriedCompletion = await storeA.complete(third);
    assert.equal(retriedCompletion.status, 'passed');
    assert.equal(retriedCompletion.completionAttempt, 3);
    assert.equal(await storeA.recordStatusReportFailure(completedThird.id), true);
    assert.equal((await storeA.get(completedThird.id)).statusReportAttempts, 1);
    assert.equal(await storeA.markStatusReported(completedThird.id), true);
    assert.ok((await storeA.get(completedThird.id)).statusReportedAt);
    assert.equal(await storeA.complete({ ...first, status: 'passed', finishedAt: new Date().toISOString() }), null);
    assert.equal(await storeA.claimNext(), null);

    const deadRun = {
      ...run,
      id: randomUUID(),
      status: 'failed',
      delivery: `delivery-dead-${suffix}`,
      finishedAt: new Date().toISOString(),
      error: 'smoke failed',
    };
    await storeA.persist(deadRun);
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      assert.equal(await storeA.recordStatusReportFailure(deadRun.id, `HTTP ${500 + attempt}`), true);
    }
    let deadRow = await storeA.get(deadRun.id);
    assert.equal(deadRow.statusReportAttempts, 4);
    assert.equal(deadRow.statusReportDeadLetteredAt, undefined);
    assert.ok((await storeA.listRunsNeedingStatusReport(10)).some((entry) => entry.id === deadRun.id));
    assert.equal(await storeA.recordStatusReportFailure(deadRun.id, 'HTTP 504'), true);
    deadRow = await storeA.get(deadRun.id);
    assert.equal(deadRow.statusReportAttempts, 5);
    assert.ok(deadRow.statusReportDeadLetteredAt);
    assert.equal(deadRow.statusReportLastError, 'HTTP 504');
    assert.equal((await storeA.listRunsNeedingStatusReport(10)).some((entry) => entry.id === deadRun.id), false);
    assert.deepEqual((await storeA.listStatusReportDeadLetters(10)).map((entry) => entry.id), [deadRun.id]);
    assert.deepEqual(await storeB.listStatusReportDeadLetters(10), []);
    assert.ok((await storeA.queueStats()).statusReports.exhausted >= 1);
    assert.equal(await storeB.retryStatusReport(deadRun.id), false);
    assert.equal(await storeA.retryStatusReport(deadRun.id), true);
    deadRow = await storeA.get(deadRun.id);
    assert.equal(deadRow.statusReportAttempts, undefined);
    assert.equal(deadRow.statusReportDeadLetteredAt, undefined);
    assert.equal(deadRow.statusReportLastError, undefined);
    assert.equal(await storeA.retryStatusReport(deadRun.id), false);
    assert.equal(await storeA.markStatusReported(deadRun.id), true);
    assert.equal((await storeA.queueStats()).statusReports.exhausted, 0);

    await storeA.recordAudit({ operation: 'artifact.download', resourceType: 'artifact', resourceId: run.id, outcome: 'succeeded', requestId: 'audit_req_0001', detail: { name: 'trace.zip' } });
    await storeB.recordAudit({ operation: 'run.create', resourceType: 'run', resourceId: runB.id, outcome: 'accepted' });
    const auditsA = await storeA.listAuditEvents(10);
    assert.equal(auditsA.length, 1);
    assert.equal(auditsA[0].operation, 'artifact.download');
    assert.equal(auditsA[0].resourceType, 'artifact');
    assert.equal(auditsA[0].resourceId, run.id);
    assert.equal(auditsA[0].outcome, 'succeeded');
    assert.equal(auditsA[0].requestId, 'audit_req_0001');
    assert.deepEqual(auditsA[0].detail, { name: 'trace.zip' });
    assert.ok(auditsA[0].createdAt);
    assert.deepEqual((await storeB.listAuditEvents(10)).map((event) => event.operation), ['run.create']);
    const adminAudit = await admin.query('SELECT tenant_id, operation FROM audit_events WHERE tenant_id = $1', [tenantA]);
    assert.deepEqual(adminAudit.rows, [{ tenant_id: tenantA, operation: 'artifact.download' }]);
    await assert.rejects(storeA.recordAudit({ operation: 'run.create', resourceType: 'run', outcome: 'unknown' }), /outcome/);
    await assert.rejects(storeA.recordAudit({ operation: 'Run Create', resourceType: 'run', outcome: 'accepted' }), /operation/);
    await assert.rejects(storeA.recordAudit({ operation: 'run.create', resourceType: 'run', outcome: 'accepted', detail: { value: 'x'.repeat(5000) } }), /detail/);

    const queuedCancel = { ...run, id: randomUUID(), delivery: `delivery-cancel-${suffix}`, attempts: 0, maxAttempts: 2 };
    await storeA.persist(queuedCancel);
    const canceledQueued = await storeA.requestCancel(queuedCancel.id);
    assert.equal(canceledQueued.status, 'canceled');
    assert.ok(canceledQueued.cancelRequestedAt);
    assert.ok(canceledQueued.finishedAt);
    await waitFor(() => notificationsA.includes(queuedCancel.id));
    assert.equal(notificationsB.includes(queuedCancel.id), false);
    assert.equal((await storeA.get(queuedCancel.id)).status, 'canceled');
    assert.equal(await storeA.claimNext(), null);
    assert.equal(await storeA.requestCancel(queuedCancel.id), null);

    const runningCancel = { ...run, id: randomUUID(), delivery: `delivery-cancel-running-${suffix}`, attempts: 0, maxAttempts: 2 };
    await storeA.persist(runningCancel);
    const claimedCancel = await storeA.claimNext();
    assert.equal(claimedCancel.id, runningCancel.id);
    const requested = await storeA.requestCancel(claimedCancel.id);
    assert.equal(requested.status, 'running');
    assert.ok(requested.cancelRequestedAt);
    const heartbeat = await storeA.heartbeat(claimedCancel.id, claimedCancel);
    assert.ok(heartbeat.leaseExpiresAt);
    assert.ok(heartbeat.cancelRequestedAt);
    claimedCancel.status = 'passed';
    claimedCancel.finishedAt = new Date().toISOString();
    const completedCanceled = await storeA.complete(claimedCancel);
    assert.equal(completedCanceled.status, 'canceled');
    assert.equal(completedCanceled.error, 'Canceled');
    assert.equal(completedCanceled.result, undefined);
    assert.equal(await storeA.heartbeat(claimedCancel.id, claimedCancel), null);

    const expiredCancel = { ...run, id: randomUUID(), delivery: `delivery-cancel-expired-${suffix}`, attempts: 0, maxAttempts: 2 };
    await storeA.persist(expiredCancel);
    assert.equal((await storeA.claimNext()).id, expiredCancel.id);
    await storeA.requestCancel(expiredCancel.id);
    await admin.query("UPDATE runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [expiredCancel.id]);
    const recoveredCancel = await storeA.recoverExpiredLeases();
    assert.ok(recoveredCancel.some((entry) => entry.id === expiredCancel.id && entry.status === 'canceled'));

    const auditedCancel = { ...run, id: randomUUID(), delivery: `delivery-audited-cancel-${suffix}`, attempts: 0, maxAttempts: 2 };
    await storeA.persist(auditedCancel);
    const canceledAudited = await storeA.cancelRunWithAudit(auditedCancel.id, { operation: 'run.cancel', resourceType: 'run', resourceId: auditedCancel.id, outcome: 'accepted', requestId: 'audit_req_cancel', detail: { previousStatus: 'queued' } });
    assert.equal(canceledAudited.status, 'canceled');
    assert.ok((await storeA.listAuditEvents(10)).some((event) => event.resourceId === auditedCancel.id && event.operation === 'run.cancel' && event.requestId === 'audit_req_cancel'));

    const rollbackCancel = { ...run, id: randomUUID(), delivery: `delivery-rollback-cancel-${suffix}`, attempts: 0, maxAttempts: 2 };
    await storeA.persist(rollbackCancel);
    await assert.rejects(storeA.cancelRunWithAudit(rollbackCancel.id, { operation: 'run.cancel', resourceType: 'run', outcome: 'bogus' }), /outcome/);
    const rolledBack = await storeA.get(rollbackCancel.id);
    assert.equal(rolledBack.status, 'queued');
    assert.equal(rolledBack.cancelRequestedAt, undefined);

    const auditedRetry = { ...run, id: randomUUID(), status: 'failed', delivery: `delivery-audited-retry-${suffix}`, finishedAt: new Date().toISOString(), error: 'smoke failed' };
    await storeA.persist(auditedRetry);
    for (let attempt = 1; attempt <= 5; attempt += 1) assert.equal(await storeA.recordStatusReportFailure(auditedRetry.id, `HTTP ${500 + attempt}`), true);
    await assert.rejects(storeA.retryStatusReportWithAudit(auditedRetry.id, { operation: 'status_report.retry', resourceType: 'status_report', outcome: 'bogus' }), /outcome/);
    assert.ok((await storeA.get(auditedRetry.id)).statusReportDeadLetteredAt);
    assert.equal(await storeA.retryStatusReportWithAudit(auditedRetry.id, { operation: 'status_report.retry', resourceType: 'status_report', resourceId: auditedRetry.id, outcome: 'accepted', requestId: 'audit_req_retry' }), true);
    assert.equal((await storeA.get(auditedRetry.id)).statusReportDeadLetteredAt, undefined);
    assert.ok((await storeA.listAuditEvents(10)).some((event) => event.resourceId === auditedRetry.id && event.operation === 'status_report.retry'));
  } finally {
    stopNotificationsA?.();
    stopNotificationsB?.();
    for (const tenant of [tenantA, tenantB]) await clearTenant(admin, tenant);
    await storeA.close();
    await storeB.close();
    await storeC.close();
    await admin.end();
  }
});

test('postgres app role enforces tenant RLS without superuser bypass', { skip: databaseUrl ? false : 'TEST_DATABASE_URL not set' }, async () => {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`.replace(/[^a-z0-9]/g, '');
  const admin = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  await applyMigrations(admin, { logger: { log() {} } });
  const tenantA = `rls-a-${suffix}`;
  const tenantB = `rls-b-${suffix}`;
  const role = `agnos_rls_${suffix}`;
  const password = randomBytes(24).toString('base64url');
  let appUrl;
  let appClient;
  let storeA;
  let storeB;
  try {
    await applyMigrations(admin, { logger: { log() {} } });
    const setup = await admin.connect();
    try {
      await ensureAppRole(setup, { role, password });
    } finally {
      setup.release();
    }
    const attributes = await admin.query(
      'SELECT rolsuper, rolbypassrls, rolinherit, rolcreaterole, rolcreatedb, rolreplication FROM pg_roles WHERE rolname = $1',
      [role],
    );
    assert.deepEqual(attributes.rows[0], {
      rolsuper: false,
      rolbypassrls: false,
      rolinherit: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolreplication: false,
    });
    const grants = await admin.query(
      "SELECT privilege_type FROM information_schema.role_table_grants WHERE grantee = $1 AND table_schema = 'public' AND table_name = 'runs' ORDER BY privilege_type",
      [role],
    );
    assert.deepEqual(grants.rows, [{ privilege_type: 'INSERT' }, { privilege_type: 'SELECT' }, { privilege_type: 'UPDATE' }]);
    const auditGrants = await admin.query(
      "SELECT privilege_type FROM information_schema.role_table_grants WHERE grantee = $1 AND table_schema = 'public' AND table_name = 'audit_events' ORDER BY privilege_type",
      [role],
    );
    assert.deepEqual(auditGrants.rows, [{ privilege_type: 'INSERT' }, { privilege_type: 'SELECT' }]);
    const deliveryGrants = await admin.query(
      "SELECT privilege_type FROM information_schema.role_table_grants WHERE grantee = $1 AND table_schema = 'public' AND table_name = 'webhook_deliveries' ORDER BY privilege_type",
      [role],
    );
    assert.deepEqual(deliveryGrants.rows, [{ privilege_type: 'DELETE' }, { privilege_type: 'INSERT' }, { privilege_type: 'SELECT' }]);

    appUrl = new URL(databaseUrl);
    appUrl.username = role;
    appUrl.password = password;
    const connectionString = appUrl.toString();
    storeA = createPostgresStore({ connectionString, tenantId: tenantA, max: 2, workerId: 'rls-worker-a', logger: { error() {} } });
    storeB = createPostgresStore({ connectionString, tenantId: tenantB, max: 2, workerId: 'rls-worker-b', logger: { error() {} } });
    assert.deepEqual(await storeA.assertSafeRole(), { role });
    const deliveryId = `webhook-delivery-${suffix}`;
    assert.equal(await storeA.seenDeliveryId(deliveryId), true);
    assert.equal(await storeA.seenDeliveryId(deliveryId), false);
    assert.equal(await storeB.seenDeliveryId(deliveryId), true);
    await admin.query('ALTER TABLE runs NO FORCE ROW LEVEL SECURITY');
    try {
      await assert.rejects(storeA.assertSafeRole(), /runs is missing FORCE ROW LEVEL SECURITY/);
    } finally {
      await admin.query('ALTER TABLE runs FORCE ROW LEVEL SECURITY');
    }
    await admin.query('ALTER TABLE webhook_deliveries NO FORCE ROW LEVEL SECURITY');
    try {
      await assert.rejects(storeA.assertSafeRole(), /webhook_deliveries is missing FORCE ROW LEVEL SECURITY/);
    } finally {
      await admin.query('ALTER TABLE webhook_deliveries FORCE ROW LEVEL SECURITY');
    }
    const runA = { id: randomUUID(), suite: 'smoke', status: 'queued', createdAt: new Date().toISOString(), artifacts: [], attempts: 0, maxAttempts: 2 };
    await storeA.persist(runA);
    await storeB.persist({ ...runA, id: randomUUID() });

    const claimed = await storeA.claimNext();
    assert.equal(claimed.id, runA.id);
    claimed.status = 'passed';
    claimed.finishedAt = new Date().toISOString();
    assert.equal((await storeA.complete(claimed)).status, 'passed');

    appClient = new pg.Client({ connectionString });
    await appClient.connect();
    await appClient.query('BEGIN');
    await appClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
    const visible = await appClient.query('SELECT tenant_id FROM runs');
    assert.deepEqual(visible.rows, [{ tenant_id: tenantA }]);
    await assert.rejects(
      appClient.query(
        "INSERT INTO runs (id, tenant_id, suite, status, created_at) VALUES ($1, $2, 'smoke', 'queued', now())",
        [randomUUID(), tenantB],
      ),
      /row-level security/,
    );
    await appClient.query('ROLLBACK');

    await appClient.query('BEGIN');
    const unscoped = await appClient.query('SELECT count(*)::int AS count FROM runs');
    assert.equal(unscoped.rows[0].count, 0);
    await appClient.query('ROLLBACK');

    await storeA.recordAudit({ operation: 'run.create', resourceType: 'run', resourceId: runA.id, outcome: 'accepted' });
    const tenantAudit = await storeA.listAuditEvents(10);
    assert.equal(tenantAudit.length, 1);
    assert.equal(tenantAudit[0].resourceId, runA.id);
    assert.deepEqual(await storeB.listAuditEvents(10), []);
    await assert.rejects(storeA.recordAudit({ operation: 'run.create', resourceType: 'run', resourceId: runA.id, outcome: 'accepted', detail: { value: 'x'.repeat(5000) } }), /detail/);
    await appClient.query('BEGIN');
    await assert.rejects(
      appClient.query(
        'INSERT INTO audit_events (id, tenant_id, operation, resource_type, outcome) VALUES ($1, $2, $3, $4, $5)',
        [randomUUID(), tenantB, 'run.create', 'run', 'accepted'],
      ),
      /row-level security/,
    );
    await appClient.query('ROLLBACK');
  } finally {
    await appClient?.end().catch(() => {});
    await storeA?.close().catch(() => {});
    await storeB?.close().catch(() => {});
    for (const tenant of [tenantA, tenantB]) await clearTenant(admin, tenant).catch(() => {});
    await admin.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
    await admin.end();
  }

});
