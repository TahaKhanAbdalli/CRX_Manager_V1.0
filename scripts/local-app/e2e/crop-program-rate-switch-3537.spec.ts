import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { localSql } from './local-db';

// #3537, walked on the local test copy with invented products as the admin: relinking a Crop Program row to a
// different product never keeps the old rate number with the new unit.
// 0. Clearing a row's product blanks its rate.
// 1. A row on a 32 oz product, relinked to a Gal product with no default rate: the rate goes blank and Save refuses.
// 2. Relinked to a product whose default is 1.5 pt: the row shows 1.5 pt.
// 3. A typed rate survives re-picking the same product, and Save stores it.
const run = Date.now();
const oz = { id: randomUUID(), name: `Rate Switch Oz ${run} (invented)` };
const galNoDefault = { id: randomUUID(), name: `Rate Switch Gal ${run} (invented)` };
const pt = { id: randomUUID(), name: `Rate Switch Pt ${run} (invented)` };
const programName = `Rate Switch Program ${run} (invented)`;

async function signIn(page: Page) {
  await page.goto('/login');
  await page.fill('#email', process.env.LOCAL_TEST_EMAIL!);
  await page.fill('#password', process.env.LOCAL_TEST_PASSWORD!);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/login/);
}

const ROW = 'item 1 in Burndown';

async function pick(page: Page, name: string) {
  const box = page.getByRole('combobox', { name: `Product for ${ROW}` });
  await box.click();
  // Part of the name: the picker does not search when the text equals the current product's name.
  await box.fill(name.slice(0, -1));
  await page.getByRole('option').filter({ has: page.getByText(name, { exact: true }) }).click();
}

test('a relinked crop program row never keeps the old rate number (#3537)', async ({ page }) => {
  test.setTimeout(180_000);
  localSql(`INSERT INTO public.products (id, product_name, product_form, inventory_unit, rate_per_acre, rate_unit, is_active) VALUES
    ('${oz.id}', '${oz.name}', 'liquid', 'Gal', 32, 'oz', true),
    ('${galNoDefault.id}', '${galNoDefault.name}', 'liquid', 'Gal', NULL, 'Gal', true),
    ('${pt.id}', '${pt.name}', 'liquid', 'Gal', 1.5, 'pt', true);`);

  await signIn(page);
  await page.goto('/crop-programs');
  await page.getByRole('button', { name: /New Program|Create First Program/ }).first().click();
  await page.getByLabel('Program Name').fill(programName);
  await page.getByRole('combobox', { name: 'Name of section 1' }).fill('Burndown');
  await page.getByLabel('Program Name').click();

  // The first product comes from the same picker the quote screen uses.
  await page.getByRole('button', { name: 'Add products' }).click();
  const picker = page.getByRole('dialog');
  await picker.getByLabel('Search products').fill(oz.name);
  await picker.getByRole('button', { name: new RegExp(oz.name.replace(/[()]/g, '\\$&')) }).click();
  await page.keyboard.press('Escape');
  await expect(picker).toBeHidden();

  const rate = page.getByLabel(`Rate for ${ROW}`);
  // The program has one product row, so its Unit dropdown is the only one (named by its value, then "Unit").
  const unit = page.getByRole('button', { name: /Unit$/ });
  await expect(rate).toHaveValue('32');
  await expect(unit).toContainText('oz');

  // 0. Clearing the product blanks the rate, so the next product cannot inherit 32 oz.
  await page.getByRole('button', { name: 'Clear product' }).click();
  await expect(rate).toHaveValue('');
  await expect(unit).not.toContainText('oz');
  await pick(page, oz.name);
  await expect(rate).toHaveValue('32');

  // 1. No default rate: blank, never "32 Gal"; Save refuses.
  await pick(page, galNoDefault.name);
  await expect(rate).toHaveValue('');
  await expect(unit).toContainText('Gal');
  await page.getByRole('button', { name: 'Create Program' }).click();
  await expect(page.getByText(`Enter a rate and unit for ${galNoDefault.name}`)).toBeVisible();
  await expect(page.getByLabel('Program Name')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('1-blank-rate-save-refused.png'), fullPage: true });

  // 2. A product with a default loads its own rate and unit.
  await pick(page, pt.name);
  await expect(rate).toHaveValue('1.5');
  await expect(unit).toContainText('pt');
  await page.screenshot({ path: test.info().outputPath('2-new-default-loaded.png'), fullPage: true });

  // 3. A typed rate survives re-picking the same product.
  await rate.fill('2');
  await pick(page, pt.name);
  await expect(rate).toHaveValue('2');
  await expect(unit).toContainText('pt');
  await page.getByRole('button', { name: 'Create Program' }).click();
  await expect(page.getByText('Program created')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('3-saved.png'), fullPage: true });

  const saved = localSql(`SELECT i->>'rate' || ' ' || (i->>'rate_unit') FROM public.app_settings s,
      jsonb_array_elements(s.setting_value::jsonb) p, jsonb_array_elements(p->'items') i
    WHERE s.setting_key = 'crop_programs' AND p->>'name' = '${programName}';`);
  expect(saved).toBe('2 pt');
});
