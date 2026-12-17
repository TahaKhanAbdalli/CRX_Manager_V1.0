// Mason's QA, 2026-12-16: 0.09 typed one key at a time saved $9, and 1.9999 saved 29 gal. Setting a whole value at once
// missed both, so every number here is typed key by key, saved, reopened, and read back from the row and the PDF.
// Browser proof on the local test database.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { localSql } from './local-db';

const run = randomUUID().slice(0, 8);
const customerId = randomUUID();
const fieldId = randomUUID();
const farm = `Typed Numbers Farm ${run}`;
// Cheap costs a cent, so no price here is below cost; Costly costs $6; Ounces is sold by the gallon and sprayed at 7 fl oz.
const P = {
  cheap: { id: randomUUID(), name: `Typed Cheap ${run}`, price: 20, cost: 0.01, rate: 0.3, unit: 'Gal' },
  costly: { id: randomUUID(), name: `Typed Costly ${run}`, price: 20, cost: 6, rate: 0.25, unit: 'Gal' },
  ounces: { id: randomUUID(), name: `Typed Ounces ${run}`, price: 128, cost: 60, rate: 7, unit: 'fl oz' },
};

test.beforeAll(() => {
  localSql(`BEGIN;
    INSERT INTO public.customers (id, farm_name, contact_name, email, assigned_tier, default_commission_split)
      VALUES ('${customerId}', '${farm}', 'Invented Contact', 'typed-${run}@fixture.example.test', 1, '{"splits":[]}');
    INSERT INTO public.fields (id, customer_id, field_name, total_acres) VALUES ('${fieldId}', '${customerId}', 'Invented West ${run}', 100);
    ${Object.values(P).map((p) => `INSERT INTO public.products (id, product_name, product_form, inventory_unit, unit_size, rate_per_acre, rate_unit, is_active)
      VALUES ('${p.id}', '${p.name}', 'liquid', 'Gal', 'Gal', ${p.rate}, '${p.unit}', true);`).join('\n')}
    SET LOCAL session_replication_role = replica;
    ${Object.values(P).map((p) => `UPDATE public.products SET tier1_price = ${p.price}, current_cost = ${p.cost} WHERE id = '${p.id}';`).join('\n')}
    COMMIT;`);
});

test.beforeEach(async ({ page }) => {
  await page.goto('/login');
  await page.locator('#email').fill(process.env.LOCAL_TEST_EMAIL!);
  await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/\/login/);
});

const price = (page: Page) => page.getByRole('spinbutton', { name: 'Price per unit' });
const quantity = (page: Page) => page.getByRole('spinbutton', { name: 'Quantity' });
const acres = (page: Page) => page.getByLabel('Acres', { exact: true });

/** Selects what is there and types over it, one key at a time, as a rep does. */
async function typeOver(page: Page, box: ReturnType<typeof price>, text: string) {
  await box.click();
  await box.press('ControlOrMeta+a');
  await box.pressSequentially(text);
  await expect(box).toHaveValue(text);
}

/** Deletes the last `back` keys and types `then`. */
async function correct(box: ReturnType<typeof price>, back: number, then: string) {
  for (let i = 0; i < back; i += 1) await box.press('Backspace');
  await box.pressSequentially(then);
}

/** Puts the whole text in at once, as a paste does, over what is there (no real clipboard is touched). */
async function pasteOver(page: Page, box: ReturnType<typeof price>, text: string) {
  await box.click();
  await box.press('ControlOrMeta+a');
  await page.keyboard.insertText(text);
  await expect(box).toHaveValue(text);
}

async function startDraft(page: Page) {
  await page.goto('/quotes/new');
  await page.getByRole('combobox', { name: 'Customer', exact: true }).fill(farm);
  await page.getByRole('option', { name: new RegExp(`^${farm}`) }).click();
  await page.getByRole('combobox', { name: 'Section name' }).first().fill('Burndown');
}

