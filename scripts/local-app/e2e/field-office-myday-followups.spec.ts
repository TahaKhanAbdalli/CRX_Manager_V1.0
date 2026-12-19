import { randomUUID } from 'node:crypto';
import { expect, test, type Page, type Route } from '@playwright/test';
import { localSql } from './local-db';

// Office review, office Complete Job and My Day follow-ups (#3446, #3431, #3430, #3439, #3572, #3530, #3529).
// Invented data only; the local login plays admin and is put back afterwards.
const email = process.env.LOCAL_TEST_EMAIL!;
const login = email.replaceAll("'", "''");
const rpcPath = (name: string) => (url: URL) => url.pathname.endsWith(`/rpc/${name}`);

const asUser = (actor: string, sql: string) => localSql(`BEGIN;
  SELECT set_config('request.jwt.claims','{"sub":"${actor}","role":"authenticated"}',true) \\g /dev/null
  SELECT set_config('request.jwt.claim.sub','${actor}',true) \\g /dev/null
  SET LOCAL ROLE authenticated;
  ${sql}
  COMMIT;`);
const setRole = (actor: string, role: string) => localSql(`BEGIN; SET LOCAL session_replication_role = replica;
  UPDATE public.profiles SET role = '${role}' WHERE id = '${actor}'; COMMIT;`);

async function signIn(page: Page, user: string, password: string) {
  await page.goto('/login');
  await page.locator('#email').fill(user);
  await page.locator('#password').fill(password);
  await page.locator('button[type="submit"]').click();
  await expect(page).not.toHaveURL(/login/);
}

