import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { localSql } from './local-db';
import { API_URL, STATE_FOLDER, assertLocalState } from '../target.mjs';

// Field app slice 2 mixer tablet, against the local database migrated to the staging schema. Invented data only.
// Roles: the applicator on the job, an applicator NOT on the job (the mix-site case), the office (admin), and an
// inactive applicator. Stock, revisions and leftovers are read back from the database after each screen action.
const tag = randomUUID().slice(0, 6);
const id = (name: string) => `md5('mixer-tablet-${tag}-${name}')::uuid`;

function serviceHeaders() {
  const raw = readFileSync(new URL('../' + STATE_FOLDER + '/local.env', import.meta.url), 'utf8');
  const state = Object.fromEntries(raw.split(/\r?\n/).filter((line) => line.includes('=')).map((line) => {
    const at = line.indexOf('=');
    return [line.slice(0, at), line.slice(at + 1)];
  }));
  assertLocalState(state);
  return { Authorization: 'Bearer ' + state.LOCAL_SERVICE_KEY, apikey: state.LOCAL_SERVICE_KEY, 'Content-Type': 'application/json' };
}

async function createApplicator(name: string, active: boolean) {
  const email = `mixer-${tag}-${randomUUID().slice(0, 6)}@fixture.example.test`;
  const password = randomUUID();
  const response = await fetch(API_URL + '/auth/v1/admin/users', {
    method: 'POST', headers: serviceHeaders(),
    body: JSON.stringify({ email, password, email_confirm: true, user_metadata: { role: 'applicator', full_name: name } }),
  });
  expect(response.ok).toBe(true);
  const user = await response.json();
  localSql(`BEGIN; SET LOCAL session_replication_role = replica;
    UPDATE public.profiles SET role = 'applicator', is_active = ${active}, full_name = '${name}' WHERE id = '${user.id}';
    UPDATE auth.users SET banned_until = NULL WHERE id = '${user.id}'; COMMIT;`);
  return { id: user.id as string, email, password };
}

async function signIn(page: Page, email: string, password: string) {
  await page.context().clearCookies();
  await page.goto('/login');
  await page.evaluate(() => window.localStorage.clear());
  await page.goto('/login');
  await page.fill('#email', email);
  await page.fill('#password', password);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/login/);
}

async function pick(page: Page, label: string, option: string) {
  await page.getByRole('button', { name: new RegExp(label) }).first().click();
  await page.getByRole('option', { name: option }).click();
}

async function shot(page: Page, info: TestInfo, name: string) {
  await page.screenshot({ path: info.outputPath(`${name}.png`), fullPage: true });
}

/** SQL as a signed-in role, the way PostgREST runs it, rolled back. */
function asUser(userId: string, sql: string): string {
  return localSql(`BEGIN; SET LOCAL ROLE authenticated;
    SELECT set_config('request.jwt.claims', '{"sub":"${userId}","role":"authenticated"}', true) \\g /dev/null
    ${sql}
    ROLLBACK;`);
}

