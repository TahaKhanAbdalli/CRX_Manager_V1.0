import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { localSql } from './local-db';

const run = randomUUID().slice(0, 8);
const customerId = randomUUID();
const tierTwoCustomerId = randomUUID();
const farm = `Program Proof Farm ${run}`;
const tierTwoFarm = `Second Program Proof Farm ${run}`;
const repId = randomUUID();
const otherRepId = randomUUID();
const repEmail = (id: string) => `program-rep-${id}@fixture.example.test`;
const programName = `Corn program ${run}`;
const missingProgramName = `Unlinked program ${run}`;
const products = [
  { id: randomUUID(), name: `Liquid Proof ${run}`, form: 'liquid', stock: 'Gal', unit: 'fl oz', programUnit: 'FL OZ', rate: 32, pass: 'Pre-emerge' },
  { id: randomUUID(), name: `Dry Proof ${run}`, form: 'dry', stock: 'Lb', unit: 'Dry oz', programUnit: 'Dry oz', rate: 4, pass: 'Pre-emerge' },
  // Seed rates always use the stock unit. The program can leave it blank.
  { id: randomUUID(), name: `Seed Proof ${run}`, form: 'seed', stock: 'Unit', unit: 'Unit', programUnit: '', rate: 0.25, pass: 'Planting' },
];
const staffNote = 'Internal setup reminder';
const growerNote = 'Grower note for proof';
const missingNames = ['Unlinked A', 'Unlinked B', 'Unlinked C', 'Unlinked D', 'Unlinked E'];
const missingRows = missingNames.map((name, index) => ({
  product_id: randomUUID(), product_name: name, rate: 4,
  rate_unit: index === 4 ? 'Dry oz' : 'oz', section_name: 'Unlinked pass',
}));
let adminId: string;
type OriginalSetting = { setting_value: string | null } | null;
let originalCropPrograms: OriginalSetting;
let seededVersion: string;

function sqlText(value: string) {
  return `'${value.replaceAll("'", "''")}'`;
}

function seed() {
  adminId = localSql(`SELECT id FROM public.profiles WHERE email = ${sqlText(process.env.LOCAL_TEST_EMAIL!)} AND role = 'admin'`);
  expect(adminId).toMatch(/^[a-f0-9-]{36}$/);
  const rows = products.map((product) => ({
    product_id: product.id, product_name: product.name,
    rate_unit: product.programUnit, rate: product.rate, section_name: product.pass, notes: staffNote,
  }));
  const template = { crop_type: 'Corn', season: '2027', is_active: true };
  const setting = JSON.stringify([
    { ...template, id: randomUUID(), name: programName, items: [missingRows[0], ...rows] },
    { ...template, id: randomUUID(), name: missingProgramName, items: missingRows },
  ]);
  const [previous, version] = localSql(`BEGIN;
    INSERT INTO public.unit_conversions (unit, factor_oz, unit_type)
      VALUES ('Dry oz', 1, 'dry') ON CONFLICT (unit) DO NOTHING;
    INSERT INTO public.customers (id, farm_name, contact_name, assigned_tier, default_commission_split)
      VALUES ('${customerId}', '${farm}', 'Invented Contact', 1, '{"splits":[]}'),
             ('${tierTwoCustomerId}', '${tierTwoFarm}', 'Second Invented Contact', 2, '{"splits":[]}');
    INSERT INTO public.products (id, product_name, product_form, inventory_unit, unit_size,
      rate_per_acre, rate_unit, quoting_notes, is_active)
      VALUES ${products.map((p) => `('${p.id}', '${p.name}', '${p.form}', '${p.stock}', '${p.stock}',
        10, '${p.stock}', '${growerNote}', true)`).join(', ')};
    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET tier1_price = 7.25, tier2_price = 9.50, current_cost = 2.25
      WHERE id IN (${products.map((p) => sqlText(p.id)).join(', ')});
    INSERT INTO auth.users (id, instance_id, email, encrypted_password, aud, role, email_confirmed_at,
      confirmation_token, recovery_token, email_change_token_new, email_change, created_at, updated_at)
      SELECT reps.id, u.instance_id, reps.email, u.encrypted_password, u.aud, u.role, now(), '', '', '', '', now(), now()
      FROM auth.users u CROSS JOIN (VALUES ${[repId, otherRepId].map((id) => `('${id}'::uuid, '${repEmail(id)}')`).join(', ')}) reps(id, email)
      WHERE u.id = '${adminId}';
    INSERT INTO public.profiles (id, email, full_name, role, is_active)
      VALUES ${[repId, otherRepId].map((id, index) => `('${id}', '${repEmail(id)}', 'Program Proof Rep ${run} ${index + 1}', 'sales_rep', true)`).join(', ')};
    SET LOCAL session_replication_role = origin;
    -- Capture and replace together, including when the setting does not yet exist.
    LOCK TABLE public.app_settings IN SHARE ROW EXCLUSIVE MODE;
    SELECT COALESCE((SELECT json_build_object('setting_value', setting_value)
      FROM public.app_settings WHERE setting_key = 'crop_programs'), 'null'::json);
    INSERT INTO public.app_settings (setting_key, setting_value) VALUES ('crop_programs', ${sqlText(setting)})
      ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = clock_timestamp()
      RETURNING xmin::text;
    COMMIT;`).split(/\r?\n/);
  originalCropPrograms = JSON.parse(previous);
  seededVersion = version;
}

