import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Page, type Request } from '@playwright/test';
import { localSql } from './local-db';

// Lane A (docs/plans/2026-12-07-field-lane-a-job-save-CONTRACT.md): with field loading on, the office job
// screen creates and edits batch jobs whose lines keep their supplier (CRX stock, Customer, another vendor).
// Only the Customer line is $0. A failed lookup blocks the save; it never falls back to CRX.
const email = process.env.LOCAL_TEST_EMAIL!;
const PRODUCT = 'c0ca1000-0000-4000-8000-000000000002'; // seed.sql: Test Herbicide (invented)
const OTHER_PRODUCT = 'c0ca1000-0000-4000-8000-000000000003'; // Test Stocked Product (invented)
const OTHER_VENDOR = 'c0ca1000-0000-4000-8000-000000000001'; // seed.sql: Test Vendor (invented)
const run = randomUUID().slice(0, 8);
const customer = randomUUID();
const farmField = randomUUID();
const fieldName = `Invented Lane A Field ${run}`;
const vehicle = randomUUID();
const load = randomUUID();
const load2 = randomUUID(); // the second tank, mixed after an office save
const load3 = randomUUID(); // a tank attempt naming a line whose supplier changed
const otherCustomer = randomUUID(); // a second invented farm for the customer-change case
const crew = randomUUID();
const mixer = `Invented Lane A Mixer ${run}`;
const laterArchived = randomUUID(); // a vendor archived after it is put on a line
const otherRep = randomUUID(); // an invented second sales rep who owns the admin-made job in the rep case
const galProduct = randomUUID(); // an invented product costed $6 per gal, put on a line in fl oz
const galProductName = `Invented Lane A Gal Product ${run}`;
// Batch jobs made by earlier tests, oldest first (a failed test restarts the worker, so not kept in memory).
const batchJobs = () => sql(`SELECT string_agg(id::text, ',' ORDER BY created_at) FROM public.jobs
  WHERE customer_id = '${customer}' AND stock_path = 'batch';`).split(',').filter(Boolean);
let actor = '';
let customerVendor = '';
// The switch and the test login's role before the suite, so teardown puts them back (Luna R2 LOW).
let startSwitch = 'false';
let startRole = 'admin';
// Stock on hand of the two invented products before the suite: teardown deletes the tank draws, so it restores this (Sol R1 LOW).
let startStock = '';
let startCatalogCost = 'NULL';

const sql = (text: string) => localSql(text);
const setSwitch = (on: boolean) => sql(`UPDATE public.app_settings SET setting_value = '${on}' WHERE setting_key = 'field_batch_stock_enabled';`);
const setRole = (role: 'admin' | 'sales_rep') => sql(`BEGIN; SET LOCAL session_replication_role = replica;
  UPDATE public.profiles SET role = '${role}' WHERE id = '${actor}';
  UPDATE public.profile_public_directory SET role = '${role}' WHERE id = '${actor}';
  COMMIT;`);
const lines = (job: string) => sql(`SELECT string_agg(l, ',' ORDER BY l COLLATE "C") FROM (
  SELECT concat_ws('|', coalesce(source_vendor_id::text, 'crx'), customer_supplied, price_per_unit_cents) AS l
  FROM public.job_chemicals WHERE job_id = '${job}') x;`);

async function signIn(page: Page) {
  // Keeps the text of short-lived toasts so a refused save can say why.
  await page.addInitScript(() => {
    const added: string[] = [];
    (window as unknown as { __added: string[] }).__added = added;
    new MutationObserver((records) => records.forEach((r) => r.addedNodes.forEach((n) => {
      const text = (n as HTMLElement).innerText?.trim();
      if (text && text.length < 400) added.push(text);
    }))).observe(document, { childList: true, subtree: true });
  });
  await page.goto('/login');
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/login/);
}

function saveJobRequests(page: Page): Request[] {
  const seen: Request[] = [];
  page.on('request', (r) => { if (new URL(r.url()).pathname.endsWith('/rpc/save_job')) seen.push(r); });
  return seen;
}

async function save(page: Page, button: RegExp) {
  const saveButton = page.getByRole('button', { name: button });
  const policyLoading = page.getByText('Checking the label-rate policy — try Save again in a moment.', { exact: true });
  const response = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith('/rpc/save_job'), { timeout: 20_000 });
  await saveButton.click();
  const readyMessage = await Promise.race([
    response.then(() => false),
    policyLoading.waitFor({ state: 'visible', timeout: 1000 }).then(() => true, () => false),
  ]);
  if (readyMessage) {
    // The editor refused this click before sending an RPC. Retry after its loading message.
    await policyLoading.waitFor({ state: 'hidden' });
    await saveButton.click();
  }
  const res = await response.catch(async () => {
    // Say why the screen did not send it (a refusal toast or a confirm dialog).
    const shown = await page.evaluate(() => (window as unknown as { __added?: string[] }).__added?.slice(-15) ?? []);
    throw new Error(`save_job was not sent. On screen: ${JSON.stringify(shown)}`);
  });
  return { res, body: res.request().postDataJSON() as { p_job_payload: Record<string, unknown>; p_chemicals: Array<Record<string, unknown>> } };
}

// A new job for the invented farm with its one 10-acre field, so a rate per acre prices each line.
async function newJob(page: Page) {
  await page.goto(`/jobs/new?customer_id=${customer}`);
  await expect(page.getByRole('heading', { name: /New Job/ })).toBeVisible();
  await page.getByRole('button', { name: 'Add Field' }).click();
  await page.getByPlaceholder('Select field...').fill(fieldName);
  await page.getByRole('option', { name: fieldName }).click();
  await page.locator('div:has(> label:text-is("Acres")) input').first().fill('10');
}

// Supplier picked on each line as shown, sorted: a reopened job's lines are not shown in saved order (pre-existing).
const shownSources = async (page: Page) => (await page.getByLabel('Sourced from', { exact: true }).evaluateAll(
  (els) => els.map((el) => (el as HTMLSelectElement).value))).sort();
const lineWithSource = (page: Page, value: string) =>
  page.locator('div.space-y-3 > div.border.rounded-lg').filter({ has: page.locator(`select[aria-label="Sourced from"]`) })
    .filter({ has: page.locator(`select[aria-label="Sourced from"] option:checked[value="${value}"]`) }).first();

const chemRow = (page: Page, i: number) => page.locator('div.space-y-3 > div.border.rounded-lg').nth(i);
const field = (page: Page, i: number, label: string) => chemRow(page, i).locator(`div:has(> label:text-is("${label}")) input`);

