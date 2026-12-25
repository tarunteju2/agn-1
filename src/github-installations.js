import { createHmac, timingSafeEqual } from 'node:crypto';

/*
 * GitHub payload assumptions: lifecycle webhook bodies use installation.id,
 * repositories_added[].id, and repositories_removed[].id as positive numeric
 * IDs. Names are descriptive only and never participate in tenant routing.
 * No live ingress fixture exists yet; callers must verify signatures before
 * applying lifecycle events. In-memory registry state is process-local only.
 */

export const MAX_GITHUB_WEBHOOK_BODY_BYTES = 1_048_576;
const POSITIVE_ID = (value) => Number.isSafeInteger(value) && value > 0;

export function verifyGitHubWebhookSignature(rawBody, signature, secrets, { maxBodyBytes = MAX_GITHUB_WEBHOOK_BODY_BYTES } = {}) {
  const values = typeof secrets === 'string' ? [secrets] : secrets;
  if (!Array.isArray(values) || values.length < 1 || values.length > 2 || values.some((secret) => typeof secret !== 'string' || secret.length < 32)) {
    throw new Error('GitHub webhook signature requires one or two secrets of at least 32 characters');
  }
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 0) throw new Error('GitHub webhook maximum body size must be a non-negative integer');
  if (!(Buffer.isBuffer(rawBody) || rawBody instanceof Uint8Array) || rawBody.byteLength > maxBodyBytes) return false;
  if (typeof signature !== 'string' || !/^sha256=[0-9a-f]{64}$/i.test(signature)) return false;


  const supplied = Buffer.from(signature.slice(7), 'hex');
  let valid = false;
  for (const secret of values) {
    const expected = createHmac('sha256', secret).update(rawBody).digest();
    valid = timingSafeEqual(supplied, expected) || valid;
  }
  return valid;
}

export function parseGitHubInstallationLifecycleEvent(eventName, payload) {
  const installationId = payload?.installation?.id;
  if (!POSITIVE_ID(installationId)) return null;

  if (eventName === 'installation') {
    const installationStatus = {
      suspend: 'suspended',
      unsuspend: 'active',
      deleted: 'removed',
    }[payload.action];
    if (!installationStatus) return null;
    return { installationId, installationStatus, repositoryChanges: [] };
  }

  if (eventName !== 'installation_repositories') return null;
  const repositories = payload.action === 'removed' ? payload.repositories_removed :
    payload.action === 'added' ? payload.repositories_added : null;
  if (!Array.isArray(repositories) || repositories.some((repository) => !POSITIVE_ID(repository?.id))) return null;
  const status = payload.action === 'removed' ? 'removed' : 'active';
  return {
    installationId,
    repositoryChanges: repositories.map(({ id }) => ({ repositoryId: id, status })),
  };
}

function bindingKey(installationId, repositoryId) {
  return `${installationId}:${repositoryId}`;
}