/** A batch job with two tanks (the second carries 100 gal from the first), two look-alike passes and a note-only pass. */
function makeBatchJob(actor: string, tag: string, threePasses = false) {
  const id = { customer: randomUUID(), field: randomUUID(), creekA: randomUUID(), creekB: randomUUID(), product: randomUUID(),
    rig: randomUUID(), job: randomUUID(), line: randomUUID(), tank0: randomUUID(), tank1: randomUUID(), crew: randomUUID(), member: randomUUID() };
  localSql(`BEGIN; SET LOCAL session_replication_role = replica;
    INSERT INTO public.customers(id,farm_name,is_active,assigned_tier) VALUES ('${id.customer}','Followup Farm ${tag} (invented)',true,1);
    INSERT INTO public.fields(id,customer_id,field_name,total_acres,is_active,state) VALUES
      ('${id.field}','${id.customer}','Followup Field ${tag}',40,true,'IA'),
      ('${id.creekA}','${id.customer}','Creek ${tag}',20,true,'IA'), ('${id.creekB}','${id.customer}','Creek ${tag}',35,true,'IA');
    INSERT INTO public.products(id,product_name,product_form,unit_size,inventory_unit,rate_unit,current_cost,tier1_price,tier2_price,tier3_price,is_active,is_rup)
      VALUES ('${id.product}','Followup Product ${tag}','liquid','Gal','Gal','gal',5,12,13,14,true,false);
    INSERT INTO public.vehicles(id,vehicle_name,vehicle_type,status) VALUES ('${id.rig}','Followup Rig ${tag}','ground','active');
    INSERT INTO public.ground_crews(id,name,created_by) VALUES ('${id.crew}','Followup Crew ${tag}','${actor}');
    INSERT INTO public.ground_crew_members(id,crew_id,name,is_active) VALUES ('${id.member}','${id.crew}','Ann Crew ${tag}',true);
    SET LOCAL session_replication_role = origin; COMMIT;
    INSERT INTO public.inventory(product_id,location,quantity_available,quantity_prebooked,quantity_on_order) VALUES ('${id.product}','Main Warehouse',1000,0,0);
    UPDATE public.app_settings SET setting_value='true' WHERE setting_key='field_batch_stock_enabled';
    INSERT INTO public.jobs(id,job_number,customer_id,job_date,status,applicator_id,vehicle_id,total_acres,carrier_rate_gpa,created_by,season)
      VALUES ('${id.job}','FU-${tag}','${id.customer}',current_date,'scheduled','${actor}','${id.rig}',40,6.5,'${actor}',2026);
    INSERT INTO public.job_fields(job_id,field_id,acres_to_treat,sort_order) VALUES ('${id.job}','${id.field}',40,0);
    INSERT INTO public.job_chemicals(id,job_id,product_id,quantity,unit,rate_per_acre,rate_unit,customer_supplied,cost_per_unit_cents,price_per_unit_cents,sort_order,warehouse)
      VALUES ('${id.line}','${id.job}','${id.product}',10,'gal',0.15,'gal',false,500,1200,0,'Main Warehouse');`);
  const confirm = (load: string, gallons: number, amount: number) => {
    const inputs = JSON.stringify([{ product_id: id.product, amount, unit: 'gal', job_id: id.job, job_chemical_id: id.line }]);
    asUser(actor, `SELECT public.confirm_field_load('${load}'::uuid,'${id.rig}'::uuid,'Ann Crew ${tag}',${gallons},${gallons - amount},NULL,NULL,
      ARRAY['${id.job}'::uuid],'${inputs}'::jsonb,'confirm-${load}') \\g /dev/null`);
  };
  confirm(id.tank0, 400, 10);
  confirm(id.tank1, 300, 5);
  // Display proof only: record that tank 1 holds 100 gal carried from tank 0 (a quarter of it, so 2.5 gal of product).
  localSql(`BEGIN; SET LOCAL session_replication_role = replica;
    UPDATE public.field_loads SET carried_in_from_load_id='${id.tank0}', carried_in_gallons=100 WHERE id='${id.tank1}'; COMMIT;`);
  const rev = localSql(`SELECT current_revision_id FROM public.field_loads WHERE id='${id.tank1}';`);
  const pass = (key: string, extra: Record<string, unknown>, acres = 20) => {
    const body = JSON.stringify({ applicator_id: actor, vehicle_id: id.rig, carrier_rate_gpa: 6.5,
      start_at: threePasses ? '2026-12-14T01:00:00Z' : '2026-12-08T15:00:00.000Z',
      end_at: threePasses ? '2026-12-14T02:00:00Z' : '2026-12-08T16:00:00.000Z',
      segments: [{ load_id: id.tank1, sprayed_revision_id: rev, observed_revision_id: rev, applied_acres: acres }], ...extra });
    asUser(actor, `SELECT public.save_field_work_pass('${id.job}'::uuid,'${body}'::jsonb,NULL,NULL,NULL,'${key}-${id.job}') \\g /dev/null`);
  };
  setRole(actor, 'applicator');
  pass('a', { field_id: id.field, crew_member_ids: [id.member],
    start_weather: { time: '09:00', temp_f: '70', wind_direction: 'NW', wind_mph: '5', humidity_pct: '40', source: 'manual' } });
  pass('b', { field_id: id.field, notes: 'Typed from the paper sheet' });
  if (threePasses) pass('matching', { field_id: id.field, notes: 'Typed from the paper sheet' });
  pass('c', { field_id: null, extra_field_note: 'Corner by the creek', segments: [] });
  setRole(actor, 'admin');
  return { ...id, jobNumber: `FU-${tag}` };
}

/** An ordinary (complete-at-the-end) job the office completes from Job Detail. */
function makeOfficeJob(actor: string, customer: string, tag: string, status: 'scheduled' | 'in_progress') {
  const id = { job: randomUUID(), field: randomUUID(), product: randomUUID() };
  localSql(`BEGIN; SET LOCAL session_replication_role = replica;
    INSERT INTO public.fields(id,customer_id,field_name,total_acres,is_active,state) VALUES ('${id.field}','${customer}','Office Field ${tag}',50,true,'IA');
    INSERT INTO public.products(id,product_name,product_form,unit_size,inventory_unit,rate_unit,current_cost,tier1_price,tier2_price,tier3_price,is_active,is_rup)
      VALUES ('${id.product}','Office Product ${tag}','liquid','Gal','Gal','Gal',5,12,13,14,true,false);
    INSERT INTO public.inventory(product_id,location,quantity_available,quantity_prebooked,quantity_on_order) VALUES ('${id.product}','Main Warehouse',1000,0,0);
    INSERT INTO public.jobs(id,job_number,customer_id,job_date,status,applicator_id,total_acres,created_by,season,stock_path)
      VALUES ('${id.job}','OF-${tag}','${customer}',current_date,'${status}','${actor}',50,'${actor}',2026,'at_completion');
    INSERT INTO public.job_fields(job_id,field_id,acres_to_treat,sort_order) VALUES ('${id.job}','${id.field}',50,0);
    INSERT INTO public.job_chemicals(job_id,product_id,quantity,unit,rate_per_acre,rate_unit,customer_supplied,cost_per_unit_cents,price_per_unit_cents,sort_order,warehouse)
      VALUES ('${id.job}','${id.product}',50,'Gal',1,'Gal',false,500,1200,0,'Main Warehouse');
    COMMIT;`);
  return { ...id, jobNumber: `OF-${tag}` };
}

