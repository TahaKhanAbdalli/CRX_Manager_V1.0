import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { IS_SCREEN_WALK } from '../target.mjs';

test('the purchase order picker ignores a superseded search error during debounce', async ({ page }) => {
  test.skip(!IS_SCREEN_WALK, 'Requires the checkout-owned walkthrough lane.');
  test.setTimeout(60_000);
  const prefix = `INVENTED-PO-${randomUUID().slice(0, 8)}`;
  const oldQuery = `${prefix}-old`;
  const newQuery = `${prefix}-new`;
  const currentFailure = `${prefix}-current-error`;
  const oldStarted = Promise.withResolvers<void>();
  const releaseOld = Promise.withResolvers<void>();
  const queryFrom = (url: string) => new URL(url).searchParams.get('or') ?? '';
  const seen: string[] = [];

  await page.routeWebSocket(/\/realtime\/v1\/websocket/, () => {});
  await page.route('**/rest/v1/purchase_orders?*', async (route) => {
    const query = queryFrom(route.request().url());
    if (query.includes(prefix)) seen.push(query);
    if (query.includes(oldQuery)) {
      oldStarted.resolve();
      await releaseOld.promise;
    }
    if (query.includes(oldQuery) || query.includes(currentFailure)) {
      await route.fulfill({ status: 400, json: { message: 'Invented purchase order search outage' } });
    } else {
      await route.continue();
    }
  });

  try {
    await page.clock.install();
    await page.goto('/login');
    await page.locator('#email').fill(process.env.LOCAL_TEST_EMAIL!);
    await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
    await page.getByRole('button', { name: /sign in/i }).click();
    await expect(page).not.toHaveURL(/login/);
    await page.goto('/accounts-payable/bills/new');
    const picker = page.getByRole('combobox', { name: 'Link to Purchase Order' });
    await expect(picker).toBeEnabled();
    await page.clock.pauseAt(new Date(Date.now() + 1_000));

    await picker.fill(oldQuery);
    await page.clock.runFor(200);
    await oldStarted.promise;
    await picker.fill(newQuery);
    const oldResponse = page.waitForResponse((response) => queryFrom(response.url()).includes(oldQuery));
    releaseOld.resolve();
    const response = await oldResponse;
    expect(response.status()).toBe(400);
    expect(await response.finished()).toBeNull();
    await page.clock.runFor(199);

    await expect(page.getByText('Searching...', { exact: true })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('replacement-search-wait.png') });
    expect(seen).toHaveLength(1);
    await expect.soft(page.getByText('Failed to search Purchase orders', { exact: false })).toHaveCount(0);

    await page.clock.runFor(1);
    await expect(page.getByText('No matching purchase orders', { exact: true })).toBeVisible();
    expect(seen[1]).toContain(newQuery);

    await picker.fill(currentFailure);
    await page.clock.runFor(200);
    await expect(page.getByText('Purchase order search failed.', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
    await expect(page.getByText('Failed to search Purchase orders', { exact: true })).toHaveCount(1);
    await picker.press('Escape');
    await expect(picker).toHaveAttribute('aria-expanded', 'false');
  } finally {
    releaseOld.resolve();
    await page.unrouteAll({ behavior: 'wait' });
  }
});
