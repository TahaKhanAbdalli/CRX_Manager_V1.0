import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Page, type Request } from '@playwright/test';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { localSql } from './local-db';

// PR 8 (B7, Mason 2026-12-08): switching a line's product loads the new product's default rate,
// never the old typed one; with no default the rate is blank, and a note says what happened.
const run = randomUUID().slice(0, 8);
const customerId = randomUUID();
const farm = `Rate Switch Farm ${run}`;
const products = [
  { id: randomUUID(), name: `Rate A ${run}`, rate: '32', unit: 'fl oz' },
  { id: randomUUID(), name: `Rate B ${run}`, rate: '1', unit: 'Gal' },
  { id: randomUUID(), name: `Rate C ${run}`, rate: 'NULL', unit: null },
];

function seed() {
  localSql(`BEGIN;
    INSERT INTO public.customers (id, farm_name, contact_name, assigned_tier, default_commission_split)
      VALUES ('${customerId}', '${farm}', 'Invented Contact', 1, '{"splits":[]}');
    INSERT INTO public.products (id, product_name, product_form, inventory_unit, unit_size, rate_per_acre, rate_unit, quoting_notes, is_active)
      VALUES ${products.map((p) => `('${p.id}', '${p.name}', 'liquid', 'Gal', 'Gal', ${p.rate}, ${p.unit ? `'${p.unit}'` : 'NULL'}, 'Default grower note', true)`).join(', ')};
    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET tier1_price = 7.25, current_cost = 2.25
      WHERE id IN (${products.map((p) => `'${p.id}'`).join(', ')});
    SET LOCAL session_replication_role = origin;
    COMMIT;`);
}

async function signIn(page: Page) {
  await page.goto('/login');
  await page.locator('#email').fill(process.env.LOCAL_TEST_EMAIL!);
  await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

async function choose(page: Page, name: string, opener: ReturnType<Page['getByRole']>) {
  await opener.click();
  await page.getByPlaceholder(/search by name, SKU, category, or vendor/i).fill(name);
  await page.getByRole('dialog', { name: 'Select Product' }).getByRole('button', { name: new RegExp(name) }).click();
}

function stored(quoteId: string) {
  return JSON.parse(localSql(`SELECT coalesce(json_agg(row_to_json(l)), '[]') FROM (
    SELECT i.product_id, i.actual_rate, i.rate_unit, i.acres, i.total_units_needed, i.price_per_unit, i.total_price, i.notes
    FROM public.quote_items i WHERE i.quote_id = '${quoteId}' ORDER BY i.sort_order) l`));
}

test.beforeAll(seed);
test.beforeEach(async ({ page }) => signIn(page));

test('a switched product loads its own rate or asks for one, and Save refuses a blank rate', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto('/quotes/new');
  await page.getByRole('combobox', { name: 'Customer', exact: true }).fill(farm);
  await page.getByRole('option', { name: new RegExp(`^${farm}`) }).click();
  await page.getByRole('button', { name: 'Add one', exact: true }).click();
  await choose(page, products[0].name, page.getByRole('button', { name: 'Select product', exact: true }));
  const rate = page.getByLabel('Actual rate', { exact: true });
  await expect(rate).toHaveValue('32');
  await page.getByLabel('Acres', { exact: true }).fill('80');
  const saved = page.waitForResponse((r) => r.url().endsWith('/rpc/save_quote'));
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  expect((await saved).ok()).toBe(true);
  await expect(page).toHaveURL(/\/quotes\/[0-9a-f-]{36}$/i);
  const quoteId = page.url().split('/').at(-1)!;
  const before = stored(quoteId);
  expect(before).toEqual([expect.objectContaining({ product_id: products[0].id, actual_rate: 32, rate_unit: 'fl oz', acres: 80 })]);

  // A to B: B's own default rate, and the note says so.
  await choose(page, products[1].name, page.getByRole('button', { name: products[0].name, exact: true }));
  await expect(rate).toHaveValue('1');
  const changed = page.getByText('Rate changed from 32 fl oz to 1 Gal', { exact: true });
  await expect(changed).toBeVisible();
  await test.info().attach('switch-to-default-rate', { body: await page.screenshot(), contentType: 'image/png' });

  // Customer view hides the note.
  await page.getByRole('button', { name: 'More actions' }).first().click();
  await page.getByRole('menuitem', { name: 'Customer view (hide costs)' }).click();
  await expect(changed).toHaveCount(0);
  await page.getByRole('button', { name: 'More actions' }).first().click();
  await page.getByRole('menuitem', { name: 'Leave customer view' }).click();
  await expect(changed).toBeVisible();

  // B to C (no default): the rate is blank, never B's or A's, and Save refuses it.
  await choose(page, products[2].name, page.getByRole('button', { name: products[1].name, exact: true }));
  await expect(rate).toHaveValue('');
  await expect(page.getByText('Enter a rate for this product', { exact: true })).toBeVisible();
  await test.info().attach('switch-to-no-default', { body: await page.screenshot(), contentType: 'image/png' });
  let saveCalled = false;
  page.on('request', (r) => { if (r.url().endsWith('/rpc/save_quote')) saveCalled = true; });
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  const confirm = page.getByRole('button', { name: "Yes, they're right" });
  if (await confirm.isVisible({ timeout: 2000 }).catch(() => false)) await confirm.click();
  await expect(page.getByText(`"${products[2].name}" in "Section 1" has acres but no rate. Both are required.`)).toBeVisible();
  expect(saveCalled).toBe(false);
  expect(stored(quoteId)).toEqual(before);

  // Typing a rate clears the note, and Save stores what the rep typed.
  await rate.fill('2');
  await expect(page.getByText('Enter a rate for this product', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Rate unit' }).click();
  await page.getByRole('option', { name: 'Gal', exact: true }).click();
  const resaved = page.waitForResponse((r) => r.url().endsWith('/rpc/save_quote'));
  await page.getByRole('button', { name: /^Save (draft|changes)$/ }).first().click();
  if (await confirm.isVisible({ timeout: 2000 }).catch(() => false)) await confirm.click();
  expect((await resaved).ok()).toBe(true);
  await expect.poll(() => stored(quoteId)).toEqual([expect.objectContaining({
    product_id: products[2].id, actual_rate: 2, rate_unit: 'Gal', acres: 80, total_units_needed: 160, total_price: 1160,
  })]);
  await test.info().attach('stored', { body: JSON.stringify({ before, after: stored(quoteId) }, null, 2), contentType: 'application/json' });
});

async function selectRateUnit(page: Page, unit: string) {
  await page.getByRole('button', { name: 'Rate unit' }).click();
  await page.getByRole('option', { name: unit, exact: true }).click();
}

async function saveQuote(page: Page, label = 'Save draft') {
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/rpc/save_quote')),
    page.getByRole('button', { name: label, exact: true }).click(),
  ]);
  expect(response.ok()).toBe(true);
  expect((await response.json()).quote_id).toMatch(/^[0-9a-f-]{36}$/i);
  await expect(page).toHaveURL(/\/quotes\/[0-9a-f-]{36}$/i);
  return page.url().split('/').at(-1)!;
}