async function addLine(page: Page, i: number, source: string | null) {
  await page.getByRole('button', { name: 'Add Chemical' }).click();
  const picker = chemRow(page, i).getByPlaceholder('Select product...');
  await picker.fill('Test Herbicide (invented)');
  await page.getByRole('option', { name: /Test Herbicide \(invented\)/ }).first().click();
  const sourced = chemRow(page, i).getByLabel('Sourced from', { exact: true });
  await expect(sourced).toBeEnabled();
  await sourced.selectOption(source ?? '');
  await field(page, i, 'Rate/ac').fill('1');
  await chemRow(page, i).locator('div:has(> label:text-is("Unit")) select').selectOption('Gal');
  await chemRow(page, i).locator('div:has(> label:text-is("Rate Unit")) select').selectOption('Gal');
  // The product pick prices the line asynchronously; type the price after it settles and check it held.
  const price = field(page, i, 'Price ¢/unit');
  if (source !== customerVendor) {
    await expect(async () => {
      await price.fill('2000');
      await expect(price).toHaveValue('2000', { timeout: 1000 });
    }).toPass({ timeout: 10_000 });
  }
}

// One invented farm per run, shared by the steps in order: a failure stops the rest.
test.describe.configure({ mode: 'serial' });
test.beforeEach(() => {
  // Allow for multiple browser reloads and Docker calls in a single scenario.
  test.setTimeout(90_000);
});

test.beforeAll(() => {
  actor = sql(`SELECT id FROM public.profiles WHERE email = '${email.replaceAll("'", "''")}';`);
  expect(actor).toMatch(/^[0-9a-f-]{36}$/i);
  startSwitch = sql(`SELECT setting_value FROM public.app_settings WHERE setting_key = 'field_batch_stock_enabled';`);
  startRole = sql(`SELECT role FROM public.profiles WHERE id = '${actor}';`);
  startStock = sql(`SELECT string_agg(format('(%L::uuid, %s)', id, quantity_available), ',') FROM public.inventory
    WHERE product_id IN ('${PRODUCT}', '${OTHER_PRODUCT}');`);
  startCatalogCost = sql(`SELECT coalesce(current_cost::text, 'NULL') FROM public.products WHERE id = '${PRODUCT}';`);
  expect(startCatalogCost).toMatch(/^(NULL|\d+(\.\d+)?)$/);
  customerVendor = sql('SELECT id FROM public.vendors WHERE is_customer_source;');
  expect(customerVendor).toMatch(/^[0-9a-f-]{36}$/i);
  sql(`INSERT INTO public.customers (id, farm_name, assigned_tier) VALUES ('${customer}', 'Invented Lane A Farm ${run}', 1);
    INSERT INTO public.fields (id, customer_id, field_name, total_acres) VALUES ('${farmField}', '${customer}', '${fieldName}', 10);
    INSERT INTO public.vehicles (id, vehicle_name, vehicle_type, category, capacity_gallons, capacity_unit, status)
      VALUES ('${vehicle}', 'Invented Lane A Rig ${run}', 'ground', 'Sprayer', 300, 'gal', 'active');
    INSERT INTO public.vendors (id, name) VALUES ('${laterArchived}', 'Invented Lane A Supplier ${run}');
    INSERT INTO public.ground_crews (id, name) VALUES ('${crew}', 'Invented Lane A Crew ${run}');
    INSERT INTO public.ground_crew_members (crew_id, name) VALUES ('${crew}', '${mixer}');
    INSERT INTO public.customers (id, farm_name, assigned_tier) VALUES ('${otherCustomer}', 'Invented Lane A Other Farm ${run}', 1);
    BEGIN; SET LOCAL session_replication_role = replica; -- the price guard admits only the pricing screens' path
    UPDATE public.products SET current_cost = coalesce(current_cost, 10) WHERE id = '${PRODUCT}';
    INSERT INTO public.products (id, product_name, product_form, inventory_unit, unit_size, current_cost)
      VALUES ('${galProduct}', '${galProductName}', 'liquid', 'Gal', 'gal', 6);
    COMMIT;`);
});

test.afterAll(() => {
  setSwitch(startSwitch === 'true');
  setRole(startRole === 'sales_rep' ? 'sales_rep' : 'admin');
  // Both invented farms: the customer-change test moves a job to the other one for a while (Luna R2 LOW).
  const farms = `'${customer}', '${otherCustomer}'`;
  const ids = `SELECT id FROM public.jobs WHERE customer_id IN (${farms})`;
  // Invented test rows only, in the local test database.
  sql(`BEGIN; SET LOCAL session_replication_role = replica;
    UPDATE public.products SET current_cost = ${startCatalogCost} WHERE id = '${PRODUCT}';
    DELETE FROM public.inventory_transactions WHERE field_load_id IN ('${load}', '${load2}', '${load3}');
    ${startStock ? `UPDATE public.inventory i SET quantity_available = s.q FROM (VALUES ${startStock}) s(id, q) WHERE i.id = s.id;` : ''}
    DELETE FROM public.field_load_inputs WHERE load_id IN ('${load}', '${load2}', '${load3}');
    DELETE FROM public.field_load_revisions WHERE load_id IN ('${load}', '${load2}', '${load3}');
    DELETE FROM public.field_load_jobs WHERE load_id IN ('${load}', '${load2}', '${load3}');
    DELETE FROM public.field_loads WHERE id IN ('${load}', '${load2}', '${load3}');
    DELETE FROM public.idempotency_keys WHERE (result->>'job_id')::uuid IN (${ids}) OR result->>'load_id' IN ('${load}', '${load2}', '${load3}');
    DELETE FROM public.activity_feed WHERE related_entity_id IN (${ids});
    DELETE FROM public.job_chemicals WHERE job_id IN (${ids});
    DELETE FROM public.job_fields WHERE job_id IN (${ids});
    DELETE FROM public.jobs WHERE customer_id IN (${farms});
    DELETE FROM public.products WHERE id = '${galProduct}';
    DELETE FROM public.fields WHERE id = '${farmField}';
    DELETE FROM public.customers WHERE id IN ('${customer}', '${otherCustomer}');
    DELETE FROM public.vehicles WHERE id = '${vehicle}';
    DELETE FROM public.ground_crew_members WHERE crew_id = '${crew}';
    DELETE FROM public.ground_crews WHERE id = '${crew}';
    DELETE FROM public.vendors WHERE id = '${laterArchived}';
    DELETE FROM public.profiles WHERE id = '${otherRep}';
    DELETE FROM auth.users WHERE id = '${otherRep}';
    COMMIT;`);
});

