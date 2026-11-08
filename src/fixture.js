import { createServer } from 'node:http';

const port = Number(process.env.FIXTURE_PORT || 4173);
const host = process.env.FIXTURE_HOST || '127.0.0.1';
const server = createServer((request, response) => {
  if (request.method !== 'GET' || request.url !== '/') {
    response.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  response.end('<!doctype html><html><head><title>Agnos local fixture</title></head><body><main><h1>Agnos local fixture</h1><button type="button">Ready</button></main></body></html>');
});
server.listen(port, host, () => console.log(`fixture listening on http://${host}:${port}`));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
