import test from 'node:test';
import assert from 'node:assert/strict';
import { createLogger, redactValue } from '../src/log.js';

function capturing() {
  const lines = { log: [], error: [], warn: [] };
  const sink = {
    log: (line) => lines.log.push(line),
    error: (line) => lines.error.push(line),
    warn: (line) => lines.warn.push(line),
  };
  return { lines, sink };
}

test('logger validates its configuration', () => {
  assert.throws(() => createLogger({ service: '', sink: console }), /service/);
  assert.throws(() => createLogger({ service: 'agnos', sink: {} }), /sink/);
});

test('logger emits one JSON line with reserved metadata intact', () => {
  const { lines, sink } = capturing();
  const logger = createLogger({ service: 'agnos-test', sink, now: () => '2026-11-03T00:00:00.000Z' });
  logger.info('hello', { runId: 'abc', level: 'spoofed', ts: 'spoofed' });
  assert.equal(lines.log.length, 1);
  const entry = JSON.parse(lines.log[0]);
  assert.deepEqual(entry, { runId: 'abc', level: 'info', ts: '2026-11-03T00:00:00.000Z', service: 'agnos-test', message: 'hello' });
  logger.error('failed');
  assert.equal(lines.error.length, 1);
  assert.equal(JSON.parse(lines.error[0]).level, 'error');
});

test('logger redacts sensitive keys, bearer values, explicit secrets, and errors', () => {
  const { lines, sink } = capturing();
  const secret = 'super-secret-token-value';
  const logger = createLogger({ service: 'agnos-test', sink, secrets: [secret] });
  const error = new Error(`upstream rejected ${secret}`);
  logger.error(error, {
    authorization: `Bearer ${secret}`,
    nested: { password: 'hunter2', apiKey: 'key-value', accessToken: secret, clientSecret: secret, databaseUrl: `postgres://user:${secret}@db/agnos`, note: `token=${secret}` },
    messageHeader: 'Authorization: Bearer abcdefghijklmnop',
    'x-api-key': 'header-key-value',
    token: secret,
  });
  const entry = JSON.parse(lines.error[0]);
  assert.equal(entry.message, 'upstream rejected [REDACTED]');
  assert.equal(entry.authorization, '[REDACTED]');
  assert.equal(entry.token, '[REDACTED]');
  assert.equal(entry.nested.password, '[REDACTED]');
  assert.equal(entry.nested.apiKey, '[REDACTED]');
  assert.equal(entry.nested.accessToken, '[REDACTED]');
  assert.equal(entry.nested.clientSecret, '[REDACTED]');
  assert.equal(entry.nested.databaseUrl, '[REDACTED]');
  assert.equal(entry.nested.note, 'token=[REDACTED]');
  assert.equal(entry.messageHeader, 'Authorization: Bearer [REDACTED]');
  assert.equal(entry['x-api-key'], '[REDACTED]');
  assert.equal(entry.error.name, 'Error');
  assert.equal(entry.error.message, 'upstream rejected [REDACTED]');
  assert.ok(entry.error.stack.includes('[REDACTED]'));
  assert.equal(lines.error[0].includes(secret), false);
});

test('redaction handles cycles, depth, and long strings', () => {
  const value = { label: 'x'.repeat(5_000) };
  value.self = value;
  value.deep = { a: { b: { c: { d: { e: { f: { g: 'too deep' } } } } } } };
  const redacted = redactValue(value);
  assert.match(redacted.label, /…\[truncated\]$/);
  assert.equal(redacted.self, '[circular]');
  assert.equal(redacted.deep.a.b.c.d.e, '[truncated]');
  const date = new Date('2026-11-03T00:00:00.000Z');
  assert.equal(redactValue(date), '2026-11-03T00:00:00.000Z');
  assert.deepEqual(redactValue([1, true, null, undefined]), [1, true, null, undefined]);
  const capped = redactValue(new Array(150).fill('x'));
  assert.equal(capped.length, 101);
  assert.equal(capped.at(-1), '[truncated 50 items]');
});
