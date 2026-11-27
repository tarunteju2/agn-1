import { createServer } from 'node:http';
import { constants } from 'node:fs';
import { createHmac, timingSafeEqual, randomUUID } from 'node:crypto';
import { open, readFile, readdir, mkdir, appendFile, lstat } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { createGitHubApp } from './github.js';
import { createPostgresStore } from './postgres-store.js';
import { createDispatcher, RetryableError, CapacityError } from './dispatcher.js';
import { createWorkerPool } from './worker-pool.js';
import { createTemporalOrchestrator } from './temporal/orchestrator.js';
import { createLogger } from './log.js';
import { markCanceled } from './run-state.js';
import { conversationContextLength, normalizeConversationContext } from './run-context.js';

const ARTIFACT_TYPES = new Map([
  ['.json', 'application/json; charset=utf-8'],
  ['.png', 'image/png'],
  ['.zip', 'application/zip'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.webm', 'video/webm'],
]);
const ARTIFACT_NAME = /^[A-Za-z0-9._-]{1,128}$/;
const RUN_ID_PATH = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';
const CANCEL_PATH = new RegExp(`^/runs/${RUN_ID_PATH}/cancel$`);
const STATUS_RETRY_PATH = new RegExp(`^/runs/${RUN_ID_PATH}/status-report/retry$`);
const ARTIFACT_PATH = new RegExp(`^/runs/${RUN_ID_PATH}/artifacts/([^/]+)$`);
const RUN_PATH = new RegExp(`^/runs/${RUN_ID_PATH}$`);
const TERMINAL = new Set(['passed', 'failed', 'interrupted', 'canceled']);
const METRIC_STATUSES = ['passed', 'failed', 'interrupted', 'canceled'];
const STATIC_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/login', ['login.html', 'text/html; charset=utf-8']],
  ['/console', ['console.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/theme.css', ['theme.css', 'text/css; charset=utf-8']],
  ['/client.js', ['client.js', 'text/javascript; charset=utf-8']],
  ['/tailwind.generated.css', ['tailwind.generated.css', 'text/css; charset=utf-8']],
]);
const HSTS_HEADERS = process.env.TRUST_TLS_PROXY === '1' || (process.env.PUBLIC_BASE_URL || '').startsWith('https://')
  ? { 'strict-transport-security': 'max-age=31536000; includeSubDomains' }
  : {};
const STATIC_HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  ...HSTS_HEADERS,
};
const ECHOED_ERROR_STATUSES = new Set([400, 404, 409, 413, 429, 503]);
const API_ROLES = new Set(['read-only', 'operator', 'admin']);

function normalizeDatabaseUrl(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function assertProductionDatabaseUrl(databaseUrl, nodeEnv = process.env.NODE_ENV) {
  if (nodeEnv === 'production' && !databaseUrl) throw new Error('Local file store cannot be used in production');
}

export function parseApiPrincipals(raw, fallbackToken, fallbackTenant = 'local') {
  const principals = new Map();
  if (raw !== undefined && raw !== null && raw !== '') {
    let entries;
    try { entries = JSON.parse(raw); } catch { throw new Error('API_TOKENS must be valid JSON'); }
    if (!Array.isArray(entries) || entries.length === 0) throw new Error('API_TOKENS must be a non-empty JSON array');
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || typeof entry.token !== 'string' || typeof entry.tenantId !== 'string' || typeof entry.role !== 'string') throw new Error('API_TOKENS entries require token, tenantId, and role');
      if (entry.token.length < 32 || !/^[^\s]{32,}$/.test(entry.token) || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(entry.tenantId) || !API_ROLES.has(entry.role)) throw new Error('API_TOKENS entry is invalid');
      if (entry.tenantId !== fallbackTenant) throw new Error('API_TOKENS tenantId must match TENANT_ID; one tenant context per API process is supported');
      if (principals.has(entry.token)) throw new Error('API_TOKENS contains duplicate tokens');
      principals.set(entry.token, { tenantId: entry.tenantId, role: entry.role });
    }
  }
  if (principals.size === 0 && fallbackToken) principals.set(fallbackToken, { tenantId: fallbackTenant, role: 'operator' });
  return principals;
}

export function rateLimitKey(request, trustProxy = process.env.TRUST_PROXY === '1') {
  const remote = request.socket?.remoteAddress || 'unknown';
  if (!trustProxy) return remote;
  const forwarded = request.headers?.['x-forwarded-for'];
  if (typeof forwarded !== 'string') return remote;
  const first = forwarded.split(',')[0].trim();
  return first || remote;
}

export function createConfiguredStore(databaseUrl, { postgres, file }, nodeEnv = process.env.NODE_ENV) {
  const normalizedUrl = normalizeDatabaseUrl(databaseUrl);
  assertProductionDatabaseUrl(normalizedUrl, nodeEnv);
  return normalizedUrl ? postgres(normalizedUrl) : file();
}

