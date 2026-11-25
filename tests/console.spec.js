import { test, expect } from '@playwright/test';

const TOKEN = 'test-console-token';
const RUN_ID = '12345678-1234-4234-8234-123456789abc';
const CREATED_AT = '2026-11-15T12:00:00.000Z';

function run(status, additions = {}) {
  return {
    id: RUN_ID,
    suite: 'smoke',
    status,
    trigger: 'api',
    createdAt: CREATED_AT,
    startedAt: status === 'queued' ? null : CREATED_AT,
    finishedAt: ['passed', 'failed', 'canceled', 'interrupted'].includes(status) ? '2026-11-15T12:00:02.000Z' : null,
    artifacts: [],
    ...additions,
  };
}

async function setupConsole(page, overrides = {}) {
  const requests = [];
  let runListCalls = 0;
  await page.addInitScript((token) => sessionStorage.setItem('agnos.apiToken', token), TOKEN);
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (!url.pathname.startsWith('/health') &&
        !url.pathname.startsWith('/runs') &&
        url.pathname !== '/audit-events' &&
        url.pathname !== '/github/status-reports/dead-letters') {
      await route.continue();
      return;
    }

    requests.push({
      path: url.pathname,
      method: request.method(),
      authorization: request.headers().authorization,
      body: request.postData(),
    });
    const json = async (status, body, delay = 0) => {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    };

    if (url.pathname === '/health') {
      await json(overrides.healthStatus || 200, { status: 'ok' });
    } else if (url.pathname === '/runs' && request.method() === 'GET') {
      runListCalls += 1;
      const current = overrides.runs instanceof Function ? overrides.runs(runListCalls) : overrides.runs ?? [];
      await json(current.status || 200, current.body ?? current, current.delay || 0);
    } else if (url.pathname === '/runs' && request.method() === 'POST') {
      const launchResponse = overrides.launchResponse;
      if (launchResponse && Object.prototype.hasOwnProperty.call(launchResponse, 'status') && Object.prototype.hasOwnProperty.call(launchResponse, 'body')) {
        await json(launchResponse.status, launchResponse.body);
      } else {
        await json(202, launchResponse || run('queued'));
      }
    } else if (url.pathname === `/runs/${RUN_ID}` && request.method() === 'GET') {
      await json(200, overrides.detail || run('passed'));
    } else if (url.pathname === `/runs/${RUN_ID}/cancel` && request.method() === 'POST') {
      await json(202, overrides.cancelResponse || run('running', { cancelRequestedAt: CREATED_AT }));
    } else if (url.pathname.startsWith(`/runs/${RUN_ID}/artifacts/`) && request.method() === 'GET') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: '{"status":"passed"}',
      });
    } else if (url.pathname === '/audit-events') {
      await json(200, overrides.audit || []);
    } else if (url.pathname === '/github/status-reports/dead-letters') {
      await json(200, overrides.deadLetters || []);
    } else if (url.pathname === `/runs/${RUN_ID}/status-report/retry` && request.method() === 'POST') {
      await json(202, run('passed'));
    } else {
      await json(404, { error: 'Not found' });
    }
  });
  const response = await page.goto('/console');
  return { requests, response };
}

test('shows loading skeletons while run history is pending', async ({ page }) => {
  await setupConsole(page, { runs: { status: 200, body: [], delay: 500 } });
  await expect(page.getByLabel('Loading').first()).toBeVisible();
  await expect(page.getByText('No runs yet')).toBeVisible();
});

test('renders empty history and an empty current-run panel', async ({ page }) => {
  const { requests } = await setupConsole(page);
  await expect(page.getByText('No runs yet')).toBeVisible();
  await expect(page.getByText('No run open')).toBeVisible();
  await expect(page.getByText('No audit events', { exact: true })).toBeVisible();
  await expect(page.getByText('No dead-lettered status reports')).toBeVisible();
  expect(requests.every((request) => request.authorization === `Bearer ${TOKEN}`)).toBe(true);
});

test('animates real run state and disables motion when reduced motion is requested', async ({ page }) => {
  await setupConsole(page, { runs: [run('running')], detail: run('running') });
  const row = page.locator('.table tbody tr').first();
  const status = row.locator('.status--running');
  await expect(row).toBeVisible();
  await expect(status).toBeVisible();

  const motion = await page.evaluate(() => ({
    row: getComputedStyle(document.querySelector('.table tbody tr')).animationName,
    status: getComputedStyle(document.querySelector('.status--running'), '::before').animationName,
  }));
  expect(motion.row).toBe('history-row-enter');
  expect(motion.status).toBe('status-running-pulse');
  expect(await row.evaluate((element) => getComputedStyle(element).animationDuration)).toBe('0.28s');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  const reducedDuration = await row.evaluate((element) => Number.parseFloat(getComputedStyle(element).animationDuration));
  expect(reducedDuration).toBeLessThan(0.001);
});

test('launches fixed smoke suite with optional conversation context', async ({ page }) => {
  const { requests } = await setupConsole(page, { runs: [] });
  const context = page.getByLabel('Conversation context optional');
  await context.fill('  Checkout flow\r\nNeeds review  ');
  const launch = page.getByRole('button', { name: 'Run smoke suite' });
  await expect(launch).toBeEnabled();
  await launch.click();
  await expect(page.getByText('Queued — waiting for a dispatch slot (one run at a time).')).toBeVisible();
  const createRequest = requests.find((request) => request.path === '/runs' && request.method === 'POST');
  expect(createRequest?.authorization).toBe(`Bearer ${TOKEN}`);
  const submitted = JSON.parse(createRequest.body);
  expect(submitted.suite).toBe('smoke');
  expect(submitted.conversationContext.replace(/\r\n?/g, '\n')).toBe('  Checkout flow\nNeeds review  ');
  await expect(context).toHaveValue('');
});

