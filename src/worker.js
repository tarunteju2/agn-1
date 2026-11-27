import { createServer } from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { enforceArtifactQuota, safeRunDir } from './artifact-quota.js';
import { createCapacityGate } from './capacity.js';
import { createLogger } from './log.js';
import { launchWithSafeEnvironment } from './browser-environment.js';
import { redactText } from './redact.js';
import { redactHeaders } from './header-redact.js';

function envInt(name, fallback, minimum, maximum) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  return value;
}

const token = process.env.WORKER_TOKEN;
const port = Number(process.env.WORKER_PORT || 4100);
const host = process.env.WORKER_HOST || '127.0.0.1';
const configuredTarget = process.env.SUT_BASE_URL;
const artifactDir = resolve(process.env.ARTIFACT_DIR || './data/artifacts');
const retention = envInt('ARTIFACT_RETENTION_RUNS', 50, 1, Number.MAX_SAFE_INTEGER);
const retentionDays = Number(process.env.ARTIFACT_RETENTION_DAYS || 30);
const maxArtifactBytes = envInt('ARTIFACT_MAX_BYTES', 2_147_483_648, 1, Number.MAX_SAFE_INTEGER);
const artifactPruneMs = envInt('ARTIFACT_PRUNE_MS', 300_000, 60_000, 86_400_000);
const browserLaunchTimeoutMs = envInt('BROWSER_LAUNCH_TIMEOUT_MS', 30_000, 1_000, 300_000);
const runIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
if (!token || token.length < 32 || token === 'replace-with-another-random-secret-token') throw new Error('WORKER_TOKEN must contain at least 32 random characters');
if (!configuredTarget) throw new Error('SUT_BASE_URL must be configured');
if (!Number.isFinite(retentionDays) || retentionDays < 0) throw new Error('ARTIFACT_RETENTION_DAYS must be a non-negative number');
const gate = createCapacityGate({
  maxConcurrency: envInt('WORKER_MAX_CONCURRENCY', 1, 1, 64),
  maxQueue: envInt('WORKER_MAX_QUEUE', 8, 0, 1024),
});
const maxLockWaiters = envInt('WORKER_MAX_LOCK_WAITERS', 8, 0, 1024);
const activeRunIds = new Map();
const runLocks = new Map();
const RUN_LOCK_REJECTED = Symbol('run lock rejected');

function acquireRunLock(runId, signal) {
  const lock = runLocks.get(runId);
  if (!lock) {
    const created = { waiters: [] };
    runLocks.set(runId, created);
    return Promise.resolve(releaseRunLock(runId, created));
  }
  if (signal.aborted) return Promise.resolve(null);
  if (lock.waiters.length >= maxLockWaiters) return Promise.resolve(RUN_LOCK_REJECTED);
  return new Promise((resolve) => {
    const grant = () => {
      signal.removeEventListener('abort', onAbort);
      resolve(releaseRunLock(runId, lock));
    };
    const onAbort = () => {
      const index = lock.waiters.indexOf(grant);
      if (index >= 0) lock.waiters.splice(index, 1);
      resolve(null);
    };
    lock.waiters.push(grant);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function releaseRunLock(runId, lock) {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = lock.waiters.shift();
    if (next) next();
    else if (runLocks.get(runId) === lock) runLocks.delete(runId);
  };
}

const metrics = { startedAt: Date.now(), completed: new Map(), rejected: 0 };
const target = new URL(configuredTarget);
if (target.protocol !== 'http:' || !['127.0.0.1', 'localhost', 'fixture'].includes(target.hostname)) throw new Error('MVP worker target must use local HTTP only');
if (target.username || target.password) throw new Error('MVP worker target must not contain credentials');
const logger = createLogger({ service: 'agnos-worker', secrets: [token] });

function authorized(request) {
  const match = /^Bearer ([^ ]+)$/i.exec(request.headers.authorization ?? '');
  const candidate = createHash('sha256').update(match ? match[1] : '').digest();
  const expected = createHash('sha256').update(token).digest();
  return timingSafeEqual(candidate, expected);
}

async function bodyJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16_384) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}

async function directorySize(path) {
  let total = 0;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) total += await directorySize(child);
    else if (entry.isFile()) total += (await stat(child)).size;
  }
  return total;
}