async function editNote(page: Page, note: string) {
  await page.getByRole('button', { name: 'Actions for line 1' }).click();
  await page.getByRole('menuitem', { name: 'Edit note' }).click();
  await page.getByLabel('Line note', { exact: true }).fill(note);
  await page.getByRole('button', { name: 'Done', exact: true }).click();
}

async function verifyQuotePdf(page: Page, name: string, amount: string, note?: string) {
  await page.getByRole('button', { name: 'Preview & send', exact: true }).click();
  const preview = page.getByRole('dialog', { name: 'Preview and send' });
  if (note) {
    const notes = preview.getByRole('button', { name: 'Notes', exact: true });
    if (await notes.getAttribute('aria-pressed') === 'false') await notes.click();
  }
  const [download] = await Promise.all([
    page.waitForEvent('download'), preview.getByRole('button', { name: 'Download', exact: true }).click(),
  ]);
  const path = (await download.path())!;
  const pdfLoad = getDocument({ data: new Uint8Array(readFileSync(path)) });
  const pdf = await pdfLoad.promise;
  try {
    const pages = await Promise.all(Array.from({ length: pdf.numPages }, async (_, index) => (await pdf.getPage(index + 1)).getTextContent()));
    const text = pages.flatMap((p) => p.items.map((item) => 'str' in item ? item.str : '')).join(' ').replace(/\s+/g, ' ');
    for (const printed of [name, '32 fl oz', '20 Gal', amount, ...(note ? [note] : [])]) {
      expect(text).toContain(printed);
    }
  } finally {
    await pdfLoad.destroy();
  }
  await test.info().attach(`quote-${amount}.pdf`, { path, contentType: 'application/pdf' });
  await preview.getByRole('button', { name: 'Close', exact: true }).click();
}

