import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import {
  buildProtectArgs,
  buildVerifyArgs,
  isHardened,
  parseVerifyReport,
} from '../scripts/harden-frontend.js';

const dockerfile = await readFile(new URL('../Dockerfile.api', import.meta.url), 'utf8');
const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

test('already hardened bundles are detected and left alone', () => {
  assert.equal(isHardened('var _interlockSafetyCorpus_f483 = [{"vectorId":"armor-enclave-f483-01"}];'), true);
  assert.equal(isHardened('export const bundle = 1;\n'), false);
});

test('protect runs in place and verify compares against the pre-harden copy', () => {
  const protectArgs = buildProtectArgs('/repo/public/client.js', { intensity: 'stealth', seed: 'seed-1' });
  assert.deepEqual(protectArgs, [
    'protect',
    '/repo/public/client.js',
    '--in-place',
    '--intensity',
    'stealth',
    '--seed',
    'seed-1',
  ]);
  assert.deepEqual(buildVerifyArgs('/repo/public/client.js', '/tmp/client.original.js'), [
    'verify',
    '/repo/public/client.js',
    '/tmp/client.original.js',
    '--json',
  ]);
});

test('verify report parsing tolerates leading output and rejects missing JSON', () => {
  const report = parseVerifyReport('🛡️ banner\n{"overallPassed":true,"defenseScore":92}\n');
  assert.equal(report.overallPassed, true);
  assert.throws(() => parseVerifyReport('no report here'), /no JSON report/);
});

test('API image hardens the served bundle in a production build and drops the sourcemap', () => {
  const buildStage = dockerfile.split('\n\n')[0];
  assert.ok(buildStage.includes('npm run harden:frontend'), 'build stage must run the hardening script');
  assert.ok(buildStage.includes('rm -f public/client.js.map'), 'build stage must drop the sourcemap');
  assert.ok(
    buildStage.indexOf('ENV NODE_ENV=production') < buildStage.indexOf('npm run build:frontend'),
    'NODE_ENV must be production before the frontend build so no sourcemap is emitted',
  );
  assert.ok(pkg.scripts['harden:frontend'], 'package.json must expose harden:frontend');
  assert.match(pkg.devDependencies['bla-agents'], /^\d+\.\d+\.\d+$/, 'bla-agents must be pinned exactly');
});