async function startDraft(page: Page) {
  await page.goto('/quotes/new');
  await page.getByRole('combobox', { name: 'Customer', exact: true }).fill(farm);
  await page.getByRole('option', { name: new RegExp(`^${farm}`) }).click();
}

const quoteCount = () => localSql(`SELECT count(*) FROM public.quotes WHERE customer_id = '${customerId}'`);
const sections = (page: Page) => page.getByRole('combobox', { name: 'Section name' });
const saveDraft = (page: Page) => page.getByRole('button', { name: 'Save draft', exact: true });
const importButton = (page: Page) => page.getByRole('button', { name: 'Add a crop program', exact: true });
const confirmButton = (dialog: Locator) => dialog.getByRole('button', { name: /^Add (?:to quote|\d+ products?)$/ });
const levelChoices = (page: Page, name: 'Firm' | 'Maybe') => page.locator('label', { has: page.getByRole('radio', { name, exact: true }) });

async function openProgram(page: Page, name = programName) {
  await importButton(page).click();
  const dialog = page.getByRole('dialog', { name: 'Add a crop program' });
  await dialog.getByRole('button', { name: /Crop program/ }).click();
  await page.getByRole('option', { name: new RegExp(name) }).click();
  return dialog;
}

async function confirmProgram(dialog: Locator, lineTotal = '145.00') {
  await dialog.getByRole('textbox', { name: 'Acres (optional)' }).fill('80');
  await expect(dialog.getByText(`$${lineTotal}`, { exact: false }).filter({ hasText: /^Total:/ })).toHaveCount(3);
  await confirmButton(dialog).click();
  await expect(dialog).toBeHidden();
}

async function saveNew(page: Page) {
  const saved = page.waitForResponse((response) => response.url().endsWith('/rpc/save_quote'));
  await saveDraft(page).click();
  const response = await saved;
  expect(response.ok(), await response.text()).toBe(true);
  await expect(page).toHaveURL(/\/quotes\/[0-9a-f-]{36}$/i);
  return page.url().split('/').at(-1)!;
}

function storedLines(quoteId: string) {
  return JSON.parse(localSql(`SELECT coalesce(json_agg(row_to_json(lines)), '[]') FROM (
    SELECT s.section_name, s.confidence, s.timing, s.field_id, s.needed_by_date,
      s.section_notes, s.section_header_notes, s.confidence_set_at_switch_on,
      i.product_id, i.actual_rate, i.rate_unit, i.acres, i.total_units_needed, i.unit_size, i.price_unit,
      i.price_per_unit, i.total_price, i.cost_at_quote_cents, i.profit, i.net_margin, i.notes, i.calc_mode
    FROM public.quote_sections s JOIN public.quote_items i ON s.id = i.section_id
    WHERE s.quote_id = ${sqlText(quoteId)} ORDER BY s.sort_order, i.sort_order
  ) AS lines`));
}

async function chooseProduct(page: Page, product: typeof products[number], opener: Locator) {
  await opener.click();
  await page.getByPlaceholder(/search by name, SKU, category, or vendor/i).fill(product.name);
  await page.getByRole('dialog', { name: 'Select Product' }).getByRole('button', { name: new RegExp(product.name) }).click();
}

async function addHandLine(page: Page, product: typeof products[number], firstInSection: boolean) {
  await page.getByRole('button', { name: firstInSection ? 'Add one' : 'Add product', exact: true }).last().click();
  await chooseProduct(page, product, page.getByRole('button', { name: 'Select product', exact: true }).last());
  await page.getByLabel('Actual rate', { exact: true }).last().fill(String(product.rate));
  const unit = page.getByRole('button', { name: 'Rate unit' }).last();
  await unit.click();
  await page.getByRole('option', { name: product.unit, exact: true }).click();
  const acres = page.getByLabel('Acres', { exact: true }).last();
  // A hand line below another can start at 80 already. Clear the prefill before typing 80 explicitly.
  await acres.fill('');
  await acres.fill('80');
}