test('field review compares three passes, holds unknown mix and preserves End unsprayed (#3728)', async ({ page }) => {
  test.setTimeout(240_000);
  const actor = localSql(`SELECT id FROM public.profiles WHERE email = '${login}' AND role = 'admin';`);
  const original = localSql("SELECT setting_value FROM public.app_settings WHERE setting_key='field_batch_stock_enabled';");
  const tag = randomUUID().slice(0, 6);
  try {
    const batch = makeBatchJob(actor, tag, true);
    await signIn(page, email, process.env.LOCAL_TEST_PASSWORD!);
    await page.goto(`/jobs/${batch.job}`);
    const panel = page.getByRole('region', { name: 'Field work review' });
    await expect(panel.getByText('Possible duplicate')).toHaveCount(3);
    await expect(panel.getByRole('button', { name: /^Keep pass Followup Field/ })).toHaveCount(3);
    await expect(panel.getByText(/Matches pass \d/)).toHaveCount(2);
    await panel.screenshot({ path: test.info().outputPath('three-passes.png') });

    // Only the source tank is missing from the office read.
    await page.route('**/rest/v1/field_loads?*', async (route) => {
      const response = await route.fetch();
      const rows = await response.json();
      await route.fulfill({ response, json: rows.filter((row: { id: string }) => row.id !== batch.tank0) });
    });
    await page.reload();
    await expect(panel.getByText(/its products could not be read/)).toHaveCount(3);
    await expect(panel.getByRole('button', { name: /^(Keep|Remove) pass Followup Field/ })).toHaveCount(0);
    await page.unroute('**/rest/v1/field_loads?*');

    const unsprayed = randomUUID();
    localSql(`BEGIN; SET LOCAL session_replication_role = replica;
      INSERT INTO public.jobs(id,job_number,customer_id,job_date,status,created_by,season,stock_path,total_acres)
        VALUES ('${unsprayed}','EMPTY-${tag}','${batch.customer}',current_date,'in_progress','${actor}',2026,'batch',40);
      INSERT INTO public.field_load_jobs(load_id,job_id) VALUES ('${batch.tank1}','${unsprayed}');
      INSERT INTO public.field_load_inputs(load_id,revision_id,product_id,product_name,input_amount,input_unit,stock_amount,stock_unit)
        SELECT id,current_revision_id,'${batch.product}','Extra line ' || n,1,'gal',1,'Gal'
        FROM public.field_loads CROSS JOIN generate_series(1,1000) n WHERE id='${batch.tank0}';
      COMMIT;`);
    await page.reload();
    // UUID order is random, so any individual input can be on the first page.
    await expect.poll(async () => (await panel.innerText()).match(/Extra line \d+ /g)?.length).toBe(3000);
    await page.goto(`/jobs/${unsprayed}`);
    await expect(panel.getByRole('button', { name: 'End unsprayed' })).toBeEnabled();
    await panel.screenshot({ path: test.info().outputPath('unsprayed.png') });
    await panel.getByRole('button', { name: 'End unsprayed' }).click();
    await page.locator('#reason-modal-textarea').fill('Rain stopped work before spraying');
    await page.getByRole('dialog').getByRole('button', { name: 'End unsprayed' }).click();
    await expect.poll(() => localSql(`SELECT status FROM public.jobs WHERE id='${unsprayed}' AND field_ended_unsprayed_at IS NOT NULL;`)).toBe('completed');
    expect(localSql(`SELECT count(*) FROM public.application_records WHERE source_id='${unsprayed}';`)).toBe('0');
    await checkLogbookDate(page, batch.job);
  } finally {
    setRole(actor, 'admin');
    localSql(`UPDATE public.app_settings SET setting_value='${original.replaceAll("'", "''")}' WHERE setting_key='field_batch_stock_enabled';`);
  }
});

