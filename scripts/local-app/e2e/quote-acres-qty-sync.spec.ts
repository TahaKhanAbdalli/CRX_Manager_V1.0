// Quote line acres <-> quantity and $/acre from the rate (Mason 2026-12-14), browser proof on the local test database.
// Migration 20270428170000_quote_per_acre_from_rate stores the same $/acre the screen shows.
import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { localSql } from './local-db';

const run = randomUUID().slice(0, 8);
const customerId = randomUUID();
const farm = `Acres Qty Farm ${run}`;
const P = { id: randomUUID(), name: `AcresQty Herbicide ${run}` };

test.beforeAll(() => {
  localSql(`BEGIN;
    INSERT INTO public.customers (id, farm_name, contact_name, email, assigned_tier, default_commission_split)
      VALUES ('${customerId}', '${farm}', 'Invented Contact', 'acres-${run}@fixture.example.test', 1, '{"splits":[]}');
    INSERT INTO public.products (id, product_name, product_form, inventory_unit, unit_size, rate_per_acre, rate_unit, is_active)
      VALUES ('${P.id}', '${P.name}', 'liquid', 'Gal', 'Gal', 0.3, 'Gal', true);
    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET tier1_price = 20.00, current_cost = 10.00 WHERE id = '${P.id}';
    COMMIT;`);
});

test.beforeEach(async ({ page }) => {
  await page.goto('/login');
  await page.locator('#email').fill(process.env.LOCAL_TEST_EMAIL!);
  await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/\/login/);
});

async function save(page: Page) {
  const saved = page.waitForResponse((r) => r.url().endsWith('/rpc/save_quote'));
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  const yes = page.getByRole('button', { name: "Yes, they're right" });
  await Promise.race([saved, yes.waitFor({ timeout: 10_000 }).then(() => yes.click(), () => undefined)]);
  expect((await saved).ok()).toBe(true);
  await expect(page).toHaveURL(/\/quotes\/[0-9a-f-]{36}$/i);
}

const stored = (quoteId: string) => localSql(`SELECT acres, total_units_needed, price_per_acre, oz_per_acre, calc_mode, total_price
  FROM public.quote_items WHERE quote_id = '${quoteId}'`).split('\n')[0];

test('acres and quantity follow each other; $/acre stays rate x price; Refigure; saved $/acre matches', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto('/quotes/new');
  await page.getByRole('combobox', { name: 'Customer', exact: true }).fill(farm);
  await page.getByRole('option', { name: new RegExp(`^${farm}`) }).click();
  await page.getByRole('combobox', { name: 'Section name' }).first().fill('Burndown');
  await page.getByRole('button', { name: 'Add one', exact: true }).last().click();
  await page.getByRole('button', { name: 'Select product', exact: true }).last().click();
  await page.getByPlaceholder(/search by name, SKU, category, or vendor/i).fill(P.name);
  await page.getByRole('dialog', { name: 'Select Product' }).getByRole('button', { name: new RegExp(P.name) }).click();

  const acres = page.getByLabel('Acres', { exact: true }).last();
  const qty = page.getByLabel('Quantity', { exact: true }).last();
  const rate = page.getByLabel('Actual rate', { exact: true }).last();

  // A typed quantity fills blank acres (quantity ÷ rate): 50 Gal / 0.3 = 166.67 ac; $/acre = $20 x 0.3 = $6.00.
  // Typed key by key (Luna round 2): acres follow every keystroke while they are still the ones it filled.
  await qty.selectText();
  await qty.pressSequentially('50');
  await expect(acres).toHaveValue('166.67');
  await expect(page.getByText('$6.00 / acre').first()).toBeVisible();
  await expect(page.getByText('Entered by hand')).toBeVisible();
  await expect(page.getByText('Figured from quantity: check')).toBeVisible();

  // A corrected rate keeps the hand-typed quantity; its $/acre ($20 x 0.6 = $12.00) and the still-unchecked
  // acres the quantity filled (50 / 0.6 = 83.33) follow it (Sol).
  await rate.fill('0.6');
  await expect(qty).toHaveValue('50');
  await expect(acres).toHaveValue('83.33');
  await expect(page.getByText('$12.00 / acre').first()).toBeVisible();
  await rate.fill('0.3');
  await expect(qty).toHaveValue('50');
  await expect(acres).toHaveValue('166.67');

  // Typed acres on a hand-typed line keep the quantity; Refigure qty goes to rate x acres (0.3 x 159.67 = 47.9).
  await acres.fill('159.67');
  await expect(qty).toHaveValue('50');
  await page.getByRole('button', { name: 'Refigure quantity from rate and acres' }).click();
  await expect(qty).toHaveValue('47.9');
  await expect(page.getByText('Entered by hand')).toHaveCount(0);

  // Typed acres on a rate line refigure the quantity.
  await acres.fill('160');
  await expect(qty).toHaveValue('48');

  // Bought in 2.5s: 50 Gal typed with acres already set keeps the acres and the $/acre.
  await qty.fill('50');
  await expect(acres).toHaveValue('160');
  await expect(page.getByText('$6.00 / acre').first()).toBeVisible();
  await test.info().attach('hand-typed-line', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });

  await save(page);
  const quoteId = page.url().split('/').pop()!;
  // acres | units | $/acre | oz/acre | mode | total
  expect(stored(quoteId)).toBe('160|50.00|6.00|38.40|units_direct|1000.00');

  // Refigure acres: the line button, then the section button, set acres to quantity ÷ rate.
  await page.getByRole('button', { name: 'Refigure acres from quantity and rate' }).click();
  await expect(acres).toHaveValue('166.67');
  await acres.fill('1');
  await expect(qty).toHaveValue('50');
  await page.getByRole('button', { name: 'Refigure acres from hand-typed quantities' }).click();
  await expect(acres).toHaveValue('166.67');
  // Acres from the quantity bought, not the field: Save asks the rep to check them (Sol).
  await expect(page.getByText('Figured from quantity: check')).toBeVisible();
  await save(page);
  expect(stored(quoteId)).toBe('166.67|50.00|6.00|38.40|units_direct|1000.00');

  // No rate: a typed quantity leaves acres alone and $/acre blank, on screen and stored.
  await rate.fill('');
  await qty.fill('2.5');
  await expect(acres).toHaveValue('166.67');
  await expect(page.getByText('Add a rate to show $/acre').first()).toBeVisible();
  await save(page);
  expect(stored(quoteId)).toBe('166.67|2.50|||units_direct|50.00');
});