test('preserves conversation context when launch is rejected', async ({ page }) => {
  const { requests } = await setupConsole(page, { runs: [], launchResponse: { status: 400, body: { error: 'conversationContext is invalid' } } });
  const context = page.getByLabel('Conversation context optional');
  await context.fill('Keep this draft');
  await page.getByRole('button', { name: 'Run smoke suite' }).click();
  await expect(context).toHaveValue('Keep this draft');
  expect(requests.some((request) => request.path === '/runs' && request.method === 'POST')).toBe(true);
});

test('shows a retryable history error and recovers on retry', async ({ page }) => {
  const { requests } = await setupConsole(page, {
    runs: (calls) => calls === 1 ? { status: 503, body: { error: 'Store unavailable' } } : [],
  });
  await expect(page.getByText('History unavailable')).toBeVisible();
  await page.getByRole('button', { name: 'Retry' }).first().click();
  await expect(page.getByText('No runs yet')).toBeVisible();
  expect(requests.filter((request) => request.path === '/runs').length).toBeGreaterThanOrEqual(2);
});

test('clears a rejected session token and presents the authentication gate', async ({ page }) => {
  await setupConsole(page, { healthStatus: 401 });
  await expect(page.getByRole('heading', { name: /Sign in to run the/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /Sign in again/ })).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('agnos.apiToken'))).toBeNull();
  await expect(page.getByRole('button', { name: 'Run smoke suite' })).toHaveCount(0);
});

test('opens a running run and submits a cancellation request with bearer auth', async ({ page }) => {
  const { requests } = await setupConsole(page, {
    runs: [run('running')],
    detail: run('running'),
    cancelResponse: run('running', { cancelRequestedAt: CREATED_AT }),
  });
  await expect(page.getByRole('button', { name: /Cancel this run/ })).toBeVisible();
  await page.getByRole('button', { name: /Cancel this run/ }).click();
  await expect(page.getByRole('button', { name: /Cancellation requested, waiting for the worker/ })).toBeVisible();
  const cancelRequest = requests.find((request) => request.path === `/runs/${RUN_ID}/cancel`);
  expect(cancelRequest).toMatchObject({ method: 'POST', authorization: `Bearer ${TOKEN}` });
});

test('shows completed evidence and downloads a listed artifact with bearer auth', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { requests } = await setupConsole(page, {
    runs: [run('passed', { artifacts: ['result.json'] })],
    detail: run('passed', {
      artifacts: ['result.json'],
      result: { title: 'Fixture page', finalUrl: 'http://127.0.0.1:4173/', httpStatus: 200, readyState: 'complete' },
    }),
  });
  await expect(page.getByText('Passed in')).toBeVisible();
  await expect(page.getByText('Fixture page', { exact: true })).toBeVisible();
  await expect(page.getByText('HTTP status')).toBeVisible();
  await expect(page.getByRole('button', { name: `Download result.json for run ${RUN_ID.slice(0, 8)}` })).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: `Download result.json for run ${RUN_ID.slice(0, 8)}` }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('result.json');
  const artifactRequest = requests.find((request) => request.path === `/runs/${RUN_ID}/artifacts/result.json`);
  expect(artifactRequest?.authorization).toBe(`Bearer ${TOKEN}`);
});

test('renders the console shell under strict CSP without inline style attributes', async ({ page }) => {
  const { requests, response } = await setupConsole(page);
  expect(response.headers()['content-security-policy']).toContain("script-src 'self'; style-src 'self'");
  expect(await page.locator('#app-root [style], #app-root style').count()).toBe(0);
  await expect(page.getByRole('contentinfo').getByRole('heading', { name: 'Evidence' })).toBeVisible();
  await expect(page.getByRole('contentinfo').getByRole('link', { name: 'Back to overview' })).toHaveAttribute('href', '/');
  expect(requests.some((request) => request.path === '/health' && request.authorization === `Bearer ${TOKEN}`)).toBe(true);
});

test('keeps the console within a narrow mobile viewport', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 900 });
  await setupConsole(page, { runs: [run('passed')] });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});

test('preserves audited GitHub status retry confirmation', async ({ page }) => {
  const { requests } = await setupConsole(page, {
    runs: [],
    deadLetters: [{
      id: RUN_ID,
      repository: 'owner/repo',
      pullNumber: 7,
      statusReportAttempts: 5,
      statusReportDeadLetteredAt: CREATED_AT,
      statusReportLastError: 'GitHub unavailable',
    }],
  });
  await page.getByRole('button', { name: 'Retry the GitHub status report for owner/repo#7' }).click();
  await expect(page.getByRole('button', { name: 'Confirm retry' })).toBeVisible();
  await page.getByRole('button', { name: 'Confirm retry' }).click();
  const retryRequest = requests.find((request) => request.path === `/runs/${RUN_ID}/status-report/retry`);
  expect(retryRequest).toMatchObject({ method: 'POST', authorization: `Bearer ${TOKEN}` });
});
