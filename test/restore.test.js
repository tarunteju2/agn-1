import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { restoreConfig, restoreDatabase } from '../scripts/restore-db.js';

function fakeRestore({ fail = false } = {}) {
  return (command, args, options) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.command = command;
    child.args = args;
    child.options = options;
    setImmediate(() => {
      if (fail) child.stderr.emit('data', 'restore rejected');
      child.emit('close', fail ? 2 : 0);
    });
    return child;
  };
}

test('restore configuration requires an explicit target, file, and confirmation', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agnos-restore-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'agnos.dump');
  await writeFile(file, 'dump-data');
  const config = restoreConfig({
    RESTORE_DATABASE_URL: 'postgres://user:secret@db.example:5433/agnos_drill?sslmode=require',
    RESTORE_FILE: file,
    RESTORE_CONFIRM: 'restore',
  });
  assert.equal(config.url.hostname, 'db.example');
  assert.equal(config.file, file);
  assert.throws(() => restoreConfig({ RESTORE_FILE: file, RESTORE_CONFIRM: 'restore' }), /RESTORE_DATABASE_URL is required/);
  assert.throws(() => restoreConfig({ RESTORE_DATABASE_URL: 'mysql://db/agnos', RESTORE_FILE: file, RESTORE_CONFIRM: 'restore' }), /PostgreSQL/);
  assert.throws(() => restoreConfig({ RESTORE_DATABASE_URL: 'postgres://db/agnos', RESTORE_CONFIRM: 'restore' }), /RESTORE_FILE is required/);
  assert.throws(() => restoreConfig({ RESTORE_DATABASE_URL: 'postgres://db/agnos', RESTORE_FILE: file }), /RESTORE_CONFIRM/);
});

test('restore rejects missing and empty backup files before spawning', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agnos-restore-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const empty = join(directory, 'empty.dump');
  await writeFile(empty, '');
  let spawned = false;
  const spawnImpl = () => { spawned = true; return fakeRestore()(); };
  await assert.rejects(restoreDatabase({ databaseUrl: 'postgres://db/agnos', file: join(directory, 'missing.dump'), spawnImpl }), /non-empty backup file/);
  await assert.rejects(restoreDatabase({ databaseUrl: 'postgres://db/agnos', file: empty, spawnImpl }), /non-empty backup file/);
  assert.equal(spawned, false);
});

test('restore runs pg_restore with safe arguments and credentials in the environment', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agnos-restore-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'agnos.dump');
  await writeFile(file, 'dump-data');
  let invocation;
  const spawnImpl = (command, args, options) => {
    invocation = { command, args, options };
    return fakeRestore()(command, args, options);
  };
  const result = await restoreDatabase({ databaseUrl: new URL('postgres://user:p%40ss@db.example:5433/agnos_drill'), file, spawnImpl });
  assert.deepEqual(result, { file, bytes: 9 });
  assert.equal(invocation.command, 'pg_restore');
  assert.deepEqual(invocation.args, ['--no-owner', '--no-privileges', '--clean', '--if-exists', '--exit-on-error', '--single-transaction', '--dbname', 'agnos_drill', file]);
  assert.equal(invocation.args.some((arg) => arg.includes('p@ss')), false);
  assert.equal(invocation.options.env.PGHOST, 'db.example');
  assert.equal(invocation.options.env.PGUSER, 'user');
  assert.equal(invocation.options.env.PGPASSWORD, 'p@ss');
  assert.equal(invocation.options.env.PGDATABASE, 'agnos_drill');
});

test('restore reports pg_restore failures without claiming success', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agnos-restore-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'agnos.dump');
  await writeFile(file, 'dump-data');
  await assert.rejects(
    restoreDatabase({ databaseUrl: 'postgres://db/agnos', file, spawnImpl: fakeRestore({ fail: true }) }),
    /pg_restore failed with exit code 2: restore rejected/,
  );
});