async function addLine(page: Page, p: { name: string }, acresText: string) {
  const first = (await quantity(page).count()) === 0;
  await page.getByRole('button', { name: first ? 'Add one' : 'Add product', exact: true }).last().click();
  await page.getByRole('button', { name: 'Select product', exact: true }).last().click();
  await page.getByPlaceholder(/search by name, SKU, category, or vendor/i).fill(p.name);
  await page.getByRole('dialog', { name: 'Select Product' }).getByRole('button', { name: new RegExp(p.name) }).click();
  await acres(page).last().fill(acresText);
}

/** Saves, answering the acres question when it is asked, and returns the quote's id. */
async function save(page: Page) {
  const saved = page.waitForResponse((r) => r.url().endsWith('/rpc/save_quote'));
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  const yes = page.getByRole('button', { name: "Yes, they're right" });
  await Promise.race([saved, yes.waitFor({ timeout: 10_000 }).then(() => yes.click(), () => undefined)]);
  expect((await saved).ok()).toBe(true);
  await expect(page).toHaveURL(/\/quotes\/[0-9a-f-]{36}$/i);
  return page.url().split('/').pop()!;
}

/** Each line: quantity | price | total | acres | $/acre. */
const rows = (quoteId: string) => localSql(`SELECT concat_ws('|', trim_scale(total_units_needed::numeric), price_per_unit::numeric(12,2), total_price, trim_scale(acres::numeric), price_per_acre)
  FROM public.quote_items WHERE quote_id = '${quoteId}' ORDER BY sort_order, id`).split('\n');

async function pdfText(page: Page) {
  await page.getByRole('button', { name: 'Preview & send', exact: true }).click();
  const preview = page.getByRole('dialog', { name: 'Preview and send' });
  await expect(preview.getByRole('img', { name: /Quote .*page 1 of/ })).toBeVisible();
  const [file] = await Promise.all([page.waitForEvent('download'), preview.getByRole('button', { name: 'Download', exact: true }).click()]);
  const load = getDocument({ data: new Uint8Array(readFileSync((await file.path())!)) });
  const pdf = await load.promise;
  const pages = await Promise.all(Array.from({ length: pdf.numPages }, async (_, i) => (await pdf.getPage(i + 1)).getTextContent()));
  await load.destroy();
  await page.keyboard.press('Escape');
  const text = pages.flatMap((pg) => pg.items.map((item) => ('str' in item ? item.str : ''))).join(' | ').replace(/ {2,}/g, ' ');
  await test.info().attach('pdf-text', { body: text, contentType: 'text/plain' });
  return text;
}