for (const role of ['admin', 'sales_rep'] as const) {
  test(`${role}: CRX, Customer and vendor lines survive create, reopen, edit, save, reopen`, async ({ page }) => {
    setRole(role);
    setSwitch(true);
    await signIn(page);
    const requests = saveJobRequests(page);

    await newJob(page);
    await addLine(page, 0, null);
    await addLine(page, 1, customerVendor);
    await addLine(page, 2, OTHER_VENDOR);
    const create = await save(page, /Save Job/);
    expect(create.res.ok(), await create.res.text()).toBe(true);
    expect(create.body.p_job_payload.chemicals_source_aware).toBe(true);
    expect(create.body.p_chemicals.map((l) => l.source_vendor_id)).toEqual([null, customerVendor, OTHER_VENDOR]);
    await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/);
    const job = page.url().split('/').at(-1)!;
    expect(sql(`SELECT stock_path FROM public.jobs WHERE id = '${job}';`)).toBe('batch');
    const expected = [`crx|f|2000`, `${customerVendor}|t|0`, `${OTHER_VENDOR}|f|2000`].sort().join(',');
    const sources = ['', customerVendor, OTHER_VENDOR].sort();
    expect(lines(job)).toBe(expected);

    // Reopen, unrelated edit, save, reopen. The rep edit runs on a job the admin run created too (below).
    await page.reload();
    await expect.poll(() => shownSources(page), { timeout: 20_000 }).toEqual(sources);
    await page.getByPlaceholder('Job notes...').fill(`Lane A edit ${run} ${role}`);
    const edit = await save(page, /Save Changes/);
    expect(edit.res.ok(), await edit.res.text()).toBe(true);
    expect(edit.body.p_job_payload.chemicals_source_aware).toBe(true);
    expect(edit.body.p_job_payload.expected_version).toBeTruthy();
    expect(lines(job)).toBe(expected);
    await page.reload();
    await expect(page.getByPlaceholder('Job notes...')).toHaveValue(`Lane A edit ${run} ${role}`, { timeout: 20_000 });
    await expect.poll(() => shownSources(page), { timeout: 20_000 }).toEqual(sources);
    expect(requests).toHaveLength(2);

    if (role === 'sales_rep') {
      // Mason 2026-12-07: a rep may change any line's supplier, including on a job another user created.
      const adminJob = batchJobs()[0];
      // Made by the admin run: give it to another invented rep so this is truly another rep's job.
      sql(`BEGIN; SET LOCAL session_replication_role = replica;
        INSERT INTO auth.users (id, email) VALUES ('${otherRep}', '${otherRep}@fixture.example.test') ON CONFLICT DO NOTHING;
        INSERT INTO public.profiles (id, email, full_name, role, is_active)
          VALUES ('${otherRep}', '${otherRep}@fixture.example.test', 'Invented Other Rep', 'sales_rep', true) ON CONFLICT DO NOTHING;
        UPDATE public.jobs SET created_by = '${otherRep}' WHERE id = '${adminJob}'; COMMIT;`);
      expect(sql(`SELECT created_by::text FROM public.jobs WHERE id = '${adminJob}';`)).toBe(otherRep);
      await page.goto(`/jobs/${adminJob}?tab=chemicals`);
      await expect.poll(() => shownSources(page), { timeout: 20_000 }).toEqual(sources);
      await lineWithSource(page, '').getByLabel('Sourced from', { exact: true }).selectOption(customerVendor);
      const switchToCustomer = await save(page, /Save Changes/);
      expect(switchToCustomer.res.ok(), await switchToCustomer.res.text()).toBe(true);
      expect(lines(adminJob)).toBe([`${customerVendor}|t|0`, `${customerVendor}|t|0`, `${OTHER_VENDOR}|f|2000`].sort().join(','));
    }
  });
}

test('a failed stock-path or line-source lookup blocks the save, with no save_job call', async ({ page }) => {
  setRole('admin');
  setSwitch(true);
  const job = batchJobs()[0];
  expect(job).toBeTruthy();
  await signIn(page);
  const requests = saveJobRequests(page);
  // The two reads jobSourcedFrom.ts makes: the job's stock path, and its lines' suppliers.
  for (const blocked of ['stock_path', 'id,source_vendor_id']) {
    await page.route((url) => /\/rest\/v1\/(jobs|job_chemicals)$/.test(url.pathname) && url.searchParams.get('select') === blocked,
      (route) => route.abort());
    await page.goto(`/jobs/${job}`);
    await page.getByPlaceholder('Job notes...').fill(`Blocked ${blocked}`, { timeout: 20_000 });
    await page.getByRole('button', { name: /Save Changes/ }).click();
    await expect(page.getByText(/sourcing details could not be loaded/)).toBeVisible();
    await page.unrouteAll();
  }
  expect(requests).toHaveLength(0);
  // Recovery: a reload with the lookups answering saves normally.
  await page.goto(`/jobs/${job}`);
  await page.getByPlaceholder('Job notes...').fill(`Recovered ${run}`, { timeout: 20_000 });
  const ok = await save(page, /Save Changes/);
  expect(ok.res.ok(), await ok.res.text()).toBe(true);
});

test('switch off: an ordinary job creates without the marker, and an existing batch job still saves', async ({ page }) => {
  setRole('admin');
  setSwitch(false);
  await signIn(page);
  await newJob(page);
  await page.getByRole('button', { name: 'Add Chemical' }).click();
  await chemRow(page, 0).getByPlaceholder('Select product...').fill('Test Herbicide (invented)');
  await page.getByRole('option', { name: /Test Herbicide \(invented\)/ }).first().click();
  await field(page, 0, 'Rate/ac').fill('0.5');
  await chemRow(page, 0).locator('div:has(> label:text-is("Unit")) select').selectOption('Gal');
  await chemRow(page, 0).locator('div:has(> label:text-is("Rate Unit")) select').selectOption('Gal');
  await expect(async () => {
    await field(page, 0, 'Price ¢/unit').fill('1500');
    await expect(field(page, 0, 'Price ¢/unit')).toHaveValue('1500', { timeout: 1000 });
  }).toPass({ timeout: 10_000 });
  await expect(chemRow(page, 0).getByLabel('Sourced from', { exact: true })).toHaveCount(0);
  const create = await save(page, /Save Job/);
  expect(create.res.ok(), await create.res.text()).toBe(true);
  expect('chemicals_source_aware' in create.body.p_job_payload).toBe(false);
  expect(create.body.p_chemicals.some((l) => 'source_vendor_id' in l)).toBe(false);
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/);
  const ordinary = page.url().split('/').at(-1)!;
  expect(sql(`SELECT stock_path FROM public.jobs WHERE id = '${ordinary}';`)).toBe('at_completion');

  await page.reload();
  await chemRow(page, 0).getByRole('checkbox', { name: /^Customer supplied/ }).check();
  const cost = field(page, 0, 'Cost ¢/unit');
  const originalCost = await cost.inputValue();
  expect(Number(originalCost)).toBeGreaterThan(0);
  await cost.fill('');
  const requests = saveJobRequests(page);
  await page.getByRole('button', { name: /Save Changes/ }).click();
  await expect(page.getByText(/its cost is blank/).first()).toBeVisible();
  expect(requests).toHaveLength(0);
  await cost.fill(originalCost);
  const supplied = await save(page, /Save Changes/);
  expect(supplied.res.ok(), await supplied.res.text()).toBe(true);
  expect(supplied.body.p_chemicals[0]).toMatchObject({ customer_supplied: true, cost_per_unit_cents: Number(originalCost) });

  const batchJob = batchJobs()[1];
  const before = lines(batchJob);
  await page.goto(`/jobs/${batchJob}`);
  await expect.poll(() => shownSources(page), { timeout: 20_000 }).toContain(OTHER_VENDOR);
  await page.getByPlaceholder('Job notes...').fill(`Switch off edit ${run}`);
  const edit = await save(page, /Save Changes/);
  expect(edit.res.ok(), await edit.res.text()).toBe(true);
  expect(edit.body.p_job_payload.chemicals_source_aware).toBe(true);
  expect(lines(batchJob)).toBe(before);
});

