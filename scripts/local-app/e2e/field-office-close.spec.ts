import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { localSql } from './local-db';

// Field office close screen (milestone 1): on a batch job with a confirmed tank and logged passes, the office reviews the
// passes in Job Detail and closes the job. Stock leaves once, at the tank confirm; close takes none. An admin closes one job
// (removing a duplicate pass), a sales rep closes another (keeping it), and an applicator gets no panel and is refused
// by the database. Invented data only; the local login plays each role and is put back afterwards.
const email = process.env.LOCAL_TEST_EMAIL!;
const login = email.replaceAll("'", "''");

const asUser = (actor: string, sql: string) => localSql(`BEGIN;
  SELECT set_config('request.jwt.claims','{"sub":"${actor}","role":"authenticated"}',true) \\g /dev/null
  SELECT set_config('request.jwt.claim.sub','${actor}',true) \\g /dev/null
  SET LOCAL ROLE authenticated;
  ${sql}
  COMMIT;`);
const setRole = (actor: string, role: string) => localSql(`BEGIN; SET LOCAL session_replication_role = replica;
  UPDATE public.profiles SET role = '${role}' WHERE id = '${actor}'; COMMIT;`);

interface Setup { job: string; jobNumber: string; load: string; product: string; fieldA: string; fieldB: string; rig: string }

/** A batch job on two fields (A 40 ac, B 30 ac), one confirmed 400 gal tank, and three passes: A 40 ac, B 20 ac with
 *  10 ac reported left, and a second A 40 ac on the same day (a possible duplicate). The tank ran dry. */
