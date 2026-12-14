// Quote Page Upgrades PR 3b (the Sales rep box and the PDF's "Prepared by"), browser proof on the local test database.
// Contract: docs/plans/2026-12-13-quote-sales-rep-CONTRACT.md. The local login is an admin; one test runs it as a rep.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { localSql } from './local-db';

const run = randomUUID().slice(0, 8);
const rep = { id: randomUUID(), name: `Invented Rep ${run}` };
const otherAdmin = { id: randomUUID(), name: `Invented Admin ${run}` };
const gone = { id: randomUUID(), name: `Invented Former Rep ${run}` };
const farmRep = { id: randomUUID(), name: `Rep Proof Farm ${run}` };
const farmAdmin = { id: randomUUID(), name: `Rep Proof Admin Farm ${run}` };
const farmGone = { id: randomUUID(), name: `Rep Proof Gone Farm ${run}` };
const product = { id: randomUUID(), name: `RepProof Product ${run}` };
const template = { id: randomUUID(), name: `RepProof Template ${run}` };
const email = process.env.LOCAL_TEST_EMAIL!;
let actor = '';
let actorName = '';
let actorDenied = 'NULL';

test.beforeAll(() => {
  actor = localSql(`SELECT id FROM public.profiles WHERE email = '${email.replaceAll("'", "''")}' AND role = 'admin';`);
  expect(actor).toMatch(/^[0-9a-f-]{36}$/i);
  actorName = localSql(`SELECT full_name FROM public.profiles WHERE id = '${actor}';`);
  actorDenied = localSql(`SELECT quote_nullable(denied_pages::text) FROM public.profiles WHERE id = '${actor}';`);
  const people = [[rep, 'sales_rep', true], [otherAdmin, 'admin', true], [gone, 'sales_rep', false]] as const;
  localSql(`BEGIN;
    SET LOCAL session_replication_role = replica;
    ${people.map(([p]) => `INSERT INTO auth.users (id, email) VALUES ('${p.id}', '${p.id}@fixture.example.test');`).join('\n')}
    -- Signing up makes a profile; this sets its name, role and status.
    INSERT INTO public.profiles (id, email, full_name, role, is_active) VALUES
      ${people.map(([p, role, active]) => `('${p.id}', '${p.id}@fixture.example.test', '${p.name}', '${role}', ${active})`).join(', ')}
      ON CONFLICT (id) DO UPDATE SET full_name = EXCLUDED.full_name, role = EXCLUDED.role, is_active = EXCLUDED.is_active;
    -- With triggers off, the directory the app reads (profile_public_view) is filled here too.
    INSERT INTO public.profile_public_directory (id, full_name, role, is_active)
      SELECT id, full_name, role, is_active FROM public.profiles WHERE id IN (${people.map(([p]) => `'${p.id}'`).join(', ')})
      ON CONFLICT (id) DO UPDATE SET full_name = EXCLUDED.full_name, role = EXCLUDED.role, is_active = EXCLUDED.is_active;
    INSERT INTO public.customers (id, farm_name, contact_name, assigned_tier, default_commission_split, assigned_sales_rep) VALUES
      ('${farmRep.id}', '${farmRep.name}', 'Invented Contact', 1, '{"splits":[]}', '${rep.id}'),
      ('${farmAdmin.id}', '${farmAdmin.name}', 'Invented Contact', 1, '{"splits":[]}', '${otherAdmin.id}'),
      ('${farmGone.id}', '${farmGone.name}', 'Invented Contact', 1, '{"splits":[]}', '${gone.id}');
    INSERT INTO public.products (id, product_name, product_form, inventory_unit, unit_size, rate_per_acre, rate_unit, is_active)
      VALUES ('${product.id}', '${product.name}', 'liquid', 'Gal', 'Gal', 1, 'Gal', true);
    UPDATE public.products SET tier1_price = 10.00, current_cost = 1.00 WHERE id = '${product.id}';
    INSERT INTO public.quote_templates (id, template_name, sections, is_active) VALUES ('${template.id}', '${template.name}', '[]', true);
    COMMIT;`);
});
// Invented quotes, customers and people stay, as in the other quote specs (unique names per run); the login's role goes back.
test.afterAll(() => {
  if (actor) setActorRole(`'admin', denied_pages = ${actorDenied}::text[]`);
});

