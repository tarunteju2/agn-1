import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backupConfig, backupDatabase, pgEnvironment, pruneBackups } from '../scripts/backup-db.js';

function fakeDump({ fail = false, empty = false, mode } = {}) {
  return (command, args) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(async () => {
      const file = args.at(-1);
      if (!empty) {
        await writeFile(file, 'dump-data');
        if (mode !== undefined) await chmod(file, mode);
      }
      if (fail) {
        child.stderr.emit('data', 'connection failed');
        child.emit('close', 2);
        return;
      }
      child.emit('close', 0);
    });
    return child;
  };
}

test('backup configuration validates PostgreSQL URL and retention', () => {
  const config = backupConfig({ BACKUP_DATABASE_URL: 'postgres://user:secret@db.example:5433/agnos?sslmode=require', BACKUP_RETENTION: '3' });
  assert.equal(config.url.hostname, 'db.example');
  assert.equal(config.retention, 3);
  assert.throws(() => backupConfig({}), /required/);
  assert.throws(() => backupConfig({ BACKUP_DATABASE_URL: 'mysql://db/agnos' }), /PostgreSQL/);
  assert.throws(() => backupConfig({ BACKUP_DATABASE_URL: 'postgres://db/agnos', BACKUP_RETENTION: '0' }), /BACKUP_RETENTION/);
});

test('backup environment decodes credentials without putting them in argv', () => {
  const env = pgEnvironment(new URL('postgres://user:p%40ss@db.example:5433/agnos?sslmode=require'));
  assert.equal(env.PGHOST, 'db.example');
  assert.equal(env.PGPORT, '5433');
  assert.equal(env.PGUSER, 'user');
  assert.equal(env.PGPASSWORD, 'p@ss');
  assert.equal(env.PGDATABASE, 'agnos');
  assert.equal(env.PGSSLMODE, 'require');
  const previousPassword = process.env.PGPASSWORD;
  const previousPassfile = process.env.PGPASSFILE;
  process.env.PGPASSWORD = 'ambient-password';
  process.env.PGPASSFILE = '/tmp/ambient.pgpass';
  try {
    const noPassword = pgEnvironment(new URL('postgres://user@db.example/agnos'));
    assert.equal(noPassword.PGPASSWORD, undefined);
    assert.equal(noPassword.PGPASSFILE, undefined);
  } finally {
    if (previousPassword === undefined) delete process.env.PGPASSWORD;
    else process.env.PGPASSWORD = previousPassword;
    if (previousPassfile === undefined) delete process.env.PGPASSFILE;
    else process.env.PGPASSFILE = previousPassfile;
  }
});

test('backup runs pg_dump, validates output, and prunes old files', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agnos-backup-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const old = join(directory, 'agnos-2020-01-01T00-00-00-000Z.dump');
  await writeFile(old, 'old');
  const oldTime = new Date('2020-01-01T00:00:00Z');
  await utimes(old, oldTime, oldTime);
  const result = await backupDatabase({
    databaseUrl: 'postgres://user:secret@db.example/agnos',
    directory,
    retention: 1,
    spawnImpl: fakeDump(),
    logger: { log() {} },
  });
  assert.match(result.file, /agnos-\d{4}-\d{2}-\d{2}T[\d-]+Z\.dump$/);
  assert.equal(result.bytes, 9);
  assert.deepEqual(result.removed, [old]);
  assert.deepEqual(await readdir(directory), [result.file.slice(directory.length + 1)]);
});

test('backup removes partial output when pg_dump fails', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agnos-backup-fail-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await assert.rejects(
    backupDatabase({
      databaseUrl: 'postgres://user:secret@db.example/agnos',
      directory,
      retention: 1,
      spawnImpl: fakeDump({ fail: true }),
      logger: { log() {} },
    }),
    /pg_dump failed with exit code 2: connection failed/,
  );
  assert.deepEqual(await readdir(directory), []);
});

test('backup rejects empty output and does not prune valid backups', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agnos-backup-empty-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await assert.rejects(
    backupDatabase({
      databaseUrl: 'postgres://user:secret@db.example/agnos',
      directory,
      retention: 1,
      spawnImpl: fakeDump({ empty: true }),
      logger: { log() {} },
    }),
    /non-empty backup/,
  );
  assert.deepEqual(await readdir(directory), []);
});

test('backup restricts dump file permissions to the owner', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agnos-backup-mode-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const result = await backupDatabase({
    databaseUrl: 'postgres://user:secret@db.example/agnos',
    directory,
    retention: 1,
    spawnImpl: fakeDump({ mode: 0o644 }),
    logger: { log() {} },
  });
  assert.equal((await stat(result.file)).mode & 0o777, 0o600);
  assert.equal(await readFile(result.file, 'utf8'), 'dump-data');
});

test('pruneBackups ignores unrelated files and missing directories', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agnos-backup-prune-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'notes.txt'), 'keep');
  assert.deepEqual(await pruneBackups(directory, 1), []);
  assert.deepEqual(await readdir(directory), ['notes.txt']);
  assert.deepEqual(await pruneBackups(join(directory, 'missing'), 1), []);
  assert.equal((await stat(join(directory, 'notes.txt'))).isFile(), true);
});
