import { test, expect } from '@playwright/test';

test('console renders the landing page footer under strict CSP without inline styles', async ({ page }) => {
  const response = await page.goto('/console');
  expect(response.headers()['content-security-policy']).toContain("script-src 'self'; style-src 'self'");

  const footer = page.getByRole('contentinfo');
  await expect(footer.getByRole('heading', { name: 'Evidence' })).toBeVisible();
  await expect(footer.getByRole('link', { name: 'The loop' })).toHaveAttribute('href', '/#station-1');
  await expect(footer.getByRole('link', { name: 'Back to overview' })).toHaveAttribute('href', '/');
  await expect(footer.getByText('Local-first QA control plane. One fixed suite, a separate Chromium worker, and an authenticated evidence trail.')).toBeVisible();
  await expect(footer.getByText('Phase 0 developer preview. Not production-ready.', { exact: false })).toBeVisible();
  expect(await page.locator('#app-root [style], #app-root style').count()).toBe(0);
});

test('landing and login routes keep the shared footer navigation', async ({ page }) => {
  for (const path of ['/', '/login']) {
    const response = await page.goto(path);
    expect(response.status()).toBe(200);

    const footer = page.getByRole('contentinfo');
    await expect(footer.getByRole('heading', { name: 'Evidence' })).toBeVisible();
    await expect(footer.getByRole('link', { name: 'The loop' })).toHaveAttribute('href', /#station-1$/);
    await expect(footer.getByText('Local-first QA control plane. One fixed suite, a separate Chromium worker, and an authenticated evidence trail.')).toBeVisible();
  }
});

test('landing and login pages remain distinct and navigate back and forth', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /Agnos/ })).toBeVisible();
  await expect(page.locator('#login-form')).toHaveCount(0);

  await page.getByRole('link', { name: 'Console', exact: true }).first().click();
  await expect(page).toHaveURL(/\/console$/);
  await expect(page.getByRole('heading', { name: /Sign in to run the/ })).toBeVisible();

  await page.getByRole('link', { name: 'Back to overview' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { name: /Agnos/ })).toBeVisible();

  await page.goto('/login?next=/console');
  await expect(page.getByRole('heading', { name: 'API authentication' })).toBeVisible();
  await expect(page.locator('#login-form')).toBeVisible();
  await page.getByRole('button', { name: 'Verify and continue' }).click();
  await expect(page.getByRole('alert')).toHaveText('Enter an API token.');

  await page.getByRole('link', { name: /Back to overview/ }).first().click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { name: /Agnos/ })).toBeVisible();
});
