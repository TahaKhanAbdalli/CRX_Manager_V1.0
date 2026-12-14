// #3815 (Mason, 2026-12-14): a new quote line's boxes stay locked until a product is picked, so nothing is
// typed and then dropped by Save draft or put in a unit the product changes. Picking the product opens them.
import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { localSql } from './local-db';

const run = randomUUID().slice(0, 8);
const customerId = randomUUID();
const farm = `Blank Line Farm ${run}`;
const product = { id: randomUUID(), name: `Blank Line Product ${run}` };

test.beforeAll(() => {
  localSql(`BEGIN;
    INSERT INTO public.customers (id, farm_name, contact_name, assigned_tier, default_commission_split)
      VALUES ('${customerId}', '${farm}', 'Invented Contact', 1, '{"splits":[]}');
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

async function pickProduct(page: Page) {
  await page.getByRole('button', { name: 'Select product', exact: true }).click();
  await page.getByPlaceholder(/search by name, SKU, category, or vendor/i).fill(product.name);
  await page.getByRole('dialog', { name: 'Select Product' }).getByRole('button', { name: new RegExp(product.name) }).click();
}

test('a line without a product is locked until one is picked, and Save draft saves', async ({ page }) => {
  let saveRequests = 0;
  page.on('request', (request) => { if (request.url().endsWith('/rpc/save_quote')) saveRequests += 1; });
  await signIn(page);
  await page.goto('/quotes/new');
  await page.getByRole('combobox', { name: 'Customer', exact: true }).fill(farm);
  await page.getByRole('option', { name: new RegExp(`^${farm}`) }).click();
  await expect(async () => {
    await page.getByRole('button', { name: 'Add one' }).click({ timeout: 1000 });
    await expect(page.getByRole('button', { name: 'Select product', exact: true })).toBeVisible({ timeout: 5000 });
  }).toPass();
  await pickProduct(page);
  await page.getByLabel('Actual rate').fill('2');
  await page.getByLabel('Acres', { exact: true }).fill('40');

  // A second line: every box is locked until its product is picked.
  const section1 = page.getByRole('group', { name: 'Section 1', exact: true });
  await section1.getByRole('button', { name: 'Add product', exact: true }).click();
  for (const label of ['Actual rate', 'Quantity', 'Price per unit']) await expect(page.getByLabel(label).last()).toBeDisabled();
  await expect(page.getByLabel('Acres', { exact: true }).last()).toBeDisabled();
  await page.getByRole('button', { name: 'Actions for line 2 in Section 1' }).click();
  await expect(page.getByRole('menuitem', { name: /Add note/ })).toBeDisabled();
  await page.keyboard.press('Escape');
  await test.info().attach('locked-line', { body: await page.screenshot(), contentType: 'image/png' });

  await pickProduct(page);
  for (const label of ['Actual rate', 'Quantity', 'Price per unit']) await expect(page.getByLabel(label).last()).toBeEnabled();
  await expect(page.getByLabel('Price per unit').last()).toHaveValue('10');
  await page.getByLabel('Acres', { exact: true }).last().fill('12');

  await page.getByRole('button', { name: 'Save draft', exact: true }).first().click();
  await expect(page).toHaveURL(/\/quotes\/[a-f0-9-]{36}$/);
  await expect(page.getByRole('region', { name: 'Problems to fix before saving' })).toHaveCount(0);
  expect(saveRequests).toBe(1);
  const quoteId = page.url().split('/').pop();
  expect(localSql(`SELECT count(*) FROM public.quote_items qi JOIN public.quote_sections qs ON qs.id = qi.section_id
    WHERE qs.quote_id = '${quoteId}' AND qi.product_id = '${product.id}'`)).toBe('2');
  await test.info().attach('saved', { body: await page.screenshot(), contentType: 'image/png' });
});
