import { spawn } from 'node:child_process';
import { chmod, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const PROTOCOLS = new Set(['postgres:', 'postgresql:']);
const BACKUP_FILE = /^agnos-\d{4}-\d{2}-\d{2}T[\d-]+Z\.dump$/;

export function backupConfig(env = process.env) {
  const raw = env.BACKUP_DATABASE_URL || env.ADMIN_DATABASE_URL;
  if (!raw) throw new Error('BACKUP_DATABASE_URL or ADMIN_DATABASE_URL is required');
  const url = new URL(raw);
  if (!PROTOCOLS.has(url.protocol) || !url.hostname) throw new Error('BACKUP_DATABASE_URL must be a PostgreSQL URL');
  const retention = Number(env.BACKUP_RETENTION ?? 7);
  if (!Number.isSafeInteger(retention) || retention < 1 || retention > 100) throw new Error('BACKUP_RETENTION must be an integer from 1 to 100');
  return { url, directory: resolve(env.BACKUP_DIR || './data/backups'), retention };
}

export function pgEnvironment(url) {
  const env = { ...process.env };
  env.PGHOST = url.hostname;
  if (url.port) env.PGPORT = url.port;
  env.PGUSER = decodeURIComponent(url.username);
  env.PGDATABASE = decodeURIComponent(url.pathname.replace(/^\//, '')) || 'postgres';
  delete env.PGSERVICE;
  delete env.PGPASSFILE;
  if (url.password) env.PGPASSWORD = decodeURIComponent(url.password);
  else delete env.PGPASSWORD;
  const sslmode = url.searchParams.get('sslmode');
  if (sslmode) env.PGSSLMODE = sslmode;
  else delete env.PGSSLMODE;
  return env;
}

export async function pruneBackups(directory, retention) {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !BACKUP_FILE.test(entry.name)) continue;
    const path = join(directory, entry.name);
    const info = await stat(path);
    files.push({ path, mtime: info.mtimeMs });
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const removed = [];
  for (const entry of files.slice(retention)) {
    await rm(entry.path, { force: true });
    removed.push(entry.path);
  }
  return removed;
}

export async function backupDatabase({ databaseUrl, directory, retention = 7, pgDump = 'pg_dump', spawnImpl = spawn, now = Date.now(), logger = console }) {
  const url = databaseUrl instanceof URL ? databaseUrl : new URL(databaseUrl);
  if (!PROTOCOLS.has(url.protocol) || !url.hostname) throw new Error('BACKUP_DATABASE_URL must be a PostgreSQL URL');
  if (!Number.isSafeInteger(retention) || retention < 1 || retention > 100) throw new Error('BACKUP_RETENTION must be an integer from 1 to 100');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  const file = join(directory, `agnos-${stamp}.dump`);
  const args = ['--format=custom', '--no-owner', '--no-privileges', '--file', file];
  let stderr = '';
  let child;
  try {
    child = spawnImpl(pgDump, args, { env: pgEnvironment(url), stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (error) {
    throw new Error(`Unable to start pg_dump: ${error.message}`);
  }
  child.stderr?.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-2_000); });
  const code = await new Promise((resolveCode, reject) => {
    child.once('error', reject);
    child.once('close', resolveCode);
  }).catch((error) => {
    throw new Error(`Unable to run pg_dump: ${error.message}`);
  });
  if (code !== 0) {
    await rm(file, { force: true });
    throw new Error(`pg_dump failed with exit code ${code}${stderr ? `: ${stderr.trim().slice(-500)}` : ''}`);
  }
  const info = await stat(file).catch(() => null);
  if (!info || !info.isFile() || info.size === 0) {
    await rm(file, { force: true });
    throw new Error('pg_dump did not produce a non-empty backup file');
  }
  try {
    await chmod(file, 0o600);
  } catch (error) {
    await rm(file, { force: true });
    throw new Error(`Unable to secure backup file permissions: ${error.message}`);
  }
  const removed = await pruneBackups(directory, retention);
  for (const path of removed) logger.log(`Removed old backup: ${path}`);
  return { file, bytes: info.size, removed };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  try {
    const { url, directory, retention } = backupConfig();
    const result = await backupDatabase({ databaseUrl: url, directory, retention });
    console.log(JSON.stringify({ file: result.file, bytes: result.bytes, removed: result.removed.length }));
  } catch (error) {
    console.error(`Backup failed: ${error.message}`);
    process.exitCode = 1;
  }
}
