import pg from 'pg';
import { randomUUID } from 'node:crypto';

const { Pool } = pg;

const TENANT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const STATUSES = new Set(['active', 'suspended', 'archived']);
const TIERS = new Set(['default', 'enterprise']);
const COLUMNS = `id, display_name, status, tier, max_queued_runs, api_requests_per_minute,
  artifact_retention_days, created_at, updated_at`;

function toIso(value) {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toTenant(row) {
  const tenant = {
    id: row.id,
    displayName: row.display_name,
    status: row.status,
    tier: row.tier,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
  if (row.max_queued_runs !== null) tenant.maxQueuedRuns = row.max_queued_runs;
  if (row.api_requests_per_minute !== null) tenant.apiRequestsPerMinute = row.api_requests_per_minute;
  if (row.artifact_retention_days !== null) tenant.artifactRetentionDays = row.artifact_retention_days;
  return tenant;
}

function positiveOrNull(value, name, max = 2_147_483_647) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`${name} must be a positive integer`);
  return value;
}

/**
 * Tenant registry backed by the `tenants` table.
 *
 * Runs on its own pool without `app.tenant_id` set: the registry is the one
 * table pre-authentication code must read across every tenant, so it is
 * deliberately outside the tenant RLS perimeter.
 */
export function createTenantRegistry({ connectionString, max = 3, connectionTimeoutMs = 5_000, statementTimeoutMs = 15_000, idleTimeoutMs = 30_000, logger = console }) {
  const url = new URL(connectionString);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname) throw new Error('DATABASE_URL must be a PostgreSQL URL');
  const pool = new Pool({
    connectionString,
    max,
    connectionTimeoutMillis: connectionTimeoutMs,
    idleTimeoutMillis: idleTimeoutMs,
    statement_timeout: statementTimeoutMs,
    query_timeout: statementTimeoutMs,
    application_name: 'agnos-tenant-registry',
  });
  pool.on('error', (error) => logger.error(error));

  return {
    async close() {
      await pool.end();
    },

    async list({ status } = {}) {
      if (status !== undefined && !STATUSES.has(status)) throw new Error('Tenant status filter is invalid');
      const { rows } = status
        ? await pool.query(`SELECT ${COLUMNS} FROM tenants WHERE status = $1 ORDER BY created_at ASC, id ASC`, [status])
        : await pool.query(`SELECT ${COLUMNS} FROM tenants ORDER BY created_at ASC, id ASC`);
      return rows.map(toTenant);
    },

    async get(id) {
      if (typeof id !== 'string' || !TENANT.test(id)) throw new Error('Tenant ID is invalid');
      const { rows } = await pool.query(`SELECT ${COLUMNS} FROM tenants WHERE id = $1`, [id]);
      return rows.length === 0 ? null : toTenant(rows[0]);
    },

    async create({ id, displayName, status = 'active', tier = 'default', maxQueuedRuns, apiRequestsPerMinute, artifactRetentionDays } = {}) {
      if (typeof id !== 'string' || !TENANT.test(id)) throw new Error('Tenant ID must be 1-64 alphanumeric, underscore, or hyphen characters');
      if (typeof displayName !== 'string' || !displayName.trim() || displayName.length > 128) throw new Error('Tenant display name must be 1-128 characters');
      if (!STATUSES.has(status)) throw new Error('Tenant status must be active, suspended, or archived');
      if (!TIERS.has(tier)) throw new Error('Tenant tier must be default or enterprise');
      const { rows } = await pool.query(
        `INSERT INTO tenants (id, display_name, status, tier, max_queued_runs, api_requests_per_minute, artifact_retention_days)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO NOTHING
         RETURNING ${COLUMNS}`,
        [id, displayName.trim(), status, tier,
          positiveOrNull(maxQueuedRuns, 'Tenant max queued runs', 10_000),
          positiveOrNull(apiRequestsPerMinute, 'Tenant API requests per minute', 100_000),
          positiveOrNull(artifactRetentionDays, 'Tenant artifact retention days', 3_650)],
      );
      return rows.length === 0 ? null : toTenant(rows[0]);
    },

    async update(id, patch = {}) {
      if (typeof id !== 'string' || !TENANT.test(id)) throw new Error('Tenant ID is invalid');
      const assignments = [];
      const values = [id];
      const set = (column, value) => {
        values.push(value);
        assignments.push(`${column} = $${values.length}`);
      };
      if (patch.displayName !== undefined) {
        if (typeof patch.displayName !== 'string' || !patch.displayName.trim() || patch.displayName.length > 128) throw new Error('Tenant display name must be 1-128 characters');
        set('display_name', patch.displayName.trim());
      }
      if (patch.status !== undefined) {
        if (!STATUSES.has(patch.status)) throw new Error('Tenant status must be active, suspended, or archived');
        set('status', patch.status);
      }
      if (patch.tier !== undefined) {
        if (!TIERS.has(patch.tier)) throw new Error('Tenant tier must be default or enterprise');
        set('tier', patch.tier);
      }
      if (patch.maxQueuedRuns !== undefined) set('max_queued_runs', positiveOrNull(patch.maxQueuedRuns, 'Tenant max queued runs', 10_000));
      if (patch.apiRequestsPerMinute !== undefined) set('api_requests_per_minute', positiveOrNull(patch.apiRequestsPerMinute, 'Tenant API requests per minute', 100_000));
      if (patch.artifactRetentionDays !== undefined) set('artifact_retention_days', positiveOrNull(patch.artifactRetentionDays, 'Tenant artifact retention days', 3_650));
      if (assignments.length === 0) return this.get(id);
      const { rows } = await pool.query(
        `UPDATE tenants SET ${assignments.join(', ')} WHERE id = $1 RETURNING ${COLUMNS}`,
        values,
      );
      return rows.length === 0 ? null : toTenant(rows[0]);
    },

    /**
     * Seed tenants discovered in static configuration.
     *
     * Static config stays the bootstrap input while the registry becomes the
     * runtime source of truth: create-only, so operator edits in the database
     * are never clobbered by a restart.
     */
    async seed(ids) {
      const seeded = [];
      for (const id of [...new Set(ids)]) {
        const tenant = await this.create({ id, displayName: id });
        if (tenant) seeded.push(tenant);
      }
      return seeded;
    },
  };
}

export function newTenantId() {
  return randomUUID();
}
