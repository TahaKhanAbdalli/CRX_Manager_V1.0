import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { IS_SCREEN_WALK } from '../target.mjs';
import { localSql } from './local-db';

async function openKnowledge(page: Page) {
  const section = page.getByRole('heading', { name: 'Knowledge', exact: true }).getByRole('button');
  await expect(section).toBeVisible();
  if (await section.getAttribute('aria-expanded') === 'false') await section.click();
}

test('saving one Customer Fact cannot close a newly opened draft', async ({ page }) => {
  test.skip(!IS_SCREEN_WALK, 'Requires the checkout-owned walkthrough lane.');
  test.setTimeout(75_000);
  const customer = randomUUID();
  const farm = `Invented Customer Facts ${customer.slice(0, 8)}`;
  const first = { fact_key: 'first_invented', value_text: 'Original invented customer fact' };
  const second = { fact_key: 'second_invented', value_text: 'New invented customer fact' };
  const firstStarted = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  localSql(`INSERT INTO public.customers (id, farm_name) VALUES ('${customer}', '${farm}');`);

  try {
    await page.routeWebSocket(/\/realtime\/v1\/websocket/, () => {});
    await page.route('**/rest/v1/rpc/log_customer_fact', async (route) => {
      const body = route.request().postDataJSON() as { p_customer_id: string; p_fact_key: string };
      expect(body.p_customer_id).toBe(customer);
      if (body.p_fact_key === first.fact_key) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      await route.continue();
    });
    await page.goto('/login');
    await page.locator('#email').fill(process.env.LOCAL_TEST_EMAIL!);
    await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
    await page.getByRole('button', { name: /sign in/i }).click();
    await expect(page).not.toHaveURL(/login/);
    await page.goto(`/customers/${customer}`);
    await openKnowledge(page);

    const addFact = page.getByRole('button', { name: 'Add Fact', exact: true });
    const modal = page.getByRole('dialog', { name: /Add Customer Fact/i });
    const key = modal.getByLabel('Fact key', { exact: true });
    const value = modal.getByLabel('Value', { exact: true });
    const save = modal.getByRole('button', { name: 'Save for Review', exact: true });
    await addFact.click();
    await key.fill(first.fact_key);
    await value.fill(first.value_text);
    await save.click();
    await firstStarted.promise;
    await expect(save).toBeDisabled();
    await modal.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(modal).toBeHidden();
    await addFact.click();
    await key.fill(second.fact_key);
    await value.fill(second.value_text);

    const refreshed = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname.endsWith('/rest/v1/customer_facts') && url.searchParams.get('customer_id') === `eq.${customer}`;
    });
    releaseFirst.resolve();
    expect((await refreshed).ok()).toBe(true);
    await page.screenshot({ path: test.info().outputPath('first-fact-saved-next-draft.png') });
    await expect(modal).toBeVisible();
    await expect(key).toHaveValue(second.fact_key);
    await expect(value).toHaveValue(second.value_text);
    await expect(save).toBeEnabled();
    await save.click();
    await expect(modal).toBeHidden();

    const saved = localSql(`SELECT json_agg(row_to_json(f) ORDER BY f.fact_key) FROM (
      SELECT fact_key, value_text FROM public.customer_facts WHERE customer_id = '${customer}'
    ) f;`);
    expect(JSON.parse(saved)).toEqual([first, second]);
    await page.reload();
    await openKnowledge(page);
    await expect(page.getByText(first.value_text, { exact: true })).toBeVisible();
    await expect(page.getByText(second.value_text, { exact: true })).toBeVisible();
  } finally {
    releaseFirst.resolve();
    await page.unrouteAll({ behavior: 'wait' });
    try {
      localSql(`BEGIN;
        DELETE FROM public.activity_feed WHERE customer_id = '${customer}';
        DELETE FROM public.customer_facts WHERE customer_id = '${customer}';
        DELETE FROM public.customers WHERE id = '${customer}';
        COMMIT;`);
    } catch (error) {
      expect.soft(error, 'Invented customer and facts cleanup').toBeUndefined();
    }
  }
});
