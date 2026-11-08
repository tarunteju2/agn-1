import test from 'node:test';
import assert from 'node:assert/strict';
import { validateAppRole } from '../src/db-role.js';

test('app role validation rejects unsafe names and short passwords', () => {
  assert.throws(() => validateAppRole({ role: 'Agnos App', password: 'x'.repeat(32) }), /App role/);
  assert.throws(() => validateAppRole({ role: 'agnos_app', password: 'short' }), /APP_DATABASE_PASSWORD/);
  assert.doesNotThrow(() => validateAppRole({ role: 'agnos_app', password: 'x'.repeat(32) }));
});
