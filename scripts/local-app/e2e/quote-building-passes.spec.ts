// Quote Page Upgrades PR 7 ("building passes fast": E3, E2, E1, F2), browser proof of the contract's
// section 6 cases on the local test database. Contract: docs/plans/2026-12-11-quote-building-passes-CONTRACT.md.
import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { localSql } from './local-db';

const run = randomUUID().slice(0, 8);
const customerId = randomUUID();
const farm = `Passes Proof Farm ${run}`;
const repId = randomUUID();
const otherRepId = randomUUID();
const repEmail = (id: string) => `passes-rep-${id}@fixture.example.test`;
// One product per case that changes catalog prices or costs, so cases never disturb each other.
const product = (key: string) => ({ id: randomUUID(), name: `Pass ${key} ${run}` });
const P = {
  rate: product('Rate'), qty: product('Qty'), override: product('Override'), hold: product('Hold'),
  freed: product('Freed'), raised: product('Raised'), twice: product('Twice'), a: product('Alpha'), b: product('Beta'),
  off: product('Off'), notes: product('Notes'), tie: product('Tie'), priced: product('Priced'), mixed: product('Mixed'),
};
type Product = typeof P.rate;
let adminId: string;

const sqlText = (value: string) => `'${value.replaceAll("'", "''")}'`;
const json = <T>(sql: string): T => JSON.parse(localSql(sql)) as T;

function seed() {
  adminId = localSql(`SELECT id FROM public.profiles WHERE email = ${sqlText(process.env.LOCAL_TEST_EMAIL!)} AND role = 'admin'`);
  expect(adminId).toMatch(/^[a-f0-9-]{36}$/);
  const all = Object.values(P);
  localSql(`BEGIN;
    INSERT INTO public.customers (id, farm_name, contact_name, assigned_tier, default_commission_split)
      VALUES ('${customerId}', '${farm}', 'Invented Contact', 1, '{"splits":[]}');
    INSERT INTO public.products (id, product_name, product_form, inventory_unit, unit_size, rate_per_acre, rate_unit, is_active)
      VALUES ${all.map((p) => `('${p.id}', '${p.name}', 'liquid', 'Gal', 'Gal', 2, 'Gal', true)`).join(', ')};
    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET tier1_price = 10.00, current_cost = 6.00 WHERE id IN (${all.map((p) => sqlText(p.id)).join(', ')});
    INSERT INTO auth.users (id, instance_id, email, encrypted_password, aud, role, email_confirmed_at,
      confirmation_token, recovery_token, email_change_token_new, email_change, created_at, updated_at)
      SELECT reps.id, u.instance_id, reps.email, u.encrypted_password, u.aud, u.role, now(), '', '', '', '', now(), now()
      FROM auth.users u CROSS JOIN (VALUES ${[repId, otherRepId].map((id) => `('${id}'::uuid, '${repEmail(id)}')`).join(', ')}) reps(id, email)
      WHERE u.id = '${adminId}';
    INSERT INTO public.profiles (id, email, full_name, role, is_active)
      VALUES ${[repId, otherRepId].map((id, i) => `('${id}', '${repEmail(id)}', 'Passes Proof Rep ${run} ${i + 1}', 'sales_rep', true)`).join(', ')};
    SET LOCAL session_replication_role = origin;
    COMMIT;`);
}

// A catalog change made "since the quote was built" (price or cost), as an admin edit would make it.
function setCatalog(p: Product, values: { price?: number; cost?: number }) {
  localSql(`BEGIN; SET LOCAL session_replication_role = replica;
    UPDATE public.products SET ${[values.price != null ? `tier1_price = ${values.price}` : '', values.cost != null ? `current_cost = ${values.cost}` : '']
      .filter(Boolean).join(', ')} WHERE id = '${p.id}'; COMMIT;`);
}

async function signIn(page: Page, email = process.env.LOCAL_TEST_EMAIL!) {
  await page.goto('/login');
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

const evidence = (name: string, values: unknown) =>
  test.info().attach(name, { body: JSON.stringify(values, null, 2), contentType: 'application/json' });
const shot = async (page: Page, name: string) =>
  test.info().attach(name, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });

const names = (page: Page) => page.getByRole('combobox', { name: 'Section name' });
/** Every matching input's value, in page order. */
const valuesOf = (locator: Locator) => locator.evaluateAll((els) => els.map((el) => (el as HTMLInputElement).value));
const expectValues = (locator: Locator, values: string[]) => expect.poll(() => valuesOf(locator)).toEqual(values);
/** A level radio is a hidden input inside its label: click the label, as a rep does. */
const level = (page: Page, name: 'Firm' | 'Maybe' | 'Just quoting', scope: Page | Locator = page) =>
  scope.locator('label', { has: page.getByRole('radio', { name, exact: true }) });
const card = (page: Page, name: string) => page.getByRole('group', { name, exact: true });
const saveDraft = (page: Page) => page.getByRole('button', { name: 'Save draft', exact: true });
const saveChanges = (page: Page) => page.getByRole('button', { name: 'Save changes', exact: true });

async function startDraft(page: Page) {
  await page.goto('/quotes/new');
  await page.getByRole('combobox', { name: 'Customer', exact: true }).fill(farm);
  await page.getByRole('option', { name: new RegExp(`^${farm}`) }).click();
}

async function chooseProduct(page: Page, p: Product) {
  await page.getByRole('button', { name: 'Select product', exact: true }).last().click();
  await page.getByPlaceholder(/search by name, SKU, category, or vendor/i).fill(p.name);
  await page.getByRole('dialog', { name: 'Select Product' }).getByRole('button', { name: new RegExp(p.name) }).click();
}

/** Adds a line to the last section: a product, then a typed quantity and/or acres. */
async function addLine(page: Page, p: Product, opts: { first?: boolean; qty?: number; acres?: number | ''; price?: string } = {}) {
  await page.getByRole('button', { name: opts.first ? 'Add one' : 'Add product', exact: true }).last().click();
  await chooseProduct(page, p);
  if (opts.acres !== undefined) {
    const acres = page.getByLabel('Acres', { exact: true }).last();
    await acres.fill('');
    if (opts.acres !== '') await acres.fill(String(opts.acres));
  }
  if (opts.qty !== undefined) await page.getByRole('spinbutton', { name: 'Quantity' }).last().fill(String(opts.qty));
  if (opts.price !== undefined) await page.getByRole('spinbutton', { name: 'Price per unit' }).last().fill(opts.price);
}

async function addSection(page: Page, name: string) {
  await page.getByRole('button', { name: /Add a section/ }).click();
  await names(page).last().fill(name);
}

async function save(page: Page, button = saveDraft(page)) {
  const saved = page.waitForResponse((response) => response.url().endsWith('/rpc/save_quote'));
  await button.click();
  // Auto-filled acres are confirmed before a save goes out; answer it if asked.
  const yes = page.getByRole('button', { name: "Yes, they're right" });
  const response = await Promise.race([saved, yes.waitFor({ timeout: 15_000 }).then(async () => { await yes.click(); return saved; }, () => saved)]);
  expect(response.ok(), await response.text()).toBe(true);
  await expect(page).toHaveURL(/\/quotes\/[0-9a-f-]{36}$/i);
  await expect(button).toBeDisabled();
  return page.url().split('/').at(-1)!;
}

