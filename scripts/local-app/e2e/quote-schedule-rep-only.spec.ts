// #3866 (Mason, 2026-12-14): only an admin or the booking's saved rep (quotes.salesman_id) may schedule a job
// from a booking. Another rep sees no Schedule job button; a stale screen gets a plain refusal; the booking's rep
// without the Job Schedule page stays on the booking and is told the job number.
import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { IS_SCREEN_WALK } from '../target.mjs';
import { localSql } from './local-db';

const run = randomUUID().slice(0, 8);
const customerId = randomUUID();
const fieldId = randomUUID();
const otherRep = randomUUID();
const otherRepEmail = `${otherRep}@fixture.example.test`;
const farm = `Schedule Rep Farm ${run}`;
const product = { id: randomUUID(), name: `Schedule Rep Product ${run}` };
const quotes: string[] = [];
let rep = '';
let repDeniedPages = '{}';

const sqlText = (value: string) => value.replaceAll("'", "''");
const jobsFor = (quoteId: string) => localSql(`SELECT count(*) FROM public.jobs WHERE quote_id = '${quoteId}'`);
// The rep column is written only by the quote functions; the test sets it directly, past the guard trigger.
const setRep = (quoteId: string, repId: string) => localSql(`BEGIN; SET LOCAL session_replication_role = replica;
  UPDATE public.quotes SET salesman_id = '${repId}' WHERE id = '${quoteId}'; COMMIT;`);

async function signIn(page: Page, email: string, password: string) {
  await page.goto('/login');
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(password);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/\/login/);
}
const signInAdmin = (page: Page) => signIn(page, process.env.LOCAL_TEST_EMAIL!, process.env.LOCAL_TEST_PASSWORD!);
const signInRep = (page: Page) => signIn(page, process.env.LOCAL_REP_EMAIL!, process.env.LOCAL_REP_PASSWORD!);
const signInOtherRep = (page: Page) => signIn(page, otherRepEmail, process.env.LOCAL_TEST_PASSWORD!);

async function createBooking(page: Page): Promise<string> {
  await page.goto('/quotes/new');
  await page.getByRole('combobox', { name: 'Customer', exact: true }).fill(farm);
  await page.getByRole('option', { name: new RegExp(`^${farm}`) }).click();
  await expect(async () => {
    await page.getByRole('button', { name: 'Add one' }).click({ timeout: 1000 });
    await expect(page.getByRole('button', { name: 'Select product', exact: true })).toBeVisible({ timeout: 5000 });
  }).toPass();
  await page.getByRole('button', { name: 'Select product', exact: true }).click();
  await page.getByPlaceholder(/search by name, SKU, category, or vendor/i).fill(product.name);
  await page.getByRole('dialog', { name: 'Select Product' }).getByRole('button', { name: new RegExp(product.name) }).click();
  await page.getByLabel('Actual rate').fill('2');
  await page.getByLabel('Acres', { exact: true }).fill('40');
  await page.getByRole('button', { name: 'Save draft', exact: true }).first().click();
  await expect(page).toHaveURL(/\/quotes\/[a-f0-9-]{36}$/);
  const quoteId = page.url().split('/').pop()!;
  localSql(`UPDATE public.quotes SET is_planned = true WHERE id = '${quoteId}';
    UPDATE public.quote_sections SET field_id = '${fieldId}' WHERE quote_id = '${quoteId}';`);
  return quoteId;
}

async function scheduleDraft(page: Page) {
  const anyway = page.getByRole('button', { name: 'Schedule anyway' });
  // Retry only the first click (the page may still be settling); never click under the open dialog.
  await expect(async () => {
    if (!(await anyway.isVisible())) await page.getByRole('button', { name: 'Schedule job' }).click({ timeout: 1000 });
    await expect(anyway).toBeVisible({ timeout: 5000 });
  }).toPass();
  await anyway.click();
}

