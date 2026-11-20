import test from 'node:test';
import assert from 'node:assert/strict';
import { validateKnownDevAuditReport } from '../scripts/audit-dependencies.js';

const knownPackages = {
  anymatch: ['picomatch'],
  chokidar: ['anymatch', 'readdirp'],
  'fast-glob': ['micromatch'],
  fdir: ['picomatch'],
  micromatch: ['picomatch'],
  picomatch: [{ source: 1247710, name: 'picomatch', dependency: 'picomatch', url: 'https://github.com/advisories/GHSA-fc5q-39xc-vjpf' }],
  readdirp: ['picomatch'],
  sucrase: ['tinyglobby'],
  tailwindcss: ['chokidar', 'fast-glob', 'micromatch'],
  tinyglobby: ['fdir', 'picomatch'],
};

function knownReport(overrides = {}) {
  const vulnerabilities = Object.fromEntries(Object.entries(knownPackages).map(([name, via]) => [name, {
    name,
    severity: 'high',
    via: structuredClone(via),
    ...overrides[name],
  }]));
  return {
    metadata: { vulnerabilities: { high: 10, critical: 0, total: 10, info: 0, low: 0, moderate: 0 } },
    packages: { 'node_modules/tailwindcss': { dev: true } },
    vulnerabilities,
  };
}

test('accepts only current known Tailwind development-tree advisory', () => {
  assert.deepEqual(validateKnownDevAuditReport(knownReport()), { ok: true });
});

test('rejects any unexpected vulnerable package', () => {
  const report = knownReport();
  report.vulnerabilities.other = { name: 'other', severity: 'high', via: ['unknown'] };
  assert.equal(validateKnownDevAuditReport(report).ok, false);
});

test('rejects critical severity or a different advisory ID', () => {
  const critical = knownReport({ micromatch: { severity: 'critical' } });
  assert.equal(validateKnownDevAuditReport(critical).ok, false);

  const differentId = knownReport({ picomatch: { via: [{ source: 999, name: 'picomatch', dependency: 'picomatch', url: 'https://example.invalid/advisory' }] } });
  assert.equal(validateKnownDevAuditReport(differentId).ok, false);
});

test('rejects missing vulnerability evidence', () => {
  const report = knownReport();
  delete report.vulnerabilities.picomatch;
  assert.equal(validateKnownDevAuditReport(report).ok, false);
});
