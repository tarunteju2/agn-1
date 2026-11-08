import pg from 'pg';
import { ensureAppRole } from '../src/db-role.js';

const connectionString = process.env.ADMIN_DATABASE_URL || process.env.DATABASE_URL;
if (!connectionString) throw new Error('ADMIN_DATABASE_URL or DATABASE_URL is required');
const url = new URL(connectionString);
if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname) throw new Error('Database URL must be a PostgreSQL URL');
const password = process.env.APP_DATABASE_PASSWORD;
if (!password) throw new Error('APP_DATABASE_PASSWORD is required');
const pool = new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 5_000 });
const client = await pool.connect();
try {
  await ensureAppRole(client, { password });
  console.log('Agnos application role ready');
} finally {
  client.release();
  await pool.end();
}