function makeJob(actor: string, tag: string): Setup {
  const id = { customer: randomUUID(), fieldA: randomUUID(), fieldB: randomUUID(), product: randomUUID(), rig: randomUUID(),
    job: randomUUID(), line: randomUUID(), load: randomUUID(), crew: randomUUID() };
  const jobNumber = `OC-${tag}`;
  localSql(`BEGIN; SET LOCAL session_replication_role = replica;
    INSERT INTO public.customers(id,farm_name,is_active,assigned_tier) VALUES ('${id.customer}','Close Test Farm ${tag} (invented)',true,1);
    INSERT INTO public.fields(id,customer_id,field_name,total_acres,is_active,state) VALUES
      ('${id.fieldA}','${id.customer}','Close Field A ${tag}',40,true,'IA'), ('${id.fieldB}','${id.customer}','Close Field B ${tag}',30,true,'IA');
    INSERT INTO public.products(id,product_name,product_form,unit_size,inventory_unit,rate_unit,current_cost,tier1_price,tier2_price,tier3_price,is_active,is_rup)
      VALUES ('${id.product}','Close Test Product ${tag}','liquid','Gal','Gal','gal',5,12,13,14,true,false);
    INSERT INTO public.vehicles(id,vehicle_name,vehicle_type,status) VALUES ('${id.rig}','Close Test Rig ${tag}','ground','active');
    INSERT INTO public.ground_crews(id,name,created_by) VALUES ('${id.crew}','Close Test Crew ${tag}','${actor}');
    INSERT INTO public.ground_crew_members(crew_id,name,is_active) VALUES ('${id.crew}','Close Test Mixer ${tag}',true);
    SET LOCAL session_replication_role = origin; COMMIT;
    INSERT INTO public.inventory(product_id,location,quantity_available,quantity_prebooked,quantity_on_order) VALUES ('${id.product}','Main Warehouse',1000,0,0);
    UPDATE public.app_settings SET setting_value='true' WHERE setting_key='field_batch_stock_enabled';
    INSERT INTO public.jobs(id,job_number,customer_id,job_date,status,applicator_id,vehicle_id,total_acres,carrier_rate_gpa,created_by,season)
      VALUES ('${id.job}','${jobNumber}','${id.customer}',current_date,'scheduled','${actor}','${id.rig}',70,6.5,'${actor}',2026);
    INSERT INTO public.job_fields(job_id,field_id,acres_to_treat,sort_order) VALUES ('${id.job}','${id.fieldA}',40,0),('${id.job}','${id.fieldB}',30,1);
    INSERT INTO public.job_chemicals(id,job_id,product_id,quantity,unit,rate_per_acre,rate_unit,customer_supplied,cost_per_unit_cents,price_per_unit_cents,sort_order,warehouse)
      VALUES ('${id.line}','${id.job}','${id.product}',10,'gal',0.15,'gal',false,500,1200,0,'Main Warehouse');`);
  expect(localSql(`SELECT stock_path FROM public.jobs WHERE id='${id.job}';`)).toBe('batch');
  const inputs = JSON.stringify([{ product_id: id.product, amount: 10, unit: 'gal', job_id: id.job, job_chemical_id: id.line }]);
  asUser(actor, `SELECT public.confirm_field_load('${id.load}'::uuid,'${id.rig}'::uuid,'Close Test Mixer ${tag}',400,390,NULL,NULL,
    ARRAY['${id.job}'::uuid],'${inputs}'::jsonb,'confirm-${id.load}') \\g /dev/null`);
  const rev = localSql(`SELECT current_revision_id FROM public.field_loads WHERE id='${id.load}';`);
  const pass = (key: string, field: string, acres: number, hour: number, extra: Record<string, unknown> = {}, finished = false) => {
    const body = JSON.stringify({ field_id: field, applicator_id: actor, vehicle_id: id.rig, carrier_rate_gpa: 6.5,
      start_at: new Date(Date.UTC(2026, 11, 8, hour)).toISOString(), end_at: new Date(Date.UTC(2026, 11, 8, hour + 1)).toISOString(),
      segments: [{ load_id: id.load, sprayed_revision_id: rev, observed_revision_id: rev, applied_acres: acres }], ...extra });
    const gauge = finished ? `'${JSON.stringify({ load_id: id.load, observed_revision_id: rev, leftover_gallons: 0, disposition: 'ran_dry' })}'::jsonb` : 'NULL';
    asUser(actor, `SELECT public.save_field_work_pass('${id.job}'::uuid,'${body}'::jsonb,NULL,NULL,${gauge},'${key}-${id.job}') \\g /dev/null`);
  };
  // The crew logs the passes: the local login plays the job's applicator for these saves, then goes back to admin.
  setRole(actor, 'applicator');
  pass('a', id.fieldA, 40, 15);
  pass('b', id.fieldB, 20, 17, { acres_left: 10, resume_note: 'Too wet by the creek' });
  pass('dup', id.fieldA, 40, 19, { notes: 'Typed from the paper sheet' }, true);
  asUser(actor, `SELECT public.set_field_job_done('${id.job}'::uuid,true,'done-${id.job}') \\g /dev/null`);
  setRole(actor, 'admin');
  return { job: id.job, jobNumber, load: id.load, product: id.product, fieldA: id.fieldA, fieldB: id.fieldB, rig: id.rig };
}

const stock = (s: Setup) => localSql(`SELECT (SELECT quantity_available FROM public.inventory WHERE product_id='${s.product}')::text || '|' ||
  (SELECT count(*) FROM public.inventory_transactions WHERE field_load_id='${s.load}')::text;`);

async function closeAcresOnB(page: Page, panel: ReturnType<Page['locator']>, tag: string) {
  await panel.getByRole('button', { name: `Close remaining acres on Close Field B ${tag}` }).click();
  await expect(page.getByLabel('Acres to close')).toHaveValue('10');
  await page.getByLabel('Reason').fill('Too wet by the creek; not spraying this season');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Acres closed.')).toBeVisible();
}

