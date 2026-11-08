import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pgEnvironment } from './backup-db.js';

const PROTOCOLS = new Set(['postgres:', 'postgresql:']);

export function restoreConfig(env = process.env) {
  const raw = env.RESTORE_DATABASE_URL;
  if (!raw) throw new Error('RESTORE_DATABASE_URL is required');
  const url = new URL(raw);
  if (!PROTOCOLS.has(url.protocol) || !url.hostname) throw new Error('RESTORE_DATABASE_URL must be a PostgreSQL URL');
  if (!env.RESTORE_FILE) throw new Error('RESTORE_FILE is required');
  if (env.RESTORE_CONFIRM !== 'restore') throw new Error('RESTORE_CONFIRM must be set to "restore"');
  return { url, file: resolve(env.RESTORE_FILE) };
}

export async function restoreDatabase({ databaseUrl, file, pgRestore = 'pg_restore', spawnImpl = spawn }) {
  const url = databaseUrl instanceof URL ? databaseUrl : new URL(databaseUrl);
  if (!PROTOCOLS.has(url.protocol) || !url.hostname) throw new Error('RESTORE_DATABASE_URL must be a PostgreSQL URL');
  const info = await stat(file).catch(() => null);
  if (!info || !info.isFile() || info.size === 0) throw new Error('RESTORE_FILE must be a non-empty backup file');
  const database = decodeURIComponent(url.pathname.replace(/^\//, '')) || 'postgres';
  const args = ['--no-owner', '--no-privileges', '--clean', '--if-exists', '--exit-on-error', '--single-transaction', '--dbname', database, file];
  let stderr = '';
  let child;
  try {
    child = spawnImpl(pgRestore, args, { env: pgEnvironment(url), stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (error) {
    throw new Error(`Unable to start pg_restore: ${error.message}`);
  }
  child.stderr?.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-2_000); });
  const code = await new Promise((resolveCode, reject) => {
    child.once('error', reject);
    child.once('close', resolveCode);
  }).catch((error) => {
    throw new Error(`Unable to run pg_restore: ${error.message}`);
  });
  if (code !== 0) throw new Error(`pg_restore failed with exit code ${code}${stderr ? `: ${stderr.trim().slice(-500)}` : ''}`);
  return { file, bytes: info.size };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  try {
    const { url, file } = restoreConfig();
    const result = await restoreDatabase({ databaseUrl: url, file });
    console.log(JSON.stringify({ file: result.file, bytes: result.bytes }));
  } catch (error) {
    console.error(`Restore failed: ${error.message}`);
    process.exitCode = 1;
  }
}