test('mixer tablet: confirm, correct, leftover, carry-in, office entry, refusals', async ({ page }, info) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 800, height: 1280 }); // a tablet held upright; the landscape check is at the end
  const crewBob = await createApplicator(`Crew Bob ${tag}`, true);
  const mixerAnn = await createApplicator(`Mixer Ann ${tag}`, true);
  const inactive = await createApplicator(`Gone Gil ${tag}`, false);
  const job1 = `MIX-${tag}-1`;
  const job2 = `MIX-${tag}-2`;
  const job3 = `MIX-${tag}-3`;
  const job4 = `MIX-${tag}-4`;
  const rig = `Rig ${tag}`;

  localSql(`BEGIN; SET LOCAL session_replication_role = replica;
    INSERT INTO public.customers (id, farm_name, account_number) VALUES (${id('cust')}, 'Invented Mixer Farm ${tag}', 'MIX-${tag}');
    INSERT INTO public.fields (id, customer_id, field_name, total_acres) VALUES
      (${id('f1')}, ${id('cust')}, 'North 40 ${tag}', 40), (${id('f2')}, ${id('cust')}, 'Back 5 ${tag}', 5);
    INSERT INTO public.products (id, product_name, product_form, inventory_unit) VALUES
      (${id('herb')}, 'Invented Herbicide ${tag}', 'liquid', 'gal'),
      (${id('adj')}, 'Invented Adjuvant ${tag}', 'liquid', 'gal'),
      (${id('gran')}, 'Invented Granule ${tag}', 'dry', 'lb');
    INSERT INTO public.inventory (product_id, location, quantity_available) VALUES
      (${id('herb')}, 'Main Warehouse', 100), (${id('gran')}, 'Main Warehouse', 1000), (${id('herb')}, 'Invented Shed ${tag}', 100);
    INSERT INTO public.warehouses (id, name, is_active) VALUES (${id('shed')}, 'Invented Shed ${tag}', true);
    INSERT INTO public.vehicles (id, vehicle_name, vehicle_type, status) VALUES (${id('rig')}, '${rig}', 'ground', 'active');
    INSERT INTO public.ground_crews (id, name) VALUES (${id('crew')}, 'Invented Crew ${tag}');
    INSERT INTO public.ground_crew_members (crew_id, name) VALUES (${id('crew')}, 'Pat Mixer ${tag}');
    INSERT INTO public.jobs (id, job_number, customer_id, status, job_date, applicator_id, vehicle_id, total_acres, stock_path) VALUES
      (${id('j1')}, '${job1}', ${id('cust')}, 'scheduled', current_date, '${crewBob.id}', ${id('rig')}, 40, 'batch'),
      (${id('j2')}, '${job2}', ${id('cust')}, 'scheduled', current_date, NULL, NULL, 5, 'batch'),
      (${id('j3')}, '${job3}', ${id('cust')}, 'scheduled', current_date, NULL, NULL, 5, 'batch'),
      (${id('j4')}, '${job4}', ${id('cust')}, 'scheduled', current_date, NULL, NULL, 2, 'batch');
    INSERT INTO public.job_fields (job_id, field_id, acres_to_treat, sort_order) VALUES
      (${id('j1')}, ${id('f1')}, 40, 0), (${id('j2')}, ${id('f2')}, 5, 0), (${id('j3')}, ${id('f2')}, 5, 0), (${id('j4')}, ${id('f2')}, 2, 0);
    INSERT INTO public.job_chemicals (id, job_id, product_id, quantity, unit, rate_per_acre, rate_unit, sort_order, warehouse, customer_supplied, source_vendor_id) VALUES
      (${id('l1')}, ${id('j1')}, ${id('herb')}, 10, 'gal', 0.25, 'gal/ac', 0, 'Main Warehouse', false, NULL),
      (${id('l2')}, ${id('j1')}, ${id('adj')}, 4, 'gal', 0.1, 'gal/ac', 1, 'Main Warehouse', true, (SELECT id FROM public.vendors WHERE is_customer_source LIMIT 1)),
      (${id('l3')}, ${id('j2')}, ${id('gran')}, 500, 'lb', 100, 'lb/ac', 0, 'Main Warehouse', false, NULL),
      (${id('l4')}, ${id('j4')}, ${id('gran')}, 200, 'lb', 100, 'lb/ac', 0, 'Main Warehouse', false, NULL);
    UPDATE public.job_chemicals SET diluent_rate = 7.5 WHERE job_id = ${id('j1')};
    COMMIT;`);
  const stockRows = () => localSql(`SELECT string_agg(p.product_name || ' ' || coalesce(t.from_location, '+' || t.to_location) || ' ' || t.quantity::numeric(10,2), '; ' ORDER BY t.created_at, p.product_name)
    FROM public.inventory_transactions t JOIN public.products p ON p.id = t.product_id WHERE t.product_id IN (${id('herb')}, ${id('adj')}, ${id('gran')})`);

  // 1. The applicator on the job mixes the first load from the job's plan.
  await signIn(page, crewBob.email, crewBob.password);
  await page.goto('/mixer');
  await expect(page.getByText(`${job1} · Invented Mixer Farm ${tag}`)).toBeVisible({ timeout: 20_000 });
  await shot(page, info, '01-job-list-assigned-applicator');
  await page.getByLabel(`Mix for ${job1}`).check();
  await page.getByRole('button', { name: /Mix a load for 1 job/ }).click();
  await expect(page.getByRole('heading', { name: 'Confirm load' })).toBeVisible();
  // mt-c (Mason 12-06): amounts start blank; the plan for the acres left is shown under each product.
  await expect(page.getByLabel('Tank amount').nth(0)).toHaveValue('');
  await fillByHint(page, '0.25 gal/ac × 40 ac = 10 gal', '10');
  await fillByHint(page, '0.1 gal/ac × 40 ac = 4 gal', '4');
  await expect(page.getByText('Source: (customer)')).toBeVisible();
  // The job recipe, read-only above the tank rows: rate, total for the acres left, source. No prices, no water rate.
  const recipe = page.locator('#mixer-recipe');
  await expect(recipe.getByRole('heading', { name: 'Job recipe' })).toBeVisible();
  // Sol r1 HIGH: the lines' diluent field is never shown as the job's water rate.
  await expect(recipe.getByText('40 ac left')).toBeVisible();
  await expect(recipe).not.toContainText(/water/i);
  await expect(recipe.getByRole('listitem').filter({ hasText: `Invented Herbicide ${tag}` })).toContainText('0.25 gal/ac · 10 gal for 40 ac');
  await expect(recipe.getByRole('listitem').filter({ hasText: `Invented Adjuvant ${tag}` })).toContainText('Customer supplies it');
  await expect(recipe).not.toContainText(/\$|price|cost/i);
  // Sol r4 HIGH 2: a product cleared from its row is really cleared; Confirm asks for one instead of sending it.
  const herbRow = page.getByRole('listitem').filter({ hasText: '0.25 gal/ac × 40 ac = 10 gal' });
  await herbRow.getByRole('combobox', { name: 'Product' }).fill('');
  await page.getByRole('button', { name: 'Confirm load' }).click();
  await expect(page.getByText(/pick a product/)).toBeVisible();
  await herbRow.getByRole('combobox', { name: 'Product' }).fill(`Invented Herbicide ${tag}`);
  await page.getByRole('option', { name: `Invented Herbicide ${tag}` }).click();
  await expect(page.getByText(/pick a product/)).toHaveCount(0);
  await pick(page, 'Mixed by', `Pat Mixer ${tag}`);
  await page.getByLabel('Gallons mixed now (not counting carry-in)').fill('300');
  await page.getByLabel('Water gallons').fill('286');
  await shot(page, info, '02-confirm-form');
  await page.getByRole('button', { name: 'Confirm load' }).click();
  await expect(page.getByText(new RegExp(`^Tank [0-9A-F]{6} on ${rig}$`))).toBeVisible({ timeout: 20_000 });
  await shot(page, info, '03-load-confirmed');
  // Stock left once, from the confirmed amount; the Customer-supplied line took none.
  expect(stockRows()).toBe(`Invented Herbicide ${tag} Main Warehouse 10.00`);

  // 2. Correct the load with a reason: 10 -> 9 gal puts 1 gal back.
  await page.getByRole('button', { name: 'Correct load' }).click();
  // Row order follows input ids, so pick the herbicide row (the only 10) by its value.
  const tenRow = await page.getByLabel('Tank amount').evaluateAll((els) => els.findIndex((e) => (e as HTMLInputElement).value === '10'));
  expect(tenRow).toBeGreaterThanOrEqual(0);
  await page.getByLabel('Tank amount').nth(tenRow).fill('9');
  await page.getByLabel('Reason for the correction').fill('Typed 10, really 9');
  await page.getByRole('button', { name: 'Save correction' }).click();
  await expect(page.getByText('Load corrected. Stock was adjusted to match.')).toBeVisible({ timeout: 20_000 });
  expect(stockRows()).toBe(`Invented Herbicide ${tag} Main Warehouse 10.00; Invented Herbicide ${tag} +Main Warehouse 1.00`);
  expect(localSql(`SELECT r.kind || ':' || r.reason FROM public.field_load_revisions r JOIN public.field_load_jobs lj ON lj.load_id = r.load_id
    WHERE lj.job_id = ${id('j1')} ORDER BY r.revision_number DESC LIMIT 1`)).toBe('correct:Typed 10, really 9');

  // 3. Leftover: 20 gal carried to the rig's next load.
  await page.getByRole('button', { name: 'Carried to next load' }).click();
  await page.getByLabel('Gallons left').fill('20');
  await page.getByRole('button', { name: 'Save leftover' }).click();
  await expect(page.getByText('Leftover: Carried to next load, 20 gal')).toBeVisible({ timeout: 20_000 });
  await shot(page, info, '04-corrected-and-leftover');

  // 4. A mixer not on the job (the mix-site case): sees the job, gets the proposal from its last load, takes the carry.
  //    Its own correction of Bob's load is refused in plain words.
  await signIn(page, mixerAnn.email, mixerAnn.password);
  await page.goto('/mixer');
  await expect(page.getByText(`${job1} · Invented Mixer Farm ${tag}`)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(`${job2} · Invented Mixer Farm ${tag}`)).toBeVisible();
  await page.getByRole('listitem').filter({ hasText: `${job1} · ` }).getByRole('button', { name: 'Latest load' }).click();
  await page.getByRole('button', { name: 'Correct load' }).click();
  await page.getByLabel('Reason for the correction').fill('Trying someone else\'s load');
  await page.getByRole('button', { name: 'Save correction' }).click();
  await expect(page.getByText(/You can only change a load you confirmed or one on your own job/)).toBeVisible({ timeout: 20_000 });
  await shot(page, info, '05-unassigned-correct-refused');
  await page.getByRole('button', { name: 'Cancel correction' }).click();
  await page.getByRole('button', { name: 'Back to jobs' }).click();
  // The office doubles the herbicide rate and moves it to another warehouse after the first tank; its save keeps the
  // line id (lane A), as here.
  // Only the migration's saved_at trigger runs (ENABLE ALWAYS survives the replica role), so the real trigger stamps it.
  const savedAt = () => localSql(`SELECT saved_at FROM public.job_chemicals WHERE id = ${id('l1')}`);
  const savedBefore = savedAt();
  localSql(`BEGIN; ALTER TABLE public.job_chemicals ENABLE ALWAYS TRIGGER job_chemicals_touch_saved_at;
    SET LOCAL session_replication_role = replica;
    UPDATE public.job_chemicals SET rate_per_acre = 0.5, quantity = 20, warehouse = 'Invented Shed ${tag}' WHERE id = ${id('l1')};
    ALTER TABLE public.job_chemicals ENABLE TRIGGER job_chemicals_touch_saved_at; COMMIT;`);
  expect(savedAt() > savedBefore).toBe(true);
  await page.getByLabel(`Mix for ${job1}`).check();
  await page.getByRole('button', { name: /Mix a load for 1 job/ }).click();
  // The office saved the plan since the last tank, so this tank starts fresh from it (Mason 12-10, option A), amounts
  // blank with the plan for the acres left. The recipe panel shows the office's plan to this mixer, who is not on the job's crew (get_mixable_job_recipe).
  await expect(page.locator('#mixer-recipe').getByRole('listitem').filter({ hasText: `Invented Herbicide ${tag}` })).toContainText('0.5 gal/ac · 20 gal for 40 ac');
  await shot(page, info, '06a-unassigned-mixer-sees-recipe');
  // The tank row shows the new plan, not the last tank's 0.25 (Sol on #3353).
  await expect(page.getByText('0.25 gal/ac × 40 ac')).toHaveCount(0);
  await fillByHint(page, '0.5 gal/ac × 40 ac = 20 gal', '10');
  await fillByHint(page, '0.1 gal/ac × 40 ac = 4 gal', '4');
  await expect(page.getByText(`The office changed the plan for ${job1} since the last tank`)).toBeVisible();
  // The fresh tank proposes the line's new warehouse; this crew draws from Main Warehouse instead.
  const herbTankRow = page.getByRole('listitem').filter({ hasText: '0.5 gal/ac × 40 ac = 20 gal' });
  await expect(herbTankRow.getByRole('button', { name: /Warehouse/ })).toContainText(`Invented Shed ${tag}`);
  await herbTankRow.getByRole('button', { name: /Warehouse/ }).click();
  await page.getByRole('option', { name: 'Main Warehouse' }).click();
  await expect(page.getByText(/20 gal carried in from its last load/)).toBeVisible();
  await pick(page, 'Mixed by', `Pat Mixer ${tag}`);
  await page.getByLabel('Gallons mixed now (not counting carry-in)').fill('300');
  await page.getByLabel('Water gallons').fill('266');
  await page.getByRole('button', { name: 'Confirm load' }).click();
  await expect(page.getByText('20 gal carried in')).toBeVisible({ timeout: 20_000 });
  await shot(page, info, '06-unassigned-mixer-load-with-carry');
  expect(localSql(`SELECT l.carried_in_gallons::numeric(10,2) || ' by ' || l.confirmed_by FROM public.field_loads l
    WHERE l.confirmed_by = '${mixerAnn.id}'`)).toBe(`20.00 by ${mixerAnn.id}`);
  // The second tank's herbicide left the warehouse the crew picked.
  expect(stockRows().endsWith(`Invented Herbicide ${tag} Main Warehouse 10.00`)).toBe(true);
  // A first load on a job this mixer is not crew on now starts from the job's plan (it used to be refused).
  await page.getByRole('button', { name: 'Back to jobs' }).click();
  await page.getByLabel(`Mix for ${job2}`).check();
  await page.getByRole('button', { name: /Mix a load for 1 job/ }).click();
  await expect(page.locator('#mixer-recipe').getByRole('listitem').filter({ hasText: `Invented Granule ${tag}` })).toContainText('100 lb/ac · 500 lb for 5 ac');
  await expect(page.getByRole('listitem').filter({ hasText: '100 lb/ac × 5 ac = 500 lb' }).getByLabel('Tank amount')).toHaveValue('');
  await shot(page, info, '07-unassigned-first-load-from-recipe');
  // Sol r1 LOW: that mixer can save a first load from the recipe (job 4), and stock leaves once from the planned line.
  await page.getByRole('button', { name: 'Back to jobs' }).click();
  await page.getByLabel(`Mix for ${job2}`).uncheck();
  await page.getByLabel(`Mix for ${job4}`).check();
  await page.getByRole('button', { name: /Mix a load for 1 job/ }).click();
  await fillByHint(page, '100 lb/ac × 2 ac = 200 lb', '200');
  await pick(page, 'Rig', rig);
  await pick(page, 'Mixed by', `Pat Mixer ${tag}`);
  await page.getByLabel('Gallons mixed now (not counting carry-in)').fill('0');
  await page.getByLabel('Water gallons').fill('0');
  await page.getByRole('button', { name: 'Confirm load' }).click();
  await expect(page.getByText(new RegExp(`^Tank [0-9A-F]{6} on ${rig}$`))).toBeVisible({ timeout: 20_000 });
  await shot(page, info, '07a-unassigned-first-load-saved');
  expect(localSql(`SELECT count(*) || ':' || bool_and(l.confirmed_by = '${mixerAnn.id}') FROM public.field_loads l
    JOIN public.field_load_jobs lj ON lj.load_id = l.id WHERE lj.job_id = ${id('j4')}`)).toBe('1:true');
  expect(stockRows()).toContain(`Invented Granule ${tag} Main Warehouse 200.00`);
  // A job with no planned products cannot start its first load; the screen says who fixes it.
  await page.getByRole('button', { name: 'Back to jobs' }).click();
  await page.getByLabel(`Mix for ${job3}`).check();
  await page.getByRole('button', { name: /Mix a load for 1 job/ }).click();
  await expect(page.getByText(`${job3} has no products planned yet. Ask the office to add them to the job before its first load.`)).toBeVisible();
  await shot(page, info, '07b-no-products-planned');

  // 5. The office enters the dry, no-tablet load for job 2: leftover "none" is one tap.
  await signIn(page, process.env.LOCAL_TEST_EMAIL!, process.env.LOCAL_TEST_PASSWORD!);
  await page.goto('/mixer');
  await page.getByLabel(`Mix for ${job2}`).check({ timeout: 20_000 });
  await page.getByRole('button', { name: /Mix a load for 1 job/ }).click();
  const fillDryLoad = async () => {
    await fillByHint(page, '100 lb/ac × 5 ac = 500 lb', '500');
    await pick(page, 'Rig', rig);
    await pick(page, 'Mixed by', `Pat Mixer ${tag}`);
    await page.getByLabel('Gallons mixed now (not counting carry-in)').fill('0');
    await page.getByLabel('Water gallons').fill('0');
    await page.getByRole('button', { name: 'None (dry load)' }).click();
  };
  await fillDryLoad();
  // mt-b (Mason 12-06): one id per tank, kept on the tablet from the moment its form opens. The save is still on its way
  // when the tablet is reloaded (Sol r2 HIGH 1); the save lands late, its retry receipt then expires (2.2's 24-hour
  // gap), and the mixer taps Confirm again: there must still be one load and one stock deduction.
  let lateSave: { url: string; headers: Record<string, string>; body: string | null } | null = null;
  await page.route('**/rest/v1/rpc/confirm_field_load', async (route) => {
    lateSave = { url: route.request().url(), headers: await route.request().allHeaders(), body: route.request().postData() };
    // Never answered: the reload below cuts it off mid-flight.
  }, { times: 1 });
  await page.getByRole('button', { name: 'Confirm load' }).click();
  await expect.poll(() => lateSave !== null).toBe(true);
  await page.reload();
  await page.getByLabel(`Mix for ${job2}`).check({ timeout: 20_000 });
  await page.getByRole('button', { name: /Mix a load for 1 job/ }).click();
  await expect(page.getByLabel('Tank amount').nth(0)).toHaveValue('');
  expect(lateSave).not.toBeNull();
  const late = lateSave!;
  expect((await page.request.post(late.url, { headers: late.headers, data: late.body ?? '' })).ok()).toBe(true);
  const tankId = (JSON.parse(late.body ?? '{}') as { p_load_id: string }).p_load_id;
  expect(localSql(`DELETE FROM public.idempotency_keys WHERE idempotency_key LIKE '%${tankId}%' RETURNING 1`)).toBe('1');
  await fillDryLoad();
  await page.getByRole('button', { name: 'Confirm load' }).click();
  await expect(page.getByText('Leftover: None (dry load)')).toBeVisible({ timeout: 20_000 });
  await shot(page, info, '08-office-dry-load-after-reload-and-expired-receipt');
  expect(localSql(`SELECT count(*) FROM public.field_load_jobs WHERE job_id = ${id('j2')}`)).toBe('1');
  expect(stockRows()).toContain(`Invented Granule ${tag} Main Warehouse 500.00`);
  expect(stockRows().match(/Invented Granule/g)).toHaveLength(2);

  // 6. The database refuses the inactive applicator; the screen never gets a list for it.
  expect(() => asUser(inactive.id, 'SELECT count(*) FROM public.get_mixable_jobs();')).toThrow(/INSUFFICIENT_ROLE/);
  expect(asUser(mixerAnn.id, `SELECT count(*) FROM public.get_mixable_jobs() WHERE job_number LIKE 'MIX-${tag}-%';`)).toBe('4');
  // The recipe reader refuses the inactive applicator too, and gives a mixer off the crew no price or cost column (Sol r2 LOW).
  expect(() => asUser(inactive.id, `SELECT count(*) FROM public.get_mixable_job_recipe(${id('j1')});`)).toThrow(/INSUFFICIENT_ROLE/);
  const recipeColumns = asUser(mixerAnn.id, `SELECT string_agg(k, ',' ORDER BY k) FROM (SELECT DISTINCT jsonb_object_keys(to_jsonb(r)) AS k
    FROM public.get_mixable_job_recipe(${id('j1')}) r) keys;`);
  expect(recipeColumns).toContain('rate_per_acre');
  expect(recipeColumns).not.toMatch(/price|cost|cents|margin|commission/);
  await signIn(page, inactive.email, inactive.password).catch(() => undefined);
  await page.goto('/mixer');
  await expect(page.getByText(`${job1} · Invented Mixer Farm ${tag}`)).toHaveCount(0);
  await shot(page, info, '09-inactive-applicator');

  // 7. Landscape tablet: the office's job list and confirm form at 1280 x 800.
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page, process.env.LOCAL_TEST_EMAIL!, process.env.LOCAL_TEST_PASSWORD!);
  await page.goto('/mixer');
  await expect(page.getByText(`${job1} · Invented Mixer Farm ${tag}`)).toBeVisible({ timeout: 20_000 });
  await shot(page, info, '10-landscape-job-list');

  // 8. Codex App P2: a correction of a load that already holds a substitute can put the planned product back, and its
  //    planned source (Customer) returns. The office first saves the adjuvant line swapped for the herbicide.
  const correctionRow = async (amount: string) => {
    const index = await page.getByLabel('Tank amount').evaluateAll((els, want) => els.findIndex((e) => (e as HTMLInputElement).value === want), amount);
    expect(index).toBeGreaterThanOrEqual(0);
    return page.getByRole('listitem').filter({ has: page.getByLabel('Tank amount') }).nth(index);
  };
  const swapTo = async (row: Awaited<ReturnType<typeof correctionRow>>, product: string) => {
    await row.getByRole('combobox', { name: 'Product' }).fill(product);
    await page.getByRole('option', { name: product }).click();
  };
  await page.getByRole('listitem').filter({ hasText: `${job1} · ` }).getByRole('button', { name: 'Latest load' }).click();
  await page.getByRole('button', { name: 'Correct load' }).click();
  await swapTo(await correctionRow('4'), `Invented Herbicide ${tag}`);
  await page.getByLabel('Reason for the correction').fill('Adjuvant had not arrived');
  await page.getByRole('button', { name: 'Save correction' }).click();
  await expect(page.getByText('Load corrected. Stock was adjusted to match.')).toBeVisible({ timeout: 20_000 });
  const recipeRead = page.waitForResponse((r) => r.url().includes('/rest/v1/rpc/get_mixable_job_recipe'));
  await page.getByRole('button', { name: 'Correct load' }).click();
  await recipeRead;
  const substituteRow = await correctionRow('4');
  await expect(substituteRow.getByText('Source: (customer)')).toHaveCount(0);
  // Sol r5 HIGH 2: a name typed but not picked from the list is never saved as the old product.
  await substituteRow.getByRole('combobox', { name: 'Product' }).fill(`Invented Granule ${tag}`);
  await page.getByLabel('Reason for the correction').fill('Customer adjuvant arrived');
  await page.getByRole('button', { name: 'Save correction' }).click();
  await expect(page.getByText(/pick a product/)).toBeVisible();
  await swapTo(substituteRow, `Invented Adjuvant ${tag}`);
  await expect(substituteRow.getByText('Source: (customer)')).toBeVisible();
  await shot(page, info, '11-correction-restores-planned-product');
  // Saved: the herbicide substitute's 4 gal go back; the Customer-supplied adjuvant takes no CRX stock.
  await page.getByRole('button', { name: 'Save correction' }).click();
  await expect(page.getByText('Load corrected. Stock was adjusted to match.')).toBeVisible({ timeout: 20_000 });
  expect(stockRows().endsWith(`Invented Herbicide ${tag} Main Warehouse 4.00; Invented Herbicide ${tag} +Main Warehouse 4.00`)).toBe(true);
  expect(stockRows()).not.toContain('Invented Adjuvant');

  // 8b. Sol r4 HIGH 4 on #3331: the office saved nothing since that tank, so the next one repeats it exactly, keeping the
  //     crew's Main Warehouse although the plan says Invented Shed.
  await page.goto('/mixer');
  await page.getByLabel(`Mix for ${job1}`).check({ timeout: 20_000 });
  await page.getByRole('button', { name: /Mix a load for 1 job/ }).click();
  await expect(page.getByText('since the last tank')).toHaveCount(0);
  await expect(page.getByRole('listitem').filter({ hasText: '0.5 gal/ac × 40 ac = 20 gal' }).getByRole('button', { name: /Warehouse/ })).toContainText('Main Warehouse');
  await shot(page, info, '11b-repeat-keeps-crew-warehouse');

  // 9. Codex App P2 on #3331: the office switches the herbicide to the customer's own, so save_job gives that line a
  //    new id (it deletes and re-inserts the job's lines, as here). The next tank takes the new line from the plan
  //    instead of the last tank's old id, which the database would refuse every time.
  localSql(`BEGIN; SET LOCAL session_replication_role = replica;
    INSERT INTO public.job_chemicals (id, job_id, product_id, quantity, unit, rate_per_acre, rate_unit, sort_order, warehouse, customer_supplied, source_vendor_id)
      SELECT ${id('l1b')}, job_id, product_id, quantity, unit, rate_per_acre, rate_unit, sort_order, warehouse, true,
        (SELECT id FROM public.vendors WHERE is_customer_source LIMIT 1) FROM public.job_chemicals WHERE id = ${id('l1')};
    DELETE FROM public.job_chemicals WHERE id = ${id('l1')};
    -- A granule line no tank on this job named: a fresh tank proposes the whole plan, and the crew removes what it skips.
    INSERT INTO public.job_chemicals (id, job_id, product_id, quantity, unit, rate_per_acre, rate_unit, sort_order, warehouse, customer_supplied, source_vendor_id)
      VALUES (${id('l5')}, ${id('j1')}, ${id('gran')}, 40, 'lb', 1, 'lb/ac', 2, 'Main Warehouse', false, NULL); COMMIT;`);
  const herbBefore = stockRows();
  await page.goto('/mixer');
  await page.getByLabel(`Mix for ${job1}`).check({ timeout: 20_000 });
  await page.getByRole('button', { name: /Mix a load for 1 job/ }).click();
  await expect(page.getByText(`The office changed the plan for ${job1} since the last tank`)).toBeVisible();
  await expect(page.getByText('Source: (customer)')).toHaveCount(2);
  await expect(page.getByLabel('Tank amount')).toHaveCount(3);
  await page.getByRole('button', { name: `Remove Invented Granule ${tag}` }).click();
  await expect(page.getByLabel('Tank amount')).toHaveCount(2);
  for (const box of await page.getByLabel('Tank amount').all()) await box.fill('1');
  await pick(page, 'Mixed by', `Pat Mixer ${tag}`);
  await page.getByLabel('Gallons mixed now (not counting carry-in)').fill('100');
  await page.getByLabel('Water gallons').fill('98');
  await shot(page, info, '12-replaced-line-from-plan');
  await page.getByRole('button', { name: 'Confirm load' }).click();
  await expect(page.getByText(new RegExp(`^Tank [0-9A-F]{6} on ${rig}$`))).toBeVisible({ timeout: 20_000 });
  expect(localSql(`SELECT count(*) FROM public.field_load_inputs WHERE originating_job_chemical_id = ${id('l1b')}`)).toBe('1');
  // Both products are now the customer's, so no CRX stock left.
  expect(stockRows()).toBe(herbBefore);

  // 9b. Luna HIGH on option A: the office adds a product while a tank form is open. Confirm is refused before anything
  //     is sent, so a tank mixed from the old plan is never saved and then repeated; starting again shows the new plan.
  const job1Loads = () => localSql(`SELECT count(*) FROM public.field_load_jobs WHERE job_id = ${id('j1')}`);
  const loadsBefore = job1Loads();
  await page.getByRole('button', { name: 'Back to jobs' }).click();
  await page.getByLabel(`Mix for ${job1}`).check({ timeout: 20_000 });
  await page.getByRole('button', { name: /Mix a load for 1 job/ }).click();
  await expect(page.getByLabel('Tank amount')).toHaveCount(2);
  for (const box of await page.getByLabel('Tank amount').all()) await box.fill('1');
  await pick(page, 'Mixed by', `Pat Mixer ${tag}`);
  await page.getByLabel('Gallons mixed now (not counting carry-in)').fill('100');
  await page.getByLabel('Water gallons').fill('98');
  localSql(`BEGIN; SET LOCAL session_replication_role = replica;
    INSERT INTO public.job_chemicals (id, job_id, product_id, quantity, unit, rate_per_acre, rate_unit, sort_order, warehouse, customer_supplied, source_vendor_id)
      VALUES (${id('l6')}, ${id('j1')}, ${id('gran')}, 40, 'lb', 1, 'lb/ac', 3, 'Main Warehouse', false, NULL); COMMIT;`);
  await page.getByRole('button', { name: 'Confirm load' }).click();
  await expect(page.getByText(/The office changed the plan for this job while this tank was open/)).toBeVisible({ timeout: 20_000 });
  expect(job1Loads()).toBe(loadsBefore);
  await shot(page, info, '12b-plan-changed-while-open');
  await page.getByRole('button', { name: 'Back to jobs' }).click();
  await page.getByLabel(`Mix for ${job1}`).check({ timeout: 20_000 });
  await page.getByRole('button', { name: /Mix a load for 1 job/ }).click();
  await expect(page.getByText(`The office changed the plan for ${job1} since the last tank`)).toBeVisible();
  await expect(page.getByRole('listitem').filter({ hasText: '1 lb/ac × ' })).toHaveCount(2);

  // 10. Codex App P2: the office empties the job's plan. The read plan is empty, so the last tank's planned rows are
  //     dropped (the database would refuse their ids) and the mixer is told the plan changed.
  localSql(`BEGIN; SET LOCAL session_replication_role = replica; DELETE FROM public.job_chemicals WHERE job_id = ${id('j1')}; COMMIT;`);
  await page.getByRole('button', { name: 'Back to jobs' }).click();
  await page.getByLabel(`Mix for ${job1}`).check({ timeout: 20_000 });
  await page.getByRole('button', { name: /Mix a load for 1 job/ }).click();
  await expect(page.getByText(`The office changed the plan for ${job1} since the last tank`)).toBeVisible();
  await expect(page.getByLabel('Tank amount')).toHaveCount(0);
  await shot(page, info, '13-emptied-plan-named');
});

/** Types a tank amount into the product row whose plan hint contains `hint` (rows keep the last load's order). */
async function fillByHint(page: Page, hint: string, value: string) {
  await page.getByRole('listitem').filter({ hasText: hint }).getByLabel('Tank amount').fill(value);
}
