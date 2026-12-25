import { createSign } from 'node:crypto';
import { createInstallationTokenCache } from './github-installations.js';

const API_VERSION = '2022-11-28';
const MAX_DESCRIPTION = 140;
const MAX_CONTEXT = 100;
const SHA = /^[0-9a-f]{40}$/i;
const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;

function validRepository(value) {
  if (typeof value !== 'string' || !REPOSITORY.test(value)) return false;
  const [owner, repo] = value.split('/');
  return owner !== '.' && owner !== '..' && repo !== '.' && repo !== '..';
}
const STATES = new Set(['error', 'failure', 'pending', 'success']);
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost']);
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const MAX_RETRY_DELAY_MS = 5_000;
const REQUEST_TIMEOUT_MS = 5_000;

function base64url(value) {
  return Buffer.from(value).toString('base64url');
}

function delayFor(response, attempt, baseDelayMs, now) {
  if (!RETRYABLE_STATUS.has(response.status) && !(response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')) return null;
  let requested = 0;
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const date = Date.parse(retryAfter);
    if (Number.isFinite(seconds)) requested = Math.max(0, seconds * 1000);
    else if (Number.isFinite(date)) requested = Math.max(0, date - now());
  } else if (response.status === 403) {
    const reset = Number(response.headers.get('x-ratelimit-reset'));
    if (Number.isFinite(reset)) requested = Math.max(0, reset * 1000 - now());
  }
  return Math.min(MAX_RETRY_DELAY_MS, Math.max(requested, baseDelayMs * 2 ** attempt));
}

function describeRun(run) {
  if (run.status === 'passed') {
    const duration = Number(run.result?.durationMs);
    return Number.isFinite(duration) && duration >= 0 ? `Agnos smoke passed in ${(duration / 1000).toFixed(1)}s` : 'Agnos smoke passed';
  }
  if (run.status === 'failed') return 'Agnos smoke failed; see run details';
  if (run.status === 'canceled') return 'Agnos run canceled';
  if (run.status === 'queued') return 'Agnos smoke queued';
  if (run.status === 'running') return 'Agnos smoke running';
  return 'Agnos run did not complete';
}

function stateFor(status) {
  if (status === 'passed') return 'success';
  if (status === 'failed') return 'failure';
  if (status === 'queued' || status === 'running') return 'pending';
  return 'error';
}

export function createGitHubApp({ appId, privateKey, apiBase = 'https://api.github.com', now = Date.now, fetchImpl = fetch, retryDelayMs = 250, maxAttempts = 3, tokenCache = null }) {
  if (!/^[1-9]\d*$/.test(String(appId))) throw new Error('GITHUB_APP_ID must be a positive integer');
  if (typeof privateKey !== 'string' || !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(privateKey)) throw new Error('GitHub App private key is invalid');
  if (!Number.isSafeInteger(retryDelayMs) || retryDelayMs < 0) throw new Error('GitHub retry delay must be a non-negative integer');
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 5) throw new Error('GitHub max attempts must be an integer from 1 to 5');
  const base = new URL(apiBase);
  if (base.username || base.password) throw new Error('GitHub API base URL must not contain credentials');
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && LOCAL_HOSTS.has(base.hostname))) throw new Error('GitHub API base URL must use HTTPS');
  const baseHref = base.href.endsWith('/') ? base.href : `${base.href}/`;
  const tokens = tokenCache ?? createInstallationTokenCache({ now });
  if (!['get', 'set', 'delete'].every((method) => typeof tokens[method] === 'function')) throw new Error('GitHub installation token cache must implement get, set, and delete');
  const tokenRequests = new Map();

  function appJwt() {
    const issuedAt = Math.floor(now() / 1000);
    const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = base64url(JSON.stringify({ iat: issuedAt - 60, exp: issuedAt + 540, iss: String(appId) }));
    const signer = createSign('RSA-SHA256');
    signer.update(`${header}.${payload}`);
    signer.end();
    return `${header}.${payload}.${signer.sign(privateKey).toString('base64url')}`;
  }

  async function githubFetch(path, options) {
    for (let attempt = 0; ; attempt += 1) {
      let response;
      try {
        response = await fetchImpl(new URL(path.replace(/^\//, ''), baseHref), {
          ...options,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        if (attempt + 1 >= maxAttempts) throw error;
        await new Promise((resolve) => setTimeout(resolve, Math.min(MAX_RETRY_DELAY_MS, retryDelayMs * 2 ** attempt)));
        continue;
      }
      if (response.ok) return response;
      const delay = delayFor(response, attempt, retryDelayMs, now);
      if (delay === null || attempt + 1 >= maxAttempts) throw new Error(`GitHub API request failed: HTTP ${response.status}`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  async function installationToken(installationId) {
    if (!Number.isSafeInteger(installationId) || installationId < 1) throw new Error('Invalid GitHub installation ID');
    const cached = await tokens.get(installationId);
    if (cached) return cached.token;
    const pending = tokenRequests.get(installationId);
    if (pending) return pending;

    const request = (async () => {
      try {
        const response = await githubFetch(`/app/installations/${installationId}/access_tokens`, {
          method: 'POST',
          headers: { authorization: `Bearer ${appJwt()}`, accept: 'application/vnd.github+json', 'x-github-api-version': API_VERSION },
        });
        const data = await response.json().catch(() => null);
        if (!data || typeof data.token !== 'string' || !data.token || data.token.length > 4_096) throw new Error('GitHub installation token response is invalid');
        const expiresAt = Date.parse(data.expires_at);
        await tokens.set(installationId, { token: data.token, expiresAt: Number.isFinite(expiresAt) ? expiresAt : now() + 300_000 });
        return data.token;
      } finally {
        tokenRequests.delete(installationId);
      }
    })();
    tokenRequests.set(installationId, request);
    return request;
  }

  async function createCommitStatus({ installationId, repository, sha, state, description, context = 'Agnos/smoke', targetUrl }) {
    if (!validRepository(repository)) throw new Error('Invalid GitHub repository');
    if (typeof sha !== 'string' || !SHA.test(sha)) throw new Error('Invalid GitHub commit SHA');
    if (!STATES.has(state)) throw new Error('Invalid GitHub commit state');
    if (typeof description !== 'string' || !description.trim() || description.length > MAX_DESCRIPTION) throw new Error('Invalid GitHub status description');
    if (typeof context !== 'string' || !context.trim() || context.length > MAX_CONTEXT) throw new Error('Invalid GitHub status context');
    let target;
    if (targetUrl !== undefined) {
      target = new URL(targetUrl);
      if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new Error('Invalid GitHub status target URL');
    }
    const token = await installationToken(installationId);
    const [owner, repo] = repository.split('/');
    const response = await githubFetch(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/statuses/${sha}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'x-github-api-version': API_VERSION },
      body: JSON.stringify({ state, description, context, ...(target ? { target_url: target.href } : {}) }),
    });
    return response.json().catch(() => null);
  }

  async function reportRun(run, { targetUrl } = {}) {
    if (!run || run.trigger !== 'github') return null;
    return createCommitStatus({
      installationId: run.installationId,
      repository: run.repository,
      sha: run.headSha,
      state: stateFor(run.status),
      description: describeRun(run),
      context: 'Agnos/smoke',
      targetUrl,
    });
  }

  return { installationToken, createCommitStatus, reportRun };
}
