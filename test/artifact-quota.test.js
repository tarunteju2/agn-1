import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const quotaModule = await import('../src/artifact-quota.js');
const { enforceArtifactQuota, safeRunDir } = quotaModule;

function withEnv(overrides, fn) {
  const saved = {};
  for (const [key, value] of Object.entries(overrides)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  return Promise.resolve(fn()).finally(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test('file over per-file limit is deleted and rejected', async () => {
  await withEnv({ ARTIFACT_MAX_FILE_BYTES: '10', ARTIFACT_MAX_RUN_BYTES: '100' }, async () => {
    // Re-import to pick up env-derived limits.
    const mod = await import(`../src/artifact-quota.js?test=${Date.now()}`);
    const root = await mkdtemp(join(tmpdir(), 'quota-test-'));
    try {
      const runDir = join(root, 'run-1');
      await mkdir(runDir, { recursive: true });
      await writeFile(join(runDir, 'big.bin'), Buffer.alloc(11));
      const result = await mod.enforceArtifactQuota(root, 'run-1', 'big.bin');
      assert.equal(result.kept, false);
      assert.equal(result.reason, 'file_over_limit');
      await assert.rejects(() => readFileMissing(join(runDir, 'big.bin')));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

async function readFileMissing(path) {
  const { readFile } = await import('node:fs/promises');
  return readFile(path);
}

test('file within limits is kept', async () => {
  await withEnv({ ARTIFACT_MAX_FILE_BYTES: '10', ARTIFACT_MAX_RUN_BYTES: '100' }, async () => {
    const mod = await import(`../src/artifact-quota.js?test=${Date.now()}`);
    const root = await mkdtemp(join(tmpdir(), 'quota-test-'));
    try {
      await mkdir(join(root, 'run-2'), { recursive: true });
      await writeFile(join(root, 'run-2', 'small.txt'), 'abc');
      const result = await mod.enforceArtifactQuota(root, 'run-2', 'small.txt');
      assert.deepEqual(result, { kept: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

test('run over aggregate budget: new file deleted, existing files untouched', async () => {
  await withEnv({ ARTIFACT_MAX_FILE_BYTES: '50', ARTIFACT_MAX_RUN_BYTES: '20' }, async () => {
    const mod = await import(`../src/artifact-quota.js?test=${Date.now()}`);
    const root = await mkdtemp(join(tmpdir(), 'quota-test-'));
    try {
      const runDir = join(root, 'run-3');
      await mkdir(runDir, { recursive: true });
      await writeFile(join(runDir, 'a.bin'), Buffer.alloc(15));
      await writeFile(join(runDir, 'b.bin'), Buffer.alloc(10));
      const result = await mod.enforceArtifactQuota(root, 'run-3', 'b.bin');
      assert.equal(result.kept, false);
      assert.equal(result.reason, 'run_over_budget');
      const names = (await readdir(runDir)).sort();
      assert.deepEqual(names, ['a.bin']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

test('path traversal in runId or filename rejected', async () => {
  const root = await mkdtemp(join(tmpdir(), 'quota-test-'));
  try {
    assert.throws(() => safeRunDir(root, '../escape'), /Path traversal/);
    await assert.rejects(() => enforceArtifactQuota(root, 'run-4', '../other/secret.txt'), /Path traversal/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('invalid env values rejected', async () => {
  await withEnv({ ARTIFACT_MAX_FILE_BYTES: 'abc' }, async () => {
    await assert.rejects(() => import(`../src/artifact-quota.js?test=${Date.now()}`), /Invalid ARTIFACT_MAX_FILE_BYTES/);
  });
  await withEnv({ ARTIFACT_MAX_RUN_BYTES: '0' }, async () => {
    await assert.rejects(() => import(`../src/artifact-quota.js?test=${Date.now()}-run`), /Invalid ARTIFACT_MAX_RUN_BYTES/);
  });
});
