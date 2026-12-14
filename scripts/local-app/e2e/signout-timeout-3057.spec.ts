import { expect, test, type Page } from '@playwright/test';

const logoutPath = /\/auth\/v1\/logout\?scope=(global|local)$/;

function hasStoredSession(page: Page) {
  return page.evaluate(() => Object.keys(localStorage).some((key) => /^sb-.+-auth-token$/.test(key)));
}

async function signIn(page: Page) {
  await page.fill('#email', process.env.LOCAL_TEST_EMAIL!);
  await page.fill('#password', process.env.LOCAL_TEST_PASSWORD!);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Sign out', exact: true }).first()).toBeVisible();
  expect(await hasStoredSession(page)).toBe(true);
}

test.beforeEach(async ({ page }) => {
  await page.goto('/login', { waitUntil: 'domcontentloaded' });
});

test('hung logout clears the saved session while the browser is online', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  expect(await page.evaluate(() => navigator.onLine)).toBe(true);

  const started: string[] = [];
  const aborted: string[] = [];
  // Leave both intercepted requests pending. Only the browser can end them.
  await page.route(logoutPath, (route) => {
    started.push(new URL(route.request().url()).search);
  });
  page.on('requestfailed', (request) => {
    if (logoutPath.test(request.url())) aborted.push(new URL(request.url()).search);
  });

  await page.getByRole('button', { name: 'Sign out', exact: true }).first().click();
  await expect(page).toHaveURL(/\/login$/);
  expect(aborted).toEqual([]);
  await expect.poll(() => hasStoredSession(page), { timeout: 5_000 }).toBe(false);
  await expect.poll(() => started).toEqual(['?scope=global', '?scope=local']);
  await expect.poll(() => aborted, { timeout: 10_000 }).toEqual(['?scope=global', '?scope=local']);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('button', { name: 'Sign In', exact: true })).toBeVisible();
  expect(await hasStoredSession(page)).toBe(false);
  await signIn(page);
});

test('normal logout still uses the global server request', async ({ page }) => {
  await signIn(page);

  const response = page.waitForResponse((reply) => logoutPath.test(reply.url()));
  await page.getByRole('button', { name: 'Sign out', exact: true }).first().click();

  const reply = await response;
  expect(new URL(reply.url()).search).toBe('?scope=global');
  expect(reply.ok()).toBe(true);
  await expect.poll(() => hasStoredSession(page)).toBe(false);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('button', { name: 'Sign In', exact: true })).toBeVisible();
});