test('stale second editor is refused and the first editor\'s change is kept', async ({ browser }) => {
  setRole('admin');
  setSwitch(true);
  const job = batchJobs()[1];
  const [a, b] = [await browser.newPage(), await browser.newPage()];
  for (const page of [a, b]) {
    await signIn(page);
    await page.goto(`/jobs/${job}`);
    await expect(chemRow(page, 0).getByLabel('Sourced from', { exact: true })).toBeEnabled({ timeout: 20_000 });
  }
  await a.getByPlaceholder('Job notes...').fill(`Winner ${run}`);
  expect((await save(a, /Save Changes/)).res.ok()).toBe(true);
  await b.getByPlaceholder('Job notes...').fill(`Loser ${run}`);
  const stale = await save(b, /Save Changes/);
  expect(stale.res.ok()).toBe(false);
  expect(await stale.res.text()).toContain('JOB_CHANGED_SINCE_LOADED');
  expect(sql(`SELECT notes FROM public.jobs WHERE id = '${job}';`)).toBe(`Winner ${run}`);
});

test('a lost reply after a real commit, then the switch flipped: the retry keeps one job on its first path', async ({ page }) => {
  setRole('admin');
  setSwitch(true);
  await signIn(page);
  const requests = saveJobRequests(page);
  await newJob(page);
  await addLine(page, 0, customerVendor);
  const before = sql(`SELECT count(*) FROM public.jobs WHERE customer_id = '${customer}';`);
  // The first save reaches the database and commits; the browser never gets the reply.
  await page.route('**/rest/v1/rpc/save_job', async (route) => { await route.fetch(); await route.abort(); }, { times: 1 });
  await page.getByRole('button', { name: /Save Job/ }).click();
  await expect.poll(() => sql(`SELECT count(*) FROM public.jobs WHERE customer_id = '${customer}';`)).toBe(String(Number(before) + 1));
  setSwitch(false);
  const retry = await save(page, /Save Job/);
  expect(retry.res.ok(), await retry.res.text()).toBe(true);
  expect((await retry.res.json()).replayed).toBe(true);
  expect(requests).toHaveLength(2);
  expect(requests[1].postDataJSON().p_idempotency_key).toBe(requests[0].postDataJSON().p_idempotency_key);
  expect(sql(`SELECT count(*) FROM public.jobs WHERE customer_id = '${customer}';`)).toBe(String(Number(before) + 1));
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/);
  const job = page.url().split('/').at(-1)!;
  expect(sql(`SELECT stock_path FROM public.jobs WHERE id = '${job}';`)).toBe('batch');
  expect(lines(job)).toBe(`${customerVendor}|t|0`);
});

// The two first-save switch races (Astra 20): the form read one path, the database inserts on the other.
test('switch flips between opening a new job and its first save: refused or saved on the new path, never a CRX fallback', async ({ page }) => {
  setRole('admin');
  setSwitch(false);
  await signIn(page);
  const count = () => sql(`SELECT count(*) FROM public.jobs WHERE customer_id = '${customer}';`);
  const before = count();
  await newJob(page);
  await page.getByRole('button', { name: 'Add Chemical' }).click();
  await chemRow(page, 0).getByPlaceholder('Select product...').fill('Test Herbicide (invented)');
  await page.getByRole('option', { name: /Test Herbicide \(invented\)/ }).first().click();
  await field(page, 0, 'Rate/ac').fill('1');
  await chemRow(page, 0).locator('div:has(> label:text-is("Unit")) select').selectOption('Gal');
  await chemRow(page, 0).locator('div:has(> label:text-is("Rate Unit")) select').selectOption('Gal');
  await expect(async () => {
    await field(page, 0, 'Price ¢/unit').fill('2000');
    await expect(field(page, 0, 'Price ¢/unit')).toHaveValue('2000', { timeout: 1000 });
  }).toPass({ timeout: 10_000 });
  setSwitch(true); // form read at_completion; the insert would be batch
  const onRace = await save(page, /Save Job/);
  expect(onRace.res.ok()).toBe(false);
  expect(await onRace.res.text()).toContain('BATCH_SOURCE_AWARE_SAVE_REQUIRED');
  await expect(page.getByText(/reload this batch job/i).first()).toBeVisible();
  expect(count()).toBe(before);

  await newJob(page); // form reads batch now
  await addLine(page, 0, OTHER_VENDOR);
  setSwitch(false); // the insert would be at_completion
  const offRace = await save(page, /Save Job/);
  expect(offRace.res.ok()).toBe(false);
  expect(await offRace.res.text()).toContain('FIELD_VENDOR_OLD_PATH_NOT_ALLOWED');
  expect(count()).toBe(before);
  await chemRow(page, 0).getByLabel('Sourced from', { exact: true }).selectOption('');
  const allCrx = await save(page, /Save Job/);
  expect(allCrx.res.ok(), await allCrx.res.text()).toBe(true);
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/);
  const job = page.url().split('/').at(-1)!;
  expect(sql(`SELECT stock_path FROM public.jobs WHERE id = '${job}';`)).toBe('at_completion');
  expect(lines(job)).toBe('crx|f|2000');
});

// Signed-in REST headers, captured from the app's own requests (to call the mixer's RPC as that user).
function captureApi(page: Page) {
  const api: { origin?: string; headers?: Record<string, string> } = {};
  page.on('request', (r) => {
    const url = new URL(r.url());
    const h = r.headers();
    if (!api.origin && url.pathname.startsWith('/rest/v1/') && h.authorization && h.authorization !== `Bearer ${h.apikey}`) {
      api.origin = url.origin;
      api.headers = { apikey: h.apikey, authorization: h.authorization, 'content-type': 'application/json' };
    }
  });
  return api;
}

