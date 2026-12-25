import { createHash, randomUUID } from 'node:crypto';

const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MAX_KEYS = 10_000;

const SLIDING_WINDOW_SCRIPT = `-- agn-rate-limiter:sliding-window
local valkeyTime = redis.call('TIME')
local now = tonumber(valkeyTime[1]) * 1000 + math.floor(tonumber(valkeyTime[2]) / 1000)
local windowMs = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local member = ARGV[3]
local cutoff = now - windowMs
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', cutoff)
local count = redis.call('ZCARD', KEYS[1])
local allowed = 0
if count < limit then
  redis.call('ZADD', KEYS[1], now, member)
  count = count + 1
  allowed = 1
end
local resetAt = now + windowMs
if count > 0 then
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  if #oldest >= 2 then resetAt = tonumber(oldest[2]) + windowMs end
end
redis.call('PEXPIRE', KEYS[1], windowMs)
local remaining = math.max(0, limit - count)
local retryAfter = 0
if allowed == 0 then retryAfter = math.max(1, resetAt - now) end
return {allowed, remaining, resetAt, retryAfter}`;

const TOKEN_BUCKET_SCRIPT = `-- agn-rate-limiter:token-bucket
local valkeyTime = redis.call('TIME')
local now = tonumber(valkeyTime[1]) * 1000 + math.floor(tonumber(valkeyTime[2]) / 1000)
local windowMs = tonumber(ARGV[1])
local capacity = tonumber(ARGV[2])
local state = redis.call('HMGET', KEYS[1], 'tokens', 'updatedAt')
local tokens = tonumber(state[1]) or capacity
local updatedAt = tonumber(state[2]) or now
local elapsed = math.max(0, now - updatedAt)
tokens = math.min(capacity, tokens + elapsed * capacity / windowMs)
updatedAt = math.max(now, updatedAt)
local allowed = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
end
local remaining = math.floor(tokens)
local retryAfter = 0
if allowed == 0 then retryAfter = math.max(1, math.ceil((1 - tokens) * windowMs / capacity)) end
local resetAt = now + math.ceil((capacity - tokens) * windowMs / capacity)
redis.call('HSET', KEYS[1], 'tokens', tokens, 'updatedAt', updatedAt)
redis.call('PEXPIRE', KEYS[1], windowMs)
return {allowed, remaining, resetAt, retryAfter}`;

const SCRIPT_SHA = {
  'sliding-window': createHash('sha1').update(SLIDING_WINDOW_SCRIPT).digest('hex'),
  'token-bucket': createHash('sha1').update(TOKEN_BUCKET_SCRIPT).digest('hex'),
};

/**
 * Create async `allowRateLimited(scope, request, limit, keyOverride)` function.
 * Inject an already-connected node-redis/ioredis client for shared Valkey state.
 * Without VALKEY_URL, limiter uses process-local memory. It is not distributed.
 * `retryAfter` is milliseconds for compatibility with existing server call sites;
 * header values are provided in `headers` for callers that want X-RateLimit-*.
 */
export function createRateLimiter({
  client = null,
  valkeyUrl = process.env.VALKEY_URL,
  mode = 'sliding-window',
  windowMs = DEFAULT_WINDOW_MS,
  now = Date.now,
  maxKeys = DEFAULT_MAX_KEYS,
  keyPrefix = 'agnos:rate-limit',
  trustProxy = process.env.TRUST_PROXY === '1',
} = {}) {
  if (!['sliding-window', 'token-bucket'].includes(mode)) throw new Error('Rate limiter mode must be sliding-window or token-bucket');
  if (!Number.isSafeInteger(windowMs) || windowMs < 1) throw new Error('windowMs must be a positive integer');
  if (!Number.isSafeInteger(maxKeys) || maxKeys < 1) throw new Error('maxKeys must be a positive integer');
  if (typeof now !== 'function') throw new Error('now must be a function');
  if (typeof keyPrefix !== 'string' || !keyPrefix) throw new Error('keyPrefix must be a non-empty string');

  const valkeyConfigured = typeof valkeyUrl === 'string' && valkeyUrl.trim().length > 0;
  if (valkeyConfigured && !client) {
    throw new Error('VALKEY_URL is set but no Valkey client was provided; inject a connected node-redis or ioredis client');
  }
  if (client && typeof client.evalSha !== 'function' && typeof client.evalsha !== 'function') {
    throw new Error('Valkey client must expose node-redis evalSha() or ioredis evalsha()');
  }

  const memory = new Map();
  const script = mode === 'sliding-window' ? SLIDING_WINDOW_SCRIPT : TOKEN_BUCKET_SCRIPT;
  const scriptSha = SCRIPT_SHA[mode];

  return async function allowRateLimited(scope, request, limit, keyOverride) {
    if (typeof scope !== 'string' || !scope) throw new Error('Rate limit scope must be a non-empty string');
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Rate limit must be a positive integer');
    let timestamp = null;
    if (!client) {
      timestamp = Number(now());
      if (!Number.isFinite(timestamp)) throw new Error('Rate limiter clock must return a finite number');
    }

    const identity = resolveIdentity(request, keyOverride, trustProxy);
    const digest = createHash('sha256').update(`${scope}\0${identity}`).digest('hex');
    const key = `${keyPrefix}:${digest}`;

    if (client) {
      const args = [windowMs, limit];
      if (mode === 'sliding-window') args.push(randomUUID());
      const raw = await runValkeyScript(client, script, scriptSha, key, args);
      return normalizeResult(raw, limit);
    }

    pruneMemory(memory, timestamp, windowMs, mode);
    let bucket = memory.get(key);
    if (!bucket && memory.size >= maxKeys) {
      return buildResult(false, limit, 0, timestamp + windowMs, windowMs);
    }

    if (mode === 'sliding-window') {
      if (!bucket) bucket = { events: [] };
      const cutoff = timestamp - windowMs;
      bucket.events = bucket.events.filter((eventAt) => eventAt > cutoff);
      const allowed = bucket.events.length < limit;
      if (allowed) bucket.events.push(timestamp);
      memory.set(key, bucket);
      const resetAt = bucket.events.length ? bucket.events[0] + windowMs : timestamp + windowMs;
      const retryAfter = allowed ? 0 : Math.max(1, resetAt - timestamp);
      return buildResult(allowed, limit, Math.max(0, limit - bucket.events.length), resetAt, retryAfter);
    }

    if (!bucket) bucket = { tokens: limit, updatedAt: timestamp };
    const elapsed = Math.max(0, timestamp - bucket.updatedAt);
    const tokens = Math.min(limit, bucket.tokens + elapsed * limit / windowMs);
    bucket.updatedAt = Math.max(timestamp, bucket.updatedAt);
    const allowed = tokens >= 1;
    bucket.tokens = allowed ? tokens - 1 : tokens;
    memory.set(key, bucket);
    const retryAfter = allowed ? 0 : Math.max(1, Math.ceil((1 - tokens) * windowMs / limit));
    const resetAt = timestamp + Math.ceil((limit - bucket.tokens) * windowMs / limit);
    return buildResult(allowed, limit, Math.floor(bucket.tokens), resetAt, retryAfter);
  };
}

