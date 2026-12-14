// #3816 (Mason, 2026-12-14): Schedule job copies the SAVED quantities and field, so it refuses while the
// quote has unsaved edits. Once saved, the job carries what the rep last saw.
import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { localSql } from './local-db';

const run = randomUUID().slice(0, 8);
const customerId = randomUUID();
const fieldId = randomUUID();
const farm = `Schedule Unsaved Farm ${run}`;
const product = { id: randomUUID(), name: `Schedule Unsaved Product ${run}` };

test.beforeAll(() => {
  localSql(`BEGIN;
    INSERT INTO public.customers (id, farm_name, contact_name, assigned_tier, default_commission_split)
      VALUES ('${customerId}', '${farm}', 'Invented Contact', 1, '{"splits":[]}');
    INSERT INTO public.fields (id, customer_id, field_name, total_acres) VALUES ('${fieldId}', '${customerId}', 'Invented North ${run}', 80);
    INSERT INTO public.products (id, product_name, product_form, inventory_unit, unit_size, rate_per_acre, rate_unit, is_active)
      VALUES ('${product.id}', '${product.name}', 'liquid', 'Gal', 'Gal', 2, 'Gal', true);
    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET tier1_price = 10.00, current_cost = 6.00 WHERE id = '${product.id}';
    COMMIT;`);
});

async function signIn(page: Page) {
  await page.goto('/login');
  await page.locator('#email').fill(process.env.LOCAL_TEST_EMAIL!);
  await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

test('Schedule job refuses while the quote has unsaved edits, then schedules what was saved', async ({ page }) => {
  let jobRequests = 0;
  page.on('request', (request) => { if (request.url().endsWith('/rpc/create_job_from_quote_section')) jobRequests += 1; });
  await signIn(page);
  await page.goto('/quotes/new');
  await page.getByRole('combobox', { name: 'Customer', exact: true }).fill(farm);
  await page.getByRole('option', { name: new RegExp(`^${farm}`) }).click();
  await expect(async () => {
    await page.getByRole('button', { name: 'Add one' }).click({ timeout: 1000 });
    await expect(page.getByRole('button', { name: 'Select product', exact: true })).toBeVisible({ timeout: 5000 });
  }).toPass();
  await page.getByRole('button', { name: 'Select product', exact: true }).click();
  await page.getByPlaceholder(/search by name, SKU, category, or vendor/i).fill(product.name);
  await page.getByRole('dialog', { name: 'Select Product' }).getByRole('button', { name: new RegExp(product.name) }).click();
  await page.getByLabel('Actual rate').fill('2');
  await page.getByLabel('Acres', { exact: true }).fill('40');
  await page.getByRole('button', { name: 'Save draft', exact: true }).first().click();
  await expect(page).toHaveURL(/\/quotes\/[a-f0-9-]{36}$/);
  const quoteId = page.url().split('/').pop();

  // Make it a planned program with a field, so Schedule job is offered, and reopen it.
  localSql(`UPDATE public.quotes SET is_planned = true WHERE id = '${quoteId}';
    UPDATE public.quote_sections SET field_id = '${fieldId}' WHERE quote_id = '${quoteId}';`);
  await page.reload();
  const schedule = page.getByRole('button', { name: 'Schedule job' });
  await expect(schedule).toBeVisible();

  // An unsaved edit: Schedule job refuses, asks nothing and sends nothing.
  await page.getByLabel('Acres', { exact: true }).fill('50');
  await schedule.click();
  await expect(page.getByText('You have unsaved changes. Save the quote before scheduling a job.')).toBeVisible();
  await expect(page.getByRole('dialog', { name: /Schedule job from a draft booking/ })).toHaveCount(0);
  expect(jobRequests).toBe(0);
  expect(localSql(`SELECT count(*) FROM public.jobs WHERE quote_id = '${quoteId}'`)).toBe('0');
  await test.info().attach('refused', { body: await page.screenshot(), contentType: 'image/png' });

  // Saved: the draft warning shows, and the job carries the saved 50 acres (2 Gal x 50 = 100 Gal).
  await page.getByRole('button', { name: 'Save draft', exact: true }).first().click();
  await expect(page.getByRole('button', { name: 'Save draft', exact: true }).first()).toHaveAttribute('title', 'No changes to save');
  await expect(async () => {
    await schedule.click({ timeout: 1000 });
    await expect(page.getByRole('button', { name: 'Schedule anyway' })).toBeVisible({ timeout: 2000 });
  }).toPass();
  await page.getByRole('button', { name: 'Schedule anyway' }).click();
  await expect(page).toHaveURL(/\/jobs\/[a-f0-9-]{36}$/);
  expect(jobRequests).toBe(1);
  expect(localSql(`SELECT jc.quantity::numeric::text FROM public.job_chemicals jc JOIN public.jobs j ON j.id = jc.job_id
    WHERE j.quote_id = '${quoteId}' AND jc.product_id = '${product.id}'`)).toMatch(/^100(\.0+)?$/);
  await test.info().attach('scheduled', { body: await page.screenshot(), contentType: 'image/png' });
});
