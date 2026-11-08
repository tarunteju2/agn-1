import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { createGitHubApp } from '../src/github.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const appId = '123456';
const sha = 'd'.repeat(40);

async function mockGitHub(t, requests) {
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => { raw += chunk; });
    request.on('end', () => {
      requests.push({ method: request.method, url: request.url, headers: request.headers, body: raw ? JSON.parse(raw) : null });
      response.setHeader('content-type', 'application/json');
      if (request.url === '/app/installations/77/access_tokens') {
        response.writeHead(201).end(JSON.stringify({ token: 'install-token', expires_at: new Date(Date.now() + 3_600_000).toISOString() }));
        return;
      }
      if (request.url.startsWith('/repos/acme/app/statuses/')) {
        response.writeHead(201).end(JSON.stringify({ id: 1 }));
        return;
      }
      response.writeHead(404).end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

function verifyJwt(token) {
  const [header, payload, signature] = token.split('.');
  assert.equal(JSON.parse(Buffer.from(header, 'base64url').toString()).alg, 'RS256');
  const verifier = createVerify('RSA-SHA256');
  verifier.update(`${header}.${payload}`);
  verifier.end();
  assert.equal(verifier.verify(publicKey, Buffer.from(signature, 'base64url')), true);
  return JSON.parse(Buffer.from(payload, 'base64url').toString());
}

test('authenticates as a GitHub App, caches installation tokens, and reports run status', async (t) => {
  const requests = [];
  const apiBase = await mockGitHub(t, requests);
  const app = createGitHubApp({ appId, privateKey: privatePem, apiBase });
  const run = { id: '11111111-1111-4111-8111-111111111111', trigger: 'github', installationId: 77, repository: 'acme/app', headSha: sha, status: 'passed' };
  await app.reportRun(run, { targetUrl: 'https://ci.example/runs/1' });
  await app.reportRun({ ...run, status: 'failed' });
  await app.reportRun({ ...run, status: 'canceled' });
  const tokenRequests = requests.filter((request) => request.url === '/app/installations/77/access_tokens');
  assert.equal(tokenRequests.length, 1);
  const claims = verifyJwt(tokenRequests[0].headers.authorization.slice(7));
  assert.equal(claims.iss, appId);
  assert.ok(claims.exp - claims.iat <= 600);
  const statuses = requests.filter((request) => request.url.startsWith('/repos/acme/app/statuses/'));
  assert.equal(statuses.length, 3);
  assert.equal(statuses[0].headers.authorization, 'Bearer install-token');
  assert.deepEqual(statuses[0].body, {
    state: 'success',
    description: 'Agnos smoke passed',
    context: 'Agnos/smoke',
    target_url: 'https://ci.example/runs/1',
  });
  assert.equal(statuses[1].body.state, 'failure');
  assert.equal(statuses[2].body.state, 'error');
  assert.equal(statuses[2].body.description, 'Agnos run canceled');
});

test('publishes pending and duration-aware commit statuses', async (t) => {
  const requests = [];
  const apiBase = await mockGitHub(t, requests);
  const app = createGitHubApp({ appId, privateKey: privatePem, apiBase });
  const run = { id: '11111111-1111-4111-8111-111111111111', trigger: 'github', installationId: 77, repository: 'acme/app', headSha: sha };
  await app.reportRun({ ...run, status: 'queued' });
  await app.reportRun({ ...run, status: 'running' });
  await app.reportRun({ ...run, status: 'passed', result: { durationMs: 1_234 } });
  const statuses = requests.filter((request) => request.url.startsWith('/repos/acme/app/statuses/'));
  assert.deepEqual(statuses.map((request) => request.body.state), ['pending', 'pending', 'success']);
  assert.equal(statuses[0].body.description, 'Agnos smoke queued');
  assert.equal(statuses[1].body.description, 'Agnos smoke running');
  assert.equal(statuses[2].body.description, 'Agnos smoke passed in 1.2s');
});

test('retries rate-limited and transient GitHub failures', async (t) => {
  let statusRequests = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.setHeader('content-type', 'application/json');
      if (request.url === '/app/installations/77/access_tokens') {
        response.writeHead(201).end(JSON.stringify({ token: 'install-token', expires_at: new Date(Date.now() + 3_600_000).toISOString() }));
        return;
      }
      statusRequests += 1;
      if (statusRequests === 1) {
        response.writeHead(429, { 'retry-after': '0' }).end('{}');
        return;
      }
      if (statusRequests === 2) {
        response.writeHead(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '0' }).end('{}');
        return;
      }
      response.writeHead(201).end(JSON.stringify({ id: 1 }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const app = createGitHubApp({ appId, privateKey: privatePem, apiBase: `http://127.0.0.1:${server.address().port}`, retryDelayMs: 0 });
  const run = { id: '11111111-1111-4111-8111-111111111111', trigger: 'github', installationId: 77, repository: 'acme/app', headSha: sha, status: 'passed' };
  await app.reportRun(run);
  assert.equal(statusRequests, 3);
});

test('validates status input before calling GitHub', async (t) => {
  const requests = [];
  const apiBase = await mockGitHub(t, requests);
  const app = createGitHubApp({ appId, privateKey: privatePem, apiBase });
  const base = { installationId: 77, repository: 'acme/app', sha, state: 'success', description: 'ok' };
  await assert.rejects(app.createCommitStatus({ ...base, repository: 'bad' }), /repository/);
  await assert.rejects(app.createCommitStatus({ ...base, repository: '../..' }), /repository/);
  await assert.rejects(app.createCommitStatus({ ...base, repository: 'acme/..' }), /repository/);
  await assert.rejects(app.createCommitStatus({ ...base, repository: './app' }), /repository/);
  await assert.rejects(app.createCommitStatus({ ...base, sha: 'x' }), /SHA/);
  await assert.rejects(app.createCommitStatus({ ...base, state: 'ok' }), /state/);
  await assert.rejects(app.createCommitStatus({ ...base, description: 'x'.repeat(141) }), /description/);
  await assert.rejects(app.createCommitStatus({ ...base, context: 'x'.repeat(101) }), /context/);
  await assert.rejects(app.createCommitStatus({ ...base, targetUrl: 'https://user:pass@example.com' }), /target/);
  assert.equal(requests.length, 0);
});

test('does not leak GitHub response bodies in errors', async (t) => {
  let attempts = 0;
  const server = createServer((request, response) => {
    attempts += 1;
    request.resume();
    request.on('end', () => response.writeHead(500, { 'content-type': 'text/plain' }).end('secret provider detail'));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const app = createGitHubApp({ appId, privateKey: privatePem, apiBase: `http://127.0.0.1:${server.address().port}`, retryDelayMs: 0 });
  await assert.rejects(app.installationToken(77), (error) => {
    assert.match(error.message, /HTTP 500/);
    assert.doesNotMatch(error.message, /secret/);
    return true;
  });
  assert.equal(attempts, 3);
});

test('rejects insecure API endpoints and malformed configuration', () => {
  assert.throws(() => createGitHubApp({ appId, privateKey: privatePem, apiBase: 'http://example.com' }), /HTTPS/);
  assert.throws(() => createGitHubApp({ appId: 'not-numeric', privateKey: privatePem }), /APP_ID/);
  assert.throws(() => createGitHubApp({ appId, privateKey: 'not-a-key' }), /private key/);
  assert.throws(() => createGitHubApp({ appId, privateKey: privatePem, retryDelayMs: -1 }), /retry delay/);
  assert.throws(() => createGitHubApp({ appId, privateKey: privatePem, maxAttempts: 0 }), /max attempts/);
});
