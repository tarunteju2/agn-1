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
  assert.deepEqual(inserts.map(([, params]) => params[0]), ['001-runs', '002-run-cancellation', '003-run-completion-idempotency', '004-run-status-report', '005-status-report-dead-letter', '006-audit-events', '007-run-conversation-context', '008-webhook-deliveries', '009-run-delivery-length', '010-tenants', '011-api-principal-lookups', '012-tenant-runtime-grants']);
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

test('run delivery migration bounds persisted delivery IDs', async () => {
  const sql = await readFile(new URL('../db/migrations/009-run-delivery-length.sql', import.meta.url), 'utf8');
  assert.match(sql, /runs_delivery_length_check/);
  assert.match(sql, /delivery IS NULL OR char_length\(delivery\) BETWEEN 1 AND 100/);
  assert.match(sql, /DROP CONSTRAINT IF EXISTS runs_delivery_length_check/);
});

test('API principal lookup migration pins security-definer surface', async () => {
  const sql = await readFile(new URL('../db/migrations/011-api-principal-lookups.sql', import.meta.url), 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS api_principals/);
  assert.match(sql, /token_digest bytea NOT NULL UNIQUE CHECK \(octet_length\(token_digest\) = 32\)/);
  assert.match(sql, /ALTER TABLE api_principals ENABLE ROW LEVEL SECURITY/);
  assert.match(sql, /ALTER TABLE api_principals FORCE ROW LEVEL SECURITY/);
  assert.match(sql, /CREATE POLICY api_principals_tenant_isolation ON api_principals/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.lookup_api_principal\(p_token_digest bytea\)/);
  assert.match(sql, /SECURITY DEFINER\s+SET search_path = pg_catalog, public/);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.lookup_api_principal\(bytea\) FROM PUBLIC/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.lookup_api_principal\(bytea\) TO agn_app/);
  assert.match(sql, /TODO: Set role-level statement_timeout separately for API \(30s\) and/);
});

test('tenant runtime grants migration covers both runtime role spellings without tenant delete access', async () => {
  const sql = await readFile(new URL('../db/migrations/012-tenant-runtime-grants.sql', import.meta.url), 'utf8');
  assert.match(sql, /REVOKE ALL PRIVILEGES ON TABLE public\.tenants FROM PUBLIC/);
  assert.match(sql, /ARRAY\['agnos_app', 'agn_app'\]/);
  assert.match(sql, /GRANT USAGE ON SCHEMA public TO %I/);
  assert.match(sql, /REVOKE ALL PRIVILEGES ON TABLE public\.tenants FROM %I/);
  assert.match(sql, /GRANT SELECT, INSERT, UPDATE ON TABLE public\.tenants TO %I/);
  assert.doesNotMatch(sql, /GRANT [^;]*DELETE[^;]* ON TABLE public\.tenants/);
  assert.match(sql, /REVOKE ALL PRIVILEGES ON TABLE public\.api_principals FROM %I/);
  assert.doesNotMatch(sql, /GRANT [^;]* ON TABLE public\.api_principals TO/);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.lookup_api_principal\(bytea\) FROM %I/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.lookup_api_principal\(bytea\) TO %I/);
});