test.describe.serial('Schedule job: only the booking rep or an admin (#3866)', () => {
  test.beforeAll(async ({ browser }) => {
    test.skip(!IS_SCREEN_WALK, 'Requires the checkout-owned walkthrough lane.');
    test.setTimeout(240_000);
    rep = localSql(`SELECT id FROM public.profiles WHERE email = '${sqlText(process.env.LOCAL_REP_EMAIL!)}' AND role = 'sales_rep';`);
    const admin = localSql(`SELECT id FROM public.profiles WHERE email = '${sqlText(process.env.LOCAL_TEST_EMAIL!)}' AND role = 'admin';`);
    expect(rep).toMatch(/^[0-9a-f-]{36}$/);
    // Saved so cleanup puts back the rep's own page restrictions, whatever they were.
    repDeniedPages = localSql(`SELECT denied_pages::text FROM public.profiles WHERE id = '${rep}';`);
    expect(admin).toMatch(/^[0-9a-f-]{36}$/);
    localSql(`BEGIN;
      INSERT INTO public.customers (id, farm_name, contact_name, assigned_tier, default_commission_split)
        VALUES ('${customerId}', '${farm}', 'Invented Contact', 1, '{"splits":[]}');
      INSERT INTO public.fields (id, customer_id, field_name, total_acres) VALUES ('${fieldId}', '${customerId}', 'Invented North ${run}', 80);
      INSERT INTO public.products (id, product_name, product_form, inventory_unit, unit_size, rate_per_acre, rate_unit, is_active)
        VALUES ('${product.id}', '${product.name}', 'liquid', 'Gal', 'Gal', 2, 'Gal', true);
      INSERT INTO auth.users (id, instance_id, email, encrypted_password, aud, role, email_confirmed_at,
        confirmation_token, recovery_token, email_change, email_change_token_new, raw_user_meta_data, created_at, updated_at)
      SELECT '${otherRep}', instance_id, '${otherRepEmail}', encrypted_password, aud, role, now(), '', '', '', '',
        '{"role":"sales_rep","full_name":"Other Rep (invented)"}'::jsonb, now(), now() FROM auth.users WHERE id = '${admin}';
      SET LOCAL session_replication_role = replica;
      UPDATE public.products SET tier1_price = 10.00, current_cost = 6.00 WHERE id = '${product.id}';
      UPDATE public.profiles SET role = 'sales_rep', is_active = true WHERE id = '${otherRep}';
      COMMIT;`);
    const page = await browser.newPage();
    await signInAdmin(page);
    for (let i = 0; i < 3; i += 1) quotes.push(await createBooking(page));
    await page.close();
  });

  test.afterAll(() => {
    if (!IS_SCREEN_WALK || !rep) return;
    localSql(`BEGIN; SET LOCAL session_replication_role = replica;
      UPDATE public.quotes SET salesman_id = '${rep}' WHERE salesman_id = '${otherRep}';
      UPDATE public.profiles SET denied_pages = '${sqlText(repDeniedPages)}'::text[] WHERE id = '${rep}';
      DELETE FROM public.profiles WHERE id = '${otherRep}';
      DELETE FROM auth.users WHERE id = '${otherRep}';
      COMMIT;`);
  });

  test('another rep sees no Schedule job button; the booking rep does, and a stale screen gets the plain refusal', async ({ page, browser }) => {
    const [quoteId] = quotes;
    setRep(quoteId, rep);
    await signInOtherRep(page);
    await page.goto(`/quotes/${quoteId}`);
    await expect(page.getByRole('combobox', { name: 'Customer', exact: true })).toHaveValue(new RegExp(farm));
    // The booking and its section have loaded (the job actions sit on the section), yet no Schedule job.
    await expect(page.getByText(product.name).first()).toBeVisible();
    await expect(page.getByText('Planned', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Schedule job' })).toHaveCount(0);
    await expect(page.getByText("Only the booking's rep can schedule")).toBeVisible();
    await page.getByText("Only the booking's rep can schedule").scrollIntoViewIfNeeded();
    await test.info().attach('other-rep-no-button', { body: await page.screenshot(), contentType: 'image/png' });

    await page.close();
    page = await browser.newPage();
    await signInRep(page);
    await page.goto(`/quotes/${quoteId}`);
    await expect(page.getByRole('button', { name: 'Schedule job' })).toBeVisible();

    // The screen still shows the button, but an admin moved the booking to another rep meanwhile.
    setRep(quoteId, otherRep);
    await scheduleDraft(page);
    await expect(page.getByText("Only this booking's rep or an admin can schedule a job from it.")).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/quotes/${quoteId}$`));
    expect(jobsFor(quoteId)).toBe('0');
    await test.info().attach('stale-refused', { body: await page.screenshot(), contentType: 'image/png' });

    // Back to this rep: the same click now schedules and opens the job (this rep has the Job Schedule page).
    setRep(quoteId, rep);
    await scheduleDraft(page);
    await expect(page).toHaveURL(/\/jobs\/[a-f0-9-]{36}$/);
    expect(jobsFor(quoteId)).toBe('1');
  });

  test('an admin who is not the booking rep sees Schedule job, and it works', async ({ page }) => {
    const quoteId = quotes[1];
    setRep(quoteId, rep);
    await signInAdmin(page);
    await page.goto(`/quotes/${quoteId}`);
    await scheduleDraft(page);
    await expect(page).toHaveURL(/\/jobs\/[a-f0-9-]{36}$/);
    expect(jobsFor(quoteId)).toBe('1');
  });

  test('the booking rep without the Job Schedule page schedules and stays on the booking with the job number', async ({ page }) => {
    const quoteId = quotes[2];
    setRep(quoteId, rep);
    localSql(`BEGIN; SET LOCAL session_replication_role = replica;
      UPDATE public.profiles SET denied_pages = ARRAY['jobs'] WHERE id = '${rep}'; COMMIT;`);
    expect(localSql(`SELECT denied_pages::text FROM public.profiles WHERE id = '${rep}'`)).toBe('{jobs}');
    await signInRep(page);
    await page.goto(`/quotes/${quoteId}`);
    await scheduleDraft(page);
    // Read the toast before it times out, then match its number to the job the database made.
    const toast = page.getByText(/^Job \S+ scheduled from "Section 1"$/);
    await expect(toast).toBeVisible();
    const shown = (await toast.textContent())!.split(' ')[1];
    await test.info().attach('no-jobs-page-stays', { body: await page.screenshot(), contentType: 'image/png' });
    expect(jobsFor(quoteId)).toBe('1');
    const jobNumber = localSql(`SELECT job_number FROM public.jobs WHERE quote_id = '${quoteId}'`);
    expect(shown).toBe(jobNumber);
    await expect(page).toHaveURL(new RegExp(`/quotes/${quoteId}$`));
    // The section's job badge shows the number but is not a link to a page this rep cannot open.
    await expect(page.getByText(`Job ${jobNumber}`, { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: `Job ${jobNumber}` })).toHaveCount(0);
  });
});