async function sectionMenu(page: Page, name: string) {
  await page.getByRole('button', { name: `Actions for section ${name}`, exact: true }).last().click();
  return page.getByRole('menu');
}

// PR 1 (B3): Remove section asks first; every pass removed here is named or saved, so the question always shows.
async function removeSection(page: Page, name: string) {
  await (await sectionMenu(page, name)).getByRole('menuitem', { name: 'Remove section…' }).first().click();
  await page.getByRole('alertdialog', { name: 'Remove this section?' }).getByRole('button', { name: 'Remove section' }).click();
}

async function closeMenu(page: Page) {
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
}

async function duplicate(page: Page, name: string) {
  await (await sectionMenu(page, name)).getByRole('menuitem', { name: /Duplicate section/ }).click();
}

async function markPresented(page: Page, handPrices = false) {
  await page.getByRole('button', { name: 'Preview & send', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Preview and send' });
  await dialog.getByRole('button', { name: 'Mark as presented', exact: true }).click();
  if (handPrices) await keepHandPrices(page);
  await expect(dialog).toBeHidden();
}

/** A never-sent quote whose price was set by hand asks before it goes out (#4115). */
const keepHandPrices = (page: Page) => page.getByRole('button', { name: 'Keep prices and mark as presented', exact: true }).click();

async function revise(page: Page, id: string) {
  await page.getByRole('button', { name: 'Revise quote', exact: true }).click();
  await expect(saveChanges(page)).toBeDisabled();
  expect(localSql(`SELECT status FROM public.quotes WHERE id = '${id}'`)).toBe('revised');
}

type Stored = {
  quote: { row_version: number };
  sections: Array<{ id: string; section_name: string; sort_order: number; confidence: string | null; needed_by_date: string | null;
    timing: string | null; field_id: string | null; section_notes: string | null; section_header_notes: string | null }>;
  items: Array<{ id: string; section_id: string; product_id: string; price_per_unit: number; cost_at_quote_cents: number | null;
    total_units_needed: number; total_price: number; acres: number | null; actual_rate: number | null; calc_mode: string; notes: string | null; sort_order: number }>;
};
const stored = (id: string): Stored => json(`SELECT jsonb_build_object(
  'quote', to_jsonb(q),
  'sections', coalesce((SELECT jsonb_agg(to_jsonb(s) ORDER BY s.sort_order, s.id) FROM public.quote_sections s WHERE s.quote_id = q.id), '[]'),
  'items', coalesce((SELECT jsonb_agg(to_jsonb(i) ORDER BY s.sort_order, s.id, i.sort_order, i.id)
    FROM public.quote_items i JOIN public.quote_sections s ON s.id = i.section_id WHERE i.quote_id = q.id), '[]')
) FROM public.quotes q WHERE q.id = '${id}'`);

test.beforeAll(seed);
test.beforeEach(async ({ page }) => signIn(page));

test('case 1 and 10: pass names, one-section menu, and another rep’s revised booking locks every section control', async ({ page, browser }) => {
  test.setTimeout(150_000);
  await startDraft(page);
  // The nine suggestions are offered on the name box; free typing stays.
  await names(page).first().click();
  const options = await page.getByRole('listbox').getByRole('option').allTextContents();
  expect(options).toEqual(['Burndown', 'Pre-emerge corn', 'Post-emerge corn', 'Pre-emerge soybean', 'Post-emerge soybean',
    'Fungicide corn', 'Fungicide soybean', 'Side dress', 'Seed treatment']);
  await names(page).first().fill('Pre-emerge corn');
  await addLine(page, P.a, { first: true, qty: 2 });
  // Case 10: a one-section quote shows Duplicate and Move (Move disabled), never Remove.
  const menu = await sectionMenu(page, 'Pre-emerge corn');
  await expect(menu.getByRole('menuitem', { name: /Duplicate section/ })).toBeEnabled();
  await expect(menu.getByRole('menuitem', { name: /Move up/ })).toHaveAttribute('aria-disabled', 'true');
  await expect(menu.getByRole('menuitem', { name: /Move down/ })).toHaveAttribute('aria-disabled', 'true');
  await expect(menu.getByRole('menuitem', { name: /Remove section/ })).toHaveCount(0);
  await shot(page, 'case10-one-section-menu');
  await closeMenu(page);
  await addSection(page, 'My own pass name');
  await addLine(page, P.a, { first: true, qty: 1 });
  const id = await save(page);
  // An old name (the Crop Programs wording) loads as it is and stays editable.
  localSql(`UPDATE public.quote_sections SET section_name = 'Pre-Emerge' WHERE quote_id = '${id}' AND section_name = 'Pre-emerge corn'`);
  await page.reload();
  await expectValues(names(page), ['Pre-Emerge', 'My own pass name']);
  await names(page).first().fill('Pre-Emerge edited');
  await expect(names(page).first()).toHaveValue('Pre-Emerge edited');

  const owner = await browser.newPage();
  const other = await browser.newPage();
  try {
    await signIn(owner, repEmail(repId));
    await signIn(other, repEmail(otherRepId));
    await startDraft(owner);
    await names(owner).first().fill('Burndown');
    await addLine(owner, P.a, { first: true, qty: 3 });
    await level(owner, 'Maybe').click();
    const repQuote = await save(owner);
    await markPresented(owner);
    await revise(owner, repQuote);
    await other.goto(`/quotes/${repQuote}`);
    await expect(names(other).first()).toHaveValue('Burndown');
    await expect(names(other).first()).toBeDisabled();
    await expect(other.getByRole('button', { name: /Add a section/ })).toBeDisabled();
    await expect(other.locator('#add-section-hint')).toHaveText("Only the quote's rep or an admin can change sections.");
    await expect(other.getByLabel('Acres for this section')).toBeDisabled();
    await expect(other.getByRole('button', { name: 'Fill blank lines' })).toBeDisabled();
    const locked = await sectionMenu(other, 'Burndown');
    for (const item of [/Duplicate section/, /Move up/, /Move down/]) {
      await expect(locked.getByRole('menuitem', { name: item })).toHaveAttribute('aria-disabled', 'true');
    }
    await expect(locked.getByText("Only the quote's rep or an admin can change sections.")).toHaveCount(3);
    await shot(other, 'case1-other-rep-revised-locked');
    await closeMenu(other);
    // The owner rep can still change them.
    await owner.reload();
    await expect(names(owner).first()).toBeEnabled();
    await expect(owner.getByRole('button', { name: /Add a section/ })).toBeEnabled();
  } finally {
    await owner.close();
    await other.close();
  }
});

test('case 2 and 7a: Duplicate makes a clean Just quoting copy at today’s prices and cost; the original rows stay', async ({ page }) => {
  test.setTimeout(150_000);
  await startDraft(page);
  await names(page).first().fill('Pre-emerge corn');
  await addLine(page, P.rate, { first: true, acres: 80 });
  await page.getByRole('spinbutton', { name: 'Actual rate' }).last().fill('1.5');
  await addLine(page, P.qty, { qty: 7, acres: '' });
  await addLine(page, P.override, { qty: 4, acres: '', price: '12.50' });
  await level(page, 'Firm').click();
  const id = await save(page);
  const before = stored(id);
  // Today's cost moved since these lines were quoted; their recorded cost stays, a new line takes today's.
  setCatalog(P.rate, { cost: 6.4 });
  setCatalog(P.qty, { cost: 6.4 });
  setCatalog(P.override, { cost: 6.4 });
  await page.reload();
  await expectValues(names(page), ['Pre-emerge corn']);
  // A line flagged "check acres": the section's field changed under a line with acres.
  const fieldName = `Passes Field ${run}`;
  localSql(`INSERT INTO public.fields (id, field_name, customer_id, total_acres, is_active) VALUES ('${randomUUID()}', '${fieldName}', '${customerId}', 75, true)`);
  await page.getByRole('combobox', { name: 'Field for Pre-emerge corn' }).fill(fieldName.slice(0, 12));
  await page.getByRole('option', { name: new RegExp(fieldName) }).click();
  // All three: the two typed quantities filled their own blank acres (#3943).
  await expect(page.getByText(/^Field changed: check/)).toHaveCount(3);
  await duplicate(page, 'Pre-emerge corn');
  await expectValues(names(page), ['Pre-emerge corn', 'Pre-emerge corn (copy)']);
  await expect(page.getByText(/as Just quoting with \d+ product lines?\. 1 price changed to today's price\./)).toBeVisible();
  const copy = card(page, 'Pre-emerge corn (copy)');
  await expect(copy.getByRole('radio', { name: 'Just quoting', exact: true })).toBeChecked();
  await expect(copy.getByText(/^Job /)).toHaveCount(0);
  await expect(copy.getByText('Set by hand')).toHaveCount(0);
  await expect(copy.getByText(/^Field changed: check/)).toHaveCount(3);
  await expect(copy.getByRole('spinbutton', { name: 'Quantity' }).nth(1)).toHaveValue('7');
  await expect(names(page).last()).toBeFocused();
  await shot(page, 'case2-duplicate-copy');
  await save(page);
  const after = stored(id);
  const original = after.sections[0];
  const copied = after.sections[1];
  expect(original.id).toBe(before.sections[0].id);
  expect(original.confidence).toBe('firm');
  expect(copied).toMatchObject({ section_name: 'Pre-emerge corn (copy)', confidence: null, sort_order: 2 });
  expect(copied.id).not.toBe(original.id);
  const originalItems = after.items.filter((i) => i.section_id === original.id);
  const copyItems = after.items.filter((i) => i.section_id === copied.id);
  // The original's rows, prices and recorded costs are unchanged.
  expect(originalItems.map((i) => [i.id, i.price_per_unit, i.cost_at_quote_cents]))
    .toEqual(before.items.map((i) => [i.id, i.price_per_unit, i.cost_at_quote_cents]));
  // The copy: new rows, today's tier price (no manual price), today's cost, typed quantity kept.
  expect(copyItems.map((i) => [i.product_id, i.price_per_unit, i.cost_at_quote_cents, i.calc_mode, i.total_units_needed])).toEqual([
    [P.rate.id, 10, 640, 'rate_acres', 120], [P.qty.id, 10, 640, 'units_direct', 7], [P.override.id, 10, 640, 'units_direct', 4],
  ]);
  for (const item of copyItems) expect(before.items.map((i) => i.id)).not.toContain(item.id);
  await evidence('case2-7a-stored', { before, after });
});

async function drawFour(page: Page, product: Product) {
  await page.getByRole('button', { name: 'Draw from booking', exact: true }).click();
  await page.getByRole('menuitem', { name: /Choose amounts/ }).click();
  await page.getByLabel('Quantity to draw for ' + product.name).fill('4');
  await page.getByRole('button', { name: 'Create order', exact: true }).click();
  const confirm = page.getByRole('button', { name: 'Create order anyway' });
  const orderUrl = /\/orders\/[0-9a-f-]{36}$/i;
  await expect.poll(async () => orderUrl.test(page.url()) || await confirm.isVisible()).toBe(true);
  if (await confirm.isVisible()) await confirm.click();
  await expect(page).toHaveURL(orderUrl);
  return page.url().split('/').at(-1)!;
}

const purchasing = (product: Product) => json<{ committed: number; suggested: number; could_add: number; rows: Array<{ kind: string; quantity: number }> }>(`BEGIN;
    SET LOCAL ROLE authenticated;
    SET LOCAL request.jwt.claim.sub = '${adminId}';
    SELECT p FROM jsonb_array_elements(public.get_purchasing_plan(6)->'products') p
    WHERE p->>'product_id' = '${product.id}';
    ROLLBACK;`);

test('#3546: a mixed-unit draft explains the correction and stays unchanged', async ({ page }) => {
  await startDraft(page);
  await names(page).first().fill('Mixed units');
  await addLine(page, P.mixed, { first: true, qty: 12 });
  const id = await save(page);
  const field = randomUUID();
  localSql(`BEGIN;
    INSERT INTO public.fields(id, customer_id, field_name, total_acres, is_active)
      VALUES ('${field}', '${customerId}', 'West ${run}', 6, true);
    UPDATE public.quotes SET is_planned = true WHERE id = '${id}';
    UPDATE public.quote_sections SET field_id = '${field}' WHERE quote_id = '${id}';
    UPDATE public.quote_items SET price_unit = 'qt' WHERE quote_id = '${id}';
    COMMIT;`);
  const before = stored(id);
  await page.reload();
  const schedule = card(page, 'Mixed units').getByRole('button', { name: 'Schedule job', exact: true });
  await schedule.click();
  const response = page.waitForResponse(r => r.url().endsWith('/rpc/create_job_from_quote_section') && r.request().method() === 'POST');
  await page.getByRole('button', { name: 'Schedule anyway' }).click();
  expect((await (await response).json()).message).toBe('JOB_QUOTE_UNIT_MISMATCH');
  await expect(page.getByText(/Job not scheduled. Match Price unit and quantity/).first()).toBeVisible();
  await expect(schedule).toBeEnabled();
  await shot(page, 'mixed-units-refused');
  expect(stored(id)).toEqual(before);
  expect(localSql(`SELECT count(*) FROM public.jobs WHERE quote_id = '${id}'`)).toBe('0');
});

test('#3503, #3546 and #3577: order four, then schedule ten against the same product', async ({ page }) => {
  test.setTimeout(120_000);
  await startDraft(page);
  await names(page).first().fill('Price only');
  await addLine(page, P.priced, { first: true, qty: 10, price: '12' });
  await addSection(page, 'Firm');
  await addLine(page, P.priced, { first: true, qty: 10 });
  await level(page, 'Firm').last().click();
  const id = await save(page);
  const field = randomUUID();
  localSql(`BEGIN;
    INSERT INTO public.fields(id, customer_id, field_name, total_acres, is_active)
      VALUES ('${field}', '${customerId}', 'East ${run}', 5, true);
    UPDATE public.quotes SET is_planned = true WHERE id = '${id}';
    UPDATE public.quote_sections SET needed_by_date = (now() AT TIME ZONE 'America/Chicago')::date + 10,
      field_id = CASE WHEN section_name = 'Price only' THEN '${field}'::uuid ELSE field_id END
      WHERE quote_id = '${id}';
    COMMIT;`);
  await page.reload();
  await page.getByRole('button', { name: 'Preview & send', exact: true }).click();
  await page.getByRole('button', { name: 'Mark as presented', exact: true }).click();
  const reminder = page.getByRole('alertdialog', { name: /just quoting/ });
  await reminder.getByRole('button', { name: 'Mark as presented' }).click();
  await keepHandPrices(page);
  await page.getByRole('button', { name: 'Revise quote', exact: true }).click();
  await reminder.getByRole('button', { name: 'Revise', exact: true }).click();
  await expect(saveChanges(page)).toBeDisabled();
  const order = await drawFour(page, P.priced);
  const billed = json<{price: number; qty: number; section: string}>(`SELECT jsonb_build_object(
    'price', oi.price_per_unit, 'qty', oi.total_units_needed, 'section', s.section_name)
    FROM public.order_items oi JOIN public.quote_items qi ON qi.id = oi.quote_item_id
    JOIN public.quote_sections s ON s.id = qi.section_id WHERE oi.order_id = '${order}'`);
  expect(billed).toEqual({ price: 12, qty: 4, section: 'Price only' });
  const held = localSql(`SELECT trim_scale(sum(quantity)) FROM public.inventory_holds
    WHERE source_id = '${id}' AND product_id = '${P.priced.id}' AND hold_type = 'crop_program' AND is_active`);
  expect(held).toBe('6');
  const result = purchasing(P.priced);
  expect(result).toMatchObject({ committed: 10, suggested: 10, could_add: 0 });
  expect(result.rows).toHaveLength(2);
  expect(result.rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'order', quantity: 4 }),
    expect.objectContaining({ kind: 'booking', confidence: 'firm', quantity: 6 }),
  ]));
  await evidence('price-only-order', { billed, held, result });

  await page.goto(`/quotes/${id}`);
  await card(page, 'Price only').getByRole('button', { name: 'Schedule job', exact: true }).click();
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/i);
  const job = page.url().split('/').at(-1)!;
  const holds = json<{ job: number; booking: number }>(`SELECT jsonb_build_object(
    'job', coalesce(sum(quantity) FILTER (WHERE source_id = '${job}' AND hold_type = 'job'), 0),
    'booking', coalesce(sum(quantity) FILTER (WHERE source_id = '${id}' AND hold_type = 'crop_program'), 0))
    FROM public.inventory_holds WHERE product_id = '${P.priced.id}' AND is_active`);
  expect(holds).toEqual({ job: 10, booking: 0 });
  const scheduled = purchasing(P.priced);
  expect(scheduled).toMatchObject({ committed: 14, suggested: 14, could_add: 0 });
  expect(scheduled.rows).toHaveLength(2);
  expect(scheduled.rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'order', quantity: 4 }),
    expect.objectContaining({ kind: 'job', quantity: 10 }),
  ]));
  await evidence('order-then-job', { holds, scheduled });
});