function resolveIdentity(request, keyOverride, trustProxy) {
  if (keyOverride !== undefined && keyOverride !== null) {
    if (typeof keyOverride !== 'string' && !(typeof keyOverride === 'number' && Number.isFinite(keyOverride))) {
      throw new Error('Rate limit key override must be a string or finite number');
    }
    const value = String(keyOverride);
    if (!value) throw new Error('Rate limit key override must not be empty');
    return value;
  }

  const remote = request?.socket?.remoteAddress || 'unknown';
  if (!trustProxy) return remote;
  const forwarded = request?.headers?.['x-forwarded-for'];
  if (typeof forwarded !== 'string') return remote;
  return forwarded.split(',')[0].trim() || remote;
}

function pruneMemory(memory, timestamp, windowMs, mode) {
  for (const [key, bucket] of memory) {
    if (mode === 'sliding-window') {
      bucket.events = bucket.events.filter((eventAt) => eventAt > timestamp - windowMs);
      if (bucket.events.length === 0) memory.delete(key);
    } else if (timestamp - bucket.updatedAt >= windowMs) {
      memory.delete(key);
    }
  }
}

async function runValkeyScript(client, source, sha, key, args) {
  const evalSha = () => invokeEvalSha(client, sha, key, args);
  try {
    return await evalSha();
  } catch (error) {
    if (!isNoScript(error)) throw error;
  }

  if (await loadScript(client, source)) {
    try {
      return await evalSha();
    } catch (error) {
      if (!isNoScript(error)) throw error;
    }
  }

  if (typeof client.eval === 'function') return invokeEval(client, source, key, args);
  throw new Error('Valkey returned NOSCRIPT and client cannot load or EVAL the rate-limit script');
}

function invokeEvalSha(client, sha, key, args) {
  const stringArgs = args.map(String);
  if (typeof client.evalSha === 'function') return client.evalSha(sha, { keys: [key], arguments: stringArgs });
  return client.evalsha(sha, 1, key, ...stringArgs);
}

async function loadScript(client, source) {
  if (typeof client.scriptLoad === 'function') {
    await client.scriptLoad(source);
    return true;
  }
  if (typeof client.script === 'function') {
    await client.script('LOAD', source);
    return true;
  }
  return false;
}

function invokeEval(client, source, key, args) {
  if (typeof client.eval !== 'function') throw new Error('Valkey client cannot EVAL the rate-limit script after NOSCRIPT');
  const stringArgs = args.map(String);
  if (typeof client.evalSha === 'function') return client.eval(source, { keys: [key], arguments: stringArgs });
  return client.eval(source, 1, key, ...stringArgs);
}

function isNoScript(error) {
  return /NOSCRIPT|no matching script/i.test(String(error?.message || error));
}

function normalizeResult(raw, limit) {
  if (!Array.isArray(raw) || raw.length < 4) throw new Error('Valkey rate-limit script returned an invalid result');
  const allowed = Number(raw[0]) === 1;
  const remaining = Math.max(0, Number(raw[1]));
  const resetAt = Number(raw[2]);
  const reportedRetryAfter = Number(raw[3]);
  const retryAfter = allowed ? 0 : Math.max(1, reportedRetryAfter);
  if (!Number.isFinite(remaining) || !Number.isFinite(resetAt) || !Number.isFinite(reportedRetryAfter) || !Number.isFinite(retryAfter)) {
    throw new Error('Valkey rate-limit script returned non-numeric metadata');
  }
  return buildResult(allowed, limit, remaining, resetAt, retryAfter);
}

function buildResult(allowed, limit, remaining, resetAt, retryAfterMs) {
  const headers = {
    'X-RateLimit-Limit': String(limit),
    'X-RateLimit-Remaining': String(remaining),
    'X-RateLimit-Reset': String(Math.ceil(resetAt / 1_000)),
  };
  const result = {
    allowed,
    limit,
    remaining,
    resetAt,
    reset: Math.ceil(resetAt / 1_000),
    headers,
  };
  if (!allowed) {
    result.retryAfter = retryAfterMs;
    headers['Retry-After'] = String(Math.max(1, Math.ceil(retryAfterMs / 1_000)));
  }
  return result;
}