async function closeJob(page: Page, panel: ReturnType<Page['locator']>) {
  await expect(panel.getByRole('button', { name: 'Close job' })).toBeEnabled();
  await panel.getByRole('button', { name: 'Close job' }).click();
  await expect(page.getByText(/2 passes, 60 ac sprayed.*The crew marked this job done/)).toBeVisible();
  const closed = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith('/rpc/close_field_job'));
  await page.getByRole('button', { name: 'Close job' }).last().click();
  expect((await closed).ok()).toBe(true);
  await expect(page.getByText('Job closed. Spray records written.')).toBeVisible();
  await expect(panel.locator('span', { hasText: /^Closed$/ })).toBeVisible();
}

test('the office reviews and closes a batch job; stock leaves once; an applicator cannot close', async ({ page }) => {
  test.setTimeout(240_000);
  const startRole = localSql(`SELECT role FROM public.profiles WHERE email = '${login}';`);
  setRole(localSql(`SELECT id FROM public.profiles WHERE email = '${login}';`), 'admin');
  const actor = localSql(`SELECT id FROM public.profiles WHERE email = '${login}' AND role = 'admin';`);
  expect(actor).toMatch(/^[0-9a-f-]{36}$/);
  const batchSwitch = localSql(`SELECT setting_value FROM public.app_settings WHERE setting_key='field_batch_stock_enabled';`);
  const shots = test.info().outputPath();
  try {
    const tag1 = randomUUID().slice(0, 6).toUpperCase();
    const tag2 = randomUUID().slice(0, 6).toUpperCase();
    const one = makeJob(actor, tag1);
    const two = makeJob(actor, tag2);
    const afterConfirm = [stock(one), stock(two)];
    // The tank took 10 gal once: 1000 on the shelf, 990 after the confirm, one stock movement.
    expect(afterConfirm).toEqual(['990|1', '990|1']);

    await page.goto('/login');
    await page.locator('#email').fill(email);
    await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
    await page.locator('button[type="submit"]').click();
    await expect(page).not.toHaveURL(/login/);

    // ---- Admin, job one ----
    await page.goto(`/jobs/${one.job}`);
    const panel = page.locator('section', { has: page.getByRole('heading', { name: 'Field work review' }) });
    await expect(panel).toBeVisible();
    await expect(panel.getByText('Ready for review')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Complete Job' })).toHaveCount(0);
    // Acres per field: A planned 40, sprayed 80 (two passes); B planned 30, sprayed 20, crew says 10 left.
    const rowA = panel.getByRole('row', { name: new RegExp(`Close Field A ${tag1}`) });
    const rowB = panel.getByRole('row', { name: new RegExp(`Close Field B ${tag1}`) });
    await expect(rowA).toContainText('80 ac');
    for (const [nth, text] of [[0, '30 ac'], [1, '20 ac'], [2, '0 ac'], [3, '10 ac'], [4, '10 ac']] as const) {
      await expect(rowB.getByRole('cell').nth(nth)).toHaveText(text);
    }
    await expect(panel.getByText('Possible duplicate')).toHaveCount(2);
    await expect(panel.getByText('Reported acres remain open.')).toBeVisible();
    await expect(panel.getByText('A pass may duplicate another on the same field and date: keep or remove it first.')).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Close job' })).toBeDisabled();
    await panel.screenshot({ path: `${shots}/1-admin-before-review.png` });

    // Remove the paper-sheet copy with a reason; A drops back to 40 ac sprayed.
    const dup = panel.getByRole('listitem').filter({ hasText: 'Typed from the paper sheet' });
    await dup.getByRole('button', { name: /^Remove pass / }).click();
    await page.getByPlaceholder('Reason (required)').fill('Same pass typed twice from the paper sheet');
    await page.getByRole('button', { name: 'Remove pass', exact: true }).click();
    await expect(page.getByText('Pass removed.')).toBeVisible();
    await expect(dup.getByText('Removed: Same pass typed twice from the paper sheet')).toBeVisible();
    await expect(rowA).toContainText('40 ac');
    await expect(panel.getByText('Possible duplicate')).toHaveCount(0);

    await closeAcresOnB(page, panel, tag1);
    await expect(rowB.getByRole('cell').nth(2)).toHaveText('10 ac');
    await expect(rowB.getByRole('cell').nth(3)).toHaveText('0 ac');
    await expect(panel.getByText('Before this job can close:')).toHaveCount(0);
    await panel.screenshot({ path: `${shots}/2-admin-ready-to-close.png` });

    await closeJob(page, panel);
    await page.reload();
    await expect(panel.locator('span', { hasText: /^Closed$/ })).toBeVisible();
    await expect(panel.getByRole('button', { name: /^(Keep|Remove) pass/ })).toHaveCount(0);
    await panel.screenshot({ path: `${shots}/3-admin-closed.png` });
    // One legal record per active pass with acres (the removed copy files none); stock unchanged by the close.
    expect(localSql(`SELECT status FROM public.jobs WHERE id='${one.job}';`)).toBe('completed');
    expect(localSql(`SELECT count(*) FROM public.application_records ar JOIN public.job_applied_records r ON r.id=ar.job_applied_record_id
      WHERE r.job_id='${one.job}';`)).toBe('2');
    expect(stock(one)).toBe(afterConfirm[0]);

    // ---- Applicator, job two: no review panel, and the database refuses a close ----
    setRole(actor, 'applicator');
    await page.goto(`/jobs/${two.job}`);
    await expect(page.getByRole('heading', { name: two.jobNumber })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Field work review' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Close job' })).toHaveCount(0);
    await page.screenshot({ path: `${shots}/4-applicator-no-panel.png`, fullPage: true });
    expect(() => asUser(actor, `SELECT public.close_field_job('${two.job}'::uuid,'applicator-close-${two.job}') \\g /dev/null`))
      .toThrow(/FIELD_WORK_OFFICE_ONLY/);
    expect(localSql(`SELECT status FROM public.jobs WHERE id='${two.job}';`)).toBe('in_progress');

    // ---- Sales rep (Jobs allowed), job two: keeps the phone pass on A, removes the paper copy, closes B's acres, closes ----
    setRole(actor, 'sales_rep');
    await page.reload();
    await expect(panel).toBeVisible();
    const first = panel.getByRole('listitem').filter({ hasText: `Close Field A ${tag2}` }).filter({ hasNotText: 'Typed from the paper sheet' });
    await first.getByRole('button', { name: /^Keep pass / }).click();
    await expect(page.getByText('Pass kept.')).toBeVisible();
    await expect(first.getByText('Kept')).toBeVisible();
    const repDup = panel.getByRole('listitem').filter({ hasText: 'Typed from the paper sheet' });
    await repDup.getByRole('button', { name: /^Remove pass / }).click();
    await page.getByPlaceholder('Reason (required)').fill('Typed twice');
    await page.getByRole('button', { name: 'Remove pass', exact: true }).click();
    await expect(page.getByText('Pass removed.')).toBeVisible();
    await closeAcresOnB(page, panel, tag2);
    await closeJob(page, panel);
    await panel.screenshot({ path: `${shots}/5-sales-rep-closed.png` });
    expect(localSql(`SELECT status FROM public.jobs WHERE id='${two.job}';`)).toBe('completed');
    expect(stock(two)).toBe(afterConfirm[1]);

    // Retrying the same close (same key) returns the saved result and files nothing more.
    const key = localSql(`SELECT idempotency_key FROM public.idempotency_keys WHERE operation='close_field_job' AND result->>'job_id'='${two.job}';`);
    asUser(actor, `SELECT public.close_field_job('${two.job}'::uuid,'${key}') \\g /dev/null`);
    expect(localSql(`SELECT count(*) FROM public.application_records ar JOIN public.job_applied_records r ON r.id=ar.job_applied_record_id
      WHERE r.job_id='${two.job}';`)).toBe('2');
  } finally {
    setRole(actor, startRole);
    localSql(`UPDATE public.app_settings SET setting_value='${batchSwitch.replaceAll("'", "''")}' WHERE setting_key='field_batch_stock_enabled';`);
  }
});