async function signIn(page: Page, email = process.env.LOCAL_TEST_EMAIL!) {
  await page.goto('/login');
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

function evidence(name: string, values: unknown) {
  return test.info().attach(name, { body: JSON.stringify(values, null, 2), contentType: 'application/json' });
}

function restoreProgramSql(original: OriginalSetting, version: string) {
  // A later write owns the row, even if it saved identical text.
  const owned = `setting_key = 'crop_programs' AND xmin = ${sqlText(version)}::xid`;
  if (!original) return `DELETE FROM public.app_settings WHERE ${owned}`;
  const value = original.setting_value === null ? 'NULL' : sqlText(original.setting_value);
  return `UPDATE public.app_settings SET setting_value = ${value}, updated_at = clock_timestamp() WHERE ${owned}`;
}

test.beforeAll(seed);
test.afterAll(() => {
  if (seededVersion) localSql(restoreProgramSql(originalCropPrograms, seededVersion));
});
test.beforeEach(async ({ page }) => signIn(page));

test('cleanup leaves a newer local crop program edit alone', () => {
  const newer = JSON.stringify([{ name: `Later edit ${run}` }]);
  // Exercise the real cleanup without leaving a change in the walkthrough database.
  expect(localSql(`BEGIN;
    UPDATE public.app_settings SET setting_value = setting_value WHERE setting_key = 'crop_programs';
    ${restoreProgramSql(originalCropPrograms, seededVersion)} RETURNING 'overwrote same-value edit';
    UPDATE public.app_settings SET setting_value = ${sqlText(newer)} WHERE setting_key = 'crop_programs';
    ${restoreProgramSql(originalCropPrograms, seededVersion)};
    SELECT setting_value FROM public.app_settings WHERE setting_key = 'crop_programs';
    ROLLBACK;`)).toBe(newer);
});

test('a rejected import saves nothing and correcting the seed acres saves exactly once', async ({ page }) => {
  test.setTimeout(90_000);
  const before = quoteCounts();
  await startDraft(page);
  const note = page.getByLabel('Note at the bottom of the quote');
  await note.fill(`Before refusal ${run}`);
  const dialog = await openProgram(page);
  const acres = dialog.getByRole('textbox', { name: 'Acres (optional)' });
  await acres.fill('80.000000000000001');
  await expect(acres).toHaveAccessibleDescription('Enter acres with fewer significant digits.');
  await expect(confirmButton(dialog)).toBeDisabled();
  await acres.fill('1');
  await expect(dialog.getByText(/is sold by the whole item/)).toBeVisible();
  await confirmButton(dialog).click();
  const refused = page.waitForResponse(saveEndpoint);
  await saveDraft(page).click();
  const response = await refused;
  expect(response.ok()).toBe(false);
  expect((await response.json()).message).toContain('WHOLE_ITEMS_ONLY');
  await expect(page).toHaveURL(/\/quotes\/new$/);
  await expect(sections(page)).toHaveCount(2);
  await expect(page.getByText(/Enter a whole number/).first()).toBeVisible();
  await expect(note).toHaveValue(`Before refusal ${run}`);
  const afterRefusal = quoteCounts();
  expect(afterRefusal).toEqual(before);

  const seedAcres = page.getByLabel('Acres', { exact: true }).last();
  await expect(seedAcres).toHaveValue('1');
  await seedAcres.fill('4');
  const id = await saveNew(page);
  await page.reload();
  await expect(sections(page).last()).toHaveValue('Planting');
  await expect(seedAcres).toHaveValue('4');
  const afterRetry = quoteCounts();
  expect(afterRetry).toEqual({ quotes: before.quotes + 1, sections: before.sections + 2, items: before.items + 3, holds: before.holds });
  await expect(note).toHaveValue(`Before refusal ${run}`);
  const lines = storedLines(id);
  expect(lines).toHaveLength(3);
  expect(lines[2]).toMatchObject({ product_id: products[2].id, acres: 4, total_units_needed: 1, total_price: 7.25 });
  await evidence('rejected-import-retry', { before, afterRefusal, afterRetry, lines });
});

test('a crop program previews, saves and prints like hand-entered lines', async ({ page }) => {
  test.setTimeout(120_000);
  const before = Number(quoteCount());
  await startDraft(page);
  const missing = await openProgram(page, missingProgramName);
  for (const [index, name] of missingNames.entries()) {
    await expect(missing.getByText(`Item ${index + 1} · ${name} · Product no longer active or not found.`)).toBeVisible();
  }
  await expect(confirmButton(missing)).toBeDisabled();
  await missing.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(sections(page)).toHaveCount(1);
  await expect(sections(page).first()).toHaveValue('Section 1');

  const dialog = await openProgram(page);
  await expect(dialog.getByText('Total needs acres', { exact: true })).toHaveCount(3);
  await expect(dialog.getByText('staff note, not printed', { exact: false })).toHaveCount(3);
  await expect(dialog.getByText('Adds 2 sections (3 products). 1 skipped. Save the quote to keep them.')).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Acres (optional)' }).fill('1');
  await expect(dialog.getByText(`${products[2].name} is sold by the whole item, so 0.25 can't be saved. Change the acres or rate after adding.`)).toBeVisible();
  const wholeItemSummary = dialog.getByText('1 product needs a whole number before Save.');
  await expect(wholeItemSummary).toBeVisible();
  await expect(confirmButton(dialog)).toBeEnabled();
  await dialog.getByRole('textbox', { name: 'Acres (optional)' }).fill('80');
  await expect(dialog.getByText(/is sold by the whole item/)).toHaveCount(0);
  await expect(wholeItemSummary).toHaveCount(0);
  for (const width of [360, 390, 430, 768, 820, 1024, 1180, 1280, 1366, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    const body = dialog.locator('[data-modal-body]');
    expect(await body.evaluate((element) => element.scrollWidth - element.clientWidth), `dialog overflow at ${width}px`).toBe(0);
    await expect(confirmButton(dialog)).toBeInViewport();
    await expect(dialog.getByText('Program total $435.00')).toBeInViewport();
    if (width === 390 || width === 1440) await test.info().attach(`preview-${width}px`, {
      body: await page.screenshot(), contentType: 'image/png',
    });
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  await confirmProgram(dialog);
  await expect(page.getByText(`Added 2 sections from ${programName}. Save the quote to keep them.`)).toBeVisible();
  await expect(page.getByRole('group', { name: 'Pre-emerge', exact: true })).toBeFocused();
  await expect(page.getByRole('group', { name: 'Pre-emerge', exact: true })).toBeInViewport();
  await expect(sections(page)).toHaveCount(2);
  await expect(sections(page).first()).toHaveValue('Pre-emerge');
  await expect(sections(page).last()).toHaveValue('Planting');
  await expect(page.getByRole('radio', { name: 'Just quoting', checked: true })).toHaveCount(2);
  expect(Number(quoteCount())).toBe(before);

  const importedId = await saveNew(page);
  await page.reload();
  await expect(sections(page).last()).toHaveValue('Planting');
  const imported = storedLines(importedId);
  expect(imported).toEqual(products.map((p) => expect.objectContaining({
    section_name: p.pass, confidence: null, timing: null, field_id: null, needed_by_date: null,
    section_notes: null, section_header_notes: null, confidence_set_at_switch_on: false,
    product_id: p.id, actual_rate: p.rate, rate_unit: p.unit, unit_size: p.stock, price_unit: p.stock,
    acres: 80, total_units_needed: 20, price_per_unit: 7.25, total_price: 145, cost_at_quote_cents: 225,
    profit: 100, notes: growerNote, calc_mode: 'rate_acres',
  })));
  expect(localSql(`SELECT count(*) FROM public.inventory_holds WHERE source_id = '${importedId}' AND is_active`)).toBe('0');

  await page.getByRole('button', { name: 'Preview & send', exact: true }).click();
  const preview = page.getByRole('dialog', { name: 'Preview and send' });
  const notes = preview.getByRole('button', { name: 'Notes', exact: true });
  if (await notes.getAttribute('aria-pressed') === 'false') await notes.click();
  await expect(preview.getByRole('img', { name: /Quote .*page 1 of/ })).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent('download'), preview.getByRole('button', { name: 'Download', exact: true }).click(),
  ]);
  const pdfLoad = getDocument({ data: new Uint8Array(readFileSync((await download.path())!)) });
  const pdf = await pdfLoad.promise;
  try {
    const pages = await Promise.all(Array.from({ length: pdf.numPages }, async (_, index) => (await pdf.getPage(index + 1)).getTextContent()));
    const text = pages.flatMap((pdfPage) => pdfPage.items.map((item) => 'str' in item ? item.str : '')).join(' ');
    for (const expected of [...products.map((p) => p.name), 'Pre-emerge', 'Planting', growerNote, '$435.00']) {
      expect(text).toContain(expected);
    }
    expect(text).not.toContain(staffNote);
  } finally {
    await pdfLoad.destroy();
  }

  await startDraft(page);
  await sections(page).first().fill('Pre-emerge');
  await addHandLine(page, products[0], true);
  await addHandLine(page, products[1], false);
  await page.getByRole('button', { name: /Add a section/ }).click();
  await sections(page).last().fill('Planting');
  await addHandLine(page, products[2], true);
  const manualId = await saveNew(page);
  const hand = storedLines(manualId);
  expect(hand).toEqual(imported);
  const defaults = JSON.parse(localSql(`SELECT jsonb_agg(to_jsonb(p)) FROM (
    SELECT id, rate_per_acre, rate_unit FROM public.products
    WHERE id IN (${products.map((p) => sqlText(p.id)).join(', ')}) ORDER BY product_name
  ) p`));
  expect(defaults).toEqual(expect.arrayContaining(products.map((p) => ({
    id: p.id, rate_per_acre: 10, rate_unit: p.stock,
  }))));
  await evidence('06-parity', { defaults, quotesBefore: before, importedId, imported, manualId, hand });
});

const saveEndpoint = '**/rpc/save_quote';

type StoredRow = { id: string; [key: string]: unknown };
type StoredQuote = { quote: StoredRow; sections: StoredRow[]; items: StoredRow[]; holds: StoredRow[]; jobs: StoredRow[] };

function storedQuote(id: string): StoredQuote {
  return JSON.parse(localSql(`SELECT jsonb_build_object(
    'quote', to_jsonb(q),
    'sections', coalesce((SELECT jsonb_agg(to_jsonb(s) ORDER BY s.sort_order, s.id) FROM public.quote_sections s WHERE s.quote_id = q.id), '[]'),
    'items', coalesce((SELECT jsonb_agg(to_jsonb(i) ORDER BY s.sort_order, i.sort_order, i.id)
      FROM public.quote_items i JOIN public.quote_sections s ON s.id = i.section_id WHERE i.quote_id = q.id), '[]'),
    'holds', coalesce((SELECT jsonb_agg(to_jsonb(h) ORDER BY h.product_id, h.quantity, h.id) FROM public.inventory_holds h WHERE h.source_id = q.id), '[]'),
    'jobs', coalesce((SELECT jsonb_agg(to_jsonb(j) ORDER BY j.id) FROM public.jobs j WHERE j.quote_id = q.id), '[]')
  ) FROM public.quotes q WHERE q.id = ${sqlText(id)}`));
}

function quoteCounts() {
  return JSON.parse(localSql(`WITH qs AS (SELECT id FROM public.quotes WHERE customer_id IN ('${customerId}', '${tierTwoCustomerId}'))
    SELECT jsonb_build_object('quotes', (SELECT count(*) FROM qs),
      'sections', (SELECT count(*) FROM public.quote_sections WHERE quote_id IN (SELECT id FROM qs)),
      'items', (SELECT count(*) FROM public.quote_items WHERE quote_id IN (SELECT id FROM qs)),
      'holds', (SELECT count(*) FROM public.inventory_holds WHERE product_id IN (${products.map((p) => sqlText(p.id)).join(', ')})))`));
}

function withoutColumns(rows: StoredRow[], ...keys: string[]) {
  return rows.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => !keys.includes(key))));
}