async function checkLogbookDate(page: Page, job: string) {
  // Use the date save_field_work_pass stored for the after-midnight UTC start, even if the database day differs.
  const saved = localSql(`SELECT DISTINCT spray_date FROM public.job_applied_records WHERE job_id='${job}';`);
  expect(saved).toBe('2026-12-13');
  const customer = randomUUID();
  const field = randomUUID();
  const tag = customer.slice(0, 8);
  const date = localSql(`BEGIN; SET LOCAL session_replication_role = replica;
    INSERT INTO public.customers(id,farm_name,is_active,assigned_tier) VALUES ('${customer}','Logbook Farm ${tag}',true,1);
    INSERT INTO public.fields(id,customer_id,field_name,total_acres,is_active,state)
      VALUES ('${field}','${customer}','Logbook Field ${tag}',40,true,'IA');
    INSERT INTO public.application_records(record_number,source_type,source_id,customer_id,field_id,application_date,total_volume,total_volume_unit)
      VALUES ('LB-${tag}','job',gen_random_uuid(),'${customer}','${field}',
        '${saved}',0,'gal'),
        ('NEXT-${tag}','job',gen_random_uuid(),'${customer}','${field}','2026-12-14',99,'gal');
    COMMIT;
    SELECT application_date FROM public.application_records WHERE record_number='LB-${tag}';`);
  expect(date).toBe(saved);
  await page.goto('/reports');
  await page.getByRole('button', { name: 'Application Logbook' }).click();
  await page.getByLabel('Select customer').selectOption(customer);
  await page.getByLabel('Report start date').fill(date);
  const rows = page.getByRole('row').filter({ hasText: `Logbook Field ${tag}` });
  await page.getByLabel('Report end date').fill('2026-12-14');
  await expect(rows).toHaveCount(2);
  await page.getByLabel('Report end date').fill(date);
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('0 gal');
}

