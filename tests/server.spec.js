import { test, expect } from '@playwright/test';

test('production API serves console assets without page errors', async ({ page, request }) => {
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.addInitScript(() => sessionStorage.setItem('agnos.apiToken', 'server-test-api-token-123456789012345678901234'));

  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/health') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"status":"ok"}' });
      return;
    }
    if (url.pathname === '/runs' || url.pathname === '/audit-events' || url.pathname === '/github/status-reports/dead-letters') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
      return;
    }
    await route.continue();
  });

  for (const asset of ['/client.js', '/tailwind.generated.css']) {
    const response = await request.get(asset);
    expect(response.status(), asset).toBe(200);
    expect(await response.body(), asset).not.toHaveLength(0);
  }

  const response = await page.goto('/console');
  expect(response?.status()).toBe(200);
  await expect(page.getByText('No runs yet')).toBeVisible();
  expect(pageErrors).toEqual([]);
});
