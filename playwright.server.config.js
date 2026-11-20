import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  testMatch: 'server.spec.js',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 30_000,
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:4179',
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    navigationTimeout: 15_000,
  },
  webServer: {
    command: 'API_TOKEN=server-test-api-token-123456789012345678901234 WORKER_TOKEN=server-test-worker-token-123456789012345678901234 PORT=4179 STATE_FILE=./data/server-playwright-runs.jsonl WORKER_URLS=http://127.0.0.1:49999 node src/server.js',
    url: 'http://127.0.0.1:4179/console',
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