let prunePromise = null;
function pruneArtifacts() {
  if (!prunePromise) prunePromise = pruneArtifactsOnce().finally(() => { prunePromise = null; });
  return prunePromise;
}

async function pruneArtifactsOnce() {
  const entries = await readdir(artifactDir, { withFileTypes: true });
  const dirs = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || activeRunIds.has(entry.name)) continue;
    const path = join(artifactDir, entry.name);
    const info = await stat(path).catch(() => null);
    if (info) dirs.push({ name: entry.name, path, mtime: info.mtimeMs });
  }
  dirs.sort((a, b) => b.mtime - a.mtime);
  const deleted = new Set();
  for (const entry of dirs.slice(retention)) {
    await rm(entry.path, { recursive: true, force: true });
    deleted.add(entry.name);
  }
  if (retentionDays > 0) {
    const retentionCutoff = Date.now() - retentionDays * 86_400_000;
    for (const entry of dirs) {
      if (entry.mtime >= retentionCutoff || deleted.has(entry.name)) continue;
      await rm(entry.path, { recursive: true, force: true });
      deleted.add(entry.name);
    }
  }
  if (maxArtifactBytes > 0) {
    const remaining = dirs.filter((entry) => !deleted.has(entry.name));
    let total = 0;
    const sized = [];
    for (const entry of remaining) {
      const size = await directorySize(entry.path).catch(() => 0);
      sized.push({ ...entry, size });
      total += size;
    }
    for (let i = sized.length - 1; i >= 0 && total > maxArtifactBytes; i -= 1) {
      await rm(sized[i].path, { recursive: true, force: true });
      total -= sized[i].size;
    }
  }
}

let browserPromise = null;
function getBrowser() {
  if (!browserPromise) {
    browserPromise = import('playwright')
      .then(({ chromium }) => launchWithSafeEnvironment(chromium, { headless: true, timeout: browserLaunchTimeoutMs }))
      .then((browser) => {
        browser.on('disconnected', () => { browserPromise = null; });
        return browser;
      })
      .catch((error) => {
        browserPromise = null;
        throw error;
      });
  }
  return browserPromise;
}

