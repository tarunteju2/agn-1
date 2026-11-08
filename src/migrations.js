import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';

const migrationDir = new URL('../db/migrations/', import.meta.url);
const migrationFile = /^\d{3}-[a-z0-9][a-z0-9-]*\.sql$/;
const lockName = 'agnos_schema_migrations';

export async function applyMigrations(pool, { logger = console } = {}) {
  const files = (await readdir(migrationDir)).filter((name) => migrationFile.test(name)).sort();
  if (files.length === 0) throw new Error('No migrations found');
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [lockName]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY,
      checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const { rows } = await client.query('SELECT version, checksum FROM schema_migrations');
    const applied = new Map(rows.map((row) => [row.version, row.checksum]));
    for (const file of files) {
      const version = file.slice(0, -4);
      const sql = await readFile(new URL(file, migrationDir), 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');
      const previous = applied.get(version);
      if (previous) {
        if (previous !== checksum) throw new Error(`Migration ${version} changed after it was applied`);
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)', [version, checksum]);
        await client.query('COMMIT');
        logger.log(`Applied migration ${version}`);
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtext($1))', [lockName]).catch(() => {});
    client.release();
  }
}
