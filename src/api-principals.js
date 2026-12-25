import pg from 'pg';
import { createHash } from 'node:crypto';

const { Pool } = pg;

const TENANT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PRINCIPAL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLES = new Set(['read-only', 'operator', 'admin']);
const STATUSES = new Set(['active', 'suspended', 'archived']);
const MAX_TOKEN_LENGTH = 4096;

function validateConnectionString(connectionString) {
  if (typeof connectionString !== 'string' || !connectionString.trim()) throw new Error('DATABASE_URL must be a PostgreSQL URL');
  let url;
  try { url = new URL(connectionString); }
  catch { throw new Error('DATABASE_URL must be a PostgreSQL URL'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname) throw new Error('DATABASE_URL must be a PostgreSQL URL');
}

function mapPrincipal(row) {
  if (!row || typeof row !== 'object') throw new Error('API principal lookup returned no claims');
  const { tenant_id: tenantId, principal_id: principalId, principal_role: role, scopes, status } = row;
  if (typeof tenantId !== 'string' || !TENANT.test(tenantId)) throw new Error('API principal lookup returned an invalid tenant');
  if (typeof principalId !== 'string' || !PRINCIPAL_ID.test(principalId)) throw new Error('API principal lookup returned an invalid principal ID');
  if (typeof role !== 'string' || !ROLES.has(role)) throw new Error('API principal lookup returned an invalid role');
  if (!Array.isArray(scopes) || scopes.some((scope) => typeof scope !== 'string')) throw new Error('API principal lookup returned invalid scopes');
  if (typeof status !== 'string' || !STATUSES.has(status)) throw new Error('API principal lookup returned an invalid tenant status');
  return { tenantId, principalId, role, scopes: [...scopes], status };
}

/**
 * Pre-authentication bearer principal resolver.
 *
 * The lookup hashes the presented token locally and delegates to the narrowly
 * scoped SECURITY DEFINER function. No token material or lookup result is
 * cached, so revocation, expiry, and tenant suspension take effect on the next
 * request.
 */
export function createApiPrincipalResolver({ connectionString, max = 3, connectionTimeoutMs = 5_000, statementTimeoutMs = 5_000, idleTimeoutMs = 30_000, logger = console }) {
  validateConnectionString(connectionString);
  const pool = new Pool({
    connectionString,
    max,
    connectionTimeoutMillis: connectionTimeoutMs,
    idleTimeoutMillis: idleTimeoutMs,
    statement_timeout: statementTimeoutMs,
    query_timeout: statementTimeoutMs,
    application_name: 'agnos-api-principals',
  });
  pool.on('error', (error) => logger.error(error));

  return {
    async close() {
      await pool.end();
    },

    async resolve(token) {
      if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) return null;
      const digest = createHash('sha256').update(token).digest();
      const { rows } = await pool.query(
        `SELECT tenant_id, principal_id, principal_role, scopes, status
           FROM public.lookup_api_principal($1)`,
        [digest],
      );
      if (rows.length === 0) return null;
      if (rows.length !== 1) throw new Error('API principal lookup returned multiple claims');
      return mapPrincipal(rows[0]);
    },
  };
}