async function execute(request, response) {
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.setHeader('cache-control', 'no-store');
  response.setHeader('x-content-type-options', 'nosniff');
  if (!authorized(request)) { response.writeHead(401).end('{"error":"Unauthorized"}'); return; }
  if (request.method === 'GET' && request.url === '/health') {
    response.writeHead(200).end(JSON.stringify({ status: 'ok', ...gate.stats(), browserWarm: browserPromise !== null }));
    return;
  }
  if (request.method === 'GET' && request.url === '/metrics') {
    const { active, queued } = gate.stats();
    const lines = [
      '# HELP agnos_worker_runs_total Runs completed by this worker, by result.',
      '# TYPE agnos_worker_runs_total counter',
      ...['passed', 'failed', 'canceled'].map((status) => `agnos_worker_runs_total{status="${status}"} ${metrics.completed.get(status) ?? 0}`),
      '# HELP agnos_worker_admission_rejected_total Requests rejected because the worker was at capacity.',
      '# TYPE agnos_worker_admission_rejected_total counter',
      `agnos_worker_admission_rejected_total ${metrics.rejected}`,
      '# HELP agnos_worker_active_runs Browser runs currently executing.',
      '# TYPE agnos_worker_active_runs gauge',
      `agnos_worker_active_runs ${active}`,
      '# HELP agnos_worker_queued_requests Requests waiting for an execution slot.',
      '# TYPE agnos_worker_queued_requests gauge',
      `agnos_worker_queued_requests ${queued}`,
      '# HELP agnos_worker_browser_warm Whether a Chromium process is currently cached.',
      '# TYPE agnos_worker_browser_warm gauge',
      `agnos_worker_browser_warm ${browserPromise !== null ? 1 : 0}`,
      '# HELP agnos_worker_uptime_seconds Seconds since this worker started.',
      '# TYPE agnos_worker_uptime_seconds gauge',
      `agnos_worker_uptime_seconds ${Number(((Date.now() - metrics.startedAt) / 1000).toFixed(3))}`,
    ];
    response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' }).end(`${lines.join('\n')}\n`);
    return;
  }
  if (request.method !== 'POST' || request.url !== '/execute/smoke') { response.writeHead(404).end('{"error":"Not found"}'); return; }
  let body;
  try { body = await bodyJson(request); }
  catch (error) { response.writeHead(error.status || 400).end(JSON.stringify({ error: error.message })); return; }
  const runId = body?.runId === undefined ? randomUUID() : body.runId;
  if (typeof runId !== 'string' || !runIdPattern.test(runId)) { response.writeHead(400).end('{"error":"Invalid run ID"}'); return; }
  let runDir;
  try { runDir = safeRunDir(artifactDir, runId); }
  catch { response.writeHead(400).end('{"error":"Invalid run ID"}'); return; }
  const controller = new AbortController();
  const abortOnClose = () => {
    if (!response.writableEnded) controller.abort(new Error('Client disconnected'));
  };
  response.on('close', abortOnClose);
  const unlockRun = await acquireRunLock(runId, controller.signal);
  if (unlockRun === RUN_LOCK_REJECTED) {
    response.off('close', abortOnClose);
    if (!response.destroyed) {
      metrics.rejected += 1;
      response.writeHead(429, { 'retry-after': '1' }).end('{"error":"Worker is at capacity"}');
    }
    return;
  }
  if (!unlockRun) {
    response.off('close', abortOnClose);
    return;
  }
  const release = await gate.acquire(controller.signal);
  if (!release) {
    unlockRun();
    response.off('close', abortOnClose);
    if (!response.destroyed) {
      metrics.rejected += 1;
      response.writeHead(429, { 'retry-after': '1' }).end('{"error":"Worker is at capacity"}');
    }
    return;
  }
  if (controller.signal.aborted) {
    response.off('close', abortOnClose);
    release();
    unlockRun();
    return;
  }
  activeRunIds.set(runId, (activeRunIds.get(runId) ?? 0) + 1);
  try {
    let quotaReason = null;
    await rm(runDir, { recursive: true, force: true });
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    let browser;
    let context;
    let page;
    let result;
    let finalUrl = null;
    let httpStatus = null;
    let readyState = null;
    let firstPageError = null;
    const consoleErrors = [];
    const pageErrors = [];
    const failedRequests = [];
    const started = Date.now();
    try {
      browser = await getBrowser();
      controller.signal.addEventListener('abort', () => { context?.close().catch(() => {}); }, { once: true });
      if (controller.signal.aborted) throw new Error('Run canceled');
      context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
      if (controller.signal.aborted) throw new Error('Run canceled');
      await context.tracing.start({ screenshots: true, snapshots: true });
      await context.route('**/*', (route) => {
        let origin;
        try { origin = new URL(route.request().url()).origin; }
        catch { return route.abort('blockedbyclient'); }
        return origin === target.origin ? route.continue() : route.abort('blockedbyclient');
      });
      page = await context.newPage();
      page.on('console', (message) => {
        if (message.type() !== 'error' || consoleErrors.length >= 20) return;
        const text = message.text();
        // Resource-load errors produced by our own off-origin route block are expected noise.
        if (/net::ERR_BLOCKED_BY_CLIENT/i.test(text)) return;
        let locationUrl = '';
        try { locationUrl = message.location()?.url ?? ''; } catch { locationUrl = ''; }
        if (locationUrl) {
          try { if (new URL(locationUrl).origin !== target.origin) return; } catch { return; }
        }
        consoleErrors.push(redactText(text, { maxLength: 500 }));
      });
      page.on('pageerror', (error) => {
        const text = error?.message ?? String(error);
        if (pageErrors.length < 20) pageErrors.push(redactText(text, { maxLength: 500 }));
        if (firstPageError === null) firstPageError = text;
      });
      page.on('requestfailed', (request) => {
        if (failedRequests.length >= 20) return;
        let origin;
        try { origin = new URL(request.url()).origin; }
        catch { return; }
        // Off-origin requests are deliberately aborted by the context route.
        if (origin !== target.origin) return;
        failedRequests.push({
          url: redactText(request.url()),
          method: redactText(request.method()),
          // Headers are scrubbed before persistence; raw secrets never reach result.json.
          headers: redactHeaders(request.headers()),
          failure: redactText(request.failure()?.errorText ?? 'unknown failure', { maxLength: 500 }),
        });
      });
      await page.routeWebSocket(/.*/, (socket) => socket.close({ code: 1008, reason: 'Blocked by Agnos' }));
      const navigation = await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: 15_000 });
      if (controller.signal.aborted) throw new Error('Run canceled');
      finalUrl = page.url();
      httpStatus = navigation ? navigation.status() : null;
      if (!navigation || new URL(finalUrl).origin !== target.origin) throw new Error('Navigation escaped configured target origin');
      if (controller.signal.aborted) throw new Error('Run canceled');
      await page.waitForLoadState('load', { timeout: 5_000 }).catch(() => {});
      readyState = await page.evaluate(() => document.readyState);
      if (firstPageError !== null) throw new Error(`Uncaught page error: ${firstPageError}`);
      const title = await page.title();
      if (!title.trim()) throw new Error('Page title is empty');
      result = {
        status: 'passed',
        suite: 'smoke',
        title: redactText(title),
        finalUrl: redactText(finalUrl),
        httpStatus,
        readyState,
        consoleErrors: [...consoleErrors],
        pageErrors: [...pageErrors],
        failedRequests: [...failedRequests],
        durationMs: Date.now() - started,
      };
    } catch (error) {
      const canceled = controller.signal.aborted;
      result = {
        status: canceled ? 'canceled' : 'failed',
        suite: 'smoke',
        error: canceled ? 'Canceled' : redactText(error?.message ?? String(error), { maxLength: 1_000 }),
        finalUrl: finalUrl === null ? null : redactText(finalUrl),
        httpStatus,
        readyState,
        consoleErrors: [...consoleErrors],
        pageErrors: [...pageErrors],
        failedRequests: [...failedRequests],
        durationMs: Date.now() - started,
      };
    } finally {
      if (page && result?.status === 'failed') {
        await page.screenshot({ path: join(runDir, 'failure.png'), fullPage: true }).catch(() => {});
      }
      if (context) await context.tracing.stop({ path: join(runDir, 'trace.zip') }).catch(() => {});
      await context?.close().catch(() => {});
    }
    await writeFile(join(runDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
    metrics.completed.set(result.status, (metrics.completed.get(result.status) ?? 0) + 1);
    for (const entry of await readdir(runDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const quota = await enforceArtifactQuota(artifactDir, runId, entry.name).catch((error) => { logger.error('Artifact quota check failed', { error }); return { kept: true }; });
      if (!quota.kept) {
        quotaReason = quota.reason;
        logger.warn('Artifact rejected by quota', { runId, name: entry.name, reason: quota.reason });
      }
    }
    const artifacts = (await readdir(runDir, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name).filter((name) => name !== 'trace.zip').sort();
    await pruneArtifacts().catch((error) => logger.error('Artifact pruning failed', { error }));
    response.off('close', abortOnClose);
    if (!response.destroyed) {
      if (quotaReason) {
        logger.warn('Run rejected by artifact quota', { runId, reason: quotaReason });
        response.writeHead(413, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Artifact quota exceeded', reason: quotaReason }));
      } else {
        response.writeHead(200).end(JSON.stringify({ ...result, artifacts }));
      }
    }
  } finally {
    const remaining = (activeRunIds.get(runId) ?? 0) - 1;
    if (remaining > 0) activeRunIds.set(runId, remaining);
    else activeRunIds.delete(runId);
    release();
    unlockRun();
  }
}

const server = createServer((request, response) => {
  execute(request, response).catch((error) => {
    logger.error('Worker request failed', { error });
    if (!response.headersSent && !response.destroyed) response.writeHead(500).end('{"error":"Internal error"}');
    else response.destroy();
  });
});
server.listen(port, host, () => logger.info('Runner listening', { host, port }));
pruneArtifacts().catch((error) => logger.error('Artifact pruning failed', { error }));
setInterval(() => pruneArtifacts().catch((error) => logger.error('Artifact pruning failed', { error })), artifactPruneMs).unref();
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => {
  browserPromise?.then((browser) => browser.close()).catch(() => {}).finally(() => process.exit(0));
  if (!browserPromise) process.exit(0);
}));