function expectOriginalRows(before: StoredQuote, after: StoredQuote) {
  for (const table of ['sections', 'items'] as const) {
    const originalIds = new Set(before[table].map((row) => row.id));
    expect(withoutColumns(after[table].filter((row) => originalIds.has(row.id)), 'created_at', 'updated_at'))
      .toEqual(withoutColumns(before[table], 'created_at', 'updated_at'));
  }
  expect(after.jobs).toEqual(before.jobs);
}

async function saveExisting(page: Page, button = saveDraft(page)) {
  const saved = page.waitForResponse((response) => response.url().endsWith('/rpc/save_quote'));
  await button.click();
  const response = await saved;
  expect(response.ok(), await response.text()).toBe(true);
  await expect(button).toBeDisabled();
}

async function dropNextSaveReply(page: Page) {
  // The local database commits, but the browser never receives that reply.
  await page.route(saveEndpoint, async (route) => {
    const response = await route.fetch();
    expect(response.ok(), await response.text()).toBe(true);
    await route.abort('connectionreset');
  }, { times: 1 });
}

test('a failed save keeps the import, and retries and stale editors preserve the saved lines', async ({ page }) => {
  test.setTimeout(120_000);
  const before = Number(quoteCount());
  await startDraft(page);
  const note = page.getByLabel('Note at the bottom of the quote');
  await note.fill(`Before import ${run}`);
  await confirmProgram(await openProgram(page));

  await dropNextSaveReply(page);
  await saveDraft(page).click();
  await expect.poll(() => Number(quoteCount())).toBe(before + 1);
  await expect(saveDraft(page)).toBeEnabled();
  await expect(page).toHaveURL(/\/quotes\/new$/);

  const quoteId = await saveNew(page);
  expect(Number(quoteCount())).toBe(before + 1);
  const firstImport = storedQuote(quoteId);
  expect(firstImport.items).toHaveLength(3);
  await expect(note).toHaveValue(`Before import ${run}`);

  const secondEditor = await page.context().newPage();
  await secondEditor.goto(`/quotes/${quoteId}`);
  await confirmProgram(await openProgram(secondEditor));
  await secondEditor.getByLabel('Note at the bottom of the quote').fill(`Stale edit ${run}`);

  await confirmProgram(await openProgram(page));
  await dropNextSaveReply(page);
  await saveDraft(page).click();
  await expect.poll(() => storedLines(quoteId)).toHaveLength(6);
  await expect(saveDraft(page)).toBeEnabled();
  await saveDraft(page).click();
  await expect(saveDraft(page)).toBeDisabled();
  const secondImport = storedQuote(quoteId);
  expect(secondImport.items).toHaveLength(6);
  expectOriginalRows(firstImport, secondImport);

  const countsBeforeRefusal = quoteCounts();
  const refused = secondEditor.waitForResponse((response) => response.url().endsWith('/rpc/save_quote'));
  await saveDraft(secondEditor).click();
  const response = await refused;
  const error = await response.json();
  expect(response.ok()).toBe(false);
  expect(error.message).toContain('QUOTE_STALE_WRITE');
  await expect(secondEditor.getByRole('alertdialog', { name: 'Reload this quote before saving?' })).toBeVisible();
  await expect(sections(secondEditor)).toHaveCount(4);
  await expect(secondEditor.getByLabel('Note at the bottom of the quote')).toHaveValue(`Stale edit ${run}`);
  const refusedSnapshot = storedQuote(quoteId);
  const countsAfterRefusal = quoteCounts();
  expect(refusedSnapshot).toEqual(secondImport);
  expect(countsAfterRefusal).toEqual(countsBeforeRefusal);
  await evidence('11-retries-and-server-refusal', {
    firstImport, secondImport, refusedSnapshot, countsBeforeRefusal, countsAfterRefusal, refusal: error.message,
  });
});

