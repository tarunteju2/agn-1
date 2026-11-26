import { test, expect } from '@playwright/test';

test('landing hero has an animated decorative mole and respects reduced motion', async ({ page }) => {
  const response = await page.goto('/');
  expect(response.headers()['content-security-policy']).toContain("script-src 'self'; style-src 'self'");

  const scene = page.locator('.hero-burrow');
  await expect(scene).toHaveAttribute('aria-hidden', 'true');
  await expect(scene.locator('.hero-burrow__mole')).toBeVisible();
  const trace = scene.locator('.hero-burrow__trace');
  await expect.poll(() => trace.evaluate((element) => getComputedStyle(element).animationName)).toBe('burrow-trace');
  expect(await scene.locator('[style]').count()).toBe(0);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await trace.evaluate((element) => getComputedStyle(element).animationName)).toBe('none');
});

test('console renders the torn Agnos footer under strict CSP without inline styles', async ({ page }) => {
  const response = await page.goto('/console');
  expect(response.headers()['content-security-policy']).toContain("script-src 'self'; style-src 'self'");

  const footer = page.getByRole('contentinfo');
  await expect(footer.getByRole('heading', { name: 'Evidence' })).toBeVisible();
  await expect(footer.getByRole('link', { name: 'The loop' })).toHaveAttribute('href', '/#station-1');
  await expect(footer.getByRole('link', { name: 'Agnos home' })).toHaveAttribute('href', '/');
  await expect(footer.getByText('Loopback-bound · development software')).toBeVisible();
  await expect(footer.getByText('Phase 0 developer preview. Not production-ready.', { exact: false })).toBeVisible();
  expect(await page.locator('#app-root [style], #app-root style').count()).toBe(0);
});

test('landing and login routes render the shared footer and its navigation', async ({ page }) => {
  for (const path of ['/', '/login']) {
    const response = await page.goto(path);
    expect(response.status()).toBe(200);

    const footer = page.getByRole('contentinfo');
    await expect(footer.getByRole('heading', { name: 'Product' })).toBeVisible();
    await expect(footer.getByRole('heading', { name: 'Evidence' })).toBeVisible();
    await expect(footer.getByRole('link', { name: 'The loop' })).toHaveAttribute('href', '/#station-1');
    await expect(footer.getByRole('link', { name: 'Agnos home' })).toHaveAttribute('href', '/');
    expect(await page.locator('#agnos-footer-root [style], #agnos-footer-root style').count()).toBe(0);
  }
});

test('footer pin toggles between two torn edges', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');

  const footer = page.getByRole('contentinfo');
  const pin = footer.getByRole('button', { name: 'Tear a new edge' });
  await expect(footer).toHaveAttribute('data-tear', '0');
  await pin.click();
  await expect(footer).toHaveAttribute('data-tear', '1');
  await expect(pin).toHaveAttribute('aria-pressed', 'true');
  await pin.click();
  await expect(footer).toHaveAttribute('data-tear', '0');
});

test('landing and login pages remain distinct and navigate back and forth', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /Agnos/ })).toBeVisible();
  await expect(page.locator('#login-form')).toHaveCount(0);

  await page.getByRole('link', { name: 'Console', exact: true }).first().click();
  await expect(page).toHaveURL(/\/console$/);
  await expect(page.getByRole('heading', { name: /Sign in to run the/ })).toBeVisible();

  await page.getByRole('link', { name: 'Overview', exact: true }).first().click();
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