// The profile role lock lets only admins change a role, so the owner lifts the triggers for this one update.
function setActorRole(set: string) {
  localSql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE public.profiles SET role = ${set} WHERE id = '${actor}'; COMMIT;`);
}

async function signIn(page: Page) {
  await page.goto('/login');
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

const repBox = (page: Page) => page.getByTestId('sales-rep-field').getByRole('button').first();
const saveDraft = (page: Page) => page.getByRole('button', { name: 'Save draft', exact: true });
const unsaved = (page: Page) => page.getByText('Unsaved changes', { exact: true });

async function pickCustomer(page: Page, farm: string) {
  await page.getByRole('combobox', { name: 'Customer', exact: true }).fill(farm);
  await page.getByRole('option', { name: new RegExp(`^${farm}`) }).click();
}

async function pickRep(page: Page, name: string) {
  await repBox(page).click();
  await page.getByRole('option', { name, exact: true }).click();
  await expect(repBox(page)).toContainText(name);
}

async function save(page: Page) {
  const saved = page.waitForResponse((r) => r.url().endsWith('/rpc/save_quote'));
  await saveDraft(page).click();
  const yes = page.getByRole('button', { name: "Yes, they're right" });
  await Promise.race([saved, yes.waitFor({ timeout: 10_000 }).then(() => yes.click(), () => undefined)]);
  const response = await saved;
  expect(response.ok()).toBe(true);
  return { sent: response.request().postDataJSON().p_quote_payload as Record<string, unknown>, answer: await response.json() };
}

async function addLine(page: Page) {
  await page.getByRole('button', { name: 'Add one', exact: true }).last().click();
  await page.getByRole('button', { name: 'Select product', exact: true }).last().click();
  await page.getByPlaceholder(/search by name, SKU, category, or vendor/i).fill(product.name);
  await page.getByRole('dialog', { name: 'Select Product' }).getByRole('button', { name: new RegExp(product.name) }).click();
  await page.getByLabel('Acres', { exact: true }).last().fill('10');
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
  const preview = page.getByRole('dialog', { name: 'Preview and send' });
  await expect(preview.getByRole('img', { name: /Quote .*page 1 of/ })).toBeVisible();
  const [file] = await Promise.all([page.waitForEvent('download'), preview.getByRole('button', { name: 'Download', exact: true }).click()]);
  const text = await pdfText(new Uint8Array(readFileSync((await file.path())!)));
  await page.keyboard.press('Escape');
  await expect(preview).toBeHidden();
  return text;
}

const savedRep = (quoteId: string) => localSql(`SELECT coalesce(salesman_id::text, 'none') FROM public.quotes WHERE id = '${quoteId}';`);
const quoteStatus = (quoteId: string) => localSql(`SELECT status FROM public.quotes WHERE id = '${quoteId}';`);

test('an admin sets, changes and clears the rep; it tracks as a change, saves, and prints as Prepared by', async ({ page }) => {
  test.setTimeout(240_000);
  await signIn(page);
  await page.goto('/quotes/new');

  // A new quote's box follows its customer's assigned rep, and an admin can name another admin.
  await pickCustomer(page, farmRep.name);
  await expect(repBox(page)).toContainText(rep.name);
  await pickCustomer(page, farmAdmin.name);
  await expect(repBox(page)).toContainText(otherAdmin.name);
  // A rep picked by hand is a change: starting from a template asks first, because the template's draft takes the default.
  await pickRep(page, rep.name);
  await expect(unsaved(page)).toBeVisible();
  await page.getByRole('button', { name: /Start from a template/ }).click();
  await page.getByRole('option', { name: template.name, exact: true }).click();
  const templateAsk = page.getByRole('alertdialog', { name: 'Start from this template?' }).or(page.getByRole('dialog', { name: 'Start from this template?' }));
  await expect(templateAsk).toContainText('sales rep');
  await templateAsk.getByRole('button', { name: 'Keep editing' }).click();
  await expect(repBox(page)).toContainText(rep.name);
  await pickRep(page, otherAdmin.name);
  // The inactive rep is never offered.
  await repBox(page).click();
  await expect(page.getByRole('option', { name: new RegExp(gone.name) })).toHaveCount(0);
  await page.keyboard.press('Escape');

  await addLine(page);

  // Picked by hand (above), so the key is sent.
  const first = await save(page);
  expect(first.sent.salesman_id).toBe(otherAdmin.id);
  expect(first.answer.salesman_id).toBe(otherAdmin.id);
  await expect(page).toHaveURL(/\/quotes\/[0-9a-f-]{36}$/i);
  const quoteId = page.url().split('/').pop()!;
  expect(savedRep(quoteId)).toBe(otherAdmin.id);
  await expect(repBox(page)).toContainText(otherAdmin.name);
  await expect(unsaved(page)).toHaveCount(0);

  // A changed box is an unsaved change; picking the saved rep back is not.
  await pickRep(page, rep.name);
  await expect(unsaved(page)).toBeVisible();
  await expect(saveDraft(page)).toBeEnabled();
  await pickRep(page, otherAdmin.name);
  await expect(unsaved(page)).toHaveCount(0);
  await expect(saveDraft(page)).toBeDisabled();

  // Change it: sent, stored, logged once.
  await pickRep(page, rep.name);
  const changed = await save(page);
  expect(changed.sent.salesman_id).toBe(rep.id);
  expect(changed.answer.salesman_id).toBe(rep.id);
  expect(savedRep(quoteId)).toBe(rep.id);
  expect(localSql(`SELECT count(*) FROM public.quote_rep_changes WHERE quote_id = '${quoteId}' AND from_rep = '${otherAdmin.id}' AND to_rep = '${rep.id}';`)).toBe('1');
  await expect(unsaved(page)).toHaveCount(0);
  const withRep = await downloadPdf(page);
  expect(withRep).toContain(`Prepared by | | ${rep.name}`);
  await test.info().attach('pdf-with-rep', { body: withRep, contentType: 'text/plain' });

  // Clear it: the box says the PDF falls back to the creator (this admin), and the PDF prints that name.
  await pickRep(page, 'No sales rep');
  await expect(page.getByTestId('sales-rep-field')).toContainText(`The PDF says prepared by ${actorName}.`);
  const cleared = await save(page);
  expect(cleared.sent.salesman_id).toBeNull();
  expect(savedRep(quoteId)).toBe('none');
  const withCreator = await downloadPdf(page);
  // The local login's long name wraps onto a second line, so compare its start.
  expect(withCreator).toContain(`Prepared by | | ${actorName.slice(0, 20)}`);
  expect(withCreator).not.toContain(rep.name);

  // A saved quote keeps its rep when its customer changes (Mason 2026-12-13): the box is not touched, nothing is
  // sent, and the admin changes it by hand.
  await pickCustomer(page, farmRep.name);
  await expect(repBox(page)).toContainText('No sales rep');
  const moved = await save(page);
  expect(moved.sent).not.toHaveProperty('salesman_id');
  expect(savedRep(quoteId)).toBe('none');
  await pickRep(page, rep.name);
  // Picking the saved rep back is no change, and is not sent.
  await pickRep(page, 'No sales rep');
  await expect(unsaved(page)).toHaveCount(0);
  await pickRep(page, rep.name);
  const byHand = await save(page);
  expect(byHand.sent.salesman_id).toBe(rep.id);
  expect(savedRep(quoteId)).toBe(rep.id);

  // A saved rep who has since left is shown by name, marked inactive, never blanked by loading.
  localSql(`UPDATE public.quotes SET salesman_id = '${gone.id}' WHERE id = '${quoteId}';`);
  await page.reload();
  await expect(repBox(page)).toContainText(`${gone.name} (inactive)`);
  await expect(unsaved(page)).toHaveCount(0);
  await test.info().attach('admin-box', { body: await page.getByTestId('sales-rep-field').screenshot(), contentType: 'image/png' });
  await test.info().attach('details-card', { body: await page.getByTestId('sales-rep-field').locator('xpath=ancestor::div[contains(@class, "grid")][1]').screenshot(), contentType: 'image/png' });

  // Declining a revised quote with an unsaved pick puts the saved rep back in the box, so the declined (and any
  // reopened) quote never shows a rep the database does not hold (Sol r5 HIGH).
  // A sent version too, as a real send leaves one, so Reopen below is allowed.
  localSql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE public.quotes SET status = 'revised', salesman_id = '${rep.id}' WHERE id = '${quoteId}';
    INSERT INTO public.quote_versions (quote_id, version_number, snapshot_data, restore_trusted_at, sent_by)
      SELECT id, 1, jsonb_build_object('quote', jsonb_build_object('customer_id', customer_id)), now(), created_by FROM public.quotes WHERE id = '${quoteId}';
    COMMIT;`);
  await page.reload();
  await expect(repBox(page)).toContainText(rep.name);
  await pickRep(page, otherAdmin.name);
  await expect(unsaved(page)).toBeVisible();
  await page.getByRole('button', { name: 'More actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Decline quote' }).click();
  await page.getByRole('button', { name: 'Decline quote', exact: true }).last().click();
  await expect(page.getByText('Declined', { exact: true }).first()).toBeVisible();
  await expect(repBox(page)).toContainText(rep.name);
  await expect(unsaved(page)).toHaveCount(0);
  expect(savedRep(quoteId)).toBe(rep.id);

  // The discarded pick is gone for good: Reopen and Revise in the same tab never bring it back (Sol r6 HIGH).
  await page.getByRole('button', { name: 'More actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Reopen' }).click();
  await page.getByPlaceholder('Why is this quote being reopened?').fill('rep test');
  await page.getByRole('button', { name: 'Reopen', exact: true }).last().click();
  await expect.poll(() => quoteStatus(quoteId), { timeout: 20_000 }).toBe('sent');
  await expect(repBox(page)).toContainText(rep.name);
  await page.getByRole('button', { name: 'Revise quote' }).first().click();
  // Sections still "just quoting" get a reminder first; confirm it if it shows.
  const reviseAnyway = page.getByRole('button', { name: 'Revise', exact: true });
  await expect.poll(async () => {
    if (await reviseAnyway.isVisible().catch(() => false)) await reviseAnyway.click().catch(() => {});
    return quoteStatus(quoteId);
  }, { timeout: 30_000 }).toBe('revised');
  await expect(page.getByRole('button', { name: 'Revise quote' })).toHaveCount(0);
  await expect(repBox(page)).toContainText(rep.name);
  await expect(repBox(page)).not.toContainText(otherAdmin.name);
  await expect(unsaved(page)).toHaveCount(0);
  expect(savedRep(quoteId)).toBe(rep.id);

  // The top bar's New from an open quote: the box shows the new customer's rep, and an explicit pick of the old
  // quote's rep is still sent (Sol r7 HIGH).
  localSql(`UPDATE public.quotes SET salesman_id = '${otherAdmin.id}' WHERE id = '${quoteId}';`);
  await page.reload();
  await expect(repBox(page)).toContainText(otherAdmin.name);
  await page.getByRole('button', { name: 'New', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Quote/Booking' }).click();
  await expect(page).toHaveURL(/\/quotes\/new$/);
  // A fresh screen: nothing of the old quote carries over (Mason 2026-12-14, Sol r8 HIGH).
  await expect(page.getByRole('combobox', { name: 'Customer', exact: true })).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Select product', exact: true })).toHaveCount(0);
  await pickCustomer(page, farmRep.name);
  await expect(repBox(page)).toContainText(rep.name);
  await pickRep(page, otherAdmin.name);
  await addLine(page);
  // New again from this unsaved new quote, after Discard changes: still a blank screen (Mason 2026-12-14, Sol r10 HIGH).
  await page.getByRole('button', { name: 'New', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Quote/Booking' }).click();
  await page.getByRole('button', { name: 'Discard changes', exact: true }).click();
  await expect(page).toHaveURL(/\/quotes\/new$/);
  await expect(page.getByRole('combobox', { name: 'Customer', exact: true })).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Select product', exact: true })).toHaveCount(0);
  await expect(unsaved(page)).toHaveCount(0);
  await pickCustomer(page, farmRep.name);
  await expect(repBox(page)).toContainText(rep.name);
  await pickRep(page, otherAdmin.name);
  await addLine(page);
  // Saving creates a separate quote with the rep picked; the old quote is untouched.
  const fresh = await save(page);
  expect(fresh.sent.salesman_id).toBe(otherAdmin.id);
  await expect(page).toHaveURL(/\/quotes\/[0-9a-f-]{36}$/i);
  const freshId = page.url().split('/').pop()!;
  expect(freshId).not.toBe(quoteId);
  expect(savedRep(freshId)).toBe(otherAdmin.id);
  expect(quoteStatus(quoteId)).toBe('revised');
});

test.describe('as a sales rep', () => {
  // The login is a sales rep only inside this block; later tests run as the admin again.
  test.afterEach(() => setActorRole(`'admin', denied_pages = ${actorDenied}::text[]`));
test('a sales rep sees their own name, locked, on a new quote', async ({ page }) => {
  test.setTimeout(120_000);
  setActorRole(`'sales_rep', denied_pages = '{}'`);
  await signIn(page);
  await page.goto('/quotes/new');
  await pickCustomer(page, farmRep.name);
  // The customer's rep is someone else; a rep's own quote names the rep, and the box cannot be changed.
  await expect(repBox(page)).toContainText(actorName);
  await expect(repBox(page)).toBeDisabled();
  await test.info().attach('rep-box', { body: await page.getByTestId('sales-rep-field').screenshot(), contentType: 'image/png' });
  await addLine(page);
  const first = await save(page);
  expect(first.sent).not.toHaveProperty('salesman_id');
  expect(first.answer.salesman_id).toBe(actor);
  await expect(page).toHaveURL(/\/quotes\/[0-9a-f-]{36}$/i);
  const quoteId = page.url().split('/').pop()!;

  // Their own saved quote that names nobody: they may put their own name on it, and nobody else's.
  localSql(`UPDATE public.quotes SET salesman_id = NULL WHERE id = '${quoteId}';`);
  await page.reload();
  await expect(repBox(page)).toBeEnabled();
  await repBox(page).click();
  await expect(page.getByRole('option', { name: rep.name, exact: true })).toHaveCount(0);
  await page.getByRole('option', { name: actorName, exact: true }).click();
  await expect(unsaved(page)).toBeVisible();
  const named = await save(page);
  expect(named.sent.salesman_id).toBe(actor);
  expect(savedRep(quoteId)).toBe(actor);
  // Once named, the box locks again.
  await expect(repBox(page)).toBeDisabled();
});
});

test('with the staff list down, a customer change still keeps the rep, and the PDF waits for the name it needs', async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  await page.goto('/quotes/new');
  await pickCustomer(page, farmAdmin.name);
  await addLine(page);
  // Untouched: the key is not sent, and the server's default (the customer's rep) is what it answers.
  const first = await save(page);
  expect(first.sent).not.toHaveProperty('salesman_id');
  expect(first.answer.salesman_id).toBe(otherAdmin.id);
  await expect(page).toHaveURL(/\/quotes\/[0-9a-f-]{36}$/i);
  const quoteId = page.url().split('/').pop()!;
  expect(savedRep(quoteId)).toBe(otherAdmin.id);

  await page.route('**/rest/v1/profile_public_view*', (route) => route.fulfill({
    status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'XX000', message: 'invented outage' }),
  }));
  await page.reload();
  await expect(page.getByTestId('sales-rep-field')).toContainText("Couldn't load the sales reps.");
  await expect(repBox(page)).toBeDisabled();
  // The rep's name is not known, so the PDF is not made without it.
  await page.getByRole('button', { name: 'Preview & send', exact: true }).click();
  await expect(page.getByText("The sales reps couldn't load, so the PDF can't name its rep.", { exact: false })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Preview and send' })).toHaveCount(0);
  // Moving to the inactive rep's farm sends no rep and keeps the saved one.
  await pickCustomer(page, farmGone.name);
  const moved = await save(page);
  expect(moved.sent).not.toHaveProperty('salesman_id');
  expect(moved.answer.salesman_id).toBe(otherAdmin.id);
  expect(savedRep(quoteId)).toBe(otherAdmin.id);

  // A new admin quote left alone for a customer with a rep: that rep can't be checked yet, so the PDF waits rather
  // than naming the admin (Codex App P2).
  await page.goto('/quotes/new');
  await pickCustomer(page, farmRep.name);
  await addLine(page);
  await page.getByRole('button', { name: 'Preview & send', exact: true }).click();
  await expect(page.getByText("The sales reps couldn't load, so the PDF can't name its rep.", { exact: false })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Preview and send' })).toHaveCount(0);
});
