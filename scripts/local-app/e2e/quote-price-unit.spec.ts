// #3582: a quote line's price is per the unit its quantity is counted in. The rep could pick "/ Qt" on a
// per-gallon line: $10 "per quart" on 10 gal saved $100 while the PDF read $10.00/Qt (40 qt = $400).
// Contract: docs/plans/2026-12-14-quote-price-unit-3582-CONTRACT.md. Browser proof on the local test database.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { localSql } from './local-db';

const run = randomUUID().slice(0, 8);
const customerId = randomUUID();
const productId = randomUUID();
const farm = `Price Unit Proof Farm ${run}`;
const productName = `PriceUnit Ten ${run}`;

function seed() {
  localSql(`BEGIN;
    INSERT INTO public.customers (id, farm_name, contact_name, email, assigned_tier, default_commission_split)
      VALUES ('${customerId}', '${farm}', 'Invented Contact', 'price-unit-${run}@fixture.example.test', 1, '{"splits":[]}');
    INSERT INTO public.products (id, product_name, product_form, inventory_unit, unit_size, rate_per_acre, rate_unit, is_active)
      VALUES ('${productId}', '${productName}', 'liquid', 'Gal', 'Gal', 1, 'Gal', true);
    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET tier1_price = 10.00, current_cost = 4.00 WHERE id = '${productId}';
    COMMIT;`);
}

async function signIn(page: Page) {
  await page.goto('/login');
  await page.locator('#email').fill(process.env.LOCAL_TEST_EMAIL!);
  await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

async function pdfText(bytes: Uint8Array) {
  const load = getDocument({ data: bytes });
  const pdf = await load.promise;
  try {
    const pages = await Promise.all(Array.from({ length: pdf.numPages }, async (_, i) => (await pdf.getPage(i + 1)).getTextContent()));
    return pages.flatMap((pg) => pg.items.map((item) => ('str' in item ? item.str : ''))).join(' | ').replace(/ {2,}/g, ' ');
  } finally {
    await load.destroy();
  }
}

async function downloadPdf(page: Page) {
  await page.getByRole('button', { name: 'Preview & send', exact: true }).click();
  const preview: Locator = page.getByRole('dialog', { name: 'Preview and send' });
  await expect(preview.getByRole('img', { name: /Quote .*page 1 of/ })).toBeVisible();
  const [file] = await Promise.all([page.waitForEvent('download'), preview.getByRole('button', { name: 'Download', exact: true }).click()]);
  const text = await pdfText(new Uint8Array(readFileSync((await file.path())!)));
  await page.keyboard.press('Escape');
  return text;
}

const priceBox = (page: Page) => page.getByRole('spinbutton', { name: 'Price per unit' }).first().locator('..');

test.beforeAll(seed);
test.beforeEach(async ({ page }) => signIn(page));

test('the price unit is fixed to the quantity unit; saved row and PDF agree on $10/Gal x 10 Gal = $100', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto('/quotes/new');
  await page.getByRole('combobox', { name: 'Customer', exact: true }).fill(farm);
  await page.getByRole('option', { name: new RegExp(`^${farm}`) }).click();
  await page.getByRole('combobox', { name: 'Section name' }).first().fill('Burndown');
  await page.getByRole('button', { name: 'Add one', exact: true }).last().click();
  await page.getByRole('button', { name: 'Select product', exact: true }).last().click();
  await page.getByPlaceholder(/search by name, SKU, category, or vendor/i).fill(productName);
  await page.getByRole('dialog', { name: 'Select Product' }).getByRole('button', { name: new RegExp(productName) }).click();
  const acres = page.getByLabel('Acres', { exact: true }).last();
  await acres.fill('');
  await acres.fill('10');

  // No price-unit pick remains: the label is the unit the 10 is counted in.
  await expect(priceBox(page).getByRole('button', { name: /Price unit/ })).toHaveCount(0);
  await expect(priceBox(page).getByLabel('Price unit')).toHaveText('/ Gal');
  await test.info().attach('line', { body: await page.screenshot(), contentType: 'image/png' });

  const saved = page.waitForResponse((r) => r.url().endsWith('/rpc/save_quote'));
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  const yes = page.getByRole('button', { name: "Yes, they're right" });
  await Promise.race([saved, yes.waitFor({ timeout: 10_000 }).then(() => yes.click(), () => undefined)]);
  expect((await saved).ok()).toBe(true);
  await expect(page).toHaveURL(/\/quotes\/[0-9a-f-]{36}$/i);
  const quoteId = page.url().split('/').pop()!;

  const row = () => localSql(`SELECT price_unit || ' ' || total_units_needed || ' ' || price_per_unit || ' ' || total_price
    FROM public.quote_items WHERE quote_id = '${quoteId}'`);
  expect(row()).toBe('Gal 10.00 10.00 100.00');
  const first = await downloadPdf(page);
  await test.info().attach('pdf-text', { body: first, contentType: 'text/plain' });
  expect(first).toContain('10 Gal');
  expect(first).toContain('$10.00/Gal');
  expect(first).toContain('$100.00');

  // A line saved earlier with a "/ Qt" label (the bug) opens and prints per Gal, its money unchanged.
  localSql(`UPDATE public.quote_items SET price_unit = 'Qt' WHERE quote_id = '${quoteId}'`);
  await page.reload();
  await expect(priceBox(page).getByLabel('Price unit')).toHaveText('/ Gal');
  const legacy = await downloadPdf(page);
  await test.info().attach('legacy-pdf-text', { body: legacy, contentType: 'text/plain' });
  expect(legacy).toContain('$10.00/Gal');
  expect(legacy).not.toContain('/Qt');
  expect(legacy).toContain('$100.00');
});
