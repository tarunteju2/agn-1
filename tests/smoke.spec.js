import { test, expect } from '@playwright/test';

test('configured application responds and renders a page title', async ({ page }) => {
  const target = process.env.SUT_BASE_URL;
  if (!target) throw new Error('SUT_BASE_URL must be configured by the operator');
  await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 15_000 });
  await expect(page).toHaveTitle(/.+/);
});