test('typing the next crew member while the first saves keeps both names (#3729)', async ({ page }) => {
  const tag = randomUUID().slice(0, 8);
  const first = `Ann ${tag}`;
  const next = `Bea ${tag}`;
  localSql(`INSERT INTO public.ground_crews(name,created_by) SELECT 'Team ${tag}',id FROM public.profiles WHERE email='${login}';`);
  await signIn(page, email, process.env.LOCAL_TEST_PASSWORD!);
  await page.goto('/jobs');
  const openCrew = async () => {
    await page.getByRole('button', { name: 'Crews', exact: true }).click();
    await page.getByLabel(`Crew name for Team ${tag}`).locator('..').getByRole('button', { name: 'Members' }).click();
  };
  await openCrew();
  const input = page.getByLabel('New member name');
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await expect(page.getByText('No members yet.')).toBeVisible();
  await page.route('**/rest/v1/ground_crew_members?*', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await input.fill(first);
  await input.press('Enter');
  await input.fill(next);
  release();
  await expect(page.getByText(first, { exact: true })).toBeVisible();
  await expect(input).toHaveValue(next);
  await input.press('Enter');
  await expect(page.getByText(next, { exact: true })).toBeVisible();
  await expect(input).toHaveValue('');
  await page.reload();
  await openCrew();
  for (const name of [first, next]) await expect(page.getByText(name, { exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('crew-reloaded.png') });
});

test('office review and Complete Job follow-ups', async ({ page }) => {
  test.setTimeout(240_000);
  const startRole = localSql(`SELECT role FROM public.profiles WHERE email = '${login}';`);
  const actor = localSql(`SELECT id FROM public.profiles WHERE email = '${login}';`);
  const batchSwitch = localSql(`SELECT setting_value FROM public.app_settings WHERE setting_key='field_batch_stock_enabled';`);
  const shots = test.info().outputPath();
  try {
    // Inside try, so the finally block always puts the role back (Luna r2).
    setRole(actor, 'admin');
    const tag = randomUUID().slice(0, 6).toUpperCase();
    const batch = makeBatchJob(actor, tag);
    await signIn(page, email, process.env.LOCAL_TEST_PASSWORD!);

    // ---- #3446 / #3431: office review cards ----
    await page.goto(`/jobs/${batch.job}`);
    const panel = page.locator('section', { has: page.getByRole('heading', { name: 'Field work review' }) });
    await expect(panel.getByText('Possible duplicate')).toHaveCount(2);
    const withWeather = panel.getByRole('listitem').filter({ hasText: `Crew: Ann Crew ${tag}` });
    await expect(withWeather.getByText(/^Weather: start 09:00: 70°F, wind NW 5 mph, 40% humidity/)).toBeVisible();
    const paper = panel.getByRole('listitem').filter({ hasText: 'Typed from the paper sheet' });
    await expect(paper.getByText('Weather: none recorded')).toBeVisible();
    await expect(paper.getByText('Crew: none')).toBeVisible();
    await expect(panel.getByText(/^Differs from the other pass on this field and day in: weather, crew, note\.$/)).toHaveCount(2);
    // Tank 1: 300 gal mixed + 100 gal carried = 400 gal, holding a quarter of tank 0's 10 gal.
    await expect(withWeather.getByText(new RegExp(`400 gal: Followup Product ${tag} 5 gal; carried in from an earlier tank: 100 gal holding Followup Product ${tag} 2\\.5 Gal$`)))
      .toBeVisible();
    await panel.screenshot({ path: `${shots}/1-review-cards.png` });

    // ---- #3430: the link picker tells the two "Creek" fields apart by acres ----
    await panel.getByRole('button', { name: /^Link pass Note only: Corner by the creek/ }).click();
    const field = page.getByLabel('Field');
    await expect(field.locator('option', { hasText: /\(extra, 20 ac\)$/ })).toHaveCount(1);
    await expect(field.locator('option', { hasText: /\(extra, 35 ac\)$/ })).toHaveCount(1);
    await expect(field.locator('option', { hasText: `Creek ${tag}` })).toHaveCount(2);
    await page.screenshot({ path: `${shots}/2-link-picker.png` });
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();

    // ---- #3439: lost reply, locked while saving, Cancel keeps entries ----
    const first = makeOfficeJob(actor, batch.customer, `${tag}A`, 'scheduled');
    const starts: string[] = [];
    page.on('request', (r) => { if (rpcPath('start_job')(new URL(r.url()))) starts.push(r.url()); });
    let lose = true;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route(rpcPath('complete_job'), async (route: Route) => {
      if (!lose) return route.continue();
      lose = false;
      await held;
      await route.fetch(); // the database commits ...
      await route.abort('failed'); // ... and the reply is lost
    });
    await page.goto(`/jobs/${first.job}`);
    await page.getByRole('button', { name: /Complete Job/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Complete Job' });
    await dialog.getByLabel('Wind Speed (mph)').fill('7');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: /Complete Job/ }).click();
    await expect(dialog.getByText('These are the entries from your last try. Check them before completing.')).toBeVisible();
    await expect(dialog.getByLabel('Wind Speed (mph)')).toHaveValue('7');
    await dialog.getByLabel('Actual Gallons Applied').fill('0');
    await dialog.getByRole('button', { name: /Complete Job/ }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: /Complete Job/ }).click();
    await expect(dialog.getByLabel('Wind Speed (mph)')).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();
    await dialog.screenshot({ path: `${shots}/3-complete-locked-while-saving.png` });
    release();
    await expect.poll(() => localSql(`SELECT status FROM public.jobs WHERE id='${first.job}';`)).toBe('completed');
    await expect(dialog.getByLabel('Wind Speed (mph)')).toBeEnabled();
    // The screen still says scheduled; the retry asks the database and replays the saved completion without a second Start.
    await dialog.getByRole('button', { name: /Complete Job/ }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: /Complete Job/ }).click();
    await expect(page.getByText(/Job completed! Application record/)).toBeVisible();
    expect(starts).toHaveLength(1);
    expect(localSql(`SELECT count(*) FROM public.application_records WHERE source_type='job' AND source_id='${first.job}';`)).toBe('1');
    expect(localSql(`SELECT count(*) FROM public.inventory_transactions WHERE job_id='${first.job}';`)).toBe('1');
  } finally {
    setRole(actor, startRole);
    localSql(`UPDATE public.app_settings SET setting_value='${batchSwitch.replaceAll("'", "''")}' WHERE setting_key='field_batch_stock_enabled';`);
  }
});