test('selecting the same product preserves the rate, incomplete unit, negotiated price and notes', async ({ page }) => {
  test.setTimeout(120_000);
  const product = products[1];
  const rate = page.getByLabel('Actual rate', { exact: true });
  const price = page.getByLabel('Price per unit', { exact: true });
  const unit = page.getByRole('button', { name: 'Rate unit' });
  const opener = page.getByRole('button', { name: product.name, exact: true });
  const save = page.getByRole('button', { name: 'Save draft', exact: true });
  const sectionName = page.getByRole('combobox', { name: 'Section name', exact: true });
  const note = 'Deliver to north barn';
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await page.goto('/quotes/new');
  await page.getByRole('combobox', { name: 'Customer', exact: true }).fill(farm);
  await page.getByRole('option', { name: new RegExp(`^${farm}`) }).click();
  await page.getByRole('button', { name: 'Add one', exact: true }).click();
  await choose(page, product.name, page.getByRole('button', { name: 'Select product', exact: true }));
  await expect(rate).toHaveValue('1');
  await expect(unit).toHaveText('Gal');
  await page.getByLabel('Acres', { exact: true }).fill('80');
  await rate.fill('32');
  await selectRateUnit(page, 'fl oz');
  const quoteId = await saveQuote(page);
  const before = stored(quoteId);
  expect(before).toEqual([{
    product_id: product.id, actual_rate: 32, rate_unit: 'fl oz', acres: 80, total_units_needed: 20,
    price_per_unit: 7.25, total_price: 145, notes: 'Default grower note',
  }]);

  await opener.click();
  const picker = page.getByRole('dialog', { name: 'Select Product' });
  await picker.getByRole('checkbox', { name: 'Keep open to add several' }).check();
  await picker.getByPlaceholder(/search by name/i).fill(product.name);
  await picker.getByRole('button', { name: new RegExp(product.name) }).click();
  await expect(picker).toBeVisible();
  await expect(picker.getByPlaceholder(/search by name/i)).toHaveValue('');
  await picker.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.getByLabel('Quantity', { exact: true })).toHaveCount(1);
  await expect(rate).toHaveValue('32');
  await expect(unit).toHaveText('fl oz');
  await selectRateUnit(page, '--');
  let saveRequests = 0;
  const countSave = (request: Request) => { if (request.url().endsWith('/rpc/save_quote')) saveRequests += 1; };
  page.on('request', countSave);
  const missingUnit = page.getByRole('alert').filter({ hasText: 'Not saved: fix 1 item.' });
  await save.click();
  await expect(missingUnit).toBeVisible();
  await missingUnit.getByRole('button', { name: 'Dismiss notification' }).click();
  await choose(page, product.name, opener);
  await expect(rate).toHaveValue('32');
  await expect(unit).toHaveText('--');
  await save.click();
  await expect(missingUnit).toBeVisible();
  page.off('request', countSave);
  expect(saveRequests).toBe(0);
  expect(stored(quoteId)).toEqual(before);

  await selectRateUnit(page, 'fl oz');
  await expect(save).toBeDisabled();
  await sectionName.fill('Corrected rate');
  await saveQuote(page);
  await page.reload();
  await expect(rate).toHaveValue('32');
  await expect(unit).toHaveText('fl oz');
  await expect(page.getByLabel('Quantity', { exact: true })).toHaveValue('20');
  expect(stored(quoteId)).toEqual(before);
  await verifyQuotePdf(page, product.name, '$145.00');

  await price.fill('6');
  await editNote(page, note);
  await saveQuote(page);
  await page.reload();
  await choose(page, product.name, opener);
  await expect(price).toHaveValue('6');
  await expect(page.getByText(`Note: ${note}`, { exact: true })).toBeVisible();
  await expect(save).toBeDisabled();
  await sectionName.fill('Negotiated quote');
  await saveQuote(page);
  await page.reload();
  const negotiated = [{ ...before[0], price_per_unit: 6, total_price: 120, notes: note }];
  expect(stored(quoteId)).toEqual(negotiated);
  await verifyQuotePdf(page, product.name, '$120.00', note);

  await editNote(page, '');
  await saveQuote(page);
  await page.reload();
  await choose(page, product.name, opener);
  await expect(save).toBeDisabled();
  await sectionName.fill('Quote with no line note');
  await saveQuote(page);
  await page.reload();
  await expect(price).toHaveValue('6');
  expect(stored(quoteId)).toEqual([{ ...negotiated[0], notes: null }]);

  await page.getByRole('button', { name: 'Preview & send', exact: true }).click();
  await page.getByRole('button', { name: 'Mark as presented', exact: true }).click();
  await page.getByRole('button', { name: 'Mark as presented', exact: true }).last().click();
  // The negotiated price was set by hand, so a never-sent quote asks about it first (#4115).
  await page.getByRole('button', { name: 'Keep prices and mark as presented', exact: true }).click();
  await page.getByRole('button', { name: 'Revise quote', exact: true }).click();
  const reminder = page.getByRole('alertdialog', { name: /^Revise with/ });
  await reminder.getByRole('button', { name: 'Revise', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Save changes', exact: true })).toBeVisible();
  const lineId = localSql(`SELECT id FROM public.quote_items WHERE quote_id = '${quoteId}'`);
  await choose(page, product.name, opener);
  await expect(price).toHaveValue('6');
  await expect(page.getByRole('button', { name: 'Save changes', exact: true })).toBeDisabled();
  await sectionName.fill('Revised booking');
  await saveQuote(page, 'Save changes');
  expect(stored(quoteId)).toEqual([{ ...negotiated[0], notes: null }]);
  expect(localSql(`SELECT id FROM public.quote_items WHERE quote_id = '${quoteId}'`)).toBe(lineId);
  expect(localSql(`SELECT count(*) FROM public.quote_price_changes WHERE quote_id = '${quoteId}'`)).toBe('0');

  await page.getByRole('button', { name: 'Draw from booking', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Whole booking', exact: true }).click();
  await page.getByRole('button', { name: 'Create order', exact: true }).click();
  await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/i);
  const orderId = page.url().split('/').at(-1)!;
  const order = localSql(`SELECT actual_rate, rate_unit, total_units_needed, price_per_unit, total_price
    FROM public.order_items WHERE order_id = '${orderId}'`);
  expect(order).toMatch(/^32(?:\.0+)?\|fl oz\|20(?:\.0+)?\|6(?:\.0+)?\|120(?:\.0+)?$/);
  expect(pageErrors).toEqual([]);
  await test.info().attach('saved-quote-and-order', {
    body: JSON.stringify({ before, negotiated, final: stored(quoteId), order }, null, 2),
    contentType: 'application/json',
  });
});

// Mason 2026-12-12 (#3563): a replacement drops a typed quantity and works it out from its own rate
// and the line's existing acres; with no default rate, Save waits for one. Never reuse the old count.
test('a replacement recalculates a typed quantity from its own rate and the acres', async ({ page }) => {
  test.setTimeout(120_000);
  const qty = page.getByLabel('Quantity', { exact: true });
  await page.goto('/quotes/new');
  await page.getByRole('combobox', { name: 'Customer', exact: true }).fill(farm);
  await page.getByRole('option', { name: new RegExp(`^${farm}`) }).click();
  await page.getByRole('button', { name: 'Add one', exact: true }).click();
  await choose(page, products[0].name, page.getByRole('button', { name: 'Select product', exact: true }));
  await page.getByLabel('Acres', { exact: true }).fill('80');
  await qty.fill('10');
  await expect(page.getByText(/^Entered by hand/)).toBeVisible();
  const quoteId = await saveQuote(page);
  expect(stored(quoteId)).toEqual([expect.objectContaining({ product_id: products[0].id, total_units_needed: 10 })]);

  const confirm = page.getByRole('button', { name: "Yes, they're right" });

  // To B (1 Gal default): the typed 10 is dropped; 1 Gal x 80 acres = 80, saved as worked out.
  await choose(page, products[1].name, page.getByRole('button', { name: products[0].name, exact: true }));
  await expect(page.getByText('Typed quantity cleared. Quantity now uses 1 Gal per acre', { exact: true })).toBeVisible();
  await expect(qty).toHaveValue('80');
  await expect(page.getByText(/^Entered by hand/)).toHaveCount(0);
  await test.info().attach('typed-quantity-recalculated', { body: await page.screenshot(), contentType: 'image/png' });
  const resaved = page.waitForResponse((r) => r.url().endsWith('/rpc/save_quote'));
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  if (await confirm.isVisible({ timeout: 2000 }).catch(() => false)) await confirm.click();
  expect((await resaved).ok()).toBe(true);
  await expect.poll(() => stored(quoteId)).toEqual([expect.objectContaining({
    product_id: products[1].id, actual_rate: 1, rate_unit: 'Gal', acres: 80, total_units_needed: 80, total_price: 580,
  })]);
  const recalculated = stored(quoteId);

  // Type 12 by hand on B, then switch to C (no default rate): the 12 is gone and Save asks for a rate.
  await qty.fill('12');
  await expect(page.getByText(/^Entered by hand/)).toBeVisible();
  await choose(page, products[2].name, page.getByRole('button', { name: products[1].name, exact: true }));
  await expect(page.getByText('Typed quantity cleared. Enter a rate for this product', { exact: true })).toBeVisible();
  await expect(qty).not.toHaveValue('12');
  await test.info().attach('typed-quantity-no-default', { body: await page.screenshot(), contentType: 'image/png' });
  let saveCalled = false;
  page.on('request', (r) => { if (r.url().endsWith('/rpc/save_quote')) saveCalled = true; });
  await page.getByRole('button', { name: /^Save (draft|changes)$/ }).first().click();
  if (await confirm.isVisible({ timeout: 2000 }).catch(() => false)) await confirm.click();
  await expect(page.getByText(`"${products[2].name}" in "Section 1" has acres but no rate. Both are required.`)).toBeVisible();
  expect(saveCalled).toBe(false);
  expect(stored(quoteId)).toEqual(recalculated);
});