test('case 3 and 4: copying a Firm pass keeps the same hold after an order and uses today’s price', async ({ page }) => {
  test.setTimeout(150_000);
  await startDraft(page);
  await names(page).first().fill('Firm pass');
  await addLine(page, P.hold, { first: true, qty: 10 });
  await level(page, 'Firm').click();
  const id = await save(page);
  localSql(`UPDATE public.quote_sections SET needed_by_date = (now() AT TIME ZONE 'America/Chicago')::date + 10 WHERE quote_id = '${id}'`);
  await page.reload();
  await markPresented(page);
  await revise(page, id);
  await drawFour(page, P.hold);
  await page.goto(`/quotes/${id}`);
  await expect(saveChanges(page)).toBeDisabled();

  const holdsNow = () => json<Array<{ expires: string; held: number }>>(`SELECT coalesce(jsonb_agg(jsonb_build_object('expires', e, 'held', q) ORDER BY e), '[]') FROM (
    SELECT expires_at::date::text AS e, sum(quantity) AS q FROM public.inventory_holds
    WHERE source_id = '${id}' AND hold_type = 'crop_program' AND is_active AND product_id = '${P.hold.id}' GROUP BY 1) h`);
  const remaining = () => json<Array<{ section: string; remaining: number }>>(`SELECT coalesce(jsonb_agg(jsonb_build_object('section', s.section_name, 'remaining', r.remaining)
    ORDER BY s.sort_order), '[]') FROM public._booking_line_remaining('${id}') r JOIN public.quote_sections s ON s.id = r.section_id`);
  const baseline = { holds: holdsNow(), remaining: remaining(), purchasing: purchasing(P.hold) };
  expect(baseline.purchasing).toMatchObject({ committed: 10, suggested: 10, could_add: 0 });
  expect(baseline.remaining).toEqual([{ section: 'Firm pass', remaining: 6 }]);
  expect(baseline.holds.map((h) => h.held)).toEqual([6]);

  // Case 4: the tier price rose since the booking was quoted. The booked line keeps its price; the copy takes today's.
  setCatalog(P.hold, { price: 11.25 });
  await page.reload();
  await duplicate(page, 'Firm pass');
  await expect(page.getByText(/as Just quoting with \d+ product lines?\. 1 price changed to today's price\./)).toBeVisible();
  await expect(card(page, 'Firm pass (copy)').getByRole('spinbutton', { name: 'Price per unit' })).toHaveValue('11.25');
  await expect(card(page, 'Firm pass').getByRole('spinbutton', { name: 'Price per unit' })).toHaveValue('10');
  await shot(page, 'case3-4-copy-of-drawn-firm-pass');
  // Mason, 2026-12-12: passes on a sent quote keep their order.
  const sentMenu = await sectionMenu(page, 'Firm pass (copy)');
  await expect(sentMenu.getByRole('menuitem', { name: /Move up/ })).toHaveAttribute('aria-disabled', 'true');
  await expect(sentMenu.getByText('Passes on a sent quote keep their order.').first()).toBeVisible();
  await page.keyboard.press('Escape');
  // Commit the copy, lose the reply, then retry the same save.
  await page.route('**/rpc/save_quote', async (route) => {
    const response = await route.fetch();
    expect(response.ok(), await response.text()).toBe(true);
    await route.abort('connectionreset');
  }, { times: 1 });
  await saveChanges(page).click();
  await expect.poll(() => stored(id).sections.length).toBe(2);
  await expect(saveChanges(page)).toBeEnabled();
  const committedCopy = stored(id);
  expect(holdsNow()).toEqual(baseline.holds);
  await save(page, saveChanges(page));
  expect(stored(id)).toEqual(committedCopy);
  const blankCopy = { holds: holdsNow(), remaining: remaining(), purchasing: purchasing(P.hold) };
  expect(blankCopy.remaining).toEqual([{ section: 'Firm pass', remaining: 6 }, { section: 'Firm pass (copy)', remaining: 10 }]);
  expect(blankCopy.holds).toEqual(baseline.holds);
  await evidence('case3-draw', { baseline, blankCopy });
  await page.goto('/inventory');
  await page.getByRole('tab', { name: 'Purchasing' }).click();
  const row = page.getByRole('row').filter({ has: page.getByRole('button', { name: 'Show details for ' + P.hold.name }) });
  await expect(row).toBeVisible();
  await shot(page, 'case3-purchasing');
  await expect(page.getByRole('columnheader', { name: 'Could add' })).toHaveCount(0);
  const table = page.getByRole('table').filter({ has: row });
  const columns = await table.getByRole('columnheader').allTextContents();
  for (const name of ['Committed', 'To buy']) {
    expect(columns).toContain(name);
    await expect(row.getByRole('cell').nth(columns.indexOf(name))).toHaveText('10');
  }
  await page.goto(`/quotes/${id}`);
  expect(holdsNow()).toEqual(blankCopy.holds);
  expect(blankCopy.purchasing).toEqual(baseline.purchasing);
  const prices = stored(id).items.map((i) => i.price_per_unit);
  expect(prices).toEqual([10, 11.25]);

  const quantity = card(page, 'Firm pass (copy)').getByRole('spinbutton', { name: 'Quantity' });
  await quantity.fill('17');
  await save(page, saveChanges(page));
  expect(purchasing(P.hold)).toEqual(baseline.purchasing);
  expect(holdsNow()).toEqual(baseline.holds);
  await quantity.fill('10');
  await level(page, 'Firm', card(page, 'Firm pass (copy)')).click();
  await save(page, saveChanges(page));
  const bothFirm = { holds: holdsNow(), remaining: remaining(), purchasing: purchasing(P.hold) };
  expect(bothFirm.purchasing).toMatchObject({ committed: 20, suggested: 20, could_add: 0 });
  expect(bothFirm.holds.map((h) => h.held)).toEqual([16]);

  await removeSection(page, 'Firm pass (copy)');
  await save(page, saveChanges(page));
  const removed = { holds: holdsNow(), remaining: remaining(), purchasing: purchasing(P.hold) };
  expect(removed.purchasing).toEqual(baseline.purchasing);
  expect(removed.holds.map((h) => h.held)).toEqual([6]);
  expect(removed.holds.map((h) => h.expires)).toEqual(baseline.holds.map((h) => h.expires));
  await evidence('case3-4-holds', { baseline, blankCopy, bothFirm, removed, prices });
});

test('case 5: a live job keeps its section in place; Duplicate appends after it and saves', async ({ page }) => {
  test.setTimeout(120_000);
  await startDraft(page);
  await names(page).first().fill('Burndown');
  await addLine(page, P.a, { first: true, qty: 2 });
  await addSection(page, 'Pre-emerge corn');
  await addLine(page, P.b, { first: true, qty: 3 });
  const id = await save(page);
  localSql(`INSERT INTO public.jobs (job_number, customer_id, status, job_date, quote_id, quote_section_id, created_by, total_acres)
    SELECT 'JOB-PASSES-${run}', '${customerId}', 'scheduled', current_date + 10, quote_id, id, '${adminId}', 80
    FROM public.quote_sections WHERE quote_id = '${id}' AND section_name = 'Pre-emerge corn'`);
  await page.reload();
  await expect(page.getByRole('button', { name: `Job JOB-PASSES-${run}`, exact: true })).toBeVisible();
  let menu = await sectionMenu(page, 'Burndown');
  await expect(menu.getByRole('menuitem', { name: /Move down/ })).toHaveAttribute('aria-disabled', 'true');
  await expect(menu.getByText('Cannot move past a section with a scheduled job.')).toBeVisible();
  await shot(page, 'case5-move-past-job-disabled');
  await closeMenu(page);
  menu = await sectionMenu(page, 'Pre-emerge corn');
  await expect(menu.getByRole('menuitem', { name: /Move up/ })).toHaveAttribute('aria-disabled', 'true');
  await expect(menu.getByText('A section with a scheduled job keeps its place.')).toBeVisible();
  await closeMenu(page);
  await expect(card(page, 'Pre-emerge corn').getByLabel('Acres for this section')).toBeDisabled();
  await expect(card(page, 'Pre-emerge corn').getByText('A scheduled job keeps these acres.')).toBeVisible();
  await duplicate(page, 'Burndown');
  await expectValues(names(page), ['Burndown', 'Pre-emerge corn', 'Burndown (copy)']);
  await save(page);
  const after = stored(id);
  expect(after.sections.map((s) => [s.section_name, s.sort_order])).toEqual([['Burndown', 1], ['Pre-emerge corn', 2], ['Burndown (copy)', 3]]);
  await evidence('case5-stored', after);
});

test('case 6: Move up and down saves the new order and changes nothing else', async ({ page }) => {
  test.setTimeout(120_000);
  await startDraft(page);
  await names(page).first().fill('Burndown');
  await addLine(page, P.a, { first: true, qty: 2 });
  await addSection(page, 'Pre-emerge corn');
  await addLine(page, P.b, { first: true, qty: 3 });
  await addSection(page, 'Side dress');
  await addLine(page, P.a, { first: true, qty: 4 });
  const id = await save(page);
  const counts = () => json<{ versions: number; levels: number }>(`SELECT jsonb_build_object(
    'versions', (SELECT count(*) FROM public.quote_versions WHERE quote_id = '${id}'),
    'levels', (SELECT count(*) FROM public.quote_section_confidence_changes WHERE quote_id = '${id}'))`);
  const before = stored(id);
  const countsBefore = counts();
  await page.reload();
  await (await sectionMenu(page, 'Side dress')).getByRole('menuitem', { name: /Move up/ }).click();
  await expectValues(names(page), ['Burndown', 'Side dress', 'Pre-emerge corn']);
  await (await sectionMenu(page, 'Burndown')).getByRole('menuitem', { name: /Move down/ }).click();
  await expectValues(names(page), ['Side dress', 'Burndown', 'Pre-emerge corn']);
  await shot(page, 'case6-moved');
  await save(page);
  await page.reload();
  await expectValues(names(page), ['Side dress', 'Burndown', 'Pre-emerge corn']);
  const after = stored(id);
  const stable = (s: Stored) => ({
    sections: s.sections.map(({ sort_order: _order, ...rest }) => ({ id: rest.id, name: rest.section_name, confidence: rest.confidence,
      needed: rest.needed_by_date, timing: rest.timing, field: rest.field_id, notes: rest.section_notes, header: rest.section_header_notes }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    items: s.items.map((i) => ({ id: i.id, section: i.section_id, product: i.product_id, price: i.price_per_unit, cost: i.cost_at_quote_cents,
      qty: i.total_units_needed, total: i.total_price, acres: i.acres, notes: i.notes, sort: i.sort_order })).sort((a, b) => a.id.localeCompare(b.id)),
  });
  expect(stable(after)).toEqual(stable(before));
  expect(after.sections.map((s) => [s.section_name, s.sort_order])).toEqual([['Side dress', 1], ['Burndown', 2], ['Pre-emerge corn', 3]]);
  expect(counts()).toEqual(countsBefore);
  expect(after.quote.row_version).toBeGreaterThan(before.quote.row_version);
  await evidence('case6-move', { before, after, countsBefore, countsAfter: counts() });
});

test('Move up and Move down on a product save its new place and change nothing else; a sent quote keeps its order (Mason 2026-12-17)', async ({ page }) => {
  test.setTimeout(150_000);
  await startDraft(page);
  await names(page).first().fill('Burndown');
  await addLine(page, P.a, { first: true, qty: 2 });
  await addLine(page, P.b, { qty: 3 });
  await addLine(page, P.notes, { qty: 4 });
  // Maybe, so sending it below doesn't stop on the just quoting question.
  await level(page, 'Maybe').click();
  const id = await save(page);
  const before = stored(id);
  await page.reload();
  const lineMenu = async (n: number) => {
    await page.getByRole('button', { name: `Actions for line ${n} in Burndown`, exact: true }).click();
    return page.getByRole('menu');
  };
  const first = await lineMenu(1);
  await expect(first.getByRole('menuitem', { name: /Move up/ })).toHaveAttribute('aria-disabled', 'true');
  // Not shot(): a full-page screenshot resizes the window, which closes the menu.
  await test.info().attach('line-move-menu', { body: await page.screenshot(), contentType: 'image/png' });
  await first.getByRole('menuitem', { name: /Move down/ }).click();
  await (await lineMenu(3)).getByRole('menuitem', { name: /Move up/ }).click();
  await expectValues(page.getByRole('spinbutton', { name: 'Quantity' }), ['3', '4', '2']);
  await save(page);
  await page.reload();
  await expectValues(page.getByRole('spinbutton', { name: 'Quantity' }), ['3', '4', '2']);
  const after = stored(id);
  expect(after.items.map((i) => i.product_id)).toEqual([P.b.id, P.notes.id, P.a.id]);
  const stable = (s: Stored) => s.items.map((i) => ({ id: i.id, product: i.product_id, price: i.price_per_unit, cost: i.cost_at_quote_cents,
    qty: i.total_units_needed, total: i.total_price, acres: i.acres, notes: i.notes })).sort((x, y) => x.id.localeCompare(y.id));
  expect(stable(after)).toEqual(stable(before));
  await shot(page, 'line-move-saved');
  await markPresented(page);
  await revise(page, id);
  const sent = await lineMenu(2);
  for (const item of [/Move up/, /Move down/]) await expect(sent.getByRole('menuitem', { name: item })).toHaveAttribute('aria-disabled', 'true');
  await expect(sent.getByText('Products on a sent quote keep their order.').first()).toBeVisible();
  await evidence('line-move', { before, after });
});


test('case 13: on a sent quote, removing an unsaved copy keeps tied passes in place, so a draw bills the same price', async ({ page }) => {
  test.setTimeout(150_000);
  await startDraft(page);
  await names(page).first().fill('Tie one');
  await addLine(page, P.tie, { first: true, qty: 10 });
  await addSection(page, 'Tie two');
  await addLine(page, P.tie, { first: true, qty: 10 });
  for (const name of ['Tie one', 'Tie two']) await level(page, 'Maybe', card(page, name)).click();
  const id = await save(page);
  // Older data (Codex, 2026-12-12): both passes at position 1, so the pass first by id shows first.
  // The $10 line gets line position 2 and the $20 line 1, so a draw takes $20 first; renumbering the
  // passes in screen order would put the $10 pass ahead.
  const [early, late] = json<Array<{ id: string; name: string }>>(`SELECT jsonb_agg(jsonb_build_object('id', s.id, 'name', s.section_name) ORDER BY s.id)
    FROM public.quote_sections s WHERE s.quote_id = '${id}'`);
  await card(page, early.name).getByRole('spinbutton', { name: 'Price per unit' }).fill('10');
  await card(page, late.name).getByRole('spinbutton', { name: 'Price per unit' }).fill('20');
  await save(page);
  localSql(`BEGIN;
    UPDATE public.quote_sections SET sort_order = 1 WHERE quote_id = '${id}';
    UPDATE public.quote_items SET sort_order = CASE WHEN price_per_unit = 10 THEN 2 ELSE 1 END WHERE quote_id = '${id}';
    COMMIT;`);
  await page.reload();
  await expectValues(names(page), [early.name, late.name]);
  await markPresented(page, true);
  await revise(page, id);
  // The price a fresh 10-unit order (a draw that names no line) bills first: draw_down_quote takes
  // undrawn lines in (pass position, line position, line id) order (20261029110000_booking_over_draw.sql).
  const firstDrawPrice = () => Number(localSql(`SELECT i.price_per_unit FROM public.quote_items i
    JOIN public.quote_sections s ON s.id = i.section_id WHERE i.quote_id = '${id}' AND i.product_id = '${P.tie.id}'
    ORDER BY s.sort_order, i.sort_order, i.id LIMIT 1`));
  const control = firstDrawPrice();
  expect(control).toBe(20);

  // Undoing a copy alone leaves nothing to save.
  await duplicate(page, early.name);
  await expectValues(names(page), [early.name, late.name, `${early.name} (copy)`]);
  await removeSection(page, `${early.name} (copy)`);
  await expectValues(names(page), [early.name, late.name]);
  await expect(saveChanges(page)).toBeDisabled();

  // Again with a real edit, saved and reloaded: both passes still share position 1 and the draw still bills $20.
  await duplicate(page, early.name);
  await removeSection(page, `${early.name} (copy)`);
  await card(page, late.name).getByRole('button', { name: 'Add note above products', exact: true }).click();
  await card(page, late.name).getByRole('textbox', { name: 'Note printed above this section', exact: true }).fill('Check the sprayer first');
  await save(page, saveChanges(page));
  await page.reload();
  await expectValues(names(page), [early.name, late.name]);
  const after = stored(id);
  expect(after.sections.map((s) => s.sort_order)).toEqual([1, 1]);
  const afterEdit = firstDrawPrice();
  expect(afterEdit).toBe(20);
  await shot(page, 'case13-after-remove');
  await evidence('case13-tie', { control, afterEdit, sections: after.sections.map((s) => [s.section_name, s.sort_order]),
    items: after.items.map((i) => [i.section_id, i.sort_order, i.price_per_unit]) });
});
test('case 7b-d: line identity follows the existing one-per-product rule', async ({ page }) => {
  test.setTimeout(180_000);
  // 7b: duplicate, then remove the original, on a draft: the copy takes the freed row and its recorded cost.
  await startDraft(page);
  await names(page).first().fill('Freed pass');
  await addLine(page, P.freed, { first: true, qty: 5 });
  const draftId = await save(page);
  const freedBefore = stored(draftId).items[0];
  setCatalog(P.freed, { cost: 7.5 });
  await page.reload();
  await duplicate(page, 'Freed pass');
  await removeSection(page, 'Freed pass');
  await expectValues(names(page), ['Freed pass (copy)']);
  await save(page);
  const freedAfter = stored(draftId).items;
  expect(freedAfter).toHaveLength(1);
  expect([freedAfter[0].id, freedAfter[0].cost_at_quote_cents]).toEqual([freedBefore.id, freedBefore.cost_at_quote_cents]);

  // 7d: two copies with no freed row both save with new rows.
  await startDraft(page);
  await names(page).first().fill('Twice pass');
  await addLine(page, P.twice, { first: true, qty: 2 });
  const twiceId = await save(page);
  await page.reload();
  await duplicate(page, 'Twice pass');
  await duplicate(page, 'Twice pass');
  await expectValues(names(page), ['Twice pass', 'Twice pass (copy)', 'Twice pass (copy)']);
  await save(page);
  const twice = stored(twiceId).items;
  expect(new Set(twice.map((i) => i.id)).size).toBe(3);

  // 7c: on a revised booking where today's price is higher, the copy that would take the removed row is refused
  // readably ("grower agreed"), every edit stays and the page stays usable.
  await startDraft(page);
  await names(page).first().fill('Raised pass');
  await addLine(page, P.raised, { first: true, qty: 5 });
  await level(page, 'Maybe').click();
  const raisedId = await save(page);
  await markPresented(page);
  await revise(page, raisedId);
  const raisedBefore = stored(raisedId);
  setCatalog(P.raised, { price: 12 });
  await page.reload();
  await duplicate(page, 'Raised pass');
  await removeSection(page, 'Raised pass');
  const refused = page.waitForResponse((response) => response.url().endsWith('/rpc/save_quote'));
  await saveChanges(page).click();
  const response = await refused;
  expect(response.ok()).toBe(false);
  const body = await response.text();
  expect(body).toContain('QUOTE_PRICE_RAISE_NEEDS_GROWER_CONFIRMATION');
  const toast = page.getByRole('alert').or(page.getByRole('status')).filter({ hasText: /Grower agreed/ }).first();
  await expect(toast).toBeVisible();
  const toastText = await toast.innerText();
  await shot(page, 'case7c-grower-agreed-refusal');
  await expectValues(names(page), ['Raised pass (copy)']);
  await expect(saveChanges(page)).toBeEnabled();
  expect(stored(raisedId)).toEqual(raisedBefore);
  await evidence('case7-identity', { freedBefore, freedAfter, twice, toastText, refusalBody: body });
});

test('case 8: section acres fill blank and 0 lines only, refills its own fill, and never asks to check them', async ({ page }) => {
  test.setTimeout(120_000);
  await startDraft(page);
  await names(page).first().fill('Burndown');
  await addLine(page, P.rate, { first: true, acres: '' });
  await addLine(page, P.rate, { acres: 0 });
  await addLine(page, P.rate, { acres: 80 });
  await addLine(page, P.qty, { acres: '', qty: 7 });
  const acres = () => page.getByLabel('Acres', { exact: true });
  const quantities = page.getByRole('spinbutton', { name: 'Quantity' });
  // 7 Gal at 2 Gal/acre filled its own acres (#3943), so that line is not blank.
  await expectValues(acres(), ['', '0', '80', '3.5']);
  await expect(page.getByText('2 lines with blank or 0 acres can be filled. 2 lines stay unchanged.')).toBeVisible();
  await acres().last().fill('');
  await expectValues(acres(), ['', '0', '80', '']);
  const box = page.getByLabel('Acres for this section');
  const fill = page.getByRole('button', { name: 'Fill blank lines' });
  for (const bad of ['0', '-3']) {
    await box.fill(bad);
    await expect(fill).toBeDisabled();
    await box.press('Enter');
    await expectValues(acres(), ['', '0', '80', '']);
  }
  await expect(page.getByText('3 lines with blank or 0 acres can be filled. Acres only on 1 typed-quantity line: the quantity stays. 1 line stays unchanged.')).toBeVisible();
  await box.fill('1200');
  await fill.click();
  await expectValues(acres(), ['1200', '1200', '80', '1200']);
  await expect(page.getByText('Filled 3 lines')).toBeVisible();
  await expect(page.getByText('3 previously filled lines can be updated. Acres only on 1 typed-quantity line: the quantity stays. 1 line stays unchanged.')).toBeVisible();
  await box.fill('120');
  await box.press('Enter');
  await expectValues(acres(), ['120', '120', '80', '120']);
  await expect(page.getByText('Corrected 3 lines')).toBeVisible();
  // Rate lines repriced at 120 ac x 2 Gal; the typed-quantity line keeps 7 and gains its $/acre.
  await expectValues(quantities, ['240', '240', '160', '7']);
  await expect(page.getByText(/: check$/)).toHaveCount(0);
  await shot(page, 'case8-acres-filled');
  const saved = page.waitForResponse((response) => response.url().endsWith('/rpc/save_quote'));
  await saveDraft(page).click();
  await expect(page.getByText(/acres filled in automatically/)).toHaveCount(0);
  expect((await saved).ok()).toBe(true);
  await expect(page).toHaveURL(/\/quotes\/[0-9a-f-]{36}$/i);
  const id = page.url().split('/').at(-1)!;
  const items = stored(id).items;
  expect(items.map((i) => [i.acres, i.total_units_needed, i.calc_mode])).toEqual([
    [120, 240, 'rate_acres'], [120, 240, 'rate_acres'], [80, 160, 'rate_acres'], [120, 7, 'units_direct'],
  ]);
  await evidence('case8-stored', items);
});

test('case 9: each pass shows its selling $/acre while building, mixed acres, and nothing in Customer view', async ({ page }) => {
  test.setTimeout(120_000);
  await startDraft(page);
  await names(page).first().fill('Pre-emerge corn');
  await addLine(page, P.a, { first: true, qty: 1, acres: 100, price: '1000.00' });
  await addLine(page, P.b, { qty: 1, acres: 100, price: '234.56' });
  await addSection(page, 'Side dress');
  await addLine(page, P.a, { first: true, qty: 1, acres: 8, price: '1.00' });
  const first = card(page, 'Pre-emerge corn');
  const second = card(page, 'Side dress');
  // Price x rate summed over the lines, never the total over the acres (Mason, 2026-12-14): ($1,000.00 + $234.56) x 2 Gal.
  await expect(first.getByText('$2,469.12 per acre for this section')).toHaveCount(1);
  await expect(first.getByText('$2,469.12 / acre')).toBeVisible();
  // A half cent rounds up: $1.00 x 0.125 Gal = $0.125.
  await second.getByLabel('Actual rate', { exact: true }).fill('0.125');
  await expect(second.getByText('$0.13 per acre for this section')).toHaveCount(1);
  await shot(page, 'case9-per-acre-desktop');
  await page.setViewportSize({ width: 390, height: 900 });
  await shot(page, 'case9-per-acre-390px');
  await page.setViewportSize({ width: 1440, height: 900 });
  await first.getByLabel('Acres', { exact: true }).nth(1).fill('90');
  // Mixed acres no longer hide the figure (Mason, 2026-12-15).
  await expect(first.getByText('Mixed acres')).toHaveCount(0);
  // Nor do blank acres (Mason, 2026-12-15): the figure is price x rate, whatever the acres.
  await first.getByLabel('Acres', { exact: true }).nth(1).fill('');
  await expect(first.getByText('$2,469.12 per acre for this section')).toHaveCount(1);
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: /Customer view/ }).click();
  await expect(page.getByText(/^Customer view: cost/)).toBeVisible();
  await expect(page.getByText(/per acre for this section|Mixed acres/)).toHaveCount(0);
  await shot(page, 'case9-customer-view-hidden');
});

const asReplica = (sql: string) => localSql(`BEGIN; SET LOCAL session_replication_role = replica; ${sql}; COMMIT;`);

test('case 12: notes above and below travel with a copy and a move; copy feedback counts copied, changed and left-out lines', async ({ page }) => {
  test.setTimeout(180_000);
  await startDraft(page);
  await names(page).first().fill('Notes pass');
  await addLine(page, P.notes, { first: true, acres: 80 });
  await addLine(page, P.qty, { qty: 7, acres: '' });
  await addLine(page, P.override, { qty: 4, acres: '', price: '12.50' });
  await page.getByRole('button', { name: 'Add note above products', exact: true }).click();
  await page.getByRole('textbox', { name: 'Note printed above this section', exact: true }).fill('Above the products');
  await addSection(page, 'Off pass');
  await addLine(page, P.a, { first: true, qty: 1, acres: '' });
  await addLine(page, P.off, { qty: 1, acres: '' });
  await addLine(page, P.off, { qty: 2, acres: '' });
  await addSection(page, 'All off pass');
  await addLine(page, P.off, { first: true, qty: 1, acres: '' });
  await addLine(page, P.off, { qty: 3, acres: '' });
  const id = await save(page);
  // A stored note below the products (PR 9 brings its editor), and a product turned off since.
  asReplica(`UPDATE public.quote_sections SET section_notes = 'Footer kept' WHERE quote_id = '${id}' AND section_name = 'Notes pass'`);
  asReplica(`UPDATE public.products SET is_active = false WHERE id = '${P.off.id}'`);
  const before = stored(id);
  await page.reload();
  await expectValues(names(page), ['Notes pass', 'Off pass', 'All off pass']);

  const removeCopy = async (name: string) => {
    await removeSection(page, name);
    await expect(card(page, name)).toHaveCount(0);
  };
  await duplicate(page, 'Off pass');
  await expect(page.getByText('Added "Off pass (copy)" as Just quoting with 1 product line. 2 lines left out: the product is turned off. Save the quote to keep it.')).toBeVisible();
  await removeCopy('Off pass (copy)');
  await duplicate(page, 'All off pass');
  await expect(page.getByText('Added "All off pass (copy)" as Just quoting with 0 product lines. 2 lines left out: the product is turned off. Add a product to it before you save.')).toBeVisible();
  await removeCopy('All off pass (copy)');
  // The originals still hold every line; turn the product back on so the quote can save.
  asReplica(`UPDATE public.products SET is_active = true WHERE id = '${P.off.id}'`);

  await duplicate(page, 'Notes pass');
  await expect(page.getByText('Added "Notes pass (copy)" as Just quoting with 3 product lines. 1 price changed to today\'s price. Check the prices, then save.')).toBeVisible();
  const copy = card(page, 'Notes pass (copy)');
  const note = (scope: Locator) => scope.getByRole('textbox', { name: 'Note printed above this section', exact: true });
  await expect(note(copy)).toHaveValue('Above the products');
  await note(copy).fill('Copy only');
  await expect(note(card(page, 'Notes pass'))).toHaveValue('Above the products');
  await (await sectionMenu(page, 'Notes pass (copy)')).getByRole('menuitem', { name: /Move up/ }).click();
  await expectValues(names(page), ['Notes pass', 'Off pass', 'Notes pass (copy)', 'All off pass']);
  await copy.getByRole('button', { name: 'Collapse section' }).click();
  await expect(copy.getByText('3 product lines', { exact: true })).toBeVisible();
  await copy.getByRole('button', { name: 'Expand section' }).click();
  await expect(note(copy)).toHaveValue('Copy only');
  await save(page);
  await page.reload();
  await expectValues(names(page), ['Notes pass', 'Off pass', 'Notes pass (copy)', 'All off pass']);
  const after = stored(id);
  const byName = (name: string) => after.sections.find((sec) => sec.section_name === name)!;
  const original = byName('Notes pass');
  const copied = byName('Notes pass (copy)');
  expect(original).toMatchObject({ section_header_notes: 'Above the products', section_notes: 'Footer kept' });
  expect(copied).toMatchObject({ section_header_notes: 'Copy only', section_notes: 'Footer kept', confidence: null });
  const lines = (sectionId: string, rows: Stored['items']) => rows.filter((i) => i.section_id === sectionId);
  const originalBefore = lines(before.sections.find((sec) => sec.section_name === 'Notes pass')!.id, before.items);
  expect(lines(original.id, after.items).map((i) => [i.id, i.price_per_unit, i.total_units_needed, i.notes]))
    .toEqual(originalBefore.map((i) => [i.id, i.price_per_unit, i.total_units_needed, i.notes]));
  const copiedLines = lines(copied.id, after.items);
  expect(copiedLines.map((i) => [i.price_per_unit, i.total_units_needed, i.calc_mode, i.notes])).toEqual([
    [10, 160, 'rate_acres', null], [10, 7, 'units_direct', null], [10, 4, 'units_direct', null],
  ]);
  expect(copiedLines.some((i) => originalBefore.some((o) => o.id === i.id))).toBe(false);
  await evidence('case12-stored', { before, after });
});

test('case 14: fill hint counts, incomplete lines, the exact-cents pass price and the collapsed summary', async ({ page }) => {
  test.setTimeout(150_000);
  await startDraft(page);
  await names(page).first().fill('Fill pass');
  await addLine(page, P.rate, { first: true, acres: '' });
  await addLine(page, P.rate, { acres: 0 });
  await addLine(page, P.rate, { acres: 80 });
  await addLine(page, P.qty, { acres: '', qty: 7 });
  const fillCard = card(page, 'Fill pass');
  // The typed quantity filled its own acres (#3943); clear them so the section box can fill that line.
  await expect(fillCard.getByLabel('Acres', { exact: true }).last()).toHaveValue('3.5');
  await fillCard.getByLabel('Acres', { exact: true }).last().fill('');
  const box = fillCard.getByLabel('Acres for this section');
  await box.fill('1200');
  await box.press('Enter');
  await expect(fillCard.getByText('3 previously filled lines can be updated. Acres only on 1 typed-quantity line: the quantity stays. 1 line stays unchanged.')).toBeVisible();
  // Retyping the same figure makes the line the rep's own.
  await fillCard.getByLabel('Acres', { exact: true }).first().fill('1200.0');
  await expect(fillCard.getByText('2 previously filled lines can be updated. Acres only on 1 typed-quantity line: the quantity stays. 2 lines stay unchanged.')).toBeVisible();
  await box.fill('120');
  await box.press('Enter');
  await expect(page.getByText('Corrected 2 lines')).toBeVisible();
  await expect(fillCard.getByText('Mixed acres')).toHaveCount(0);

  await addSection(page, 'Price pass');
  await addLine(page, P.a, { first: true, qty: 1, acres: 8, price: '0.10' });
  await addLine(page, P.b, { qty: 1, acres: 8, price: '0.20' });
  await addLine(page, P.a, { qty: 1, acres: 8, price: '0.70' });
  const priceCard = card(page, 'Price pass');
  await expect(priceCard.getByText('$1.00', { exact: true })).toBeVisible();
  // Price x rate (2 Gal), summed (Mason, 2026-12-14).
  await expect(priceCard.getByText('$2.00 / acre')).toBeVisible();
  await addLine(page, P.rate, { acres: 8 });
  await priceCard.getByRole('spinbutton', { name: 'Actual rate' }).last().fill('0');
  await expect(priceCard.getByText('Incomplete line')).toBeVisible();
  await expect(priceCard.getByText(/per acre for this section/)).toHaveCount(0);
  await priceCard.getByRole('spinbutton', { name: 'Actual rate' }).last().fill('2');
  // 16 Gal at $10 plus $1.00 = $161.00; per acre $10 x 2 Gal plus the $2.00 above.
  await expect(priceCard.getByText('$161.00', { exact: true })).toBeVisible();
  await expect(priceCard.getByText('$22.00 / acre')).toBeVisible();
  await priceCard.getByRole('button', { name: 'Collapse section' }).click();
  await expect(priceCard.getByText('4 product lines · 8 acres', { exact: true })).toBeVisible();
  for (const width of [360, 390, 768, 1024, 1366]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(priceCard.getByText('$161.00', { exact: true })).toBeVisible();
    await expect(priceCard.getByRole('button', { name: 'Actions for section Price pass' })).toBeVisible();
    await shot(page, `case14-collapsed-${width}px`);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: /Customer view/ }).click();
  await expect(page.getByText(/^Customer view: cost/)).toBeVisible();
  await expect(page.getByText(/per acre for this section|Mixed acres|Incomplete line/)).toHaveCount(0);
  await expect(priceCard.getByText('4 product lines · 8 acres', { exact: true })).toBeVisible();
});
