import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRateLimiter } from '../src/rate-limiter.js';
import { createValkeyRateLimiter } from '../src/valkey-rate-limiter.js';

class FakeValkeyClient {
  constructor(sharedState, api = 'node-redis', serverTime = () => Date.now()) {
    this.sharedState = sharedState;
    this.api = api;
    this.serverTime = serverTime;
    this.loadedScripts = new Map();
    this.scriptLoads = 0;
    if (api === 'ioredis') {
      this.evalSha = undefined;
      this.scriptLoad = undefined;
    } else {
      this.evalsha = undefined;
      this.script = undefined;
    }
  }

  rememberScript(source) {
    this.scriptLoads += 1;
    const sha = createHash('sha1').update(source).digest('hex');
    this.loadedScripts.set(sha, source);
    return sha;
  }

  async scriptLoad(source) {
    return this.rememberScript(source);
  }

  async script(command, source) {
    assert.equal(command, 'LOAD');
    return this.rememberScript(source);
  }

  async evalSha(sha, { keys, arguments: args }) {
    return this.run(sha, keys[0], args);
  }

  async evalsha(sha, numberOfKeys, ...values) {
    assert.equal(numberOfKeys, 1);
    return this.run(sha, values[0], values.slice(1));
  }

  async run(sha, key, args) {
    const source = this.loadedScripts.get(sha);
    if (!source) throw new Error('NOSCRIPT No matching script. Please use EVAL.');
    assert.match(source, /redis\.call\('TIME'\)/, 'scripts must use Valkey server time for replica consistency');
    const now = this.serverTime();
    const windowMs = Number(args[0]);
    const limit = Number(args[1]);

    if (source.includes('agn-rate-limiter:sliding-window')) {
      const cutoff = now - windowMs;
      const events = (this.sharedState.get(key)?.events ?? []).filter((event) => event.at > cutoff);
      const allowed = events.length < limit;
      if (allowed) events.push({ at: now, member: args[2] });
      events.sort((a, b) => a.at - b.at);
      this.sharedState.set(key, { events });
      const resetAt = events.length ? events[0].at + windowMs : now + windowMs;
      return [allowed ? 1 : 0, Math.max(0, limit - events.length), resetAt, allowed ? 0 : Math.max(1, resetAt - now)];
    }

    if (source.includes('agn-rate-limiter:token-bucket')) {
      const prior = this.sharedState.get(key) ?? { tokens: limit, updatedAt: now };
      const elapsed = Math.max(0, now - prior.updatedAt);
      const tokens = Math.min(limit, prior.tokens + elapsed * limit / windowMs);
      const updatedAt = Math.max(now, prior.updatedAt);
      const allowed = tokens >= 1;
      const remainingTokens = allowed ? tokens - 1 : tokens;
      this.sharedState.set(key, { tokens: remainingTokens, updatedAt });
      const retryAfter = allowed ? 0 : Math.max(1, Math.ceil((1 - tokens) * windowMs / limit));
      const resetAt = now + Math.ceil((limit - remainingTokens) * windowMs / limit);
      return [allowed ? 1 : 0, Math.floor(remainingTokens), resetAt, retryAfter];
    }

    throw new Error('FakeValkeyClient received an unknown script');
  }
}

function request(remoteAddress = '192.0.2.10', headers = {}) {
  return { socket: { remoteAddress }, headers };
}

test('enforces exact sliding-window cutoff across separate Valkey-backed replicas', async () => {
  let timestamp = 100_000;
  const sharedState = new Map();
  const valkeyNow = () => timestamp;
  const replicaA = createRateLimiter({
    client: new FakeValkeyClient(sharedState, 'node-redis', valkeyNow),
    valkeyUrl: 'redis://valkey.test',
    windowMs: 1_000,
    now: () => timestamp,
  });
  const replicaB = createRateLimiter({
    client: new FakeValkeyClient(sharedState, 'ioredis', valkeyNow),
    valkeyUrl: 'redis://valkey.test',
    windowMs: 1_000,
    now: () => { throw new Error('Valkey limiter must use server time'); },
  });

  const first = await replicaA('api', request(), 2);
  const second = await replicaB('api', request(), 2);
  const denied = await replicaA('api', request(), 2);

  assert.equal(first.allowed, true);
  assert.equal(first.remaining, 1);
  assert.equal(second.allowed, true);
  assert.equal(second.remaining, 0);
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfter, 1_000);
  assert.equal(denied.headers['Retry-After'], '1');
  assert.equal(denied.headers['X-RateLimit-Limit'], '2');
  assert.equal(denied.headers['X-RateLimit-Remaining'], '0');

  timestamp = 100_999;
  assert.equal((await replicaB('api', request(), 2)).allowed, false);
  timestamp = 101_000;
  const afterCutoff = await replicaB('api', request(), 2);
  assert.equal(afterCutoff.allowed, true);
  assert.equal(afterCutoff.resetAt, 102_000);
});

