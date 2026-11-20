import { test, expect } from '@playwright/test';

test('console footer renders LiquidText under strict CSP without inline styles', async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem('agnos.apiToken', 'footer-test-token'));
  await page.route('**/health', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"status":"ok"}' }));
  const response = await page.goto('/console');
  expect(response.headers()['content-security-policy']).toContain("script-src 'self'; style-src 'self'");
  const brand = page.locator('.ops-footer__brand[role="img"]');
  await expect(brand).toHaveAttribute('aria-label', 'Agnos');
  await expect(brand.locator('canvas')).toBeVisible();
  await expect(page.locator('#app-root .liquid-text-fallback')).toHaveCount(0);
  expect(await page.locator('#app-root [style], #app-root style').count()).toBe(0);
});
