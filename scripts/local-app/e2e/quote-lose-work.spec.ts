// Quote Page Upgrades PR 1 ("stop reps losing work": B3, B4), browser proof on the local test database.
// Contract: docs/plans/2026-12-13-quote-pr1-lose-work-CONTRACT.md; #3662: docs/plans/2026-12-13-quote-3662-remove-section-drawn-CONTRACT.md.
import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { localSql } from './local-db';

const run = randomUUID().slice(0, 8);
const customerId = randomUUID();
const farm = `Lose Work Farm ${run}`;
const product = (key: string) => ({ id: randomUUID(), name: `LoseWork ${key} ${run}` });
const P = { a: product('Alpha'), b: product('Beta'), rate: product('Rate'), hold: product('Hold'), drawn: product('Drawn') };
type Product = typeof P.a;
let adminId: string;

const sqlText = (value: string) => `'${value.replaceAll("'", "''")}'`;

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

const shot = async (page: Page, name: string) =>
  test.info().attach(name, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
const names = (page: Page) => page.getByRole('combobox', { name: 'Section name' });
const valuesOf = (page: Page) => names(page).evaluateAll((els) => els.map((el) => (el as HTMLInputElement).value));
const expectNames = (page: Page, values: string[]) => expect.poll(() => valuesOf(page)).toEqual(values);
const level = (page: Page, name: 'Firm' | 'Maybe' | 'Just quoting') =>
  page.locator('label', { has: page.getByRole('radio', { name, exact: true }) });
const saveDraft = (page: Page) => page.getByRole('button', { name: 'Save draft', exact: true });
const removeDialog = (page: Page) => page.getByRole('alertdialog', { name: 'Remove this section?' });

async function startDraft(page: Page) {
  await page.goto('/quotes/new');
  await page.getByRole('combobox', { name: 'Customer', exact: true }).fill(farm);
  await page.getByRole('option', { name: new RegExp(`^${farm}`) }).click();
}

async function addLine(page: Page, p: Product, opts: { first?: boolean; qty?: number; acres?: number } = {}) {
  await page.getByRole('button', { name: opts.first ? 'Add one' : 'Add product', exact: true }).last().click();
  await page.getByRole('button', { name: 'Select product', exact: true }).last().click();
  await page.getByPlaceholder(/search by name, SKU, category, or vendor/i).fill(p.name);
  await page.getByRole('dialog', { name: 'Select Product' }).getByRole('button', { name: new RegExp(p.name) }).click();
  if (opts.acres !== undefined) {
    const acres = page.getByLabel('Acres', { exact: true }).last();
    await acres.fill('');
    await acres.fill(String(opts.acres));
  }
  if (opts.qty !== undefined) await page.getByRole('spinbutton', { name: 'Quantity' }).last().fill(String(opts.qty));
}

async function addSection(page: Page, name?: string) {
  await page.getByRole('button', { name: /Add a section/ }).click();
  if (name) await names(page).last().fill(name);
}

async function save(page: Page, button = saveDraft(page)) {
  const saved = page.waitForResponse((response) => response.url().endsWith('/rpc/save_quote'));
  await button.click();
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

async function closeMenu(page: Page) {
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
}

async function moreMenu(page: Page) {
  await page.getByRole('button', { name: 'More actions', exact: true }).click();
  return page.getByRole('menu');
}

test.beforeAll(seed);
test.beforeEach(async ({ page }) => signIn(page));

test('B3: Remove section asks with the name and line count, Keep loses nothing, and an untouched section goes at once', async ({ page }) => {
  test.setTimeout(150_000);
  await startDraft(page);
  await names(page).first().fill('Pre-emerge corn');
  await addLine(page, P.a, { first: true, qty: 2 });
  await addLine(page, P.b, { qty: 3 });
  await addSection(page, 'Burndown');
  await addLine(page, P.a, { first: true, qty: 4 });

  await (await sectionMenu(page, 'Pre-emerge corn')).getByRole('menuitem', { name: 'Remove section…' }).click();
  await expect(removeDialog(page)).toContainText('Remove section "Pre-emerge corn" and its 2 lines?');
  await expect(removeDialog(page)).not.toContainText('booked');
  await shot(page, 'b3-remove-section-asks');
  await removeDialog(page).getByRole('button', { name: 'Keep section' }).click();
  await expect(removeDialog(page)).toHaveCount(0);
  await expectNames(page, ['Pre-emerge corn', 'Burndown']);
  await expect(page.getByRole('button', { name: /^Actions for line \d+ in Pre-emerge corn/ })).toHaveCount(2);

  // A new section nobody touched goes without a question, as a blank line does.
  await addSection(page);
  await expectNames(page, ['Pre-emerge corn', 'Burndown', 'Section 3']);
  await (await sectionMenu(page, 'Section 3')).getByRole('menuitem', { name: 'Remove section', exact: true }).click();
  await expectNames(page, ['Pre-emerge corn', 'Burndown']);
  await expect(removeDialog(page)).toHaveCount(0);

  await (await sectionMenu(page, 'Pre-emerge corn')).getByRole('menuitem', { name: 'Remove section…' }).click();
  await removeDialog(page).getByRole('button', { name: 'Remove section' }).click();
  await expectNames(page, ['Burndown']);
});

test('B3: a job section cannot be removed; a booked Firm section says what saving would change', async ({ page }) => {
  test.setTimeout(180_000);
  // A section with a scheduled job: Remove section is greyed out and names the job.
  await startDraft(page);
  await names(page).first().fill('Burndown');
  await addLine(page, P.a, { first: true, qty: 2 });
  await addSection(page, 'Job pass');
  await addLine(page, P.b, { first: true, qty: 3 });
  const jobQuote = await save(page);
  localSql(`INSERT INTO public.jobs (job_number, customer_id, status, job_date, quote_id, quote_section_id, created_by, total_acres)
    SELECT 'JOB-LOSE-${run}', '${customerId}', 'scheduled', current_date + 10, quote_id, id, '${adminId}', 80
    FROM public.quote_sections WHERE quote_id = '${jobQuote}' AND section_name = 'Job pass'`);
  await page.reload();
  await expect(page.getByRole('button', { name: `Job JOB-LOSE-${run}`, exact: true })).toBeVisible();
  const menu = await sectionMenu(page, 'Job pass');
  await expect(menu.getByRole('menuitem', { name: /Remove section/ })).toHaveAttribute('aria-disabled', 'true');
  await expect(menu.getByText(`Job JOB-LOSE-${run} was scheduled from this section, so it stays on this quote.`)).toBeVisible();
  await shot(page, 'b3-job-section-greyed');
  await closeMenu(page);

  // A booked (revised) quote: the Firm section's question says Save takes it off the booking and lets go of held stock.
  await startDraft(page);
  await names(page).first().fill('Firm pass');
  await addLine(page, P.hold, { first: true, qty: 10 });
  await level(page, 'Firm').click();
  await addSection(page, 'Maybe pass');
  await addLine(page, P.a, { first: true, qty: 2 });
  await level(page, 'Maybe').last().click();
  const booked = await save(page);
  localSql(`UPDATE public.quote_sections SET needed_by_date = (now() AT TIME ZONE 'America/Chicago')::date + 10 WHERE quote_id = '${booked}'`);
  await page.reload();
  await page.getByRole('button', { name: 'Preview & send', exact: true }).click();
  const send = page.getByRole('dialog', { name: 'Preview and send' });
  await send.getByRole('button', { name: 'Mark as presented', exact: true }).click();
  await expect(send).toBeHidden();
  await page.getByRole('button', { name: 'Revise quote', exact: true }).click();
  await expect.poll(() => localSql(`SELECT status FROM public.quotes WHERE id = '${booked}'`)).toBe('revised');
  // #3662: the stock clause needs a hold right now; the section card shows it once the holds read answers.
  await expect(page.getByRole('group', { name: 'Firm pass' }).getByText(/Held for this booking/)).toBeVisible();
  await (await sectionMenu(page, 'Firm pass')).getByRole('menuitem', { name: 'Remove section…' }).click();
  await expect(removeDialog(page)).toContainText('Remove section "Firm pass" and its 1 line? This quote is booked. '
    + "Saving takes these lines off the grower's booking and lets go of the stock held for it. "
    + 'If some was already drawn, Save may refuse and say why.');
  await shot(page, 'b3-booked-firm-warning');
  await removeDialog(page).getByRole('button', { name: 'Keep section' }).click();
  await (await sectionMenu(page, 'Maybe pass')).getByRole('menuitem', { name: 'Remove section…' }).click();
  await expect(removeDialog(page)).toContainText('This quote is booked.');
  await expect(removeDialog(page)).not.toContainText('stock');
  await removeDialog(page).getByRole('button', { name: 'Keep section' }).click();
  await expectNames(page, ['Firm pass', 'Maybe pass']);
});

test('#3662: Remove section is greyed out when the other sections would book less than was drawn, and allowed when another covers it', async ({ page }) => {
  test.setTimeout(180_000);
  await startDraft(page);
  // Maybe sections: booked without holding stock, so no Just-quoting question at send.
  await names(page).first().fill('Drawn pass');
  await addLine(page, P.drawn, { first: true, qty: 4 });
  await level(page, 'Maybe').last().click();
  await addSection(page, 'Cover pass');
  await addLine(page, P.drawn, { first: true, qty: 4 });
  await level(page, 'Maybe').last().click();
  await addSection(page, 'Other pass');
  await addLine(page, P.b, { first: true, qty: 2 });
  await level(page, 'Maybe').last().click();
  const booked = await save(page);
  localSql(`UPDATE public.quote_sections SET needed_by_date = (now() AT TIME ZONE 'America/Chicago')::date + 10 WHERE quote_id = '${booked}'`);
  await page.reload();
  await page.getByRole('button', { name: 'Preview & send', exact: true }).click();
  const send = page.getByRole('dialog', { name: 'Preview and send' });
  await send.getByRole('button', { name: 'Mark as presented', exact: true }).click();
  await expect(send).toBeHidden();
  await page.getByRole('button', { name: 'Revise quote', exact: true }).click();
  await expect.poll(() => localSql(`SELECT status FROM public.quotes WHERE id = '${booked}'`)).toBe('revised');
  // Test data: 6 Gal drawn of the 8 booked. (A real draw goes through draw_down_quote; only the drawn figure matters here.)
  const setDrawn = (qty: number) => localSql(`BEGIN; SET LOCAL session_replication_role = replica;
    DELETE FROM public.quote_product_draws WHERE quote_id = '${booked}';
    INSERT INTO public.quote_product_draws (quote_id, product_id, quantity_drawn) VALUES ('${booked}', '${P.drawn.id}', ${qty});
    COMMIT;`);
  setDrawn(6);
  await page.reload();
  // The balance card has loaded the drawn amount.
  await expect(page.getByText('Left to draw').first()).toBeVisible();
  let menu = await sectionMenu(page, 'Drawn pass');
  await expect(menu.getByRole('menuitem', { name: 'Remove section', exact: true })).toHaveAttribute('aria-disabled', 'true');
  await expect(menu.getByText(`6 Gal of ${P.drawn.name} was already drawn from this booking, so this section stays.`)).toBeVisible();
  await shot(page, '3662-drawn-section-greyed');
  await closeMenu(page);
  // A section that books none of the drawn product can still go.
  menu = await sectionMenu(page, 'Other pass');
  await expect(menu.getByRole('menuitem', { name: 'Remove section…' })).not.toHaveAttribute('aria-disabled', 'true');
  await closeMenu(page);

  // 4 Gal drawn: the other section's 4 Gal covers it, so Remove stays allowed.
  setDrawn(4);
  await page.reload();
  await expect(page.getByText('Left to draw').first()).toBeVisible();
  menu = await sectionMenu(page, 'Drawn pass');
  await expect(menu.getByRole('menuitem', { name: 'Remove section…' })).not.toHaveAttribute('aria-disabled', 'true');
  await menu.getByRole('menuitem', { name: 'Remove section…' }).click();
  await expect(removeDialog(page)).toContainText('Remove section "Drawn pass" and its 1 line? This quote is booked.');
  await shot(page, '3662-covered-section-asks');
  await removeDialog(page).getByRole('button', { name: 'Remove section', exact: true }).click();
  await expectNames(page, ['Cover pass', 'Other pass']);
  // Keyboard focus lands on the neighbouring section card.
  await expect(page.getByRole('group', { name: 'Cover pass' })).toBeFocused();
});

test('B4: Save as template and Roll over refuse with unsaved edits and while saving, and copy the on-screen rate after Save', async ({ page }) => {
  test.setTimeout(180_000);
  const templateName = `LoseWork template ${run}`;
  await startDraft(page);
  await names(page).first().fill('Rate pass');
  await addLine(page, P.rate, { first: true, acres: 80 });
  const rate = page.getByLabel('Actual rate', { exact: true });
  await expect(rate).toHaveValue('2');
  const id = await save(page);
  // The first save moves to the saved quote's page and reloads it; typing before that settles can be overwritten (#3672).
  await page.waitForLoadState('networkidle');

  // Rate 2 is saved; 5 is only on screen.
  await rate.fill('5');
  await expect(saveDraft(page)).toBeEnabled();
  let menu = await moreMenu(page);
  for (const name of [/Save as template/, /Roll over to next season/]) {
    await expect(menu.getByRole('menuitem', { name })).toHaveAttribute('aria-disabled', 'true');
  }
  await expect(menu.getByText('Save first. Your unsaved changes would be left out.')).toHaveCount(2);
  await shot(page, 'b4-unsaved-greyed');
  await closeMenu(page);

  // While the save is on its way, both still refuse.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/rpc/save_quote', async (route) => { await held; await route.continue(); });
  const saved = page.waitForResponse((response) => response.url().endsWith('/rpc/save_quote'));
  await saveDraft(page).click();
  menu = await moreMenu(page);
  await expect(menu.getByRole('menuitem', { name: /Save as template/ })).toHaveAttribute('aria-disabled', 'true');
  await expect(menu.getByText('Wait for the save to finish.')).toHaveCount(2);
  await shot(page, 'b4-saving-greyed');
  await closeMenu(page);
  release();
  expect((await saved).ok()).toBe(true);
  await page.unroute('**/rpc/save_quote');
  await expect(saveDraft(page)).toBeDisabled();

  // Saved: the template stores the on-screen rate 5.
  await (await moreMenu(page)).getByRole('menuitem', { name: 'Save as template' }).click();
  await page.getByPlaceholder('e.g., 2026 Soybean Program').fill(templateName);
  const templateSaved = page.waitForResponse((response) => response.url().endsWith('/rpc/save_quote_template'));
  await page.getByRole('button', { name: 'Save template', exact: true }).click();
  expect((await templateSaved).ok()).toBe(true);
  const storedRates = localSql(`SELECT jsonb_path_query_array(sections, 'strict $.**.actual_rate')::text FROM public.quote_templates WHERE template_name = ${sqlText(templateName)}`);
  test.info().annotations.push({ type: 'template-rates', description: storedRates });
  expect(JSON.parse(storedRates).map(Number)).toEqual([5]);

  // Saved: Roll over runs and the new quote carries rate 5.
  await (await moreMenu(page)).getByRole('menuitem', { name: 'Roll over to next season' }).click();
  const rolled = page.waitForResponse((response) => response.url().endsWith('/rpc/rollover_quote_to_season'));
  await page.getByRole('button', { name: 'Roll over', exact: true }).click();
  const reply = await rolled;
  expect(reply.ok(), await reply.text()).toBe(true);
  await expect(page).not.toHaveURL(new RegExp(id));
  const newId = page.url().split('/').at(-1)!;
  expect(localSql(`SELECT string_agg(actual_rate::text, ',') FROM public.quote_items WHERE quote_id = '${newId}'`)).toMatch(/^5(\.0+)?$/);
});