test('My Day: details refresh, separate Start keys, a late completion reply', async ({ page }) => {
  test.setTimeout(180_000);
  const [crew, customer] = [randomUUID(), randomUUID()];
  const tag = crew.slice(0, 6).toUpperCase();
  const crewEmail = `myday-${tag.toLowerCase()}@fixture.example.test`;
  const password = randomUUID();
  const shots = test.info().outputPath();
  const jobs = [randomUUID(), randomUUID()].map((job, i) => ({ job, jobField: randomUUID(), field: randomUUID(), product: randomUUID(), jobNumber: `MD-${tag}-${i + 1}` }));
  localSql(`BEGIN; SET LOCAL session_replication_role = replica;
    INSERT INTO auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
      confirmation_token, recovery_token, email_change, email_change_token_new, email_change_token_current,
      reauthentication_token, phone_change, phone_change_token, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    SELECT '${crew}', instance_id, 'authenticated', 'authenticated', '${crewEmail}',
      extensions.crypt('${password}', extensions.gen_salt('bf')), now(), '', '', '', '', '', '', '', '',
      '{"provider":"email","providers":["email"]}'::jsonb, '{"full_name":"Invented Applicator ${tag}"}'::jsonb, now(), now()
    FROM auth.users ORDER BY created_at LIMIT 1;
    INSERT INTO auth.identities (id, provider_id, user_id, identity_data, provider, created_at, updated_at)
    SELECT gen_random_uuid(), id::text, id, jsonb_build_object('sub', id, 'email', email, 'email_verified', true),
      'email', now(), now() FROM auth.users WHERE id = '${crew}';
    INSERT INTO public.profiles (id, email, full_name, role, is_active) VALUES ('${crew}', '${crewEmail}', 'Invented Applicator ${tag}', 'applicator', true);
    INSERT INTO public.profile_public_directory (id, full_name, role, is_active) VALUES ('${crew}', 'Invented Applicator ${tag}', 'applicator', true);
    INSERT INTO public.customers (id, farm_name, assigned_tier) VALUES ('${customer}', 'Invented My Day Farm ${tag}', 1);
    ${jobs.map((j) => `
    INSERT INTO public.jobs (id, job_number, customer_id, job_date, status, applicator_id, total_acres, stock_path, created_by)
      VALUES ('${j.job}', '${j.jobNumber}', '${customer}', (now() AT TIME ZONE 'America/Chicago')::date, 'scheduled', '${crew}', 40, 'at_completion', '${crew}');
    INSERT INTO public.fields (id, customer_id, field_name, total_acres) VALUES ('${j.field}', '${customer}', 'My Day Field ${j.jobNumber}', 40);
    INSERT INTO public.job_fields (id, job_id, field_id, acres_to_treat, sort_order) VALUES ('${j.jobField}', '${j.job}', '${j.field}', 40, 0);
    INSERT INTO public.job_location_dispatches (job_id, job_field_id, applicator_id, dispatch_status) VALUES ('${j.job}', '${j.jobField}', '${crew}', 'dispatched');
    INSERT INTO public.products (id, product_name, sku, product_form, inventory_unit, unit_size, rate_unit, container_unit,
      rate_per_acre, current_cost, tier1_price, tier2_price, tier3_price, pricing_version, is_active)
      VALUES ('${j.product}', 'My Day Chemical ${j.jobNumber}', 'MD-${j.job.slice(0, 8)}', 'liquid', 'Gal', 'Gal', 'Gal', 'Gal', 1, 5, 15, 15, 15, 1, true);
    INSERT INTO public.inventory (product_id, location, unit_size, quantity_available, quantity_prebooked, quantity_on_order)
      VALUES ('${j.product}', 'Main Warehouse', 'Gal', 1000, 0, 0);
    INSERT INTO public.job_chemicals (job_id, product_id, quantity, unit, rate_per_acre, rate_unit, price_per_unit_cents, cost_per_unit_cents, sort_order, customer_supplied)
      VALUES ('${j.job}', '${j.product}', 40, 'Gal', 1, 'Gal', 1500, 500, 0, false);`).join('')}
    COMMIT;`);
  const [one, two] = jobs;

  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, crewEmail, password);
  await page.goto('/field');
  const card = (j: typeof one) => page.locator('div.bg-white', { has: page.getByRole('button', { name: new RegExp(j.jobNumber) }) }).last();

  // ---- #3572: an office rate change shows after Reload my jobs ----
  await page.getByRole('button', { name: new RegExp(one.jobNumber) }).click();
  await expect(card(one).getByText('1 Gal/ac')).toBeVisible();
  localSql(`UPDATE public.job_chemicals SET rate_per_acre = 2 WHERE job_id = '${one.job}'; UPDATE public.jobs SET updated_at = now() WHERE id = '${one.job}';`);
  await page.getByRole('button', { name: 'Reload my jobs' }).click();
  await expect(card(one).getByText('2 Gal/ac')).toBeVisible();
  await card(one).screenshot({ path: `${shots}/5-myday-refreshed-rate.png` });

  // ---- #3530: Start on job 1 commits but loses its reply; job 2 still starts, with its own key (Sol r2: a retry of job 1
  // replaying its key is proven by FieldView.queuedCompletion.test.tsx, not here) ----
  const startKeys: { job: string; key: string }[] = [];
  let loseStart = true;
  let lostStartReply = '';
  await page.route(rpcPath('start_job'), async (route: Route) => {
    const body = route.request().postDataJSON();
    startKeys.push({ job: body.p_job_id, key: body.p_idempotency_key });
    if (!loseStart) return route.continue();
    loseStart = false;
    const answered = await route.fetch();
    lostStartReply = `${answered.status()} ${await answered.text()}`;
    await route.abort('failed');
  });
  const start = async (j: typeof one) => {
    await card(j).getByRole('button', { name: /Start Job/ }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Start Job' }).click();
  };
  await start(one);
  await expect.poll(() => localSql(`SELECT status FROM public.jobs WHERE id='${one.job}';`), { message: lostStartReply }).toBe('in_progress');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
  await start(two);
  await expect(page.getByText(`Job ${two.jobNumber} started`)).toBeVisible();
  expect(localSql(`SELECT status FROM public.jobs WHERE id='${two.job}';`)).toBe('in_progress');
  expect(startKeys[1].key).not.toBe(startKeys[0].key);

  // ---- #3529: a late completion reply on job 2 while its form is reopened ----
  // What the browser can see: the reply lands once, with stock taken once. The reopened form's draft cannot be checked
  // here because a completed job hides its form; FieldView.queuedCompletion.test.tsx proves the draft is kept (Sol r1).
  let releaseComplete!: () => void;
  const completeHeld = new Promise<void>((resolve) => { releaseComplete = resolve; });
  await page.route(rpcPath('complete_job'), async (route: Route) => { await completeHeld; await route.continue(); });
  const formHeading = card(two).getByRole('heading', { name: 'Complete Job' });
  await card(two).getByRole('button', { name: 'Complete Job', exact: true }).click();
  await expect(formHeading).toBeVisible();
  await card(two).getByRole('button', { name: 'Complete Job', exact: true }).last().click();
  await page.getByRole('alertdialog', { name: 'Complete this job?' }).getByRole('button', { name: 'Complete', exact: true }).click();
  await card(two).getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(formHeading).toHaveCount(0);
  await card(two).getByRole('button', { name: 'Complete Job', exact: true }).click();
  await expect(formHeading).toBeVisible();
  await card(two).getByRole('spinbutton', { name: `My Day Field ${two.jobNumber}` }).fill('33');
  releaseComplete();
  await expect(page.getByText(new RegExp(`Job ${two.jobNumber} completed`))).toBeVisible();
  expect(localSql(`SELECT status FROM public.jobs WHERE id='${two.job}';`)).toBe('completed');
  expect(localSql(`SELECT count(*) FROM public.inventory_transactions WHERE job_id='${two.job}';`)).toBe('1');
  await page.screenshot({ path: `${shots}/6-myday-after-late-reply.png`, fullPage: true });
});
