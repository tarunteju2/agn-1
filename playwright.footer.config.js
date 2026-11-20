import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  testMatch: 'footer.spec.js',
  reporter: 'list',
  outputDir: '.playwright-footer-results',
  use: { ...devices['Desktop Chrome'], baseURL: 'http://127.0.0.1:4178' },
  webServer: {
    command: 'node scripts/frontend-test-server.js',
    url: 'http://127.0.0.1:4178/console',
    reuseExistingServer: !process.env.CI,
    timeout: 10_000,
  },
});
