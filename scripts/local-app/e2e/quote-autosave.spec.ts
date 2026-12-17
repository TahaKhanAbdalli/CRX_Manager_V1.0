// Quote Page Upgrades PR 6: auto-save quote drafts (#3285) and #3672, browser proof on the local test database.
// Contract: docs/plans/2026-12-13-quote-pr6-autosave-CONTRACT.md.
import { randomUUID } from 'node:crypto';
import { expect, test, type Page, type Request } from '@playwright/test';
import { localSql } from './local-db';

const run = randomUUID().slice(0, 8);
const customerId = randomUUID();
const farm = `Autosave Farm ${run}`;
const product = { id: randomUUID(), name: `Autosave Alpha ${run}` };
const TICK = 31_000; // one auto-save interval (30 s) plus a little

const sqlText = (value: string) => `'${value.replaceAll("'", "''")}'`;

function seed() {
  const adminId = localSql(`SELECT id FROM public.profiles WHERE email = ${sqlText(process.env.LOCAL_TEST_EMAIL!)} AND role = 'admin'`);
  expect(adminId).toMatch(/^[a-f0-9-]{36}$/);
  localSql(`BEGIN;
    INSERT INTO public.customers (id, farm_name, contact_name, assigned_tier, default_commission_split)
      VALUES ('${customerId}', '${farm}', 'Invented Contact', 1, '{"splits":[]}');
    INSERT INTO public.products (id, product_name, product_form, inventory_unit, unit_size, rate_per_acre, rate_unit, is_active)
      VALUES ('${product.id}', '${product.name}', 'liquid', 'Gal', 'Gal', 2, 'Gal', true);
    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET tier1_price = 10.00, current_cost = 6.00 WHERE id = '${product.id}';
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
const saveDraft = (page: Page) => page.getByRole('button', { name: /^(Save draft|Saving…)$/ });
const qty = (page: Page) => page.getByRole('spinbutton', { name: 'Quantity' }).first();
const line = (page: Page) => page.getByTestId('quote-auto-save').first();
const unsaved = (page: Page) => page.getByText('Unsaved changes', { exact: true }).first();
const level = (page: Page, name: 'Firm' | 'Maybe' | 'Just quoting') =>
  page.locator('label', { has: page.getByRole('radio', { name, exact: true }) });
const savedQty = (quoteId: string) => localSql(`SELECT trim_scale(qi.total_units_needed::numeric)::text FROM public.quote_items qi
  JOIN public.quote_sections qs ON qs.id = qi.section_id WHERE qs.quote_id = '${quoteId}'`);

/** Counts save_quote requests from here on, with their payload status. */
function watchSaves(page: Page) {
  const statuses: string[] = [];
  const onRequest = (request: Request) => {
    if (!request.url().endsWith('/rpc/save_quote')) return;
    statuses.push(String((request.postDataJSON() as { p_quote_payload?: { status?: string } }).p_quote_payload?.status));
  };
  page.on('request', onRequest);
  return { statuses, stop: () => page.off('request', onRequest) };
}

async function startDraft(page: Page, units = 2) {
  await page.goto('/quotes/new');
  await page.getByRole('combobox', { name: 'Customer', exact: true }).fill(farm);
  await page.getByRole('option', { name: new RegExp(`^${farm}`) }).click();
  await page.getByRole('button', { name: 'Add one', exact: true }).last().click();
  await page.getByRole('button', { name: 'Select product', exact: true }).last().click();
  await page.getByPlaceholder(/search by name, SKU, category, or vendor/i).fill(product.name);
  await page.getByRole('dialog', { name: 'Select Product' }).getByRole('button', { name: new RegExp(product.name) }).click();
  await qty(page).fill(String(units));
}

/** The typed quantity filled the line's blank acres (#3943), so the first Save asks once if they are right. */
const acresAreRight = (page: Page) => page.getByRole('button', { name: "Yes, they're right" }).click();

async function saveNew(page: Page) {
  const saved = page.waitForResponse((response) => response.url().endsWith('/rpc/save_quote'));
  await saveDraft(page).click();
  await acresAreRight(page);
  expect((await saved).ok()).toBe(true);
  await expect(page).toHaveURL(/\/quotes\/[0-9a-f-]{36}$/i);
  await expect(saveDraft(page)).toBeDisabled();
  return page.url().split('/').at(-1)!;
}

test.beforeAll(seed);
test.beforeEach(async ({ page }) => signIn(page));

test('#3672: an edit typed straight after a new quote\'s first Save is kept (5 runs)', async ({ page }) => {
  test.setTimeout(240_000);
  for (let i = 0; i < 5; i += 1) {
    await startDraft(page, 2);
    const saved = page.waitForResponse((response) => response.url().endsWith('/rpc/save_quote'));
    await saveDraft(page).click();
    await acresAreRight(page);
    await saved;
    // Typed as soon as a Quantity box can take it: the page must not drop it when the saved quote reloads.
    await qty(page).fill('7');
    await expect(page).toHaveURL(/\/quotes\/[0-9a-f-]{36}$/i);
    const quoteId = page.url().split('/').at(-1)!;
    // Give the saved quote's reload time to land, then the typed value must still be there and get saved.
    await page.waitForTimeout(3_000);
    await expect(qty(page)).toHaveValue('7');
    if (await saveDraft(page).isEnabled()) await saveDraft(page).click();
    await expect.poll(() => savedQty(quoteId), { timeout: 45_000 }).toBe('7');
  }
  await shot(page, '3672-edit-kept-after-first-save');
});

test('the acres question: "Let me check" saves nothing, "Yes" saves, and auto-save never answers it', async ({ page }) => {
  test.setTimeout(240_000);
  const watch = watchSaves(page);
  await startDraft(page, 2);
  await saveDraft(page).click();
  await page.getByRole('button', { name: 'Let me check', exact: true }).click();
  await expect(page.getByText('Figured from quantity: check')).toBeVisible();
  await expect(page).toHaveURL(/\/quotes\/new$/);
  expect(watch.statuses).toEqual([]);
  const quoteId = await saveNew(page);
  expect(watch.statuses).toEqual(['draft']);
  // 2 gal at 2 gal/acre.
  const savedAcres = () => localSql(`SELECT trim_scale(acres::numeric) FROM public.quote_items WHERE quote_id = '${quoteId}'`);
  expect(savedAcres()).toBe('1');

  // Acres figured again and not yet checked: auto-save leaves them to the rep.
  await page.getByLabel('Acres', { exact: true }).fill('');
  await qty(page).fill('6');
  await expect(page.getByText('Figured from quantity: check')).toBeVisible();
  await page.waitForTimeout(TICK);
  expect(watch.statuses).toEqual(['draft']);
  expect(savedQty(quoteId)).toBe('2');
  await expect(unsaved(page)).toBeVisible();
  await saveDraft(page).click();
  await acresAreRight(page);
  await expect.poll(savedAcres).toBe('3');
  expect(savedQty(quoteId)).toBe('6');
  watch.stop();
});

test('auto-save: a saved draft saves itself, never a new quote, and never holds, sends or versions', async ({ page }) => {
  test.setTimeout(240_000);
  const watch = watchSaves(page);
  await startDraft(page, 2);
  // A brand-new quote is never auto-saved: it would create the first copy.
  await page.waitForTimeout(TICK);
  expect(watch.statuses).toEqual([]);
  const quoteId = await saveNew(page);
  expect(watch.statuses).toEqual(['draft']);

  await qty(page).fill('5');
  await expect(unsaved(page)).toBeVisible();
  await expect(line(page)).toHaveText(/^Auto-saved /, { timeout: TICK + 15_000 });
  await expect(unsaved(page)).toBeHidden();
  await expect(saveDraft(page)).toBeDisabled();
  await expect(saveDraft(page)).toHaveAttribute('title', 'No changes to save');
  // Quiet: no success toast for an auto-save.
  await expect(page.getByText('Quote saved as draft')).toHaveCount(0);
  expect(watch.statuses).toEqual(['draft', 'draft']);
  expect(savedQty(quoteId)).toBe('5');
  expect(localSql(`SELECT status || '|' || coalesce(sent_at::text, 'no-sent-at') FROM public.quotes WHERE id = '${quoteId}'`)).toBe('draft|no-sent-at');
  expect(localSql(`SELECT count(*) FROM public.quote_versions WHERE quote_id = '${quoteId}'`)).toBe('0');
  expect(localSql(`SELECT count(*) FROM public.inventory_holds WHERE source_id = '${quoteId}'`)).toBe('0');
  await shot(page, 'autosave-saved-line');
  // Nothing changed since: no further saves.
  await page.waitForTimeout(TICK);
  expect(watch.statuses).toEqual(['draft', 'draft']);
  watch.stop();
});

test('auto-save: draft problems pause it quietly, and fixing them lets it save', async ({ page }) => {
  test.setTimeout(240_000);
  await startDraft(page, 2);
  const quoteId = await saveNew(page);
  const watch = watchSaves(page);
  await qty(page).fill('0');
  await expect(line(page)).toHaveText('Not saved: fix 1 item.', { timeout: TICK + 15_000 });
  // Quiet: no toast with the same words, no problem list, no request.
  await expect(page.getByText('Not saved: fix 1 item.')).toHaveCount(1);
  await expect(page.getByRole('region', { name: 'Problems to fix before saving' })).toHaveCount(0);
  expect(watch.statuses).toEqual([]);
  await shot(page, 'autosave-problems-line');
  await qty(page).fill('3');
  await expect(line(page)).toHaveText(/^Auto-saved /, { timeout: TICK + 15_000 });
  expect(savedQty(quoteId)).toBe('3');
  watch.stop();
});

test('auto-save: an edit typed while it runs stays unsaved, also when typed back, and the next one saves it', async ({ page }) => {
  test.setTimeout(300_000);
  await startDraft(page, 2);
  const quoteId = await saveNew(page);
  let hold = true;
  await page.route('**/rest/v1/rpc/save_quote', async (route) => {
    if (hold) await new Promise((resolve) => setTimeout(resolve, 5_000));
    await route.continue();
  });

  // Typed during the save: kept as unsaved.
  await qty(page).fill('6');
  await page.waitForRequest((request) => request.url().endsWith('/rpc/save_quote'), { timeout: TICK + 15_000 });
  await expect(line(page)).toHaveText('Auto-saving…');
  // Save draft is busy meanwhile, so no second save races this one; the form stays open for typing.
  await expect(saveDraft(page)).toBeDisabled();
  await qty(page).fill('8');
  await expect(line(page)).not.toHaveText('Auto-saving…', { timeout: 15_000 });
  expect(savedQty(quoteId)).toBe('6');
  await expect(unsaved(page)).toBeVisible();
  await expect(saveDraft(page)).toBeEnabled();
  await expect(qty(page)).toHaveValue('8');
  await expect.poll(() => savedQty(quoteId), { timeout: TICK + 15_000 }).toBe('8');

  // Typed back to the value saved before this save went out: still unsaved, since the database now holds 9.
  await expect(line(page)).toHaveText(/^Auto-saved /, { timeout: 15_000 });
  await qty(page).fill('9');
  await page.waitForRequest((request) => request.url().endsWith('/rpc/save_quote'), { timeout: TICK + 15_000 });
  await qty(page).fill('8');
  await expect(line(page)).not.toHaveText('Auto-saving…', { timeout: 15_000 });
  expect(savedQty(quoteId)).toBe('9');
  await expect(unsaved(page)).toBeVisible();
  hold = false;
  await expect.poll(() => savedQty(quoteId), { timeout: TICK + 15_000 }).toBe('8');
  await expect(unsaved(page)).toBeHidden();
  await shot(page, 'autosave-edit-during-save-kept');
});

test('auto-save: Preview & send asks for a save first, and auto-save never runs on a draft with a scheduled job', async ({ page }) => {
  test.setTimeout(240_000);
  await startDraft(page, 2);
  const quoteId = await saveNew(page);
  const watch = watchSaves(page);
  await qty(page).fill('4');
  await page.getByRole('button', { name: 'Preview & send', exact: true }).click();
  // Unsaved changes never reach the preview, so auto-save has nothing to wait for behind it.
  await expect(page.getByText('You have unsaved changes. Save the quote before previewing it.')).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Preview and send' })).toBeHidden();

  // A spray job made from this draft by someone else while the page is open: the read just before
  // sending finds it, so the job's stock is never re-synced by an auto-save.
  const adminId = localSql(`SELECT id FROM public.profiles WHERE email = ${sqlText(process.env.LOCAL_TEST_EMAIL!)} AND role = 'admin'`);
  localSql(`INSERT INTO public.jobs (job_number, customer_id, status, job_date, quote_id, quote_section_id, created_by, total_acres)
    SELECT 'JOB-AUTO-${run}', '${customerId}', 'scheduled', current_date + 10, quote_id, id, '${adminId}', 80
    FROM public.quote_sections WHERE quote_id = '${quoteId}' LIMIT 1`);
  await expect(line(page)).toHaveText('Auto-save is off: a job was scheduled from this quote.', { timeout: TICK + 15_000 });
  await page.waitForTimeout(TICK);
  expect(watch.statuses).toEqual([]);
  expect(savedQty(quoteId)).toBe('2');

  // After a reload the page shows the job itself and says the same.
  await page.reload();
  await expect(line(page)).toHaveText('Auto-save is off: a job was scheduled from this quote.');
  expect(watch.statuses).toEqual([]);
  await shot(page, 'autosave-off-for-job');
  watch.stop();
});

test('auto-save: a refusal (another tab saved first) stops it quietly; Save draft then shows today\'s reload question', async ({ page }) => {
  test.setTimeout(240_000);
  await startDraft(page, 2);
  const quoteId = await saveNew(page);
  // Another tab's save: the quote's row version moves on, so this page's next save is refused as stale.
  localSql(`UPDATE public.quotes SET footer_notes = footer_notes WHERE id = '${quoteId}'`);
  await qty(page).fill('6');
  await expect(line(page)).toHaveText('Auto-save stopped: press Save draft.', { timeout: TICK + 15_000 });
  await expect(page.locator('[aria-modal="true"]')).toHaveCount(0);
  expect(savedQty(quoteId)).toBe('2');
  await expect(unsaved(page)).toBeVisible();
  await shot(page, 'autosave-stopped-quietly');
  await saveDraft(page).click();
  await expect(page.getByRole('alertdialog', { name: 'Reload this quote before saving?' })
    .or(page.getByRole('dialog', { name: 'Reload this quote before saving?' }))).toBeVisible();
});

test('auto-save: a sent quote being revised is never auto-saved', async ({ page }) => {
  test.setTimeout(240_000);
  await startDraft(page, 2);
  await level(page, 'Maybe').last().click();
  const quoteId = await saveNew(page);
  localSql(`UPDATE public.quote_sections SET needed_by_date = (now() AT TIME ZONE 'America/Chicago')::date + 10 WHERE quote_id = '${quoteId}'`);
  await page.reload();
  await page.getByRole('button', { name: 'Preview & send', exact: true }).click();
  const send = page.getByRole('dialog', { name: 'Preview and send' });
  await send.getByRole('button', { name: 'Mark as presented', exact: true }).click();
  await expect(send).toBeHidden();
  // Revise makes its own save; watching starts after it.
  const reviseSaved = page.waitForResponse((response) => response.url().endsWith('/rpc/save_quote'));
  await page.getByRole('button', { name: 'Revise quote', exact: true }).click();
  await reviseSaved;
  await expect.poll(() => localSql(`SELECT status FROM public.quotes WHERE id = '${quoteId}'`)).toBe('revised');
  const watch = watchSaves(page);
  await qty(page).fill('5');
  await expect(unsaved(page)).toBeVisible();
  await page.waitForTimeout(TICK);
  expect(watch.statuses).toEqual([]);
  await expect(line(page)).toHaveText('');
  watch.stop();
});

test('auto-save: a Mark reviewed tick saves once and the quote turns clean (Luna r1)', async ({ page }) => {
  test.setTimeout(240_000);
  await startDraft(page, 2);
  await level(page, 'Maybe').last().click();
  const quoteId = await saveNew(page);
  localSql(`UPDATE public.quote_sections SET confidence_set_at_switch_on = true WHERE quote_id = '${quoteId}'`);
  await page.reload();
  const watch = watchSaves(page);
  await page.getByRole('button', { name: /^Mark reviewed/ }).click();
  await expect(unsaved(page)).toBeVisible();
  await expect(line(page)).toHaveText(/^Auto-saved /, { timeout: TICK + 15_000 });
  await expect(unsaved(page)).toBeHidden();
  expect(watch.statuses).toEqual(['draft']);
  await expect.poll(() => localSql(`SELECT confidence_set_at_switch_on::text FROM public.quote_sections WHERE quote_id = '${quoteId}'`)).toBe('false');
  // The save's own reset of the tick is not an edit: no second save.
  await page.waitForTimeout(TICK);
  expect(watch.statuses).toEqual(['draft']);
  watch.stop();
});

test('auto-save: waits while a new line has no product, whose boxes stay locked until one is picked (Sol r1, #3815)', async ({ page }) => {
  test.setTimeout(240_000);
  await startDraft(page, 2);
  const quoteId = await saveNew(page);
  const watch = watchSaves(page);
  await page.getByRole('button', { name: 'Add product', exact: true }).last().click();
  await expect(page.getByRole('spinbutton', { name: 'Quantity' }).last()).toBeDisabled();
  await expect(unsaved(page)).toBeVisible();
  await expect(line(page)).toHaveText('Auto-save waits: pick a product for the new line.');
  await page.waitForTimeout(TICK);
  expect(watch.statuses).toEqual([]);
  await expect(unsaved(page)).toBeVisible();
  await shot(page, 'autosave-waits-empty-line');
  // Picking the product lets the next tick save both lines.
  await page.getByRole('button', { name: 'Select product', exact: true }).last().click();
  await page.getByPlaceholder(/search by name, SKU, category, or vendor/i).fill(product.name);
  await page.getByRole('dialog', { name: 'Select Product' }).getByRole('button', { name: new RegExp(product.name) }).click();
  // Acres the rep types are not asked about, so the next tick saves without a question.
  await page.getByLabel('Acres', { exact: true }).last().fill('10');
  await page.getByRole('spinbutton', { name: 'Quantity' }).last().fill('4');
  await expect(line(page)).toHaveText(/^Auto-saved /, { timeout: TICK + 15_000 });
  expect(watch.statuses).toEqual(['draft']);
  expect(localSql(`SELECT count(*) FROM public.quote_items qi JOIN public.quote_sections qs ON qs.id = qi.section_id WHERE qs.quote_id = '${quoteId}'`)).toBe('2');
  watch.stop();
});

test('auto-save: one quote\'s save that never answers does not stop auto-save on the next quote opened (#3889)', async ({ page }) => {
  test.setTimeout(240_000);
  await startDraft(page, 2);
  const quoteA = await saveNew(page);
  await startDraft(page, 2);
  const quoteB = await saveNew(page);
  await page.goto(`/quotes/${quoteA}`);
  await expect(qty(page)).toHaveValue('2');
  // Quote A's auto-save request never gets a reply.
  let hang = true;
  await page.route('**/rest/v1/rpc/save_quote', async (route) => {
    if (hang) return; // left unanswered
    await route.continue();
  });
  await qty(page).fill('5');
  await page.waitForRequest((request) => request.url().endsWith('/rpc/save_quote'), { timeout: TICK + 15_000 });
  await expect(line(page)).toHaveText('Auto-saving…');
  hang = false;
  // Open quote B in the same editor (no page reload), as an in-app link does.
  await page.evaluate((to) => { window.history.pushState({}, '', to); window.dispatchEvent(new PopStateEvent('popstate')); }, `/quotes/${quoteB}`);
  const leave = page.getByRole('button', { name: /^(Leave|Discard|Leave without saving)/ });
  if (await leave.first().isVisible({ timeout: 3_000 }).catch(() => false)) await leave.first().click();
  await expect(page).toHaveURL(new RegExp(`/quotes/${quoteB}$`));
  await expect(qty(page)).toHaveValue('2');
  await qty(page).fill('4');
  await expect(line(page)).toHaveText(/^Auto-saved /, { timeout: TICK + 15_000 });
  expect(savedQty(quoteB)).toBe('4');
  expect(savedQty(quoteA)).toBe('2');
  await shot(page, '3889-autosave-after-switch');

  // Back on quote A, its first request is still unanswered: no second save overlaps it (Luna r2).
  await page.evaluate((to) => { window.history.pushState({}, '', to); window.dispatchEvent(new PopStateEvent('popstate')); }, `/quotes/${quoteA}`);
  await expect(page).toHaveURL(new RegExp(`/quotes/${quoteA}$`));
  await expect(qty(page)).toHaveValue('2');
  const watch = watchSaves(page);
  await qty(page).fill('6');
  await page.waitForTimeout(TICK);
  expect(watch.statuses).toEqual([]);
  expect(savedQty(quoteA)).toBe('2');
  watch.stop();
});
