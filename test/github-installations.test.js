import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { createGitHubApp } from '../src/github.js';
import {
  createGitHubInstallationRegistry,
  createInstallationTokenCache,
  createMemoryInstallationTokenCacheBackend,
  createNoopInstallationTokenCacheBackend,
  parseGitHubInstallationLifecycleEvent,
  verifyGitHubWebhookSignature,
} from '../src/github-installations.js';

const secretA = 'a'.repeat(40);
const secretB = 'b'.repeat(40);
const signatureFor = (body, secret) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

// Webhook fixtures model GitHub App payloads; no live ingress is configured yet.
test('verifies raw-body SHA-256 with either rotation secret and rejects SHA-1', () => {
  const raw = Buffer.from('{"action":"opened"}');
  assert.equal(verifyGitHubWebhookSignature(raw, signatureFor(raw, secretA), [secretA, secretB]), true);
  assert.equal(verifyGitHubWebhookSignature(raw, signatureFor(raw, secretB), [secretA, secretB]), true);
  assert.equal(verifyGitHubWebhookSignature(raw, `sha1=${'a'.repeat(40)}`, [secretA]), false);
  assert.equal(verifyGitHubWebhookSignature(Buffer.concat([raw, Buffer.from(' ')]), signatureFor(raw, secretA), [secretA]), false);
});

test('rejects invalid or oversized webhook body and malformed secret configuration', () => {
  assert.equal(verifyGitHubWebhookSignature('body', 'sha256=bad', [secretA]), false);
  assert.equal(verifyGitHubWebhookSignature(Buffer.alloc(1_048_577), 'sha256=bad', [secretA]), false);
  assert.throws(() => verifyGitHubWebhookSignature(Buffer.from('x'), 'sha256=bad', []), /secret/);
  assert.throws(() => verifyGitHubWebhookSignature(Buffer.from('x'), 'sha256=bad', [secretA, secretB, secretA]), /one or two/);
  assert.throws(() => verifyGitHubWebhookSignature(Buffer.from('x'), 'sha256=bad', [secretA], { maxBodyBytes: Number.NaN }), /maximum body size/);
});

test('parses install suspension, unsuspension, deletion, and repository removal by numeric IDs', () => {
  assert.deepEqual(parseGitHubInstallationLifecycleEvent('installation', {
    action: 'suspend', installation: { id: 41 }, sender: { id: 3 },
  }), { installationId: 41, installationStatus: 'suspended', repositoryChanges: [] });
  assert.deepEqual(parseGitHubInstallationLifecycleEvent('installation', {
    action: 'deleted', installation: { id: 41 },
  }), { installationId: 41, installationStatus: 'removed', repositoryChanges: [] });
  assert.deepEqual(parseGitHubInstallationLifecycleEvent('installation_repositories', {
    action: 'removed', installation: { id: 41 }, repositories_removed: [{ id: 9001, full_name: 'renamed/repo' }],
  }), { installationId: 41, repositoryChanges: [{ repositoryId: 9001, status: 'removed' }] });
  assert.equal(parseGitHubInstallationLifecycleEvent('installation', { action: 'created', installation: { id: 41 } }), null);
  assert.equal(parseGitHubInstallationLifecycleEvent('installation_repositories', { action: 'removed', installation: { id: 41 }, repositories_removed: [{ full_name: 'owner/repo' }] }), null);
});

test('registry routes only active immutable installation/repository ID bindings', async () => {
  const registry = createGitHubInstallationRegistry();
  await registry.bind({ installationId: 41, repositoryId: 9001, tenantId: 'tenant-a', repository: 'owner/repo' });
  assert.deepEqual(await registry.resolve(41, 9001), { installationId: 41, repositoryId: 9001, tenantId: 'tenant-a' });
  assert.equal(await registry.resolve(41, 9002), null);
  await registry.applyLifecycleEvent('installation_repositories', {
    action: 'removed', installation: { id: 41 }, repositories_removed: [{ id: 9001, full_name: 'renamed/repo' }],
  });
  assert.equal(await registry.resolve(41, 9001), null);
  await registry.applyLifecycleEvent('installation', { action: 'unsuspend', installation: { id: 41 } });
  await registry.applyLifecycleEvent('installation_repositories', {
    action: 'added', installation: { id: 41 }, repositories_added: [{ id: 9001, full_name: 'owner/new-name' }],
  });
  assert.deepEqual(await registry.resolve(41, 9001), { installationId: 41, repositoryId: 9001, tenantId: 'tenant-a' });
  await registry.applyLifecycleEvent('installation', { action: 'suspend', installation: { id: 41 } });
  assert.equal(await registry.resolve(41, 9001), null);
  await registry.applyLifecycleEvent('installation', { action: 'unsuspend', installation: { id: 41 } });
  assert.deepEqual(await registry.resolve(41, 9001), { installationId: 41, repositoryId: 9001, tenantId: 'tenant-a' });
  await registry.applyLifecycleEvent('installation', { action: 'deleted', installation: { id: 41 } });
  await registry.applyLifecycleEvent('installation', { action: 'unsuspend', installation: { id: 41 } });
  assert.equal(await registry.resolve(41, 9001), null);
});