export function createApi({ token, workerToken, store, execute, cancelExecution = null, logger = console, apiPrincipals = null, tenantId = 'local', githubWebhookSecret = process.env.GITHUB_WEBHOOK_SECRET, githubInstallationId = null, artifactDir = process.env.ARTIFACT_DIR || './data/artifacts', publicDir = './public', maxAttempts = 2, retryDelayMs = 1_000, maxQueuedRuns = 100, scheduleRuns = true, onQueued = null, onCreated = null, onFinished = null, rateLimitWindowMs = 60_000, runCreateRateLimit = 10, webhookRateLimit = 60, rateLimitMaxKeys = 10_000, now = Date.now }) {
  if (!token || token.length < 32 || token === 'replace-with-a-random-secret-token') throw new Error('API_TOKEN must be a random secret of at least 32 characters');
  if (!workerToken || workerToken.length < 32 || workerToken === 'replace-with-another-random-secret-token') throw new Error('WORKER_TOKEN must be a random secret of at least 32 characters');
  if (token === workerToken) throw new Error('API_TOKEN and WORKER_TOKEN must differ');
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(tenantId)) throw new Error('tenantId is invalid');
  const principals = new Map(apiPrincipals instanceof Map ? apiPrincipals : parseApiPrincipals(null, token, tenantId));
  if (principals.size === 0) throw new Error('At least one API principal is required');
  for (const [principalToken, principal] of principals) {
    if (typeof principalToken !== 'string' || principalToken.length < 32 || /\s/.test(principalToken) || !principal || typeof principal !== 'object' || principal.tenantId !== tenantId || !API_ROLES.has(principal.role)) throw new Error('API principal is invalid or does not match the configured tenant');
    if (principalToken === workerToken || (githubWebhookSecret && principalToken === githubWebhookSecret)) throw new Error('API principal secrets must be distinct from worker and webhook secrets');
  }
  if (githubWebhookSecret && (githubWebhookSecret.length < 32 || [token, workerToken].includes(githubWebhookSecret))) throw new Error('GITHUB_WEBHOOK_SECRET must be a distinct random secret of at least 32 characters');
  if (githubInstallationId !== null && (!Number.isSafeInteger(githubInstallationId) || githubInstallationId < 1)) throw new Error('GitHub installation ID must be a positive integer');
  assertProductionDatabaseUrl(normalizeDatabaseUrl(process.env.DATABASE_URL));
  if (!store || typeof store.persist !== 'function') throw new Error('Run store is required');
  if (typeof execute !== 'function') throw new Error('Run executor is required');
  if (cancelExecution !== null && typeof cancelExecution !== 'function') throw new Error('cancelExecution must be a function');
  if (onQueued !== null && typeof onQueued !== 'function') throw new Error('onQueued must be a function');
  if (onCreated !== null && typeof onCreated !== 'function') throw new Error('onCreated must be a function');
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) throw new Error('maxAttempts must be an integer from 1 to 10');
  if (!Number.isSafeInteger(retryDelayMs) || retryDelayMs < 0) throw new Error('retryDelayMs must be a non-negative integer');
  if (!Number.isSafeInteger(rateLimitWindowMs) || rateLimitWindowMs < 1 || !Number.isSafeInteger(runCreateRateLimit) || runCreateRateLimit < 1 || !Number.isSafeInteger(webhookRateLimit) || webhookRateLimit < 1 || !Number.isSafeInteger(rateLimitMaxKeys) || rateLimitMaxKeys < 1) throw new Error('Rate limit settings must be positive integers');
  if (!Number.isSafeInteger(maxQueuedRuns) || maxQueuedRuns < 1) throw new Error('maxQueuedRuns must be a positive integer');
  if (typeof now !== 'function') throw new Error('now must be a function');
  parseWorkerUrls(process.env.WORKER_URLS, process.env.WORKER_URL);
  const rateLimits = new Map();
  const allowRateLimited = (scope, request, limit) => {
    const key = `${scope}:${rateLimitKey(request)}`;
    const timestamp = now();
    for (const [entry, bucket] of rateLimits) if (timestamp - bucket.startedAt >= rateLimitWindowMs) rateLimits.delete(entry);
    let bucket = rateLimits.get(key);
    if (!bucket) {
      if (rateLimits.size >= rateLimitMaxKeys) return { allowed: false, retryAfter: rateLimitWindowMs };
      bucket = { startedAt: timestamp, count: 0 };
      rateLimits.set(key, bucket);
    }
    if (bucket.count >= limit) return { allowed: false, retryAfter: Math.max(1, Math.ceil((bucket.startedAt + rateLimitWindowMs - timestamp) / 1000)) * 1000 };
    bucket.count += 1;
    return { allowed: true };
  };
  const rateLimitResponse = (response, retryAfterMs) => {
    response.setHeader('retry-after', String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
    return respond(response, 429, { error: 'Too many requests' });
  };
  const artifactRoot = resolve(artifactDir);
  const publicRoot = resolve(publicDir);
  const runs = new Map();
  const pendingDeliveries = new Set();
  const activeExecutions = new Map();
  const queue = [];
  const startedAt = Date.now();
  const metrics = { accepted: 0, completed: new Map(), counted: new Set(), durationSum: 0, durationCount: 0 };
  let activeRuns = 0;
  const loadRun = async (runId) => {
    if (typeof store.get !== 'function') return runs.get(runId) ?? null;
    const stored = await store.get(runId);
    if (stored) runs.set(stored.id, stored);
    return stored;
  };
  const listRuns = async () => {
    if (typeof store.listRuns === 'function') return store.listRuns(100);
    return [...runs.values()].slice(-100);
  };
  const findByDelivery = async (delivery) => {
    const local = [...runs.values()].find((run) => run.delivery === delivery);
    if (local || typeof store.findByDelivery !== 'function') return local ?? null;
    const stored = await store.findByDelivery(delivery);
    if (stored) runs.set(stored.id, stored);
    return stored;
  };
  const notifyQueued = async (run) => {
    if (!onQueued || run.trigger !== 'github') return;
    try { await onQueued(run); } catch (error) { logger.error(error); }
  };
  const audit = async (requestId, event) => {
    if (typeof store.recordAudit !== 'function') return true;
    try { await store.recordAudit({ ...event, requestId }); return true; }
    catch (error) { logger.error(`Audit write failed: ${error.message}`); return false; }
  };
  const auditOrUnavailable = async (requestId, event, response) => {
    if (await audit(requestId, event)) return true;
    respond(response, 503, { error: 'Audit unavailable' });
    return false;
  };
  const notifyFinished = async (run) => {
    if (TERMINAL.has(run.status) && !metrics.counted.has(run.id)) {
      metrics.counted.add(run.id);
      metrics.completed.set(run.status, (metrics.completed.get(run.status) ?? 0) + 1);
      const start = Date.parse(run.startedAt || run.createdAt);
      const finish = Date.parse(run.finishedAt || new Date().toISOString());
      if (Number.isFinite(start) && Number.isFinite(finish) && finish >= start) {
        metrics.durationSum += (finish - start) / 1000;
        metrics.durationCount += 1;
      }
    }
    if (!onFinished) return;
    try { await onFinished(run); } catch (error) { logger.error(error); }
  };
  const finishCanceled = markCanceled;
  const applyCancellation = (run, updated) => {
    run.cancelRequestedAt = updated.cancelRequestedAt;
    if (TERMINAL.has(updated.status)) {
      Object.assign(run, updated);
      return;
    }
    if (run.status === 'queued' && updated.status === 'running') {
      run.status = 'running';
      run.startedAt ||= updated.startedAt;
    }
    run.attempts = Math.max(run.attempts ?? 0, updated.attempts ?? 0);
  };
  const executeWithAbort = (run) => {
    const controller = new AbortController();
    activeExecutions.set(run.id, controller);
    return Promise.resolve()
      .then(() => execute(run, controller.signal))
      .finally(() => {
        if (activeExecutions.get(run.id) === controller) activeExecutions.delete(run.id);
      });
  };
  const pump = () => {
    while (activeRuns < 1 && queue.length) {
      const run = queue.shift();
      if (run.status !== 'queued' || run.cancelRequestedAt) continue;
      activeRuns += 1;
      run.status = 'running';
      run.startedAt ||= new Date().toISOString();
      run.finishedAt = undefined;
      run.nextAttemptAt = undefined;
      run.attempts = (run.attempts || 0) + 1;
      Promise.resolve()
        .then(() => store.persist(run))
        .then(() => {
          if (!run.cancelRequestedAt) return executeWithAbort(run);
        })
        .then(async () => {
          if (run.cancelRequestedAt) finishCanceled(run);
          else if (!TERMINAL.has(run.status)) throw new Error('Executor did not finalize run');
          run.finishedAt ||= new Date().toISOString();
          await store.persist(run);
          await notifyFinished(run);
        })
        .catch(async (error) => {
          const message = String(error?.message || 'Run execution failed').slice(0, 1000);
          if (run.cancelRequestedAt) {
            finishCanceled(run);
            try { await store.persist(run); } catch (persistError) { logger.error(persistError); return; }
            await notifyFinished(run);
            return;
          }
          if (error?.retryable && run.attempts < (run.maxAttempts ?? maxAttempts)) {
            const delay = retryDelayMs * 2 ** Math.max(0, run.attempts - 1);
            run.status = 'queued';
            run.error = message;
            run.finishedAt = undefined;
            run.nextAttemptAt = new Date(Date.now() + delay).toISOString();
            try { await store.persist(run); } catch (persistError) { logger.error(persistError); return; }
            logger.error(`Run ${run.id} attempt ${run.attempts} failed; retrying in ${delay}ms`);
            setTimeout(() => schedule(run), delay).unref?.();
            return;
          }
          run.status = 'failed';
          run.error = message;
          run.finishedAt = new Date().toISOString();
          logger.error(error);
          try { await store.persist(run); } catch (persistError) { logger.error(persistError); return; }
          await notifyFinished(run);
        })
        .finally(() => {
          activeRuns -= 1;
          if (queue.length) setImmediate(pump);
        });
    }
  };
  const schedule = (run) => {
    queue.push(run);
    setImmediate(pump);
  };
  const createRun = async (fields = {}) => {
    const run = { id: randomUUID(), suite: 'smoke', status: 'queued', createdAt: new Date().toISOString(), attempts: 0, maxAttempts, ...fields };
    await store.persist(run);
    metrics.accepted += 1;
    runs.set(run.id, run);
    void notifyQueued(run);
    if (onCreated) {
      try {
        await onCreated(run);
      } catch (error) {
        const message = String(error?.message || 'Run orchestration failed').slice(0, 1000);
        run.status = 'failed';
        run.error = `Run orchestration failed: ${message}`.slice(0, 1000);
        run.finishedAt = new Date().toISOString();
        logger.error(`Run ${run.id} orchestration start failed: ${message}`);
        try { await store.persist(run); } catch (persistError) { logger.error(persistError); }
        await notifyFinished(run);
        const unavailable = new Error('Run orchestration unavailable');
        unavailable.status = 503;
        throw unavailable;
      }
    }
    if (scheduleRuns) schedule(run);
    return run;
  };
  const server = createServer(async (request, response) => {
    const suppliedRequestId = request.headers['x-request-id'];
    const requestId = typeof suppliedRequestId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(suppliedRequestId) ? suppliedRequestId : randomUUID();
    response.setHeader('x-request-id', requestId);
    const requestStarted = Date.now();
    response.once('finish', () => {
      logger.info?.('request', { requestId, method: request.method, path: request.url.split('?')[0], status: response.statusCode, durationMs: Date.now() - requestStarted });
    });
    try {
      const url = new URL(request.url, 'http://localhost');
      if (request.method === 'POST' && url.pathname === '/webhooks/github') {
        if (!githubWebhookSecret) return respond(response, 404, { error: 'Not found' });
        const rateLimit = allowRateLimited('webhook', request, webhookRateLimit);
        if (!rateLimit.allowed) return rateLimitResponse(response, rateLimit.retryAfter);
        const raw = await bodyRaw(request, 1_048_576);
        if (!verifyGitHubSignature(githubWebhookSecret, raw, request.headers['x-hub-signature-256'])) return respond(response, 401, { error: 'Unauthorized' });
        const delivery = request.headers['x-github-delivery'];
        if (typeof delivery !== 'string' || !delivery || delivery.length > 100) return respond(response, 400, { error: 'Invalid delivery ID' });
        if (request.headers['x-github-event'] !== 'pull_request') return respond(response, 202, { status: 'ignored' });
        let payload;
        try { payload = JSON.parse(raw.toString('utf8') || '{}'); }
        catch { return respond(response, 400, { error: 'Invalid JSON' }); }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return respond(response, 400, { error: 'Expected JSON object' });
        const installationId = Number.isSafeInteger(payload.installation?.id) && payload.installation.id > 0 ? payload.installation.id : undefined;
        if (githubInstallationId !== null && installationId !== githubInstallationId) return respond(response, 403, { error: 'Forbidden' });
        if (!['opened', 'reopened', 'synchronize'].includes(payload.action)) return respond(response, 202, { status: 'ignored' });
        const repository = payload.repository?.full_name;
        const pullNumber = payload.pull_request?.number;
        const headSha = payload.pull_request?.head?.sha;
        if (typeof repository !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repository) || repository.split('/').some((part) => part === '.' || part === '..') || !Number.isSafeInteger(pullNumber) || pullNumber < 1 || typeof headSha !== 'string' || !/^[0-9a-f]{40}$/i.test(headSha)) return respond(response, 400, { error: 'Invalid pull request payload' });
        const existing = await findByDelivery(delivery);
        if (existing) return respond(response, 202, publicRun(existing));
        if (pendingDeliveries.has(delivery)) return respond(response, 202, { status: 'accepted' });
        pendingDeliveries.add(delivery);
        let run;
        try {
          const runId = randomUUID();
          if (!await auditOrUnavailable(requestId, { operation: 'run.create', resourceType: 'run', resourceId: runId, outcome: 'accepted', detail: { trigger: 'github', repository, pullNumber } }, response)) return;
          const seen = typeof store.seenDeliveryId === 'function' ? await store.seenDeliveryId(delivery) : true;
          if (seen === false) {
            const replay = await findByDelivery(delivery);
            return replay ? respond(response, 202, publicRun(replay)) : respond(response, 202, { status: 'accepted' });
          }
          run = await createRun({ id: runId, trigger: 'github', delivery, event: 'pull_request', action: payload.action, installationId, repository, pullNumber, headSha });
        }
        catch (error) {
          if (typeof store.removeDeliveryId === 'function') await store.removeDeliveryId(delivery).catch(() => {});
          if (error.status === 503) throw error;
          const replay = await findByDelivery(delivery).catch(() => null);
          if (!replay) throw error;
          return respond(response, 202, publicRun(replay));
        }
        finally { pendingDeliveries.delete(delivery); }
        return respond(response, 202, publicRun(run));
      }
      const staticFile = STATIC_FILES.get(url.pathname);
      if (request.method === 'GET' && staticFile) {
        try {
          const body = await readFile(resolve(publicRoot, staticFile[0]));
          response.writeHead(200, { ...STATIC_HEADERS, 'content-type': staticFile[1], 'content-length': body.length });
          response.end(body);
        } catch (error) {
          if (error.code === 'ENOENT') return respond(response, 404, { error: 'Not found' });
          throw error;
        }
        return;
      }
      const authorization = request.headers.authorization;
      const suppliedToken = typeof authorization === 'string' && /^Bearer [^ ]+$/i.test(authorization) ? authorization.slice(7) : null;
      const principal = suppliedToken ? principals.get(suppliedToken) : null;
      if (!principal || principal.tenantId !== tenantId) return respond(response, 401, { error: 'Unauthorized' });
      const canWrite = principal.role === 'operator' || principal.role === 'admin';
      const requiresWrite = request.method === 'POST' && (url.pathname === '/runs' || CANCEL_PATH.test(url.pathname) || STATUS_RETRY_PATH.test(url.pathname));
      if (requiresWrite && !canWrite) return respond(response, 403, { error: 'Forbidden' });
      if (request.method === 'GET' && url.pathname === '/health') {
        if (typeof store.ping === 'function') {
          try { await store.ping(); }
          catch (error) { logger.error(error); return respond(response, 503, { status: 'degraded' }); }
        }
        return respond(response, 200, { status: 'ok' });
      }
      if (request.method === 'GET' && url.pathname === '/audit-events') {
        if (typeof store.listAuditEvents !== 'function') return respond(response, 200, []);
        return respond(response, 200, await store.listAuditEvents(100));
      }
      if (request.method === 'GET' && url.pathname === '/github/status-reports/dead-letters') {
        if (typeof store.listStatusReportDeadLetters !== 'function') return respond(response, 200, []);
        return respond(response, 200, (await store.listStatusReportDeadLetters(100)).map(deadLetterRun));
      }
      if (request.method === 'GET' && url.pathname === '/metrics') {
        const [queue, listener] = await Promise.all([
          typeof store.queueStats === 'function'
            ? store.queueStats().catch((error) => { logger.error(error); return null; })
            : null,
          typeof store.listenerStats === 'function'
            ? Promise.resolve().then(() => store.listenerStats()).catch((error) => { logger.error(error); return null; })
            : null,
        ]);
        response.writeHead(200, {
          ...STATIC_HEADERS,
          'content-type': 'text/plain; version=0.0.4; charset=utf-8',
        });
        response.end(renderMetrics(metrics, startedAt, queue, listener));
        return;
      }
      if (request.method === 'POST' && url.pathname === '/runs') {
        const rateLimit = allowRateLimited('run-create', request, runCreateRateLimit);
        if (!rateLimit.allowed) return rateLimitResponse(response, rateLimit.retryAfter);
        const data = await bodyJson(request);
        if (!data || typeof data !== 'object' || Array.isArray(data)) return respond(response, 400, { error: 'Expected JSON object' });
        if (data.suite !== 'smoke' || Object.keys(data).some((key) => !['suite', 'conversationContext'].includes(key))) return respond(response, 400, { error: 'Only the checked-in smoke suite and optional conversation context are enabled' });
        let conversationContext;
        try { conversationContext = normalizeConversationContext(data.conversationContext); }
        catch (error) { return respond(response, 400, { error: error.message }); }
        let queueDepth = queue.length;
        const contextDetail = conversationContext === undefined
          ? { trigger: 'api' }
          : { trigger: 'api', contextProvided: true, contextLength: conversationContextLength(conversationContext) };
        if (typeof store.queueStats === 'function') {
          const stats = await store.queueStats();
          queueDepth = (stats?.counts?.queued ?? 0) + (stats?.counts?.running ?? 0);
        }
        if (queueDepth >= maxQueuedRuns) {
          response.setHeader('retry-after', '60');
          return respond(response, 429, { error: 'Too many queued runs' });
        }
        const runId = randomUUID();
        if (!await auditOrUnavailable(requestId, { operation: 'run.create', resourceType: 'run', resourceId: runId, outcome: 'accepted', detail: contextDetail }, response)) return;
        const run = await createRun({ id: runId, ...(conversationContext === undefined ? {} : { conversationContext }) });
        return respond(response, 202, publicRun(run));
      }
      const cancelMatch = url.pathname.match(CANCEL_PATH);
      if (request.method === 'POST' && cancelMatch) {
        const run = await loadRun(cancelMatch[1]);
        if (!run) {
          await audit(requestId, { operation: 'run.cancel', resourceType: 'run', resourceId: cancelMatch[1], outcome: 'denied', detail: { reason: 'not_found' } });
          return respond(response, 404, { error: 'Run not found' });
        }
        if (TERMINAL.has(run.status)) {
          await audit(requestId, { operation: 'run.cancel', resourceType: 'run', resourceId: run.id, outcome: 'denied', detail: { reason: 'terminal', status: run.status } });
          return respond(response, 409, { error: 'Run is already finished' });
        }
        const previousStatus = run.status;
        const cancelEvent = { operation: 'run.cancel', resourceType: 'run', resourceId: run.id, outcome: 'accepted', detail: { previousStatus } };
        const auditedCancel = typeof store.cancelRunWithAudit === 'function';
        if (auditedCancel) {
          let updated = null;
          try { updated = await store.cancelRunWithAudit(run.id, { ...cancelEvent, requestId }); }
          catch (error) { logger.error(error); return respond(response, 503, { error: 'Audit unavailable' }); }
          if (!updated) {
            await audit(requestId, { ...cancelEvent, outcome: 'denied', detail: { reason: 'finished_during_request' } });
            return respond(response, 409, { error: 'Run is already finished' });
          }
          applyCancellation(run, updated);
        } else if (typeof store.requestCancel === 'function') {
          const updated = await store.requestCancel(run.id);
          if (!updated) {
            await audit(requestId, { ...cancelEvent, outcome: 'denied', detail: { reason: 'finished_during_request' } });
            return respond(response, 409, { error: 'Run is already finished' });
          }
          applyCancellation(run, updated);
        } else {
          if (run.status === 'queued') {
            const index = queue.indexOf(run);
            if (index >= 0) queue.splice(index, 1);
            finishCanceled(run);
          }
          run.cancelRequestedAt ||= new Date().toISOString();
          await store.persist(run);
        }
        try { cancelExecution?.(run.id); } catch (error) { logger.error(error); }
        activeExecutions.get(run.id)?.abort(new Error('Run canceled'));
        if (TERMINAL.has(run.status)) void notifyFinished(run);
        const payload = publicRun(run);
        if (!auditedCancel && !await auditOrUnavailable(requestId, cancelEvent, response)) return;
        return respond(response, 202, payload);
      }
      const statusRetryMatch = url.pathname.match(STATUS_RETRY_PATH);
      if (request.method === 'POST' && statusRetryMatch) {
        const run = await loadRun(statusRetryMatch[1]);
        if (!run) {
          await audit(requestId, { operation: 'status_report.retry', resourceType: 'status_report', resourceId: statusRetryMatch[1], outcome: 'denied', detail: { reason: 'not_found' } });
          return respond(response, 404, { error: 'Run not found' });
        }
        const retryEvent = { operation: 'status_report.retry', resourceType: 'status_report', resourceId: run.id, outcome: 'accepted' };
        const auditedRetry = typeof store.retryStatusReportWithAudit === 'function';
        if (!auditedRetry && typeof store.retryStatusReport !== 'function') {
          await audit(requestId, { ...retryEvent, outcome: 'denied', detail: { reason: 'unsupported' } });
          return respond(response, 404, { error: 'Not found' });
        }
        let retried = false;
        try {
          retried = auditedRetry
            ? await store.retryStatusReportWithAudit(run.id, { ...retryEvent, requestId })
            : await store.retryStatusReport(run.id);
        } catch (error) {
          logger.error(error);
          return respond(response, 503, { error: 'Audit unavailable' });
        }
        if (!retried) {
          await audit(requestId, { ...retryEvent, outcome: 'denied', detail: { reason: 'not_dead_lettered' } });
          return respond(response, 409, { error: 'Run has no dead-lettered status report' });
        }
        const updated = await loadRun(run.id) ?? run;
        if (onFinished) {
          try { await onFinished(updated); } catch (error) { logger.error(error); }
        }
        if (!auditedRetry && !await auditOrUnavailable(requestId, retryEvent, response)) return;
        return respond(response, 202, publicRun(await loadRun(run.id) ?? updated));
      }
      const artifactMatch = url.pathname.match(ARTIFACT_PATH);
      if (request.method === 'GET' && artifactMatch) {
        const run = await loadRun(artifactMatch[1]);
        const name = artifactMatch[2];
        const auditName = name.slice(0, 128);
        if (!run) {
          if (!await auditOrUnavailable(requestId, { operation: 'artifact.download', resourceType: 'artifact', resourceId: artifactMatch[1], outcome: 'denied', detail: { name: auditName, reason: 'run_not_found' } }, response)) return;
          return respond(response, 404, { error: 'Run not found' });
        }
        if (!ARTIFACT_NAME.test(name) || name === '.' || name === '..' || !Array.isArray(run.artifacts) || !run.artifacts.includes(name)) {
          if (!await auditOrUnavailable(requestId, { operation: 'artifact.download', resourceType: 'artifact', resourceId: run.id, outcome: 'denied', detail: { name: auditName, reason: 'not_listed' } }, response)) return;
          return respond(response, 404, { error: 'Artifact not found' });
        }
        const runDir = resolve(artifactRoot, run.id);
        const runDirInfo = await lstat(runDir).catch(() => null);
        if (!runDirInfo || runDirInfo.isSymbolicLink() || !runDirInfo.isDirectory()) {
          if (!await auditOrUnavailable(requestId, { operation: 'artifact.download', resourceType: 'artifact', resourceId: run.id, outcome: 'denied', detail: { name: auditName, reason: 'run_dir_unsafe' } }, response)) return;
          return respond(response, 404, { error: 'Artifact not found' });
        }
        const filePath = resolve(runDir, name);
        if (!filePath.startsWith(runDir + sep)) {
          if (!await auditOrUnavailable(requestId, { operation: 'artifact.download', resourceType: 'artifact', resourceId: run.id, outcome: 'denied', detail: { name: auditName, reason: 'path_escape' } }, response)) return;
          return respond(response, 404, { error: 'Artifact not found' });
        }
        const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
        const info = handle ? await handle.stat().catch(() => null) : null;
        if (!handle || !info || !info.isFile()) {
          await handle?.close().catch(() => {});
          if (!await auditOrUnavailable(requestId, { operation: 'artifact.download', resourceType: 'artifact', resourceId: run.id, outcome: 'denied', detail: { name: auditName, reason: 'file_missing' } }, response)) return;
          return respond(response, 404, { error: 'Artifact not found' });
        }
        if (!await auditOrUnavailable(requestId, { operation: 'artifact.download', resourceType: 'artifact', resourceId: run.id, outcome: 'succeeded', detail: { name: auditName } }, response)) {
          await handle.close().catch(() => {});
          return;
        }
        const extension = name.slice(name.lastIndexOf('.'));
        response.writeHead(200, {
          ...STATIC_HEADERS,
          'content-type': ARTIFACT_TYPES.get(extension) || 'application/octet-stream',
          'content-length': info.size,
          'content-disposition': `attachment; filename="${name}"`,
        });
        handle.createReadStream().on('error', () => response.destroy()).pipe(response);
        return;
      }
      const match = url.pathname.match(RUN_PATH);
      if (request.method === 'GET' && match) {
        const run = await loadRun(match[1]);
        return run ? respond(response, 200, publicRun(run)) : respond(response, 404, { error: 'Run not found' });
      }
      if (request.method === 'GET' && url.pathname === '/runs') return respond(response, 200, (await listRuns()).map(publicRun));
      return respond(response, 404, { error: 'Not found' });
    } catch (error) {
      logger.error(`Request ${requestId} ${request.method} ${request.url} failed: ${error.message}`);
      if (ECHOED_ERROR_STATUSES.has(error.status)) return respond(response, error.status, { error: error.message });
      return respond(response, 500, { error: 'Internal server error' });
    }
  });
  return { server, runs, resume: scheduleRuns ? schedule : () => {}, notifyFinished };
}

