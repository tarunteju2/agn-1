import { stat, readdir, unlink } from 'node:fs/promises';
import { resolve, sep, join } from 'node:path';

function envBytes(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0 || value > Number.MAX_SAFE_INTEGER) {
    throw new Error(`Invalid ${name}: ${raw}`);
  }
  return value;
}

// Per-file artifact size limit: 50 MB.
export const MAX_ARTIFACT_FILE_BYTES = envBytes('ARTIFACT_MAX_FILE_BYTES', 50 * 1024 * 1024);
// Per-run cumulative artifact size budget: 200 MB.
export const MAX_ARTIFACT_RUN_BYTES = envBytes('ARTIFACT_MAX_RUN_BYTES', 200 * 1024 * 1024);

export function safeRunDir(root, runId) {
  const dir = resolve(root, runId);
  if (dir !== root && !dir.startsWith(root + sep)) {
    throw new Error('Path traversal detected');
  }
  return dir;
}

async function fileSize(path) {
  try {
    const s = await stat(path);
    return s.isFile() ? s.size : 0;
  } catch {
    return 0;
  }
}

export async function enforceArtifactQuota(artifactDir, runId, filename) {
  const runDir = safeRunDir(artifactDir, runId);
  const filePath = resolve(runDir, filename);
  if (filePath !== runDir && !filePath.startsWith(runDir + sep)) {
    throw new Error('Path traversal detected');
  }
  const size = await fileSize(filePath);
  if (size > MAX_ARTIFACT_FILE_BYTES) {
    await unlink(filePath).catch(() => {});
    return { kept: false, reason: 'file_over_limit' };
  }
  let total = 0;
  for (const entry of await readdir(runDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    total += await fileSize(join(runDir, entry.name));
  }
  if (total > MAX_ARTIFACT_RUN_BYTES) {
    // Reject this upload; leave previously accepted files untouched.
    await unlink(filePath).catch(() => {});
    return { kept: false, reason: 'run_over_budget' };
  }
  return { kept: true };
}
