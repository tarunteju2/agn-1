import test from 'node:test';
import assert from 'node:assert/strict';
import { redactHeaders } from '../src/header-redact.js';

test('scrubs sensitive headers case-insensitively', () => {
  const out = redactHeaders({
    Authorization: 'Bearer secret-token',
    COOKIE: 'session=abc123',
    'Set-Cookie': 'sid=xyz; HttpOnly',
    'x-API-key': 'key-999',
  });
  assert.equal(out.Authorization, '[REDACTED]');
  assert.equal(out.COOKIE, '[REDACTED]');
  assert.equal(out['Set-Cookie'], '[REDACTED]');
  assert.equal(out['x-API-key'], '[REDACTED]');
});

test('leaves non-sensitive headers untouched', () => {
  const out = redactHeaders({ 'content-type': 'text/html', 'x-request-id': 'abc' });
  assert.deepEqual(out, { 'content-type': 'text/html', 'x-request-id': 'abc' });
});

test('multi-value cookie headers each redacted', () => {
  const out = redactHeaders({ 'set-cookie': ['a=1; Path=/', 'b=2; HttpOnly'] });
  assert.deepEqual(out['set-cookie'], ['[REDACTED]', '[REDACTED]']);
});

test('empty and invalid input', () => {
  assert.deepEqual(redactHeaders({}), {});
  assert.deepEqual(redactHeaders(null), {});
  assert.deepEqual(redactHeaders(undefined), {});
  assert.deepEqual(redactHeaders('nope'), {});
});

test('non-string values handled', () => {
  const out = redactHeaders({ 'x-csrf-token': 12345, 'x-custom': 42 });
  assert.equal(out['x-csrf-token'], '[REDACTED]');
  assert.equal(out['x-custom'], 42);
});
