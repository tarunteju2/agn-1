import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';

const EXPECTED_VIA = {
  anymatch: ['picomatch'],
  chokidar: ['anymatch', 'readdirp'],
  'fast-glob': ['micromatch'],
  fdir: ['picomatch'],
  micromatch: ['picomatch'],
  picomatch: ['@advisory:GHSA-fc5q-39xc-vjpf'],
  readdirp: ['picomatch'],
  sucrase: ['tinyglobby'],
  tailwindcss: ['chokidar', 'fast-glob', 'micromatch'],
  tinyglobby: ['fdir', 'picomatch'],
};
const EXPECTED_PACKAGES = new Set(Object.keys(EXPECTED_VIA));
const EXPECTED_ADVISORY = 'https://github.com/advisories/GHSA-fc5q-39xc-vjpf';
const EXPECTED_HIGH_COUNT = Object.keys(EXPECTED_VIA).length;

export function validateKnownDevAuditReport(report) {
  if (!report || typeof report !== 'object' || !report.vulnerabilities || !report.metadata?.vulnerabilities) {
    return { ok: false, reason: 'missing npm audit report fields' };
  }

  const vulnerabilities = report.vulnerabilities;
  const names = Object.keys(vulnerabilities).sort();
  if (names.length !== EXPECTED_PACKAGES.size || names.some((name) => !EXPECTED_PACKAGES.has(name))) {
    return { ok: false, reason: `unexpected vulnerability package set: ${names.join(', ')}` };
  }

  if (report.metadata.vulnerabilities.critical !== 0
    || report.metadata.vulnerabilities.high !== EXPECTED_HIGH_COUNT) {
    return { ok: false, reason: 'unexpected severity totals' };
  }

  for (const [name, vulnerability] of Object.entries(vulnerabilities)) {
    if (!Array.isArray(vulnerability.via)) {
      return { ok: false, reason: `unexpected advisory metadata for ${name}` };
    }
    const actualVia = vulnerability.via.map((entry) =>
      (entry && typeof entry === 'object' ? `@advisory:${entry.url?.split('/').at(-1)}` : entry),
    ).sort();
    const expectedVia = [...EXPECTED_VIA[name]].sort();
    if (vulnerability.name !== name || vulnerability.severity !== 'high' || !Array.isArray(vulnerability.via)
      || JSON.stringify(actualVia) !== JSON.stringify(expectedVia)) {
      return { ok: false, reason: `unexpected advisory metadata or dependency path for ${name}` };
    }
    if (vulnerability.isDirect === true && name !== 'tailwindcss') {
      return { ok: false, reason: `unexpected direct vulnerable dependency: ${name}` };
    }
    if (name === 'picomatch') {
      const advisories = vulnerability.via.filter((entry) => entry && typeof entry === 'object');
      if (advisories.length !== 1 || advisories[0].url !== EXPECTED_ADVISORY) {
        return { ok: false, reason: 'expected Picomatch advisory not found or unexpected advisory present' };
      }
    }
  }
  if (report.metadata.vulnerabilities.total !== EXPECTED_HIGH_COUNT) {
    return { ok: false, reason: 'unexpected total vulnerability count' };
  }
  if (report.metadata.vulnerabilities.info !== 0 || report.metadata.vulnerabilities.low !== 0
    || report.metadata.vulnerabilities.moderate !== 0) {
    return { ok: false, reason: 'unexpected non-high severity finding present' };
  }

  const production = spawnSync('npm', ['audit', '--omit=dev', '--audit-level=high'], { stdio: 'inherit' });
  if (production.error || production.status !== 0) {
    return { ok: false, reason: 'production dependency audit failed' };
  }

  return { ok: true };
}

async function main() {
  const outputPath = process.argv[2];
  if (!outputPath) {
    process.stderr.write('Usage: node scripts/audit-dependencies.js <npm-audit-json>\n');
    process.exitCode = 2;
    return;
  }

  let report;
  try {
    report = JSON.parse(await readFile(outputPath, 'utf8'));
  } catch (error) {
    process.stderr.write(`Could not read npm audit JSON: ${error.message}\n`);
    process.exitCode = 2;
    return;
  }

  const validation = validateKnownDevAuditReport(report);
  if (!validation.ok) {
    process.stderr.write(`Audit findings are not limited to accepted development advisory: ${validation.reason}\n`);
    process.exitCode = 1;
    return;
  }

  console.warn('WARN: full npm audit contains only the reviewed Tailwind 3 development dependency Picomatch advisory.');
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  await main();
}