export function createGitHubInstallationRegistry({ tokenCache = null } = {}) {
  const bindings = new Map();
  const installationStatuses = new Map();
  const repositoryStatuses = new Map();
  if (tokenCache !== null && typeof tokenCache.delete !== 'function') throw new Error('GitHub lifecycle token cache must implement delete');

  function bindSync({ installationId, repositoryId, tenantId }) {
    if (!POSITIVE_ID(installationId) || !POSITIVE_ID(repositoryId)) throw new Error('GitHub installation and repository IDs must be positive safe integers');
    if (typeof tenantId !== 'string' || !tenantId.trim()) throw new Error('GitHub binding tenant ID is required');
    const installationStatus = installationStatuses.get(installationId);
    if (installationStatus !== undefined && installationStatus !== 'active') throw new Error('Inactive GitHub installation cannot be bound');

    const key = bindingKey(installationId, repositoryId);
    const existing = bindings.get(key);
    if (existing && existing.tenantId !== tenantId) throw new Error('GitHub immutable binding cannot move between tenants');
    for (const binding of bindings.values()) {
      if (binding.installationId === installationId && binding.tenantId !== tenantId) throw new Error('GitHub installation immutable binding cannot move between tenants');
    }
    bindings.set(key, { installationId, repositoryId, tenantId });
    if (!repositoryStatuses.has(key)) repositoryStatuses.set(key, 'active');
  }

  async function bind(input) {
    bindSync(input);
  }

  function hasBindings() {
    return bindings.size > 0;
  }

  async function resolve(installationId, repositoryId) {
    if (!POSITIVE_ID(installationId) || !POSITIVE_ID(repositoryId)) return null;
    const key = bindingKey(installationId, repositoryId);
    const binding = bindings.get(key);
    if (!binding || repositoryStatuses.get(key) !== 'active') return null;
    if (installationStatuses.get(installationId) !== undefined && installationStatuses.get(installationId) !== 'active') return null;
    return { ...binding };
  }

  async function applyLifecycleEvent(eventName, payload) {
    const change = parseGitHubInstallationLifecycleEvent(eventName, payload);
    if (!change) return { applied: false, reason: 'unsupported_or_invalid' };
    const affected = [];
    if (change.installationStatus) {
      const current = installationStatuses.get(change.installationId);
      if (current === 'removed' && change.installationStatus !== 'removed') {
        return { applied: false, reason: 'installation_removed' };
      }
      for (const binding of bindings.values()) {
        if (binding.installationId === change.installationId) affected.push({ ...binding });
      }
      installationStatuses.set(change.installationId, change.installationStatus);
    }
    const changedRepositoryIds = new Set(change.repositoryChanges.map(({ repositoryId }) => repositoryId));
    for (const binding of bindings.values()) {
      if (binding.installationId === change.installationId && changedRepositoryIds.has(binding.repositoryId)) affected.push({ ...binding });
    }
    for (const { repositoryId, status } of change.repositoryChanges) {
      const key = bindingKey(change.installationId, repositoryId);
      if (bindings.has(key) && installationStatuses.get(change.installationId) !== 'removed') repositoryStatuses.set(key, status);
    }
    if (tokenCache && (change.installationStatus === 'suspended' || change.installationStatus === 'removed' || change.repositoryChanges.some(({ status }) => status === 'removed'))) {
      await tokenCache.delete(change.installationId);
    }
    return { applied: true, ...change, affectedBindings: affected };
  }

  return { bind, bindSync, hasBindings, resolve, applyLifecycleEvent };
}

export function createMemoryInstallationTokenCacheBackend() {
  const entries = new Map();
  return {
    async get(installationId) { return entries.get(installationId) ?? null; },
    async set(installationId, value) { entries.set(installationId, value); },
    async delete(installationId) { entries.delete(installationId); },
  };
}

export function createNoopInstallationTokenCacheBackend() {
  return {
    async get() { return null; },
    async set() {},
    async delete() {},
  };
}

// Backend contract for Valkey replacement: async get(id), set(id, value), delete(id).
export function createInstallationTokenCache({
  backend = createMemoryInstallationTokenCacheBackend(),
  now = Date.now,
  random = Math.random,
  refreshLeadMs = 300_000,
  jitterMs = 120_000,
} = {}) {
  if (!backend || !['get', 'set', 'delete'].every((method) => typeof backend[method] === 'function')) {
    throw new Error('Installation token cache backend must implement get, set, and delete');
  }
  if (!Number.isSafeInteger(refreshLeadMs) || refreshLeadMs < 0 || !Number.isSafeInteger(jitterMs) || jitterMs < 0) {
    throw new Error('Installation token cache refresh window must use non-negative integer milliseconds');
  }

  return {
    async get(installationId) {
      if (!POSITIVE_ID(installationId)) throw new Error('Invalid GitHub installation ID');
      const entry = await backend.get(installationId);
      if (!entry || typeof entry.token !== 'string' || !Number.isFinite(entry.expiresAt) || !Number.isFinite(entry.refreshAt)) return null;
      if (now() >= entry.expiresAt) {
        await backend.delete(installationId);
        return null;
      }
      if (now() >= entry.refreshAt) return null;
      return { token: entry.token, expiresAt: entry.expiresAt };
    },
    async set(installationId, { token, expiresAt }) {
      if (!POSITIVE_ID(installationId)) throw new Error('Invalid GitHub installation ID');
      if (typeof token !== 'string' || !token || !Number.isFinite(expiresAt)) throw new Error('Invalid GitHub installation token cache entry');
      const sample = Number(random());
      const jitter = Math.floor(Math.max(0, Math.min(0.999999999, Number.isFinite(sample) ? sample : 0)) * (jitterMs + 1));
      await backend.set(installationId, { token, expiresAt, refreshAt: expiresAt - refreshLeadMs - jitter });
    },
    async delete(installationId) {
      if (!POSITIVE_ID(installationId)) throw new Error('Invalid GitHub installation ID');
      await backend.delete(installationId);
    },
  };
}
