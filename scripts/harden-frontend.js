#!/usr/bin/env node
/**
 * Hardens the built browser bundle (`public/client.js`) with BLA
 * ("Blind LLM Agents", `bla-agents`) so inspecting the console bundle costs an
 * automated reverse-engineering agent far more tokens than reading it did before.
 *
 * Runs after `npm run build:frontend`. Writes in place, refuses to harden an
 * already-hardened bundle, and restores the original bytes if BLA's own
 * verification fails. See docs/reverse-engineering-hardening.md.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const BUNDLE_PATH = join(REPO_ROOT, 'public', 'client.js');
export const BLA_VERSION = '3.13.1';
export const DEFAULT_INTENSITY = 'balanced';
export const DEFAULT_SEED = 'agnos-console-v1';
export const INTENSITIES = ['stealth', 'balanced', 'maximum', 'bankrupt'];

// BLA injects a seeded interlock corpus preamble; its presence means the file
// already went through `protect` and must not be hardened a second time.
const HARDENED_MARKER = /var _interlockSafetyCorpus_/;

export function isHardened(source) {
  return HARDENED_MARKER.test(source);
}

export function buildProtectArgs(bundlePath, { intensity = DEFAULT_INTENSITY, seed = DEFAULT_SEED } = {}) {
  return ['protect', bundlePath, '--in-place', '--intensity', intensity, '--seed', seed];
}

export function buildVerifyArgs(bundlePath, originalPath) {
  return ['verify', bundlePath, originalPath, '--json'];
}

export function parseVerifyReport(stdout) {
  const trimmed = stdout.trim();
  const start = trimmed.indexOf('{');
  if (start === -1) {
    throw new Error(`BLA verify printed no JSON report:\n${trimmed.slice(0, 400)}`);
  }
  return JSON.parse(trimmed.slice(start));
}

export function resolveBlaLauncher() {
  const localBin = join(REPO_ROOT, 'node_modules', '.bin', 'bla');
  if (existsSync(localBin)) {
    return { command: localBin, prefixArgs: [] };
  }
  // Fall back to the registry so a fresh checkout without devDependencies works.
  return { command: 'npx', prefixArgs: ['-y', `bla-agents@${BLA_VERSION}`] };
}

function runBla(args) {
  const { command, prefixArgs } = resolveBlaLauncher();
  const result = spawnSync(command, [...prefixArgs, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) {
    throw new Error(`Failed to launch BLA (${command}): ${result.error.message}`);
  }
  return result;
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function fail(message) {
  console.error(`harden-frontend: ${message}`);
  process.exit(1);
}

function main() {
  if (process.env.BLA_SKIP_FRONTEND_HARDENING === '1') {
    console.log('harden-frontend: skipped (BLA_SKIP_FRONTEND_HARDENING=1)');
    return;
  }

  const intensity = process.env.BLA_INTENSITY || DEFAULT_INTENSITY;
  if (!INTENSITIES.includes(intensity)) {
    fail(`BLA_INTENSITY must be one of ${INTENSITIES.join(', ')} (got "${intensity}")`);
  }
  const seed = process.env.BLA_SEED || DEFAULT_SEED;

  if (!existsSync(BUNDLE_PATH)) {
    fail('public/client.js is missing — run `npm run build:frontend` first');
  }
  const original = readFileSync(BUNDLE_PATH);
  if (original.length === 0) {
    fail('public/client.js is empty — refusing to harden');
  }
  if (isHardened(original)) {
    console.log('harden-frontend: public/client.js is already hardened — skipping');
    return;
  }

  const workDir = mkdtempSync(join(tmpdir(), 'agnos-bla-'));
  const backupPath = join(workDir, 'client.original.js');
  writeFileSync(backupPath, original);
  const restore = () => writeFileSync(BUNDLE_PATH, original);

  try {
    const protect = runBla(buildProtectArgs(BUNDLE_PATH, { intensity, seed }));
    if (protect.status !== 0) {
      restore();
      fail(
        `BLA protect failed (exit ${String(protect.status)}):\n${(protect.stderr || protect.stdout || '').slice(-2000)}`,
      );
    }

    const verify = runBla(buildVerifyArgs(BUNDLE_PATH, backupPath));
    let report;
    try {
      report = parseVerifyReport(verify.stdout || '');
    } catch (error) {
      restore();
      fail(`could not read BLA verify report: ${error.message}`);
    }
    if (!report.overallPassed) {
      restore();
      fail(
        `BLA verify rejected the hardened bundle (defenseScore=${String(report.defenseScore)}); original restored`,
      );
    }

    const hardened = readFileSync(BUNDLE_PATH);
    console.log(
      [
        `harden-frontend: public/client.js hardened (BLA ${intensity}, seed "${seed}")`,
        `  bytes    ${original.length} -> ${hardened.length} (${(hardened.length / original.length).toFixed(2)}x)`,
        `  sha256   ${sha256(original).slice(0, 16)} -> ${sha256(hardened).slice(0, 16)}`,
        `  verify   overallPassed=${String(report.overallPassed)} defenseScore=${String(report.defenseScore)} tokenAmplificationFactor=${String(report.tokenAmplificationFactor)}`,
        '  BLA scores are structural estimates; run the Playwright console suite to confirm behaviour.',
      ].join('\n'),
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