function renderMetrics(metrics, startedAt, queue = null, listener = null) {
  const lines = [
    '# HELP agnos_runs_accepted_total Runs accepted by this API process.',
    '# TYPE agnos_runs_accepted_total counter',
    `agnos_runs_accepted_total ${metrics.accepted}`,
    '# HELP agnos_runs_completed_total Runs completed by status in this API process.',
    '# TYPE agnos_runs_completed_total counter',
    ...METRIC_STATUSES.map((status) => `agnos_runs_completed_total{status="${status}"} ${metrics.completed.get(status) ?? 0}`),
    '# HELP agnos_run_duration_seconds Wall-clock run duration from start or acceptance to completion.',
    '# TYPE agnos_run_duration_seconds summary',
    `agnos_run_duration_seconds_sum ${Number(metrics.durationSum.toFixed(3))}`,
    `agnos_run_duration_seconds_count ${metrics.durationCount}`,
    '# HELP agnos_uptime_seconds Seconds since this API instance started.',
    '# TYPE agnos_uptime_seconds gauge',
    `agnos_uptime_seconds ${Number(((Date.now() - startedAt) / 1000).toFixed(3))}`,
  ];
  if (queue) {
    lines.push(
      '# HELP agnos_runs_current Runs by current status in the durable store for this tenant.',
      '# TYPE agnos_runs_current gauge',
      ...['queued', 'running', ...METRIC_STATUSES].map((status) => `agnos_runs_current{status="${status}"} ${queue.counts[status] ?? 0}`),
    );
    if (queue.oldestQueuedAt) {
      const age = Math.max(0, (Date.now() - Date.parse(queue.oldestQueuedAt)) / 1000);
      lines.push(
        '# HELP agnos_oldest_queued_run_age_seconds Age of the oldest queued run for this tenant.',
        '# TYPE agnos_oldest_queued_run_age_seconds gauge',
        `agnos_oldest_queued_run_age_seconds ${Number(age.toFixed(3))}`,
      );
    }
    if (queue.statusReports) {
      lines.push(
        '# HELP agnos_github_status_reports_pending Terminal GitHub runs awaiting final-status delivery.',
        '# TYPE agnos_github_status_reports_pending gauge',
        `agnos_github_status_reports_pending ${queue.statusReports.pending ?? 0}`,
        '# HELP agnos_github_status_reports_exhausted Terminal GitHub runs that exhausted status-report attempts.',
        '# TYPE agnos_github_status_reports_exhausted gauge',
        `agnos_github_status_reports_exhausted ${queue.statusReports.exhausted ?? 0}`,
      );
    }
  }
  if (listener) {
    lines.push(
      '# HELP agnos_cancel_listener_connected Whether this API process holds its PostgreSQL cancellation LISTEN connection.',
      '# TYPE agnos_cancel_listener_connected gauge',
      `agnos_cancel_listener_connected ${listener.connected ? 1 : 0}`,
      '# HELP agnos_cancel_listener_reconnects_total Reconnect attempts made by this API process cancellation listener.',
      '# TYPE agnos_cancel_listener_reconnects_total counter',
      `agnos_cancel_listener_reconnects_total ${listener.reconnects ?? 0}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

export async function reconcileStatusReports({ store, report, logger = console, limit = 20 }) {
  if (typeof store.listRunsNeedingStatusReport !== 'function') return 0;
  const runs = await store.listRunsNeedingStatusReport(limit);
  let reported = 0;
  for (const run of runs) {
    try {
      await report(run);
      if (await store.markStatusReported?.(run.id)) reported += 1;
    } catch (error) {
      logger.error(error);
      try { await store.recordStatusReportFailure?.(run.id, error.message); } catch (recordError) { logger.error(recordError); }
    }
  }
  return reported;
}

function publicRun({ id, suite, status, createdAt, startedAt, finishedAt, result, error, trigger, repository, pullNumber, headSha, artifacts, cancelRequestedAt, conversationContext }) {
  return {
    id, suite, status, createdAt, startedAt, finishedAt, result, error, trigger, repository,
    pullNumber, headSha, artifacts, cancelRequestedAt,
    ...(conversationContext ? { conversationContextPresent: true } : {}),
  };
}

function deadLetterRun({ id, status, repository, pullNumber, headSha, finishedAt, statusReportAttempts, statusReportDeadLetteredAt, statusReportLastError }) {
  return { id, status, repository, pullNumber, headSha, finishedAt, statusReportAttempts, statusReportDeadLetteredAt, statusReportLastError };
}

export async function reconcileArtifacts({ store, runs, artifactDir, logger = console }) {
  const root = resolve(artifactDir);
  let reconciled = 0;
  for (const run of runs.values()) {
    if (!TERMINAL.has(run.status) || run.status === 'canceled' || (Array.isArray(run.artifacts) && run.artifacts.length)) continue;
    const runDir = resolve(root, run.id);
    if (!runDir.startsWith(root + sep)) continue;
    let runDirInfo;
    try { runDirInfo = await lstat(runDir); }
    catch { continue; }
    if (runDirInfo.isSymbolicLink() || !runDirInfo.isDirectory()) continue;
    let entries;
    try { entries = await readdir(runDir, { withFileTypes: true }); }
    catch { continue; }
    const artifacts = entries
      .filter((entry) => entry.isFile() && ARTIFACT_NAME.test(entry.name) && entry.name !== '.' && entry.name !== '..')
      .map((entry) => entry.name)
      .sort();
    if (!artifacts.length) continue;
    run.artifacts = artifacts;
    try {
      await store.persist(run);
      reconciled += 1;
    } catch (error) {
      logger.error(error);
    }
  }
  return reconciled;
}

export function startArtifactReconciliation({ store, runs, artifactDir, intervalMs = 300_000, logger = console }) {
  let running = false;
  let stopped = false;
  let timer = null;
  const tick = () => {
    if (running || stopped) return;
    running = true;
    reconcileArtifacts({ store, runs, artifactDir, logger })
      .then((count) => { if (count) logger.info?.('Reconciled artifacts', { runs: count }); })
      .catch((error) => logger.error?.('Artifact reconciliation failed', { error }))
      .finally(() => { running = false; });
  };
  tick();
  timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

export function startTemporalRecovery({ store, runs, onTerminal, startRun, intervalMs = 30_000, logger = console }) {
  if (!runs || typeof runs.set !== 'function') throw new Error('runs must be a Map');
  if (typeof onTerminal !== 'function') throw new Error('onTerminal must be a function');
  if (typeof startRun !== 'function') throw new Error('startRun must be a function');
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) throw new Error('intervalMs must be a positive integer');
  if (typeof store?.recoverExpiredLeases !== 'function') return { stop() {} };
  let running = false;
  let stopped = false;
  let timer = null;
  const tick = () => {
    if (running || stopped) return;
    running = true;
    Promise.resolve()
      .then(() => store.recoverExpiredLeases())
      .then((recovered) => {
        for (const run of recovered ?? []) {
          runs.set(run.id, run);
          if (TERMINAL.has(run.status)) void onTerminal(run);
          else startRun(run);
        }
      })
      .catch((error) => logger.error?.('Temporal lease recovery failed', { error }))
      .finally(() => { running = false; });
  };
  tick();
  timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

export async function restoreRuns(store, runs, { recoverRunning = true } = {}) {
  for (const run of await store.restore()) {
    const normalized = recoverRunning && run.status === 'running'
      ? run.cancelRequestedAt
        ? { ...run, status: 'canceled', error: 'Canceled', result: undefined, finishedAt: run.finishedAt || new Date().toISOString() }
        : { ...run, status: 'interrupted', error: 'Server restarted during run', finishedAt: run.finishedAt || new Date().toISOString() }
      : run;
    if (normalized !== run) await store.persist(normalized);
    runs.set(normalized.id, normalized);
  }
}

export function createFileStore(stateFile) {
  return {
    async restore() {
      try {
        const rows = (await readFile(stateFile, 'utf8')).trim().split('\n').filter(Boolean);
        return rows.map((row) => JSON.parse(row)).filter((run) => {
        if (!run || typeof run.id !== 'string') return false;
        try {
          if (run.conversationContext !== undefined) run.conversationContext = normalizeConversationContext(run.conversationContext);
          return true;
        } catch {
          return false;
        }
      });
      } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
    },
    async persist(run) {
      await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 });
      await appendFile(stateFile, `${JSON.stringify(run)}\n`, { mode: 0o600 });
    },
    async seenDeliveryId(delivery) {
      if (typeof delivery !== 'string' || !delivery) throw new Error('Delivery ID is required');
      if (delivery.length > 100) throw new Error('Delivery ID must be at most 100 characters');
      const deliveriesFile = `${stateFile}.deliveries`;
      let seen = [];
      try {
        seen = (await readFile(deliveriesFile, 'utf8')).trim().split('\n').filter(Boolean);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (seen.includes(delivery)) return false;
      await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 });
      await appendFile(deliveriesFile, `${delivery}\n`, { mode: 0o600 });
      return true;
    },
  };
}

function workerHttpsRequired(nodeEnv, override) {
  if (override === undefined || override === '') return nodeEnv === 'production';
  if (override === true || override === '1') return true;
  if (override === false || override === '0') return false;
  throw new Error('WORKER_REQUIRE_HTTPS must be 0 or 1');
}

export function assertWorkerTransportSecure(workerUrl, nodeEnv = process.env.NODE_ENV, requireHttps = process.env.WORKER_REQUIRE_HTTPS) {
  if (!workerHttpsRequired(nodeEnv, requireHttps)) return;
  let url;
  try { url = new URL(String(workerUrl)); }
  catch { return; }
  if (url.protocol === 'http:') throw new Error('WORKER_URLS must use HTTPS in production unless WORKER_REQUIRE_HTTPS=0 is explicitly set for a trusted network');
}

export function parseWorkerUrls(raw, fallback = 'http://127.0.0.1:4100', nodeEnv = process.env.NODE_ENV, requireHttps = process.env.WORKER_REQUIRE_HTTPS) {
  const values = String(raw ?? '').split(',').map((value) => value.trim()).filter(Boolean);
  const candidates = values.length ? values : [fallback];
  const normalized = candidates.map((value) => {
    let url;
    try { url = new URL(value); }
    catch { throw new Error('WORKER_URLS must contain valid HTTP endpoints'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('WORKER_URLS must contain valid HTTP endpoints without credentials, query, or fragment');
    assertWorkerTransportSecure(value, nodeEnv, requireHttps);
    return url.href.replace(/\/+$/, '');
  });
  return [...new Set(normalized)];
}

export async function executeOnWorker(run, workerToken, signal = null, workerUrl = process.env.WORKER_URL || 'http://127.0.0.1:4100', timeoutMs = 120_000) {
  assertWorkerTransportSecure(workerUrl);
  const timeout = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response;
  try {
    response = await fetch(`${workerUrl}/execute/${run.suite}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${workerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ runId: run.id }),
      signal: requestSignal,
    });
  } catch (error) {
    if (signal?.aborted) throw new Error('Run canceled');
    throw new RetryableError(`Worker request failed: ${error.message}`);
  }
  if (!response.ok) {
    const message = `Worker returned HTTP ${response.status}`;
    if (response.status === 429) throw new CapacityError(message);
    if (response.status === 408 || response.status >= 500) throw new RetryableError(message);
    throw new Error(message);
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 1_048_576) throw new RetryableError('Worker response too large');
      chunks.push(chunk);
    }
  } catch (error) {
    if (error?.retryable) throw error;
    if (signal?.aborted) throw new Error('Run canceled');
    throw new RetryableError('Worker returned invalid JSON');
  }
  let result;
  try { result = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch {
    if (signal?.aborted) throw new Error('Run canceled');
    throw new RetryableError('Worker returned invalid JSON');
  }
  if (!['passed', 'failed'].includes(result.status)) throw new RetryableError('Worker returned invalid result');
  run.artifacts = Array.isArray(result.artifacts) ? result.artifacts.filter((name) => typeof name === 'string' && ARTIFACT_NAME.test(name) && name !== '.' && name !== '..').slice(0, 200) : [];
  run.status = result.status;
  if (result.status === 'passed') {
    run.result = result;
    run.error = undefined;
  } else {
    run.result = undefined;
    run.error = String(result.error || 'Test failed').slice(0, 1000);
  }
}