test('supplier change after a confirmed tank load: the line changes, the load and its stock rows do not', async ({ page }) => {
  setRole('admin');
  setSwitch(true);
  const job = batchJobs()[1];
  await signIn(page);
  let api: { origin: string; headers: Record<string, string> } | undefined;
  page.on('request', (r) => {
    const url = new URL(r.url());
    const h = r.headers();
    if (!api && url.pathname.startsWith('/rest/v1/') && h.authorization && h.authorization !== `Bearer ${h.apikey}`) {
      api = { origin: url.origin, headers: { apikey: h.apikey, authorization: h.authorization, 'content-type': 'application/json' } };
    }
  });
  await page.goto(`/jobs/${job}`);
  await expect.poll(() => shownSources(page), { timeout: 20_000 }).toContain(OTHER_VENDOR);
  expect(api).toBeTruthy();
  // Confirm a tank load for this job as the signed-in admin, through the RPC the mixer tablet calls.
  // The input names the vendor line, so the supplier change below must leave that input's source snapshot alone (Sol R1 LOW).
  const tankedLine = sql(`SELECT id FROM public.job_chemicals WHERE job_id = '${job}' AND source_vendor_id = '${OTHER_VENDOR}';`);
  expect(tankedLine).toMatch(/^[0-9a-f-]{36}$/i);
  const confirm = await page.request.post(`${api!.origin}/rest/v1/rpc/confirm_field_load`, {
    headers: api!.headers,
    data: {
      p_load_id: load, p_vehicle_id: vehicle, p_mixed_by_name: mixer, p_finished_gallons: 100, p_water_gallons: 90,
      p_leftover_gallons: 0, p_leftover_disposition: 'ran_dry', p_job_ids: [job],
      p_inputs: [{ product_id: PRODUCT, amount: 10, unit: 'gal', job_chemical_id: tankedLine }], p_idempotency_key: `lane-a-load-${run}`,
    },
  });
  expect(confirm.ok(), await confirm.text()).toBe(true);
  const loadRows = () => sql(`SELECT (SELECT count(*) FROM public.field_load_revisions WHERE load_id = '${load}') || '/' ||
    (SELECT string_agg(concat_ws('|', product_id, input_amount, input_unit, stock_amount, coalesce(source_vendor_id::text, 'crx'), source_customer_supplied), ',' ORDER BY id) FROM public.field_load_inputs WHERE load_id = '${load}') || '/' ||
    (SELECT count(*) || ':' || coalesce(sum(quantity), 0) FROM public.inventory_transactions WHERE field_load_id = '${load}');`);
  const loadBefore = loadRows();

  // Switch the vendor line to Customer: $0 on screen; switching back before Save restores the typed price.
  await page.reload();
  const line = page.locator('div.space-y-3 > div.border.rounded-lg').filter({ has: page.locator(`option:checked[value="${OTHER_VENDOR}"]`) });
  await expect(line).toHaveCount(1, { timeout: 20_000 });
  const lineIndex = await line.evaluate((el) => [...el.parentElement!.children].indexOf(el));
  const picker = chemRow(page, lineIndex).getByLabel('Sourced from', { exact: true });
  const price = field(page, lineIndex, 'Price ¢/unit');
  // Settled 2026-12-02: the box keeps the typed price while the line bills $0, so switching back restores it.
  await picker.selectOption(customerVendor);
  await picker.selectOption(OTHER_VENDOR);
  await expect(price).toHaveValue('2000');
  await picker.selectOption(customerVendor);
  const save1 = await save(page, /Save Changes/);
  const saveText = await save1.res.text();
  expect(save1.res.ok(), saveText).toBe(true);
  expect(lines(job)).toBe([`${customerVendor}|t|0`, `${customerVendor}|t|0`, 'crx|f|2000'].sort().join(','));
  expect(loadRows()).toBe(loadBefore);
  // Customer back to a chargeable source: this fixture has no catalog cost, so the admin enters both amounts.
  await page.reload();
  await expect.poll(() => shownSources(page), { timeout: 20_000 }).toEqual([customerVendor, customerVendor, ''].sort());
  const back = lineWithSource(page, customerVendor);
  await back.getByLabel('Sourced from', { exact: true }).selectOption(OTHER_VENDOR);
  const backLine = lineWithSource(page, OTHER_VENDOR);
  await backLine.locator('div:has(> label:text-is("Cost ¢/unit")) input').fill('1600');
  const backPrice = backLine.locator('div:has(> label:text-is("Price ¢/unit")) input');
  await expect(async () => {
    await backPrice.fill('2100');
    await expect(backPrice).toHaveValue('2100', { timeout: 1000 });
  }).toPass({ timeout: 10_000 });
  const save2 = await save(page, /Save Changes/);
  expect(save2.res.ok(), await save2.res.text()).toBe(true);
  expect(lines(job)).toBe([`${customerVendor}|t|0`, `${OTHER_VENDOR}|f|2100`, 'crx|f|2000'].sort().join(','));
  expect(loadRows()).toBe(loadBefore);
});

