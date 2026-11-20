import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { applyMigrations } from '../src/migrations.js';

function fakePool() {
  const state = { rows: [], queries: [], released: false };
  const client = {
    async query(sql, params) {
      state.queries.push([sql, params]);
      if (sql.startsWith('SELECT version, checksum')) return { rows: state.rows };
      return { rows: [], rowCount: 0 };
    },
    release() {
      state.released = true;
    },
  };
  return { pool: { async connect() { return client; } }, state };
}

test('migrations record checksums, skip applied files, and reject drift', async () => {
  const { pool, state } = fakePool();
  const logger = { log() {} };
  await applyMigrations(pool, { logger });
  const inserts = state.queries.filter(([sql]) => sql.startsWith('INSERT INTO schema_migrations'));
  assert.deepEqual(inserts.map(([, params]) => params[0]), ['001-runs', '002-run-cancellation', '003-run-completion-idempotency', '004-run-status-report', '005-status-report-dead-letter', '006-audit-events', '007-run-conversation-context', '008-webhook-deliveries']);
  for (const [, params] of inserts) assert.match(params[1], /^[0-9a-f]{64}$/);
  assert.ok(state.queries.some(([sql]) => sql.startsWith('SELECT pg_advisory_unlock')));
  assert.equal(state.released, true);

  state.queries.length = 0;
  state.rows = inserts.map(([, params]) => ({ version: params[0], checksum: params[1] }));
  await applyMigrations(pool, { logger });
  assert.equal(state.queries.some(([sql]) => sql === 'BEGIN'), false);
  assert.equal(state.queries.some(([sql]) => sql.startsWith('INSERT INTO schema_migrations')), false);

  state.queries.length = 0;
  state.rows = [{ version: inserts[0][1][0], checksum: '0'.repeat(64) }];
  await assert.rejects(applyMigrations(pool, { logger }), /changed after it was applied/);
  assert.equal(state.queries.some(([sql]) => sql === 'BEGIN'), false);
});

test('webhook deliveries migration deduplicates delivery IDs per tenant', async () => {
  const sql = await readFile(new URL('../db/migrations/008-webhook-deliveries.sql', import.meta.url), 'utf8');
  assert.match(sql, /webhook_deliveries/);
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/);
  assert.match(sql, /FORCE ROW LEVEL SECURITY/);
  assert.match(sql, /CREATE POLICY webhook_deliveries_tenant_isolation/);
  assert.match(sql, /UNIQUE \(tenant_id, delivery_id\)/);
});