test('uses explicit tenant or installation key override instead of remote address', async () => {
  let timestamp = 5_000;
  const allowRateLimited = createRateLimiter({ valkeyUrl: '', windowMs: 1_000, now: () => timestamp });
  const req = request('198.51.100.7');

  assert.equal((await allowRateLimited('webhook', req, 1, 'installation:42')).allowed, true);
  assert.equal((await allowRateLimited('webhook', req, 1)).allowed, true);
  const sameInstallation = await allowRateLimited('webhook', req, 1, 'installation:42');
  assert.equal(sameInstallation.allowed, false);

  timestamp += 1_000;
  assert.equal((await allowRateLimited('webhook', req, 1, 'installation:42')).allowed, true);
});

test('uses bounded in-memory sliding windows when Valkey is not configured', async () => {
  let timestamp = 8_000;
  const allowRateLimited = createRateLimiter({ valkeyUrl: '', windowMs: 2_000, now: () => timestamp });
  const req = request('203.0.113.5');

  const allowed = await allowRateLimited('auth', req, 1);
  const denied = await allowRateLimited('auth', req, 1);
  assert.equal(allowed.allowed, true);
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfter, 2_000);

  timestamp += 2_000;
  assert.equal((await allowRateLimited('auth', req, 1)).allowed, true);
});

test('refills token-bucket capacity fractionally and reports retry metadata', async () => {
  let timestamp = 0;
  const allowRateLimited = createRateLimiter({ mode: 'token-bucket', valkeyUrl: '', windowMs: 1_000, now: () => timestamp });
  const req = request('203.0.113.9');

  assert.equal((await allowRateLimited('model', req, 2)).allowed, true);
  assert.equal((await allowRateLimited('model', req, 2)).allowed, true);
  const denied = await allowRateLimited('model', req, 2);
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfter, 500);
  assert.equal(denied.headers['X-RateLimit-Reset'], '1');

  timestamp = 499;
  assert.equal((await allowRateLimited('model', req, 2)).allowed, false);
  timestamp = 500;
  assert.equal((await allowRateLimited('model', req, 2)).allowed, true);
});

test('fails closed when VALKEY_URL is set without an injected client', () => {
  assert.throws(
    () => createRateLimiter({ valkeyUrl: 'redis://valkey.test' }),
    /VALKEY_URL is set but no Valkey client was provided/i,
  );
});

test('createValkeyRateLimiter connects, pings, delegates, and closes node-redis', async () => {
  let timestamp = 1_000;
  const sharedState = new Map();
  const events = [];
  const createClientImpl = (options) => {
    assert.deepEqual(options, { url: 'redis://valkey.test:6379', socket: { connectTimeout: 250 } });
    const fake = new FakeValkeyClient(sharedState, 'node-redis', () => timestamp);
    fake.on = (event) => { events.push(`on:${event}`); };
    fake.connect = async () => { events.push('connect'); };
    fake.ping = async () => { events.push('ping'); };
    fake.quit = async () => { events.push('quit'); };
    return fake;
  };
  const configured = await createValkeyRateLimiter({
    url: 'redis://valkey.test:6379',
    createClientImpl,
    connectTimeoutMs: 250,
    windowMs: 1_000,
    logger: { error() {} },
  });
  assert.deepEqual(events, ['on:error', 'connect', 'ping']);

  const allowed = await configured.limiter('api', request('192.0.2.10'), 1);
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.headers['X-RateLimit-Limit'], '1');
  assert.equal((await configured.limiter('api', request('192.0.2.10'), 1)).allowed, false);
  await configured.close();
  assert.equal(events.at(-1), 'quit');
});

test('createValkeyRateLimiter destroys the client when the connection check fails', async () => {
  const events = [];
  const createClientImpl = () => {
    const fake = new FakeValkeyClient(new Map(), 'node-redis');
    fake.on = (event) => { events.push(`on:${event}`); };
    fake.connect = async () => { events.push('connect'); };
    fake.ping = async () => { events.push('ping'); throw new Error('ping failed'); };
    fake.destroy = () => { events.push('destroy'); };
    return fake;
  };
  await assert.rejects(
    () => createValkeyRateLimiter({ url: 'redis://valkey.test:6379', createClientImpl, logger: { error() {} } }),
    /ping failed/,
  );
  assert.deepEqual(events, ['on:error', 'connect', 'ping', 'destroy']);
});

test('createValkeyRateLimiter returns null without a configured URL', async () => {
  assert.equal(await createValkeyRateLimiter({ url: '', createClientImpl: () => { throw new Error('must not connect'); } }), null);
  assert.equal(await createValkeyRateLimiter({ url: '   ', createClientImpl: () => { throw new Error('must not connect'); } }), null);
});