async function createGitHubReporter() {
  const appId = process.env.GITHUB_APP_ID?.trim();
  const privateKeyFile = process.env.GITHUB_APP_PRIVATE_KEY_FILE?.trim();
  const installationValue = process.env.GITHUB_INSTALLATION_ID?.trim();
  const configured = [appId, privateKeyFile, installationValue].filter(Boolean);
  if (!configured.length) return null;
  if (configured.length !== 3) throw new Error('GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY_FILE, and GITHUB_INSTALLATION_ID must be set together');
  const installationId = Number(installationValue);
  if (!Number.isSafeInteger(installationId) || installationId < 1) throw new Error('GITHUB_INSTALLATION_ID must be a positive integer');
  const privateKey = await readFile(resolve(privateKeyFile), 'utf8');
  const app = createGitHubApp({ appId, privateKey });
  const publicBaseUrl = process.env.PUBLIC_BASE_URL?.trim();
  let runUrlBase;
  if (publicBaseUrl) {
    const base = new URL(publicBaseUrl);
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error('PUBLIC_BASE_URL must be an HTTP(S) URL without credentials, query, or fragment');
    runUrlBase = base.href.endsWith('/') ? base.href : `${base.href}/`;
  }
  const reports = new Map();
  const enqueue = (run) => {
    if (run.trigger !== 'github') return Promise.resolve();
    const targetUrl = runUrlBase ? new URL(`runs/${run.id}`, runUrlBase).href : undefined;
    const previous = reports.get(run.id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(() => app.reportRun(run, { targetUrl })).finally(() => {
      if (reports.get(run.id) === next) reports.delete(run.id);
    });
    reports.set(run.id, next);
    return next;
  };
  return {
    installationId,
    pending: enqueue,
    report: enqueue,
  };
}

function envInteger(name, fallback, minimum, maximum) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  return value;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const configuredToken = process.env.API_TOKEN;
  const tenantId = process.env.TENANT_ID?.trim() || 'local';
  const apiPrincipals = parseApiPrincipals(process.env.API_TOKENS, configuredToken, tenantId);
  const token = apiPrincipals.keys().next().value;
  const workerToken = process.env.WORKER_TOKEN;
  const secretValues = [token, workerToken, process.env.GITHUB_WEBHOOK_SECRET, process.env.APP_DATABASE_PASSWORD, process.env.POSTGRES_PASSWORD, ...apiPrincipals.keys()];
  for (const key of ['DATABASE_URL', 'ADMIN_DATABASE_URL', 'BACKUP_DATABASE_URL', 'RESTORE_DATABASE_URL']) {
    const raw = process.env[key];
    if (!raw) continue;
    secretValues.push(raw);
    try {
      const password = new URL(raw).password;
      if (password) secretValues.push(decodeURIComponent(password));
    } catch {}
  }
  const logger = createLogger({ service: 'agnos-api', secrets: secretValues.filter((value) => typeof value === 'string' && value.length >= 8) });
  const databaseUrl = normalizeDatabaseUrl(process.env.DATABASE_URL);
  const orchestratorMode = process.env.RUN_ORCHESTRATOR?.trim() || 'postgres';
  if (!['postgres', 'temporal'].includes(orchestratorMode)) throw new Error('RUN_ORCHESTRATOR must be postgres or temporal');
  if (orchestratorMode === 'temporal') {
    if (!databaseUrl) throw new Error('RUN_ORCHESTRATOR=temporal requires DATABASE_URL');
    if (!process.env.TEMPORAL_ADDRESS?.trim()) throw new Error('RUN_ORCHESTRATOR=temporal requires TEMPORAL_ADDRESS');
  }
  const maxAttempts = envInteger('RUN_MAX_ATTEMPTS', 2, 1, 10);
  const retryDelayMs = envInteger('RUN_RETRY_BASE_MS', 1_000, 0, 60_000);
  const executeTimeoutMs = envInteger('EXECUTE_TIMEOUT_MS', 120_000, 5_000, 600_000);
  const leaseMs = envInteger('RUN_LEASE_MS', 120_000, 60_000, 3_600_000);
  const heartbeatMs = envInteger('RUN_HEARTBEAT_MS', Math.max(1_000, Math.floor(leaseMs / 4)), 1_000, 3_600_000);
  const runConcurrency = envInteger('RUN_CONCURRENCY', 1, 1, 64);
  if (heartbeatMs >= leaseMs) throw new Error('RUN_HEARTBEAT_MS must be less than RUN_LEASE_MS');
  const workerUrls = parseWorkerUrls(process.env.WORKER_URLS, process.env.WORKER_URL);
  const workerPool = createWorkerPool(workerUrls, {
    token: workerToken,
    refreshMs: envInteger('WORKER_HEALTH_MS', 10_000, 1_000, 3_600_000),
  });
  const store = createConfiguredStore(databaseUrl, {
    postgres: (connectionString) => createPostgresStore({
      connectionString,
      tenantId,
      leaseMs,
      connectionTimeoutMs: envInteger('DB_CONNECTION_TIMEOUT_MS', 5_000, 1_000, 30_000),
      statementTimeoutMs: envInteger('DB_STATEMENT_TIMEOUT_MS', 15_000, 1_000, 300_000),
      idleTimeoutMs: envInteger('DB_IDLE_TIMEOUT_MS', 30_000, 1_000, 600_000),
    }),
    file: () => createFileStore(resolve(process.env.STATE_FILE || './data/runs.jsonl')),
  });
  if (typeof store.assertSafeRole === 'function') {
    try { await store.assertSafeRole(); }
    catch (error) { await store.close?.().catch(() => {}); throw error; }
  }
  const durable = typeof store.claimNext === 'function';
  const host = process.env.HOST || '127.0.0.1';
  const github = await createGitHubReporter();
  const activeWorkerExecutions = new Map();
  let orchestrator = null;
  const executeRun = async (run, executionSignal = null) => {
    const lease = workerPool.pick();
    if (!lease) throw new CapacityError('No worker capacity available');
    const controller = new AbortController();
    activeWorkerExecutions.set(run.id, controller);
    const signal = executionSignal ? AbortSignal.any([executionSignal, controller.signal]) : controller.signal;
    try {
      await executeOnWorker(run, workerToken, signal, lease.url, executeTimeoutMs);
    } finally {
      lease.release();
      if (activeWorkerExecutions.get(run.id) === controller) activeWorkerExecutions.delete(run.id);
    }
  };
  const cancelExecution = (runId) => {
    activeWorkerExecutions.get(runId)?.abort(new Error('Run canceled'));
    if (orchestrator) void orchestrator.cancelRun(runId);
  };
  const notifyQueued = async (run) => {
    if (!github || run.trigger !== 'github') return;
    await github.pending(run).catch((error) => logger.error('GitHub pending status failed', { error }));
  };
  const notifyFinished = async (run) => {
    if (!github || run.trigger !== 'github') return;
    try {
      await github.report(run);
      try { await store.markStatusReported?.(run.id); }
      catch (error) { logger.error('GitHub status delivery record failed', { error }); }
    } catch (error) {
      logger.error('GitHub status update failed', { error });
      try { await store.recordStatusReportFailure?.(run.id, error.message); } catch {}
    }
  };
  if (orchestratorMode === 'temporal') {
    try {
      orchestrator = await createTemporalOrchestrator({
        store,
        execute: executeRun,
        address: process.env.TEMPORAL_ADDRESS.trim(),
        namespace: process.env.TEMPORAL_NAMESPACE?.trim() || 'default',
        retryBaseMs: retryDelayMs,
        maxAttempts,
        heartbeatIntervalMs: heartbeatMs,
        capacityDelayMs: Math.max(retryDelayMs, 1_000),
        onFinished: notifyFinished,
        logger,
      });
    } catch (error) {
      await store.close?.().catch(() => {});
      throw error;
    }
    orchestrator.start();
  }
  const { server, runs, resume, notifyFinished: onTerminal } = createApi({
    token,
    workerToken,
    apiPrincipals,
    tenantId,
    store,
    githubInstallationId: github?.installationId ?? null,
    execute: executeRun,
    cancelExecution,
    onQueued: notifyQueued,
    onCreated: orchestrator ? (run) => orchestrator.startRun(run) : null,
    onFinished: notifyFinished,
    maxAttempts,
    retryDelayMs,
    scheduleRuns: !durable,
    logger,
  });
  await restoreRuns(store, runs, { recoverRunning: !durable });
  const stopArtifactReconciliation = startArtifactReconciliation({
    store,
    runs,
    artifactDir: process.env.ARTIFACT_DIR || './data/artifacts',
    intervalMs: envInteger('ARTIFACT_RECONCILE_MS', 300_000, 60_000, 3_600_000),
    logger,
  });
  const dispatcher = durable && !orchestrator
    ? createDispatcher({
        store,
        execute: executeRun,
        onClaim: (run) => runs.set(run.id, run),
        onRecovered: (run) => {
          runs.set(run.id, run);
          if (TERMINAL.has(run.status)) void onTerminal(run);
        },
        onFinished: onTerminal,
        onCancelRequested: cancelExecution,
        retryDelayMs,
        heartbeatIntervalMs: heartbeatMs,
        concurrency: runConcurrency,
        logger,
      })
    : null;
  let stopCancellationListener = null;
  if (durable && typeof store.subscribeCancellations === 'function') {
    try { stopCancellationListener = await store.subscribeCancellations(cancelExecution); }
    catch (error) { logger.error('Cancellation listener unavailable', { error }); }
  }
  const startQueuedWorkflow = (run) => {
    if (run.status !== 'queued') return;
    void orchestrator.startRun(run).catch((error) => logger.error(`Run ${run.id} workflow start failed`, { error }));
  };
  if (dispatcher) dispatcher.start();
  else if (orchestrator) for (const run of runs.values()) startQueuedWorkflow(run);
  else for (const run of runs.values()) if (run.status === 'queued') resume(run);
  let recoveryTimer = null;
  if (orchestrator) {
    recoveryTimer = startTemporalRecovery({
      store,
      runs,
      onTerminal,
      startRun: startQueuedWorkflow,
      intervalMs: envInteger('TEMPORAL_RECOVERY_MS', 30_000, 5_000, 3_600_000),
      logger,
    });
  }
  let reconcileTimer = null;
  if (github) {
    let reconciling = false;
    const reconcile = () => {
      if (reconciling) return;
      reconciling = true;
      void reconcileStatusReports({ store, report: (run) => github.report(run), logger })
        .then((count) => { if (count) logger.info('Reconciled GitHub status reports', { reports: count }); })
        .catch((error) => logger.error('GitHub status reconciliation failed', { error }))
        .finally(() => { reconciling = false; });
    };
    reconcile();
    reconcileTimer = setInterval(reconcile, envInteger('GITHUB_RECONCILE_MS', 300_000, 60_000, 3_600_000));
    reconcileTimer.unref?.();
  }
  workerPool.start();
  server.listen(Number(process.env.PORT || 4000), host, () => logger.info('API listening', { host, port: Number(process.env.PORT || 4000) }));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
    stopCancellationListener?.();
    workerPool.stop();
    dispatcher?.stop();
    stopArtifactReconciliation();
    recoveryTimer?.stop();
    if (reconcileTimer) clearInterval(reconcileTimer);
    server.close(async () => {
      if (orchestrator) await orchestrator.stop().catch((error) => logger.error(error));
      if (store.close) await store.close().catch((error) => logger.error(error));
      process.exit(0);
    });
  });
}

function respond(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'permissions-policy': 'camera=(), microphone=(), geolocation=()', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', ...HSTS_HEADERS });
  response.end(JSON.stringify(body));
}

async function bodyRaw(request, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function bodyJson(request) {
  const raw = (await bodyRaw(request, 16_384)).toString('utf8');
  try { return JSON.parse(raw || '{}'); }
  catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}

function verifyGitHubSignature(secret, body, header) {
  if (typeof header !== 'string' || !/^sha256=[0-9a-f]{64}$/i.test(header)) return false;
  const expected = createHmac('sha256', secret).update(body).digest();
  const supplied = Buffer.from(header.slice(7), 'hex');
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
