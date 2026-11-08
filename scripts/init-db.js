import pg from 'pg';
import { applyMigrations } from '../src/migrations.js';

const connectionString = process.env.ADMIN_DATABASE_URL || process.env.DATABASE_URL;
if (!connectionString) throw new Error('ADMIN_DATABASE_URL or DATABASE_URL is required');
const url = new URL(connectionString);
if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname) throw new Error('Database URL must be a PostgreSQL URL');
const pool = new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 5_000 });
try {
  await applyMigrations(pool);
  console.log('Agnos database schema up to date');
} finally {
  await pool.end();
}