test('database fix: an office save keeps line ids so the next tank confirms, costs stay with their supplier, a tanked job can still change customer', async ({ page }) => {
  test.setTimeout(180_000);
  setRole('admin');
  setSwitch(true);
  const job = batchJobs()[1]; // the job case 8 mixed a tank for
  const ids = () => sql(`SELECT string_agg(id::text, ',' ORDER BY id) FROM public.job_chemicals WHERE job_id = '${job}';`);
  const costOf = (source: string) => sql(`SELECT string_agg(cost_per_unit_cents::text, ',') FROM public.job_chemicals
    WHERE job_id = '${job}' AND coalesce(source_vendor_id::text, 'crx') = '${source}';`);
  // Distinct hidden costs per supplier on the same herbicide: CRX $10, the other vendor $16.
  sql(`UPDATE public.job_chemicals SET cost_per_unit_cents = CASE WHEN source_vendor_id IS NULL THEN 1000 ELSE 1600 END
    WHERE job_id = '${job}' AND (source_vendor_id IS NULL OR source_vendor_id = '${OTHER_VENDOR}');`);
  const idsBefore = ids();
  expect(idsBefore.split(',')).toHaveLength(3);

  await signIn(page);
  const api = captureApi(page);
  await page.goto(`/jobs/${job}`);
  await expect.poll(() => shownSources(page), { timeout: 20_000 }).toContain(OTHER_VENDOR);
  await page.getByPlaceholder('Job notes...').fill(`Ids kept ${run}`);
  const notes = await save(page, /Save Changes/);
  expect(notes.res.ok(), await notes.res.text()).toBe(true);
  expect(ids()).toBe(idsBefore);
  expect(costOf(OTHER_VENDOR)).toBe('1600');

  // The mixer's next tank names a line by its id: it confirms because the id still exists.
  const vendorLine = sql(`SELECT id FROM public.job_chemicals WHERE job_id = '${job}' AND source_vendor_id = '${OTHER_VENDOR}';`);
  const second = await page.request.post(`${api.origin}/rest/v1/rpc/confirm_field_load`, {
    headers: api.headers,
    data: {
      p_load_id: load2, p_vehicle_id: vehicle, p_mixed_by_name: mixer, p_finished_gallons: 100, p_water_gallons: 90,
      p_leftover_gallons: 0, p_leftover_disposition: 'ran_dry', p_job_ids: [job],
      p_inputs: [{ product_id: PRODUCT, amount: 10, unit: 'gal', job_chemical_id: vendorLine }], p_idempotency_key: `lane-a-load2-${run}`,
    },
  });
  expect(second.ok(), await second.text()).toBe(true);
  expect(sql(`SELECT coalesce(source_vendor_id::text, 'crx') FROM public.field_load_inputs WHERE load_id = '${load2}';`)).toBe(OTHER_VENDOR);

  // Mason 2026-12-07: the customer may still change after a tank. It saves and keeps the line ids; then back.
  for (const [target, note] of [[otherCustomer, 'Customer swap'], [customer, 'Customer back']] as const) {
    await page.goto(`/jobs/${job}`);
    await expect.poll(() => shownSources(page), { timeout: 20_000 }).toContain(OTHER_VENDOR);
    await page.route('**/rest/v1/rpc/save_job', async (route) => {
      const body = route.request().postDataJSON();
      body.p_job_payload.customer_id = target;
      await route.continue({ postData: JSON.stringify(body) });
    });
    await page.getByPlaceholder('Job notes...').fill(`${note} ${run}`);
    const swap = await save(page, /Save Changes/);
    expect(swap.res.ok(), await swap.res.text()).toBe(true);
    await page.unrouteAll();
    expect(sql(`SELECT customer_id::text || '|' || coalesce(notes, '') FROM public.jobs WHERE id = '${job}';`)).toBe(`${target}|${note} ${run}`);
    expect(ids()).toBe(idsBefore);
  }

  // A sales rep removes the CRX line: the vendor line keeps its own $16, not the removed line's $10.
  setRole('sales_rep');
  const crxLine = sql(`SELECT id FROM public.job_chemicals WHERE job_id = '${job}' AND source_vendor_id IS NULL;`);
  await page.goto(`/jobs/${job}`);
  await expect.poll(() => shownSources(page), { timeout: 20_000 }).toContain(OTHER_VENDOR);
  await lineWithSource(page, '').getByTitle('Remove chemical').click();
  await expect.poll(() => shownSources(page)).not.toContain('');
  const removed = await save(page, /Save Changes/);
  expect(removed.res.ok(), await removed.res.text()).toBe(true);
  expect(costOf('crx')).toBe('');
  expect(costOf(OTHER_VENDOR)).toBe('1600');
  expect(ids()).toBe(idsBefore.split(',').filter((id) => id !== crxLine).join(','));

  // A product swap on a line gives it a new id, so a tank's id never comes to mean another chemical.
  setRole('admin');
  const keptIds = ids();
  const swapped = sql(`SELECT id FROM public.job_chemicals WHERE job_id = '${job}' AND source_vendor_id = '${OTHER_VENDOR}';`);
  await page.goto(`/jobs/${job}`);
  await expect.poll(() => shownSources(page), { timeout: 20_000 }).toContain(OTHER_VENDOR);
  await page.route('**/rest/v1/rpc/save_job', async (route) => {
    const body = route.request().postDataJSON();
    for (const line of body.p_chemicals) if (line.id === swapped) line.product_id = OTHER_PRODUCT;
    await route.continue({ postData: JSON.stringify(body) });
  });
  await page.getByPlaceholder('Job notes...').fill(`Product swap ${run}`);
  const productSwap = await save(page, /Save Changes/);
  expect(productSwap.res.ok(), await productSwap.res.text()).toBe(true);
  await page.unrouteAll();
  const after = ids().split(',');
  expect(after).toHaveLength(2);
  expect(after).not.toContain(swapped);
  expect(after).toContain(keptIds.split(',').find((id) => id !== swapped));
  expect(sql(`SELECT product_id::text FROM public.job_chemicals WHERE job_id = '${job}' AND source_vendor_id = '${OTHER_VENDOR}';`)).toBe(OTHER_PRODUCT);

  // A supplier change also gives a new id: a mixer working from an older tank that names the line is
  // refused, instead of drawing CRX product under the line's new Customer source (Sol DB R1 HIGH).
  const beforeSource = sql(`SELECT id FROM public.job_chemicals WHERE job_id = '${job}' AND source_vendor_id = '${OTHER_VENDOR}';`);
  await page.goto(`/jobs/${job}`);
  await expect.poll(() => shownSources(page), { timeout: 20_000 }).toContain(OTHER_VENDOR);
  await lineWithSource(page, OTHER_VENDOR).getByLabel('Sourced from', { exact: true }).selectOption(customerVendor);
  const toCustomer = await save(page, /Save Changes/);
  expect(toCustomer.res.ok(), await toCustomer.res.text()).toBe(true);
  expect(ids().split(',')).not.toContain(beforeSource);
  const stale = await page.request.post(`${api.origin}/rest/v1/rpc/confirm_field_load`, {
    headers: api.headers,
    data: {
      p_load_id: load3, p_vehicle_id: vehicle, p_mixed_by_name: mixer, p_finished_gallons: 100, p_water_gallons: 90,
      p_leftover_gallons: 0, p_leftover_disposition: 'ran_dry', p_job_ids: [job],
      p_inputs: [{ product_id: OTHER_PRODUCT, amount: 5, unit: 'gal', job_chemical_id: beforeSource }], p_idempotency_key: `lane-a-load3-${run}`,
    },
  });
  expect(stale.ok()).toBe(false);
  expect(await stale.text()).toContain('FIELD_LOAD_JOB_LINE_INVALID');
});