async function markPresented(page: Page, id: string) {
  await page.getByRole('button', { name: 'Preview & send', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Preview and send' });
  await dialog.getByRole('button', { name: 'Mark as presented', exact: true }).click();
  // A quote with a price typed by hand asks first (#4115).
  const keep = page.getByRole('button', { name: 'Keep prices and mark as presented', exact: true });
  const revise = page.getByRole('button', { name: 'Revise quote', exact: true });
  await expect(keep.or(revise).first()).toBeVisible();
  if (await keep.isVisible()) await keep.click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('button', { name: 'Revise quote', exact: true })).toBeVisible();
  expect(storedQuote(id).quote.status).toBe('sent');
}

async function reviseBooking(page: Page, id: string) {
  await page.getByRole('button', { name: 'Revise quote', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Save changes', exact: true })).toBeDisabled();
  expect(storedQuote(id).quote.status).toBe('revised');
}

async function createBooking(page: Page, label: string) {
  await startDraft(page);
  await sections(page).first().fill('Firm booking');
  await addHandLine(page, products[0], true);
  await levelChoices(page, 'Firm').click();
  await page.getByRole('button', { name: /Add a section/ }).click();
  await sections(page).last().fill('Maybe booking');
  await addHandLine(page, products[1], true);
  await levelChoices(page, 'Maybe').last().click();
  const id = await saveNew(page);
  localSql(`UPDATE public.quote_sections SET needed_by_date = (now() AT TIME ZONE 'America/Chicago')::date + 10
    WHERE quote_id = '${id}'`);
  await page.reload();
  await markPresented(page, id);
  await reviseBooking(page, id);
  localSql(`INSERT INTO public.jobs (job_number, customer_id, status, job_date, quote_id, quote_section_id, created_by, total_acres)
    SELECT 'JOB-PROGRAM-${run}-${label}', '${customerId}', 'scheduled', current_date + 10, quote_id, id, '${adminId}', 80
    FROM public.quote_sections WHERE quote_id = '${id}' AND confidence = 'firm'`);
  await page.reload();
  await expect(page.getByRole('button', { name: `Job JOB-PROGRAM-${run}-${label}`, exact: true })).toBeVisible();
  return id;
}

function purchasingMaybe() {
  return JSON.parse(localSql(`BEGIN;
    SET LOCAL ROLE authenticated;
    SET LOCAL request.jwt.claim.sub = '${adminId}';
    SELECT jsonb_agg(jsonb_build_object('product_id', p->>'product_id', 'month', m->>'month', 'maybe', m->'maybe')
      ORDER BY p->>'product_id', m->>'month')
    FROM jsonb_array_elements(public.get_purchasing_plan(6)->'products') p
    CROSS JOIN LATERAL jsonb_array_elements(p->'months') m
    WHERE p->>'product_id' IN (${products.map((product) => sqlText(product.id)).join(', ')}) AND (m->>'maybe')::numeric > 0;
    ROLLBACK;`));
}

test('revised import matches a control Save and leaves another quote’s Firm holds and purchasing Maybe unchanged', async ({ page }) => {
  test.setTimeout(180_000);
  const editNote = `Same revised save ${run}`;
  const controlId = await createBooking(page, 'CONTROL');
  const importedId = await createBooking(page, 'IMPORT');
  const controlBefore = storedQuote(controlId);
  const importBefore = storedQuote(importedId);
  expect(importBefore.quote).toMatchObject({ status: 'revised' });
  expect(importBefore.jobs[0]).toMatchObject({ quote_section_id: importBefore.sections[0].id, status: 'scheduled', invoice_id: null });
  expect(importBefore.holds).toEqual([expect.objectContaining({ quantity: 20, hold_type: 'crop_program', is_active: true })]);

  const compareSave = page.getByRole('button', { name: 'Save changes', exact: true });
  const footer = page.getByLabel('Note at the bottom of the quote');
  await page.goto(`/quotes/${controlId}`);
  await footer.fill(editNote);
  await saveExisting(page, compareSave);
  const controlAfter = storedQuote(controlId);
  expectOriginalRows(controlBefore, controlAfter);
  const maybeBefore = purchasingMaybe();
  expect(maybeBefore).toEqual([expect.objectContaining({ product_id: products[1].id, maybe: 40 })]);

  await page.goto(`/quotes/${importedId}`);
  await footer.fill(editNote);
  await confirmProgram(await openProgram(page));
  expect(storedQuote(importedId)).toEqual(importBefore);
  await saveExisting(page, compareSave);
  await page.reload();
  await expect(sections(page).last()).toHaveValue('Planting');
  const importAfter = storedQuote(importedId);
  const controlAfterImport = storedQuote(controlId);
  const maybeAfter = purchasingMaybe();
  expectOriginalRows(importBefore, importAfter);
  expect(importAfter.sections).toHaveLength(4);
  expect(importAfter.items).toHaveLength(5);
  for (const table of ['sections', 'items'] as const) {
    const ignore = ['id', 'quote_id', 'section_id', 'created_at', 'updated_at'];
    expect(withoutColumns(importAfter[table].slice(0, controlAfter[table].length), ...ignore))
      .toEqual(withoutColumns(controlAfter[table], ...ignore));
  }
  // The ordinary save recreates this quote's hold rows. Compare their saved values and verify the other quote verbatim.
  const holdAuditFields = ['id', 'created_at', 'updated_at', 'source_id', 'notes'];
  expect(withoutColumns(importAfter.holds, ...holdAuditFields)).toEqual(withoutColumns(controlAfter.holds, ...holdAuditFields));
  expect(withoutColumns(importAfter.holds, 'id', 'created_at', 'updated_at'))
    .toEqual(withoutColumns(importBefore.holds, 'id', 'created_at', 'updated_at'));
  expect(controlAfterImport).toEqual(controlAfter);
  expect(maybeAfter).toEqual(maybeBefore);
  expect(importAfter.sections.slice(2)).toEqual(Array.from({ length: 2 }, () => expect.objectContaining({
    confidence: null, timing: null, needed_by_date: null, field_id: null, confidence_set_at_switch_on: false,
  })));
  await evidence('07-08-bookings-and-purchasing', { controlBefore, controlAfter, controlAfterImport, importBefore, importAfter, maybeBefore, maybeAfter });
});

test('legacy manual price, sent-price lock, direct quantity and unit spelling survive import', async ({ page }) => {
  test.setTimeout(120_000);
  await startDraft(page);
  await sections(page).first().fill('Legacy mixed quote');
  await levelChoices(page, 'Firm').click();
  await addHandLine(page, products[0], true);
  await page.getByLabel('Price per unit', { exact: true }).first().fill('8.50');
  await addHandLine(page, products[1], false);
  await addHandLine(page, products[2], false);
  await page.getByLabel('Quantity', { exact: true }).last().fill('7');
  const id = await saveNew(page);
  await markPresented(page, id);
  await reviseBooking(page, id);
  localSql(`BEGIN; SET LOCAL session_replication_role = replica;
    UPDATE public.quote_items SET rate_unit = 'FL OZ' WHERE quote_id = '${id}' AND product_id = '${products[0].id}';
    UPDATE public.products SET tier1_price = 9.25 WHERE id = '${products[1].id}';
    COMMIT;`);
  try {
    const before = storedQuote(id);
    expect(before.items).toMatchObject([
      { price_override: 8.50, price_per_unit: 8.50, rate_unit: 'FL OZ' },
      { price_override: null, price_per_unit: 7.25, rate_unit: 'Dry oz' },
      { calc_mode: 'units_direct', total_units_needed: 7, price_per_unit: 7.25 },
    ]);
    await page.reload();
    const dialog = await openProgram(page);
    await dialog.getByRole('textbox', { name: 'Acres (optional)' }).fill('80');
    await expect(dialog.getByText('Program total $475.00')).toBeVisible();
    await confirmButton(dialog).click();
    await expect(dialog).toBeHidden();
    await saveExisting(page, page.getByRole('button', { name: 'Save changes', exact: true }));
    await page.reload();
    await expect(sections(page).first()).toHaveValue('Legacy mixed quote');
    await expect(page.getByRole('button', { name: 'Rate unit' }).first()).toHaveText('FL OZ');
    const after = storedQuote(id);
    expectOriginalRows(before, after);
    expect(after.items).toHaveLength(6);
    expect(after.items.find((line) => line.product_id === products[1].id && line.section_id !== before.sections[0].id))
      .toMatchObject({ price_per_unit: 9.25, total_price: 185 });
    await evidence('09-legacy-lines', { before, after, catalogDryPrice: 9.25 });
  } finally {
    localSql(`BEGIN; SET LOCAL session_replication_role = replica;
      UPDATE public.products SET tier1_price = 7.25 WHERE id = '${products[1].id}'; COMMIT;`);
  }
});

test('changing customer after the preview clears acres and requires a new confirmation', async ({ page }) => {
  await page.clock.install();
  await startDraft(page);
  const countsBefore = quoteCounts();
  const dialog = await openProgram(page);
  const acres = dialog.getByRole('textbox', { name: 'Acres (optional)' });
  await acres.fill('80');
  await expect(dialog.getByText('Program total $435.00')).toBeVisible();
  const version = dialog.locator('[data-preview-version]');
  const oldVersion = await version.getAttribute('data-preview-version');

  // Deliver the underlying customer-pick events while the dialog has the pointer and keyboard focus.
  await page.getByRole('button', { name: 'Clear customer' }).dispatchEvent('click');
  await expect(confirmButton(dialog)).toBeDisabled();
  await page.getByRole('combobox', { name: 'Customer', exact: true }).fill(tierTwoFarm);
  const secondCustomer = page.getByRole('option', { name: new RegExp(tierTwoFarm) });
  await secondCustomer.dispatchEvent('click');
  await expect(dialog.getByText('32 fl oz/acre · $9.50/Gal')).toBeVisible();
  await expect(version).not.toHaveAttribute('data-preview-version', oldVersion!);
  await expect(acres).toHaveValue('');
  await expect(dialog.getByText('Prices or products changed. Check and confirm again.')).toBeVisible();
  await expect(sections(page)).toHaveCount(1);
  await expect(sections(page).first()).toHaveValue('Section 1');
  const countsAfterRefresh = quoteCounts();
  expect(countsAfterRefresh).toEqual(countsBefore);

  // The dialog holds the changed preview briefly so a queued click cannot accept it.
  await page.clock.fastForward(450);
  await confirmProgram(dialog, '190.00');
  const countsAfterConfirm = quoteCounts();
  expect(countsAfterConfirm).toEqual(countsBefore);
  const id = await saveNew(page);
  const afterSave = storedQuote(id);
  expect(afterSave.quote).toMatchObject({ customer_id: tierTwoCustomerId, tier: 2 });
  expect(afterSave.items).toEqual(Array.from({ length: 3 }, () => expect.objectContaining({
    acres: 80, total_units_needed: 20, price_per_unit: 9.5, total_price: 190,
  })));
  await evidence('10-customer-preview-change', { oldVersion, countsBefore, countsAfterRefresh, countsAfterConfirm, afterSave });
});

test('leaving a quote after an import warns and discarding leaves the saved rows alone', async ({ page }) => {
  await startDraft(page);
  await addHandLine(page, products[0], true);
  const id = await saveNew(page);
  const before = storedQuote(id);
  await confirmProgram(await openProgram(page));
  const back = page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('button', { name: 'Quotes', exact: true });
  await back.click();
  const warning = page.getByRole('alertdialog', { name: 'Leave without saving?' });
  await expect(warning).toBeVisible();
  await warning.getByRole('button', { name: 'Keep editing' }).click();
  await expect(sections(page)).toHaveCount(3);
  await back.click();
  await warning.getByRole('button', { name: 'Discard changes' }).click();
  await expect(page).toHaveURL(/\/quotes$/);
  await page.goto(`/quotes/${id}`);
  await expect(sections(page)).toHaveCount(1);
  const after = storedQuote(id);
  expect(after).toEqual(before);
  await evidence('12-unsaved-navigation', { before, after });
});

test('opening Crop Programs from an empty list closes the dialog before the unsaved warning', async ({ page }) => {
  await startDraft(page);
  await page.route(
    (url) => url.pathname.endsWith('/rest/v1/app_settings') && url.searchParams.get('setting_key') === 'eq.crop_programs',
    (route) => route.fulfill({ json: [] }),
  );
  await importButton(page).click();
  const dialog = page.getByRole('dialog', { name: 'Add a crop program' });
  await expect(dialog.getByText('Build one under Crop Programs.', { exact: true })).toBeVisible();
  await dialog.getByRole('link', { name: 'Open Crop Programs' }).click();
  const warning = page.getByRole('alertdialog', { name: 'Leave without saving?' });
  await expect(warning).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await warning.getByRole('button', { name: 'Discard changes' }).click();
  await expect(page).toHaveURL(/\/crop-programs$/);
});

test('an admin and owner rep can import and save, and a non-owner draft and a sent quote hide import', async ({ page, browser }) => {
  test.setTimeout(120_000);
  const before = quoteCounts();
  await startDraft(page);
  await confirmProgram(await openProgram(page));
  const adminQuote = storedQuote(await saveNew(page));
  expect(adminQuote.quote.created_by).toBe(adminId);
  expect(adminQuote.items).toHaveLength(3);

  const owner = await browser.newPage();
  const nonOwner = await browser.newPage();
  try {
    await signIn(owner, repEmail(repId));
    await signIn(nonOwner, repEmail(otherRepId));
    await startDraft(owner);
    await confirmProgram(await openProgram(owner));
    const id = await saveNew(owner);
    const ownerDraft = storedQuote(id);
    expect(ownerDraft.quote.created_by).toBe(repId);
    expect(ownerDraft.items).toHaveLength(3);

    await nonOwner.goto(`/quotes/${id}`);
    await expect(sections(nonOwner).first()).toHaveValue('Pre-emerge');
    await expect(importButton(nonOwner)).toHaveCount(0);
    const afterNonOwner = storedQuote(id);
    expect(afterNonOwner).toEqual(ownerDraft);

    for (const label of await levelChoices(owner, 'Maybe').all()) await label.click();
    await saveExisting(owner);
    await markPresented(owner, id);
    const sent = storedQuote(id);
    await expect(importButton(owner)).toHaveCount(0);
    await page.goto(`/quotes/${id}`);
    await expect(sections(page).first()).toHaveValue('Pre-emerge');
    await expect(importButton(page)).toHaveCount(0);
    const afterSentView = storedQuote(id);
    expect(afterSentView).toEqual(sent);

    await reviseBooking(owner, id);
    await nonOwner.reload();
    await expect(importButton(nonOwner)).toBeDisabled();
    await expect(nonOwner.getByText("Only the quote's rep or an admin can add sections from a program.")).toBeVisible();
    await expect(nonOwner.getByRole('button', { name: /Add a section/ })).toBeDisabled();
    await evidence('16-import-roles', { before, adminQuote, ownerDraft, afterNonOwner, sent, afterSentView, revised: storedQuote(id) });
  } finally {
    await owner.close();
    await nonOwner.close();
  }
});

test('ordinary hand-add and a saved product swap keep their existing defaults and save behavior', async ({ page }) => {
  await startDraft(page);
  await addHandLine(page, products[0], true);
  const id = await saveNew(page);
  const before = storedQuote(id);
  expect(before.items).toEqual([expect.objectContaining({
    product_id: products[0].id, actual_rate: 32, rate_unit: 'fl oz', acres: 80, total_units_needed: 20, total_price: 145,
  })]);
  await chooseProduct(page, products[1], page.getByRole('button', { name: products[0].name, exact: true }));
  await expect(page.getByLabel('Actual rate')).toHaveValue('10');
  await expect(page.getByRole('button', { name: 'Rate unit' })).toHaveText('Lb');
  await expect(page.getByLabel('Acres', { exact: true })).toHaveValue('80');
  const acres = page.getByLabel('Acres', { exact: true });
  await acres.fill('');
  await acres.fill('80');
  expect(storedQuote(id)).toEqual(before);
  await saveExisting(page);
  await page.reload();
  await expect(page.getByRole('button', { name: products[1].name, exact: true })).toBeVisible();
  const after = storedQuote(id);
  expect(after.sections.map((s) => s.id)).toEqual(before.sections.map((s) => s.id));
  expect(after.items).toEqual([expect.objectContaining({
    product_id: products[1].id, actual_rate: 10, rate_unit: 'Lb', acres: 80, total_units_needed: 800,
    price_per_unit: 7.25, total_price: 5800, cost_at_quote_cents: 225,
  })]);
  expect(after.items[0].id).not.toBe(before.items[0].id);
  await evidence('17-hand-add-and-swap', { before, after });
});
