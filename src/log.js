const SENSITIVE_KEY = /^(authorization|proxy-authorization|cookie|set-cookie|password|passwd|secret|token|api[-_]?key|x-api-key|private[-_]?key|database[-_]?url|db[-_]?url|.*token|.*secret|.*password)$/i;
const BEARER = /Bearer\s+[^\s"']+/gi;
const MAX_STRING = 2_000;
const MAX_STACK = 4_000;
const MAX_DEPTH = 6;
const MAX_ARRAY = 100;

export function redactValue(value, secrets = [], depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    let text = value;
    for (const secret of secrets) {
      if (typeof secret === 'string' && secret.length >= 8) text = text.split(secret).join('[REDACTED]');
    }
    text = text.replace(BEARER, 'Bearer [REDACTED]');
    return text.length > MAX_STRING ? `${text.slice(0, MAX_STRING)}…[truncated]` : text;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return '[unserializable]';
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return { name: value.name, message: redactValue(value.message, secrets, depth + 1, seen), stack: value.stack ? redactValue(value.stack.slice(0, MAX_STACK), secrets, depth + 1, seen) : undefined };
  }
  if (Array.isArray(value)) {
    const entries = value.slice(0, MAX_ARRAY).map((entry) => redactValue(entry, secrets, depth + 1, seen));
    if (value.length > MAX_ARRAY) entries.push(`[truncated ${value.length - MAX_ARRAY} items]`);
    return entries;
  }
  const result = {};
  for (const [key, entry] of Object.entries(value)) {
    result[key] = SENSITIVE_KEY.test(key) ? '[REDACTED]' : redactValue(entry, secrets, depth + 1, seen);
  }
  return result;
}

export function createLogger({ service = 'agnos', sink = console, secrets = [], now = () => new Date().toISOString() } = {}) {
  if (typeof service !== 'string' || !service) throw new Error('Logger service name is required');
  if (!sink || typeof sink.log !== 'function') throw new Error('Logger sink must provide log()');
  const write = (level, message, fields) => {
    const entry = { ...redactValue(fields ?? {}, secrets), ts: now(), level, service, message: '' };
    if (message instanceof Error) {
      entry.message = redactValue(message.message, secrets);
      entry.error = redactValue(message, secrets);
    } else {
      entry.message = redactValue(String(message ?? ''), secrets);
    }
    const line = JSON.stringify(entry);
    if (level === 'error' && typeof sink.error === 'function') sink.error(line);
    else if (level === 'warn' && typeof sink.warn === 'function') sink.warn(line);
    else sink.log(line);
  };
  return {
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
  };
}
