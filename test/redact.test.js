import test from 'node:test';
import assert from 'node:assert/strict';
import { redactText } from '../src/redact.js';

test('redacts bearer tokens', () => {
  assert.equal(redactText('header Bearer abcDEF123._-~+/='), 'header Bearer [redacted]');
  assert.equal(redactText('Bearer abc.def-123_xyz'), 'Bearer [redacted]');
  // Already-redacted input stays stable.
  assert.equal(redactText('Bearer [redacted]'), 'Bearer [redacted]');
});

test('redacts authorization header values', () => {
  assert.equal(redactText('Authorization: Basic dXNlcjpwYXNz'), 'Authorization: [redacted]');
  assert.equal(redactText('authorization:  Bearer abcdefghijklmnop'), 'authorization: [redacted]');
  assert.equal(redactText('Authorization: "Bearer abc123"'), 'Authorization: [redacted]');
});

test('redacts URL userinfo credentials', () => {
  assert.equal(redactText('postgres://user:hunter2@db.example/agnos'), 'postgres://[redacted]@db.example/agnos');
  assert.equal(redactText('http://u:p@127.0.0.1:4173/path'), 'http://[redacted]@127.0.0.1:4173/path');
  assert.equal(redactText('see https://alice:secret@example.com/a?b=1'), 'see https://[redacted]@example.com/a?b=1');
});

test('redacts JWT-shaped strings', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlX2FiYy0xMjM';
  assert.equal(redactText(`session ${jwt} active`), 'session [redacted] active');
  assert.equal(redactText(`{"token":"${jwt}"}`), '{"token":"[redacted]"}');
});

test('redacts standalone long hex and base64url runs', () => {
  const commitSha = '0123456789abcdef0123456789abcdef01234567';
  assert.equal(commitSha.length, 40);
  assert.equal(redactText(`commit ${commitSha} merged`), 'commit [redacted] merged');
  assert.equal(redactText(`id ${'a'.repeat(32)}`), 'id [redacted]');
  const base64url = `${'A'.repeat(20)}${'b'.repeat(10)}${'_'.repeat(5)}${'-'.repeat(5)}`;
  assert.equal(base64url.length, 40);
  assert.equal(redactText(`key ${base64url} end`), 'key [redacted] end');
});

test('preserves benign text', () => {
  const sentence = 'The quick brown fox jumps over the lazy dog, twice.';
  assert.equal(redactText(sentence), sentence);
  // 31 hex characters is below the 32-character secret threshold.
  assert.equal(redactText('0123456789abcdef0123456789abcde'), '0123456789abcdef0123456789abcde');
  // 39 base64url characters is below the 40-character secret threshold.
  assert.equal(redactText('z'.repeat(39)), 'z'.repeat(39));
  assert.equal(redactText('runId: 11111111-1111-4111-8111-111111111111'), 'runId: 11111111-1111-4111-8111-111111111111');
  assert.equal(redactText('console.error("boom")'), 'console.error("boom")');
});

test('truncates to maxLength with a stable suffix', () => {
  const prose = 'lorem ipsum dolor sit amet '.repeat(250);
  assert.equal(redactText(prose, { maxLength: 10 }), `${prose.slice(0, 10)}…[truncated]`);
  assert.equal(redactText('short', { maxLength: 10 }), 'short');
  assert.equal(redactText(prose).length, 2_000 + '…[truncated]'.length);
  // Invalid bounds fall back to the default.
  assert.equal(redactText(prose, { maxLength: -1 }).length, 2_000 + '…[truncated]'.length);
  assert.equal(redactText(prose, { maxLength: 1.5 }).length, 2_000 + '…[truncated]'.length);
});

test('coerces non-string input without throwing', () => {
  assert.equal(redactText(null), '');
  assert.equal(redactText(undefined), '');
  assert.equal(redactText(42), '42');
  assert.equal(redactText(true), 'true');
  assert.equal(redactText(10n), '10');
  assert.equal(redactText(Symbol('sym')), 'Symbol(sym)');
  assert.equal(redactText({ a: 1 }), '{"a":1}');
  const cyclic = {};
  cyclic.self = cyclic;
  assert.doesNotThrow(() => redactText(cyclic));
  assert.equal(typeof redactText(cyclic), 'string');
  const hostile = { toJSON() { throw new Error('nope'); }, toString() { throw new Error('nope'); } };
  assert.doesNotThrow(() => redactText(hostile));
  assert.equal(typeof redactText(hostile), 'string');
  assert.equal(redactText('Bearer abc123', null), 'Bearer [redacted]');
});
