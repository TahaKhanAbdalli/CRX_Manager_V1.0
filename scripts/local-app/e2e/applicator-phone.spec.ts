import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { forgetBatchSwitch, rememberBatchSwitch, removeApplicatorPhoneTestRows, restoreLocalAdmin } from './applicator-phone-cleanup';
import { localSql } from './local-db';

// #2620: an applicator saves a field pass from the phone on a batch job with a confirmed tank load, answers the
// field's restricted-use question (#3145's reader), records the gauge, and marks the job ready for review.
// Invented data only, removed afterwards (#3296); the local admin login plays the applicator and is put back afterwards.
// After a killed run: node scripts/local-app/walkthrough.mjs test applicator-phone-restore.spec.ts
test('applicator phone saves a pass, keeps it after reload, and marks the job ready', async ({ page }) => {
  test.setTimeout(180_000);
  const email = process.env.LOCAL_TEST_EMAIL!;
  const login = email.replaceAll("'", "''");
  restoreLocalAdmin(email);
  const actor = localSql(`SELECT id FROM public.profiles WHERE email = '${login}' AND role = 'admin';`);
  expect(actor).toMatch(/^[0-9a-f-]{36}$/);

  const id = { customer: randomUUID(), field: randomUUID(), prompt: randomUUID(), product: randomUUID(), rig: randomUUID(),
    job: randomUUID(), line: randomUUID(), load: randomUUID(), crew: randomUUID() };
  const tag = id.job.slice(0, 6).toUpperCase();
  const jobNumber = `AP-${tag}`;
  const fieldName = `Phone Test Field ${tag}`;
  const answer = `IA-${tag}`;
  const batchSwitch = localSql(`SELECT setting_value FROM public.app_settings WHERE setting_key='field_batch_stock_enabled';`);
  rememberBatchSwitch(batchSwitch);
  try {
    localSql(`BEGIN; SET LOCAL session_replication_role = replica;
      INSERT INTO public.customers(id,farm_name,is_active,assigned_tier) VALUES ('${id.customer}','Phone Test Farm ${tag} (invented)',true,1);
      INSERT INTO public.fields(id,customer_id,field_name,total_acres,is_active,state) VALUES ('${id.field}','${id.customer}','${fieldName}',40,true,'IA');
      INSERT INTO public.restricted_use_state_prompts(id,state,field_key,label) VALUES ('${id.prompt}','IA','cert_${tag}','Certification ${tag}');
      INSERT INTO public.products(id,product_name,product_form,unit_size,inventory_unit,rate_unit,current_cost,tier1_price,tier2_price,tier3_price,is_active,is_rup)
        VALUES ('${id.product}','Phone Test Product ${tag}','liquid','Gal','Gal','gal',5,12,13,14,true,false);
      INSERT INTO public.vehicles(id,vehicle_name,vehicle_type,status) VALUES ('${id.rig}','Phone Test Rig ${tag}','ground','active');
      INSERT INTO public.ground_crews(id,name,created_by) VALUES ('${id.crew}','Phone Test Crew ${tag}','${actor}');
      INSERT INTO public.ground_crew_members(crew_id,name,is_active) VALUES ('${id.crew}','Phone Test Mixer ${tag}',true);
      SET LOCAL session_replication_role = origin; COMMIT;
      INSERT INTO public.inventory(product_id,location,quantity_available,quantity_prebooked,quantity_on_order)
        VALUES ('${id.product}','Main Warehouse',1000,0,0);
      UPDATE public.app_settings SET setting_value='true' WHERE setting_key='field_batch_stock_enabled';
      INSERT INTO public.jobs(id,job_number,customer_id,job_date,status,applicator_id,vehicle_id,total_acres,carrier_rate_gpa,created_by,season)
        VALUES ('${id.job}','${jobNumber}','${id.customer}',current_date,'scheduled','${actor}','${id.rig}',40,10,'${actor}',2026);
      INSERT INTO public.job_fields(job_id,field_id,acres_to_treat,sort_order) VALUES ('${id.job}','${id.field}',40,0);
      INSERT INTO public.job_chemicals(id,job_id,product_id,quantity,unit,rate_per_acre,rate_unit,customer_supplied,cost_per_unit_cents,price_per_unit_cents,sort_order,warehouse)
        VALUES ('${id.line}','${id.job}','${id.product}',10,'gal',0.25,'gal',false,500,1200,0,'Main Warehouse');`);
    expect(localSql(`SELECT stock_path FROM public.jobs WHERE id='${id.job}';`)).toBe('batch');
    // The mixer confirms a 400-gallon tank for the job, as the admin.
    const inputs = JSON.stringify([{ product_id: id.product, amount: 10, unit: 'gal', job_id: id.job, job_chemical_id: id.line }]);
    localSql(`BEGIN;
      SELECT set_config('request.jwt.claims','{"sub":"${actor}","role":"authenticated"}',true);
      SELECT set_config('request.jwt.claim.sub','${actor}',true);
      SET LOCAL ROLE authenticated;
      SELECT public.confirm_field_load('${id.load}'::uuid,'${id.rig}'::uuid,'Phone Test Mixer ${tag}',400,390,NULL,NULL,
        ARRAY['${id.job}'::uuid],'${inputs}'::jsonb,'confirm-${id.load}')::text;
      COMMIT;`);
    expect(localSql(`SELECT current_revision_id IS NOT NULL FROM public.field_loads WHERE id='${id.load}';`)).toBe('t');
    localSql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE public.profiles SET role = 'applicator' WHERE id = '${actor}'; COMMIT;`);

    await page.goto('/login');
    await page.locator('#email').fill(email);
    await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
    await page.locator('button[type="submit"]').click();
    await expect(page).not.toHaveURL(/login/);
    await page.goto('/applicator-phone');

    await page.getByRole('button', { name: new RegExp(jobNumber) }).click();
    await page.getByRole('button', { name: new RegExp(fieldName) }).click();
    await expect(page.getByRole('heading', { name: "Today's work entry" })).toBeVisible();
    await page.getByLabel('Load and revision 1').click();
    // The same tank code the mixer tablet shows for this load.
    await page.getByRole('option', { name: new RegExp(`Tank ${id.load.replace(/-/g, '').slice(0, 6).toUpperCase()}`, 'i') }).click();
    await page.getByLabel('Acres for load 1', { exact: true }).fill('40');
    // 40 acres at 12 gal/ac is 480 gallons: more than the 400-gallon tank, so the phone refuses it.
    await page.getByLabel('Gallons per acre sprayed', { exact: true }).fill('12');
    await expect(page.getByRole('alert').filter({ hasText: 'but this tank held 400 gallons' })).toBeVisible();
    await page.getByLabel('Gallons per acre sprayed', { exact: true }).fill('9.8');
    await page.getByRole('checkbox', { name: 'I sprayed at this rate.' }).check();
    await page.getByRole('button', { name: 'Now' }).first().click();
    await page.getByRole('checkbox', { name: `Phone Test Mixer ${tag}` }).check();
    await page.getByLabel('When this load finished').click();
    await page.getByRole('option', { name: 'Ran dry' }).click();
    await page.getByLabel('Wind speed (mph)').fill('6');
    await page.getByLabel(`Certification ${tag}`).fill(answer);
    await page.screenshot({ path: test.info().outputPath('applicator-phone-before-save.png'), fullPage: true });
    await page.getByRole('button', { name: 'Save work entry' }).click();
    await expect(page.getByText('Work entry saved.')).toBeVisible();

    // Saved in the database with the answer, the load segment and the gauge.
    const saved = localSql(`SELECT f.applied_acres::text || '|' || (f.rup_values->0->>'value') || '|' || s.load_id::text || '|' || l.leftover_disposition || '|' || r.carrier_rate_gpa::text
      FROM public.job_applied_records r JOIN public.job_applied_record_fields f ON f.application_record_id=r.id
      JOIN public.job_applied_record_segments s ON s.record_field_id=f.id JOIN public.field_loads l ON l.id=s.load_id
      WHERE r.job_id='${id.job}';`);
    // The applicator's actual rate (9.8), not the job's planned 10.
    expect(saved).toBe(`40|${answer}|${id.load}|ran_dry|9.8`);
    // The checked crew member is on the pass.
    expect(localSql(`SELECT c.member_name_snapshot FROM public.job_applied_record_crew c JOIN public.job_applied_records r ON r.id=c.application_record_id
      WHERE r.job_id='${id.job}';`)).toBe(`Phone Test Mixer ${tag}`);

    // Reopen after a reload: the pass shows under the field's saved entries.
    await page.reload();
    await page.getByRole('button', { name: new RegExp(jobNumber) }).click();
    await page.getByRole('button', { name: new RegExp(fieldName) }).click();
    await expect(page.getByRole('region', { name: 'Saved work entries' }).getByText(/40 acres/)).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('applicator-phone-after-reload.png'), fullPage: true });

    await page.getByRole('button', { name: 'Fields' }).click();
    await page.getByRole('button', { name: 'Job done' }).click();
    await expect(page.getByText(`${jobNumber} marked ready for review.`)).toBeVisible();
    expect(localSql(`SELECT field_work_done_at IS NOT NULL FROM public.jobs WHERE id='${id.job}';`)).toBe('t');
    await page.screenshot({ path: test.info().outputPath('applicator-phone-ready.png'), fullPage: true });
  } finally {
    localSql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE public.profiles SET role = 'admin' WHERE id = '${actor}'; COMMIT;
      UPDATE public.app_settings SET setting_value='${batchSwitch.replaceAll("'", "''")}' WHERE setting_key='field_batch_stock_enabled';`);
    removeApplicatorPhoneTestRows();
    forgetBatchSwitch();
    expect(localSql(`SELECT count(*) FROM public.jobs WHERE id='${id.job}';`)).toBe('0');
  }
});