test('a completed batch job keeps its suppliers: a change is refused or not offered', async ({ page }) => {
  setRole('admin');
  setSwitch(true);
  const job = batchJobs()[0];
  const before = lines(job);
  sql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE public.jobs SET status = 'completed' WHERE id = '${job}'; COMMIT;`);
  await signIn(page);
  await page.goto(`/jobs/${job}`);
  await expect.poll(() => shownSources(page), { timeout: 20_000 }).toContain(OTHER_VENDOR);
  const picker = lineWithSource(page, OTHER_VENDOR).getByLabel('Sourced from', { exact: true });
  if (await picker.isEnabled()) {
    await picker.selectOption('');
    const refused = await save(page, /Save Changes/);
    expect(refused.res.ok()).toBe(false);
    expect(await refused.res.text()).toContain('JOB_COMPLETED_CHEMICALS_LOCKED');
  }
  expect(lines(job)).toBe(before);
});

test('an archived vendor already on a line stays on it through a save, and is not offered for new picks', async ({ page }) => {
  setRole('admin');
  setSwitch(true);
  const job = batchJobs()[2];
  await signIn(page);
  await page.goto(`/jobs/${job}`);
  await expect.poll(() => shownSources(page), { timeout: 20_000 }).toEqual([customerVendor]);
  await lineWithSource(page, customerVendor).getByLabel('Sourced from', { exact: true }).selectOption(laterArchived);
  // The fixture has no catalog cost. Enter the cost and price for the new chargeable source.
  await lineWithSource(page, laterArchived).locator('div:has(> label:text-is("Cost ¢/unit")) input').fill('1600');
  const archivedPrice = lineWithSource(page, laterArchived).locator('div:has(> label:text-is("Price ¢/unit")) input');
  await expect(async () => {
    await archivedPrice.fill('2000');
    await expect(archivedPrice).toHaveValue('2000', { timeout: 1000 });
  }).toPass({ timeout: 10_000 });
  expect((await save(page, /Save Changes/)).res.ok()).toBe(true);
  sql(`UPDATE public.vendors SET deleted_at = now() WHERE id = '${laterArchived}';`);
  await page.reload();
  await expect.poll(() => shownSources(page), { timeout: 20_000 }).toEqual([laterArchived]);
  await page.getByPlaceholder('Job notes...').fill(`Archived kept ${run}`);
  const kept = await save(page, /Save Changes/);
  expect(kept.res.ok(), await kept.res.text()).toBe(true);
  expect(sql(`SELECT string_agg(coalesce(source_vendor_id::text, 'crx'), ',') FROM public.job_chemicals WHERE job_id = '${job}';`)).toBe(laterArchived);
  // On another job the archived vendor is listed but cannot be picked (job 0 keeps a vendor line; case 9 moved job 1's to Customer).
  await page.goto(`/jobs/${batchJobs()[0]}`);
  await expect.poll(() => shownSources(page), { timeout: 20_000 }).toContain(OTHER_VENDOR);
  await expect(lineWithSource(page, OTHER_VENDOR).locator(`option[value="${laterArchived}"]`)).toHaveCount(0);
});

// Sol on #3353: an admin moving a fl oz line off Customer, on a product costed per gal, kept the saved $0 cost.
test('admin: moving a Customer line to CRX stock uses a valid catalog conversion', async ({ page }) => {
  setRole('admin');
  setSwitch(true);
  await signIn(page);
  await newJob(page);
  await page.getByRole('button', { name: 'Add Chemical' }).click();
  await chemRow(page, 0).getByPlaceholder('Select product...').fill(galProductName);
  await page.getByRole('option', { name: galProductName }).first().click();
  await expect(chemRow(page, 0).getByLabel('Sourced from', { exact: true })).toBeEnabled();
  await chemRow(page, 0).getByLabel('Sourced from', { exact: true }).selectOption(customerVendor);
  await field(page, 0, 'Rate/ac').fill('160');
  await chemRow(page, 0).locator('div:has(> label:text-is("Unit")) select').selectOption('fl oz');
  await chemRow(page, 0).locator('div:has(> label:text-is("Rate Unit")) select').selectOption('fl oz');
  expect((await save(page, /Save Job/)).res.ok()).toBe(true);
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/);
  const job = page.url().split('/').at(-1)!;
  expect(sql(`SELECT concat_ws('|', unit, cost_per_unit_cents, customer_supplied) FROM public.job_chemicals WHERE job_id = '${job}';`)).toBe('fl oz|0|t');

  await page.reload();
  await expect.poll(() => shownSources(page), { timeout: 20_000 }).toEqual([customerVendor]);
  await chemRow(page, 0).getByLabel('Sourced from', { exact: true }).selectOption('');
  await expect(field(page, 0, 'Cost ¢/unit')).toHaveAttribute('placeholder', 'Calculated on save');
  await field(page, 0, 'Price ¢/unit').fill('10');
  const saved = await save(page, /Save Changes/);
  expect(saved.res.ok(), await saved.res.text()).toBe(true);
  expect(saved.body.p_chemicals[0]).toMatchObject({ quantity: 1600, cost_from_catalog: true });
  expect(sql(`SELECT concat_ws('|', coalesce(source_vendor_id::text, 'crx'), cost_per_unit_cents, customer_supplied) FROM public.job_chemicals WHERE job_id = '${job}';`)).toBe('crx|5|f');
  expect(sql(`SELECT total_cost_cents FROM public.jobs WHERE id = '${job}';`)).toBe('7500');
});

test('admin: a converted catalog cost survives choosing a supplier and reopening the job', async ({ page }) => {
  test.setTimeout(150_000);
  setRole('admin');
  setSwitch(true);
  sql(`BEGIN; SET LOCAL session_replication_role = replica;
    UPDATE public.products SET current_cost = 80, rate_per_acre = 160, rate_unit = 'fl oz' WHERE id = '${galProduct}';
    COMMIT;`);
  await signIn(page);
  await newJob(page);
  await page.getByRole('button', { name: 'Add Chemical' }).click();
  await chemRow(page, 0).getByPlaceholder('Select product...').fill(galProductName);
  await page.getByRole('option', { name: galProductName }).first().click();
  await expect(field(page, 0, 'Cost ¢/unit')).toHaveAttribute('placeholder', 'Calculated on save');
  const unit = chemRow(page, 0).locator('div:has(> label:text-is("Unit")) select');
  await unit.selectOption('');
  await unit.selectOption('fl oz');
  await expect(field(page, 0, 'Cost ¢/unit')).toHaveAttribute('placeholder', 'Calculated on save');
  await chemRow(page, 0).getByLabel('Sourced from', { exact: true }).selectOption(OTHER_VENDOR);
  await expect(field(page, 0, 'Cost ¢/unit')).toHaveAttribute('placeholder', 'Calculated on save');
  await field(page, 0, 'Price ¢/unit').fill('100');
  const saved = await save(page, /Save Job/);
  expect(saved.res.ok(), await saved.res.text()).toBe(true);
  expect(saved.body.p_chemicals[0]).toMatchObject({ quantity: 1600, cost_from_catalog: true });
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/);
  const job = page.url().split('/').at(-1)!;
  expect(sql(`SELECT total_cost_cents FROM public.jobs WHERE id = '${job}';`)).toBe('100000');
  sql(`BEGIN; SET LOCAL session_replication_role = replica;
    UPDATE public.products SET current_cost = 160 WHERE id = '${galProduct}';
    COMMIT;`);
  await page.reload();
  await expect.poll(() => shownSources(page), { timeout: 20_000 }).toEqual([OTHER_VENDOR]);
  await expect(page.getByText('Total Cost: $1,000.00', { exact: true })).toBeVisible();
  const source = chemRow(page, 0).getByLabel('Sourced from', { exact: true });
  await source.selectOption(customerVendor);
  await field(page, 0, 'Price ¢/unit').fill('0');
  await source.selectOption(OTHER_VENDOR);
  await expect(field(page, 0, 'Cost ¢/unit')).toHaveAttribute('placeholder', '63 rounded');
  await expect(field(page, 0, 'Price ¢/unit')).toHaveValue('');
  await field(page, 0, 'Price ¢/unit').fill('101');
  const restored = await save(page, /Save Changes/);
  expect(restored.res.ok(), await restored.res.text()).toBe(true);
  expect(restored.body.p_chemicals[0]).not.toHaveProperty('cost_from_catalog');
  expect(sql(`SELECT total_cost_cents FROM public.jobs WHERE id = '${job}';`)).toBe('100000');

  await page.reload();
  await expect(field(page, 0, 'Cost ¢/unit')).toHaveAttribute('placeholder', '63 rounded');
  await field(page, 0, 'Cost ¢/unit').fill('63');
  const override = await save(page, /Save Changes/);
  expect(override.res.ok(), await override.res.text()).toBe(true);
  expect(override.body.p_chemicals[0]).toMatchObject({ cost_manually_entered: true, cost_per_unit_cents: 63 });
  expect(sql(`SELECT total_cost_cents FROM public.jobs WHERE id = '${job}';`)).toBe('100800');

  sql(`BEGIN; SET LOCAL session_replication_role = replica;
    UPDATE public.products SET current_cost = NULL WHERE id = '${galProduct}'; COMMIT;`);
  await page.reload();
  await expect.poll(() => shownSources(page)).toEqual([OTHER_VENDOR]);
  await page.getByRole('button', { name: 'Add Chemical' }).click();
  await chemRow(page, 1).getByPlaceholder('Select product...').fill(galProductName);
  await page.getByRole('option', { name: galProductName }).first().click();
  await chemRow(page, 1).getByLabel('Sourced from', { exact: true }).selectOption(OTHER_VENDOR);
  await expect(field(page, 1, 'Cost ¢/unit')).toHaveAttribute('placeholder', 'Calculated on save');
  await field(page, 1, 'Price ¢/unit').fill('100');
  const fromSavedSupplier = await save(page, /Save Changes/);
  expect(fromSavedSupplier.res.ok(), await fromSavedSupplier.res.text()).toBe(true);
  expect(fromSavedSupplier.body.p_chemicals[1]).toMatchObject({ id: null, cost_from_catalog: true });
  expect(sql(`SELECT total_cost_cents FROM public.jobs WHERE id = '${job}';`)).toBe('201600');
});

test('admin: changing the unit of a sub-cent catalog line asks for a replacement cost', async ({ page }) => {
  setRole('admin');
  setSwitch(true);
  sql(`BEGIN; SET LOCAL session_replication_role = replica;
    UPDATE public.products SET current_cost = .40, tier1_price = 0 WHERE id = '${galProduct}';
    COMMIT;`);
  await signIn(page);
  await newJob(page);
  await page.getByRole('button', { name: 'Add Chemical' }).click();
  await chemRow(page, 0).getByPlaceholder('Select product...').fill(galProductName);
  await page.getByRole('option', { name: galProductName }).first().click();
  expect((await save(page, /Save Job/)).res.ok()).toBe(true);
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/);
  const job = page.url().split('/').at(-1)!;
  expect(sql(`SELECT total_cost_cents FROM public.jobs WHERE id = '${job}';`)).toBe('500');
  await page.reload();
  await expect(field(page, 0, 'Cost ¢/unit')).toHaveAttribute('placeholder', '0 rounded');
  await chemRow(page, 0).locator('div:has(> label:text-is("Unit")) select').selectOption('Gal');
  await expect(field(page, 0, 'Cost ¢/unit')).toHaveValue('');
  await expect(field(page, 0, 'Cost ¢/unit')).not.toHaveAttribute('placeholder', '0 rounded');
  sql(`BEGIN; SET LOCAL session_replication_role = replica;
    UPDATE public.products SET rate_per_acre = NULL, rate_unit = NULL WHERE id = '${galProduct}';
    COMMIT;`);
});

test('admin: moving a Customer line to CRX stock asks for a missing catalog cost', async ({ page }) => {
  setRole('admin');
  setSwitch(true);
  sql(`BEGIN; SET LOCAL session_replication_role = replica;
    UPDATE public.products SET current_cost = NULL WHERE id = '${galProduct}';
    COMMIT;`);
  await signIn(page);
  const requests = saveJobRequests(page);
  await newJob(page);
  await page.getByRole('button', { name: 'Add Chemical' }).click();
  await chemRow(page, 0).getByPlaceholder('Select product...').fill(galProductName);
  await page.getByRole('option', { name: galProductName }).first().click();
  const source = chemRow(page, 0).getByLabel('Sourced from', { exact: true });
  await expect(source).toBeEnabled();
  await source.selectOption(customerVendor);
  await field(page, 0, 'Rate/ac').fill('1');
  await chemRow(page, 0).locator('div:has(> label:text-is("Unit")) select').selectOption('Gal');
  await chemRow(page, 0).locator('div:has(> label:text-is("Rate Unit")) select').selectOption('Gal');
  expect((await save(page, /Save Job/)).res.ok()).toBe(true);
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/);
  const job = page.url().split('/').at(-1)!;

  await page.reload();
  await expect.poll(() => shownSources(page), { timeout: 20_000 }).toEqual([customerVendor]);
  await source.selectOption('');
  await expect(field(page, 0, 'Cost ¢/unit')).toHaveValue('');
  await field(page, 0, 'Price ¢/unit').fill('1200');
  const sent = requests.length;
  await page.getByRole('button', { name: /Save Changes/ }).click();
  await expect(page.getByText(/its cost is blank/).first()).toBeVisible();
  expect(requests.length).toBe(sent);

  sql(`BEGIN; SET LOCAL session_replication_role = replica;
    UPDATE public.products SET current_cost = 0, inventory_unit = 'grams' WHERE id = '${galProduct}';
    COMMIT;`);
  await page.reload();
  await expect.poll(() => shownSources(page), { timeout: 20_000 }).toEqual([customerVendor]);
  await source.selectOption('');
  await expect(field(page, 0, 'Cost ¢/unit')).toHaveValue('');
  await field(page, 0, 'Price ¢/unit').fill('1200');
  await page.getByRole('button', { name: /Save Changes/ }).click();
  await expect(page.getByText(/its cost is blank/).first()).toBeVisible();
  expect(requests.length).toBe(sent);

  await field(page, 0, 'Cost ¢/unit').fill('600');
  const saved = await save(page, /Save Changes/);
  expect(saved.res.ok(), await saved.res.text()).toBe(true);
  expect(sql(`SELECT total_cost_cents FROM public.jobs WHERE id = '${job}';`)).toBe('6000');
});

test('database saves exact catalog cost and refuses unsupported conversion', () => {
  const smoke = readFileSync(new URL('../../smoke/smoke-save-job-cost-3330.sql', import.meta.url), 'utf8');
  expect(sql(smoke)).toBe('SMOKE_PASS_ROLLBACK');
});