for (const [device, viewport] of [['desktop', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844 }]] as const) {
test.describe(device, () => {
test.use({ viewport });

test('prices typed key by key save, reopen and print as typed', async ({ page }) => {
  test.setTimeout(240_000);
  const prices = ['0.01', '0.05', '0.09', '0.10', '0.75', '20.25'];
  await startDraft(page);
  for (const text of prices) {
    await addLine(page, P.cheap, '10');
    await typeOver(page, quantity(page).last(), '20');
    await typeOver(page, price(page).last(), text);
  }
  await page.keyboard.press('Tab');
  const id = await save(page);
  // 20 gal each, 10 acres; $/acre is price x 0.3.
  expect(rows(id).map((row) => row.split('|').slice(0, 4).join('|'))).toEqual(
    prices.map((text) => `20|${text}|${(Number(text) * 20).toFixed(2)}|10`));
  await page.reload();
  for (const [i, text] of prices.entries()) expect(Number(await price(page).nth(i).inputValue())).toBe(Number(text));
  const pdf = await pdfText(page);
  for (const text of prices) expect(pdf).toContain(`$${text}/Gal`);
  expect(pdf).toContain('$1.80');
  expect(pdf).not.toContain('$9.00/Gal');
});

test('a price typed below cost asks first, with the price that was typed', async ({ page }) => {
  test.setTimeout(120_000);
  await startDraft(page);
  await addLine(page, P.costly, '80');
  await typeOver(page, price(page), '0.09');
  // Saved with the box still holding the cursor.
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  const dialog = page.getByRole('dialog').filter({ hasText: 'Approve a below-cost price?' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('$0.09').first()).toBeVisible();
  await test.info().attach('below-cost', { body: await page.screenshot(), contentType: 'image/png' });
});

test('quantities typed key by key are rounded once, with typed, blank and checked acres', async ({ page }) => {
  test.setTimeout(240_000);
  const typed: [string, string][] = [['1.9999', '2'], ['9.9999', '10'], ['12.3456', '12.35'], ['2.05', '2.05'], ['50', '50']];
  await startDraft(page);
  for (const [text] of typed) {
    await addLine(page, P.cheap, '10');
    await typeOver(page, quantity(page).last(), text);
  }
  // Blank acres follow the settled quantity: 2 / 0.3 = 6.67.
  await addLine(page, P.cheap, '');
  await typeOver(page, quantity(page).last(), '1.9999');
  await expect(acres(page).last()).toHaveValue('6.67');
  await page.keyboard.press('Tab');
  await expect(quantity(page).last()).toHaveValue('2');
  const id = await save(page);
  const expected = typed.map(([, units]) => `${units}|20.00|${(Number(units) * 20).toFixed(2)}|10|6.00`);
  expect(rows(id)).toEqual([...expected, '2|20.00|40.00|6.67|6.00']);

  // Checked acres (the save asked) stay when the quantity is typed again; typed ones too.
  await typeOver(page, quantity(page).last(), '9.9999');
  await expect(acres(page).last()).toHaveValue('6.67');
  await save(page);
  expect(rows(id)).toEqual([...expected, '10|20.00|200.00|6.67|6.00']);
  await page.reload();
  await expect(quantity(page).last()).toHaveValue('10');
  const pdf = await pdfText(page);
  expect(pdf).toContain('12.35 Gal');
  expect(pdf).not.toContain('29 Gal');
});

test('clearing a quantity clears only the acres it filled', async ({ page }) => {
  test.setTimeout(120_000);
  await startDraft(page);
  await addLine(page, P.cheap, '');
  await typeOver(page, quantity(page), '50');
  await expect(acres(page)).toHaveValue('166.67');
  await quantity(page).press('ControlOrMeta+a');
  await quantity(page).press('Backspace');
  await expect(acres(page)).toHaveValue('');
  await expect(page.getByText(/Figured from quantity/)).toHaveCount(0);
  await quantity(page).pressSequentially('30');
  await expect(acres(page)).toHaveValue('100');
  await acres(page).fill('80');
  await quantity(page).fill('');
  await expect(acres(page)).toHaveValue('80');
});

// Mason, 2026-12-16: "the little $/Acre should stay same whether i have 7.5g or 5.46g on product totals".
test('100 acres at 7 fl oz with 7.5 gal typed: $/acre from the rate, total from 7.5, and the job asks first', async ({ page }) => {
  test.setTimeout(180_000);
  await startDraft(page);
  await addLine(page, P.ounces, '100');
  await expect(quantity(page)).toHaveValue('5.47');
  await expect(page.getByText('$7.00 / acre').first()).toBeVisible();
  await typeOver(page, quantity(page), '7.5');
  // $128 x 7/128 = $7.00 an acre either way; the total is $128 x 7.5.
  await expect(page.getByText('$7.00 / acre').first()).toBeVisible();
  const id = await save(page);
  expect(rows(id)).toEqual(['7.5|128.00|960.00|100|7.00']);

  localSql(`UPDATE public.quotes SET is_planned = true WHERE id = '${id}'; UPDATE public.quote_sections SET field_id = '${fieldId}' WHERE quote_id = '${id}';`);
  await page.reload();
  await page.getByRole('button', { name: 'Schedule job' }).click();
  await expect(page.getByText(`"${P.ounces.name}" has 7.5 Gal entered by hand; rate × acres needs 5.47 Gal.`)).toBeVisible();
  // Both answers are on screen once the question has slid in, on the phone too.
  await expect(page.getByRole('button', { name: 'Schedule anyway' })).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' })).toBeInViewport({ ratio: 1 });
  await page.waitForTimeout(500);
  await test.info().attach('schedule-confirm', { body: await page.screenshot(), contentType: 'image/png' });
  expect(localSql(`SELECT count(*) FROM public.jobs WHERE quote_id = '${id}'`)).toBe('0');
  await page.getByRole('button', { name: 'Schedule anyway' }).click();
  await expect(page).toHaveURL(/\/jobs\/[a-f0-9-]{36}$/);
  expect(Number(localSql(`SELECT jc.quantity FROM public.job_chemicals jc JOIN public.jobs j ON j.id = jc.job_id WHERE j.quote_id = '${id}'`))).toBe(7.5);
});

test('corrected with Backspace or pasted, all four boxes keep the number that shows', async ({ page }) => {
  test.setTimeout(180_000);
  await startDraft(page);
  await addLine(page, P.cheap, '10');
  const rate = page.getByLabel('Actual rate', { exact: true });

  // Rate 0.09 corrected to 0.05, then pasted as 0.0625; acres 10.5 corrected to 10.25: 0.0625 x 10.25 = 0.64 gal.
  await typeOver(page, rate, '0.09');
  await correct(rate, 1, '5');
  await expect(rate).toHaveValue('0.05');
  await expect(quantity(page)).toHaveValue('0.5');
  await pasteOver(page, rate, '0.0625');
  await typeOver(page, acres(page), '10.5');
  await correct(acres(page), 1, '25');
  await expect(acres(page)).toHaveValue('10.25');
  await expect(quantity(page)).toHaveValue('0.64');
  await pasteOver(page, acres(page), '100.5');
  await expect(quantity(page)).toHaveValue('6.28');

  // Quantity 1.9999 cut back to 1.99, then 12.3456 pasted; price 0.10 corrected to 0.05, then 0.09 pasted.
  await typeOver(page, quantity(page), '1.9999');
  await correct(quantity(page), 2, '');
  await expect(quantity(page)).toHaveValue('1.99');
  await pasteOver(page, quantity(page), '12.3456');
  await typeOver(page, price(page), '0.10');
  await correct(price(page), 2, '05');
  await expect(price(page)).toHaveValue('0.05');
  await pasteOver(page, price(page), '0.09');
  await page.keyboard.press('Tab');
  await expect(quantity(page)).toHaveValue('12.35');
  const id = await save(page);
  // 12.35 x $0.09 = $1.11; $0.09 x 0.0625 = $0.01 an acre.
  expect(rows(id)).toEqual(['12.35|0.09|1.11|100.5|0.01']);
  expect(localSql(`SELECT trim_scale(actual_rate::numeric) FROM public.quote_items WHERE quote_id = '${id}'`)).toBe('0.0625');
});

test('a crop program rate typed key by key saves as typed', async ({ page }) => {
  test.setTimeout(120_000);
  const program = `Typed Program ${randomUUID().slice(0, 8)} (invented)`;
  await page.goto('/crop-programs');
  await page.getByRole('button', { name: /New Program|Create First Program/ }).first().click();
  await page.getByLabel('Program Name').fill(program);
  await page.getByRole('combobox', { name: 'Name of section 1' }).fill('Burndown');
  await page.getByLabel('Program Name').click();
  await page.getByRole('button', { name: 'Add products' }).click();
  const picker = page.getByRole('dialog');
  await picker.getByLabel('Search products').fill(P.cheap.name);
  await picker.getByRole('button', { name: P.cheap.name }).click();
  await page.keyboard.press('Escape');
  await expect(picker).toBeHidden();
  const rate = page.getByLabel(/^Rate for /);
  await expect(rate).toHaveValue('0.3');
  await typeOver(page, rate, '0.05');
  await correct(rate, 1, '9');
  await expect(rate).toHaveValue('0.09');
  await page.getByRole('button', { name: 'Create Program' }).click();
  await expect(page.getByText('Program created')).toBeVisible();
  expect(localSql(`SELECT i->>'rate' FROM public.app_settings s, jsonb_array_elements(s.setting_value::jsonb) p, jsonb_array_elements(p->'items') i
    WHERE s.setting_key = 'crop_programs' AND p->>'name' = '${program}';`)).toBe('0.09');
});
});
}
