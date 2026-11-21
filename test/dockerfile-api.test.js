import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const dockerfile = await readFile(new URL('../Dockerfile.api', import.meta.url), 'utf8');

test('API container defaults to production mode', () => {
  assert.match(dockerfile, /^ENV NODE_ENV=production$/m);
});