test('lifecycle suspension and repository removal invalidate installation token cache', async () => {
  const cache = createInstallationTokenCache();
  const registry = createGitHubInstallationRegistry({ tokenCache: cache });
  await registry.bind({ installationId: 41, repositoryId: 9001, tenantId: 'tenant-a' });
  const expiresAt = Date.now() + 3_600_000;
  await cache.set(41, { token: 'install-token', expiresAt });
  await registry.applyLifecycleEvent('installation', { action: 'suspend', installation: { id: 41 } });
  assert.equal(await cache.get(41), null);
  await registry.applyLifecycleEvent('installation', { action: 'unsuspend', installation: { id: 41 } });
  await cache.set(41, { token: 'install-token', expiresAt });
  await registry.applyLifecycleEvent('installation_repositories', {
    action: 'removed', installation: { id: 41 }, repositories_removed: [{ id: 9001 }],
  });
  assert.equal(await cache.get(41), null);
});

test('registry rejects rebinding immutable IDs across tenants', async () => {
  const registry = createGitHubInstallationRegistry();
  await registry.bind({ installationId: 41, repositoryId: 9001, tenantId: 'tenant-a' });
  await assert.rejects(registry.bind({ installationId: 41, repositoryId: 9001, tenantId: 'tenant-b' }), /immutable binding/);
});

test('installation token cache keys by installation ID and staggers refresh before expiry', async () => {
  let time = 1_000;
  const backend = createMemoryInstallationTokenCacheBackend();
  const cache = createInstallationTokenCache({
    backend,
    now: () => time,
    random: () => 0.5,
    refreshLeadMs: 300_000,
    jitterMs: 120_000,
  });
  await cache.set(41, { token: 'token-a', expiresAt: 1_001_000 });
  assert.equal((await backend.get(41)).refreshAt, 641_000, 'backend stores randomized refresh deadline under installation ID');
  assert.deepEqual(await cache.get(41), { token: 'token-a', expiresAt: 1_001_000 });
  time = 641_000;
  assert.equal(await cache.get(41), null, 'cache refreshes 360 seconds before expiration');
  time = 1_000;
  await cache.set(42, { token: 'token-b', expiresAt: 1_001_000 });
  assert.equal((await cache.get(42)).token, 'token-b');
  time = 1_001_000;
  assert.equal(await cache.get(42), null, 'expired token is not returned');
});

test('GitHub App uses injectable installation-ID cache and coalesces concurrent token fetches', async () => {
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const ids = [];
  const backend = {
    entries: new Map(),
    async get(id) { ids.push(id); return this.entries.get(id) ?? null; },
    async set(id, value) { ids.push(id); this.entries.set(id, value); },
    async delete(id) { this.entries.delete(id); },
  };
  const tokenCache = createInstallationTokenCache({ backend });
  let tokenRequests = 0;
  const app = createGitHubApp({
    appId: '123456',
    privateKey: key,
    tokenCache,
    fetchImpl: async () => {
      tokenRequests += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { ok: true, json: async () => ({ token: 'install-token', expires_at: new Date(Date.now() + 3_600_000).toISOString() }) };
    },
  });
  assert.deepEqual(await Promise.all([app.installationToken(41), app.installationToken(41)]), ['install-token', 'install-token']);
  assert.equal(await app.installationToken(41), 'install-token');
  assert.equal(tokenRequests, 1);
  assert.ok(ids.length >= 3);
  assert.ok(ids.every((id) => id === 41));
});

test('noop token-cache backend always misses and accepts writes', async () => {
  const cache = createInstallationTokenCache({ backend: createNoopInstallationTokenCacheBackend() });
  await cache.set(41, { token: 'token-a', expiresAt: Date.now() + 60_000 });
  assert.equal(await cache.get(41), null);
});
