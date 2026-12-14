/**
 * Taha's 2026-12-09 audit, both fixes on the local test copy (invented data, office admin):
 *  1. (#3242) a job planned at 100 ac / 200 Gal, finished through the real complete_job with 80 ac sprayed, prints
 *     80 ac / 160 Gal on the Chemical Application Report, the Chemical Summary and the applicator sheet.
 *  2. (#3150) the season acres report credits the field's payer (grower B), not the job's customer (grower A).
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { localSql } from './local-db';

const PRODUCT = 'c0ca1000-0000-4000-8000-000000000002'; // seed.sql: Test Herbicide (invented), liquid, Gal
const run = randomUUID().slice(0, 8);
const ids = { job: randomUUID(), growerA: randomUUID(), growerB: randomUUID(), field: randomUUID(), pass: randomUUID() };
const jobNumber = `SPRAY-PROOF-${run}`;
const growerB = `Invented Payer Farm ${run}`;

async function pdfText(path: string) {
  const loading = getDocument({ data: new Uint8Array(readFileSync(path)) });
  try {
    const pdf = await loading.promise;
    const pages: string[] = [];
    for (let n = 1; n <= pdf.numPages; n += 1) {
      const content = await (await pdf.getPage(n)).getTextContent();
      pages.push(content.items.map((item) => ('str' in item ? item.str : '')).join(' '));
    }
    return pages.join('\n').replace(/\s+/g, ' ');
  } finally {
    await loading.destroy();
  }
}

async function signIn(page: Page) {
  await page.routeWebSocket(/\/realtime\/v1\/websocket/, () => {});
  await page.goto('/login');
  await page.locator('#email').fill(process.env.LOCAL_TEST_EMAIL!);
  await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/login/);
}

test.beforeAll(() => {
  const admin = localSql(`SELECT id FROM auth.users WHERE email = '${process.env.LOCAL_TEST_EMAIL}';`);
  expect(admin).toMatch(/^[0-9a-f-]{36}$/);
  localSql(`BEGIN;
    INSERT INTO public.customers (id, farm_name) VALUES ('${ids.growerA}', 'Invented Job Farm ${run}'), ('${ids.growerB}', '${growerB}');
    INSERT INTO public.fields (id, customer_id, field_name, total_acres) VALUES ('${ids.field}', '${ids.growerB}', 'Payer Field ${run}', 100);
    INSERT INTO public.field_billing_defaults (field_id, customer_id, split_pct, is_primary) VALUES ('${ids.field}', '${ids.growerB}', 100, true);
    INSERT INTO public.jobs (id, job_number, customer_id, job_date, season, status, total_acres)
      VALUES ('${ids.job}', '${jobNumber}', '${ids.growerA}', CURRENT_DATE, public.compute_season(CURRENT_DATE), 'in_progress', 100);
    INSERT INTO public.job_fields (job_id, field_id, acres_to_treat, sort_order) VALUES ('${ids.job}', '${ids.field}', 100, 0);
    INSERT INTO public.job_chemicals (job_id, product_id, quantity, unit, rate_per_acre, rate_unit, customer_supplied)
      VALUES ('${ids.job}', '${PRODUCT}', 200, 'Gal', 2, 'Gal', true);
    COMMIT;`);
  // The phone's partial completion, through the real RPC as the signed-in admin: 80 of 100 acres sprayed.
  localSql(`BEGIN;
    SELECT set_config('request.jwt.claims', '{"sub":"${admin}","role":"authenticated"}', true);
    SELECT set_config('request.jwt.claim.sub', '${admin}', true);
    SET LOCAL ROLE authenticated;
    SELECT public.complete_job('${ids.job}'::uuid,
      '{"field_acres":[{"field_id":"${ids.field}","acres_applied":"80"}],"wind_speed":"5","wind_direction":"N","temperature":"70","humidity":"40"}'::jsonb,
      '${admin}'::uuid, 'spray-proof-${run}');
    COMMIT;`);
  // A crew pass on the payer's field for the season acres report.
  localSql(`INSERT INTO public.job_applied_records (id, job_id, application_date) VALUES ('${ids.pass}', '${ids.job}', CURRENT_DATE);
    INSERT INTO public.job_applied_record_fields (application_record_id, field_id, applied_acres) VALUES ('${ids.pass}', '${ids.field}', 80);`);
});

test('partial spray prints the sprayed figures; season acres credit the payer', async ({ page }) => {
  expect(localSql(`SELECT ar.sprayed_revision || '|' || (SELECT sum(acres) FROM public.application_record_fields WHERE application_record_id = ar.id)
    || '|' || (ar.product_data->0->>'quantity') FROM public.application_records ar WHERE ar.source_type = 'job' AND ar.source_id = '${ids.job}';`))
    .toMatch(/^1\|80(\.0+)?\|160(\.0+)?$/);
  await signIn(page);
  await page.goto('/jobs');
  const filter = page.getByRole('textbox', { name: 'Filter by job number' });
  await filter.fill(jobNumber);
  await filter.press('Enter');
  const row = page.locator('tbody tr').filter({ has: page.getByRole('button', { name: jobNumber, exact: true }) });
  await expect(row).toHaveCount(1);

  const save = async (click: () => Promise<void>, name: string) => {
    const download = page.waitForEvent('download', { timeout: 60_000, predicate: (d) => d.suggestedFilename().toLowerCase().endsWith('.pdf') });
    await click();
    const path = test.info().outputPath(name);
    await (await download).saveAs(path);
    return pdfText(path);
  };

  const report = await save(() => row.getByRole('button', { name: `Print chemical application report for job ${jobNumber}` }).click(), 'chemical-application-report.pdf');
  test.info().annotations.push({ type: 'chemical-application-report', description: report.slice(0, 1500) });
  expect(report).toMatch(/Total acres: 80\b/);
  expect(report).toMatch(/\b160(\.0+)? ?Gal/i);
  expect(report).not.toMatch(/\b200(\.0+)? ?Gal/i);

  await row.getByRole('checkbox').check();
  const summary = await save(() => page.getByRole('button', { name: 'Chemical Summary Report', exact: true }).click(), 'chemical-summary.pdf');
  test.info().annotations.push({ type: 'chemical-summary', description: summary.slice(0, 1500) });
  expect(summary).toMatch(/\b160(\.0+)? ?Gal/i);
  expect(summary).not.toMatch(/\b200(\.0+)? ?Gal/i);

  await page.getByRole('button', { name: 'Applicator Sheets', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Print Applicator Field Sheet' });
  const sheet = await save(async () => {
    for (const label of ['Show previous applications on these fields', 'Show company banner/header', 'Print safety sheet']) {
      await dialog.getByLabel(label, { exact: false }).selectOption('no');
    }
    await dialog.getByRole('button', { name: 'Print', exact: true }).click();
  }, 'applicator-sheet.pdf');
  test.info().annotations.push({ type: 'applicator-sheet', description: sheet.slice(0, 1500) });
  // This sheet format prints the rate, not a total; its acres and the billing split must follow the spray.
  expect(sheet).toMatch(/Total acres: 80\b/);
  expect(sheet).toMatch(new RegExp(`Billing Splits Customer Acres % of Job Phone ${growerB} 80 100%`));

  // Season acres report as the signed-in admin (authenticated role, the admin's id), as the app's call runs.
  const seasonRows = JSON.parse(localSql(`BEGIN;
    SELECT set_config('request.jwt.claims', '{"sub":"' || (SELECT id FROM auth.users WHERE email = '${process.env.LOCAL_TEST_EMAIL}') || '","role":"authenticated"}', true);
    SELECT set_config('request.jwt.claim.sub', (SELECT id::text FROM auth.users WHERE email = '${process.env.LOCAL_TEST_EMAIL}'), true);
    SET LOCAL ROLE authenticated;
    SELECT COALESCE(jsonb_agg(e), '[]') FROM jsonb_array_elements(public.get_field_season_acres_report(
      (SELECT season FROM public.jobs WHERE id = '${ids.job}'))->'rows') e WHERE e->>'job_id' = '${ids.job}';
    COMMIT;`).split('\n').find((line) => line.startsWith('['))!);
  test.info().annotations.push({ type: 'season-acres-rows', description: JSON.stringify(seasonRows) });
  expect(seasonRows.map((r: { grower_name: string; acres: number }) => `${r.grower_name}|${Number(r.acres)}`)).toEqual([`${growerB}|80`]);
});

test('a finished batch uses only its filed acres and product amounts in the three reports', async ({ page }) => {
  test.setTimeout(120_000);
  const [job, customer, extraPayer, north, south, extra, passA, passB, passExtra, removed, recordA, recordB, recordExtra,
    latePayer, filedSplit, currentSplit, carryoverProduct] = Array.from({ length: 17 }, () => randomUUID());
  const tag = job.slice(0, 8);
  const number = `BATCH-REPORT-${tag}`;
  const actualOnlyProduct = 'c0ca1000-0000-4000-8000-000000000003';
  const admin = localSql(`SELECT id FROM public.profiles WHERE email = '${process.env.LOCAL_TEST_EMAIL}' AND role = 'admin';`);
  expect(admin).toMatch(/^[0-9a-f-]{36}$/);
  try {
    localSql(`BEGIN; SET LOCAL session_replication_role = replica;
      INSERT INTO public.customers (id, farm_name) VALUES
        ('${customer}', 'Invented Batch Report Farm'), ('${extraPayer}', 'Invented Extra Payer'),
        ('${latePayer}', 'Invented Late Payer');
      INSERT INTO public.fields (id, customer_id, field_name, total_acres, crop_type) VALUES
        ('${north}', '${customer}', 'Invented North', 60, 'Corn'), ('${south}', '${customer}', 'Invented South', 40, NULL),
        ('${extra}', '${extraPayer}', 'Invented Extra Field', 5, 'Corn');
      INSERT INTO public.field_billing_split_versions (id, field_id, version_number, effective_from, history_known, created_at) VALUES
        ('${filedSplit}', '${north}', 1, '1900-01-01', false, '2026-12-08T03:00:00Z'),
        ('${currentSplit}', '${north}', 2, '2026-12-08', true, '2026-12-08T12:00:00Z');
      INSERT INTO public.field_billing_split_payers (version_id, customer_id, product_share_micro_pct, application_share_micro_pct)
        VALUES ('${filedSplit}', '${customer}', 100000000, 100000000), ('${filedSplit}', '${latePayer}', 0, 0),
          ('${currentSplit}', '${latePayer}', 100000000, 100000000);
      INSERT INTO public.field_billing_defaults (field_id, customer_id, split_pct, is_primary, source_split_version_id)
        VALUES ('${north}', '${latePayer}', 100, true, '${currentSplit}');
      INSERT INTO public.jobs (id, job_number, customer_id, job_date, status, stock_path, total_acres, applied_acres)
        VALUES ('${job}', '${number}', '${customer}', current_date, 'completed', 'batch', 100, 55);
      INSERT INTO public.job_fields (job_id, field_id, acres_to_treat, sort_order, crop) VALUES
        ('${job}', '${north}', 60, 0, NULL), ('${job}', '${south}', 40, 1, 'Wheat');
      INSERT INTO public.job_field_shares (job_id, field_id, customer_id, split_pct, is_primary, created_at) VALUES
        ('${job}', '${north}', '${customer}', 100, true, '2026-12-07T20:00:00Z'),
        ('${job}', '${south}', '${customer}', 100, true, '2026-12-07T20:00:00Z');
      INSERT INTO public.job_chemicals (job_id, product_id, quantity, unit, rate_per_acre, rate_unit, customer_supplied)
        VALUES ('${job}', '${PRODUCT}', 200, 'Gal', 2, 'Gal', true);
      INSERT INTO public.job_applied_records (id, job_id, application_date, applied_acres, review_decision, review_by, review_at)
      VALUES ('${passA}', '${job}', current_date, 30, 'kept', '${admin}', now()),
        ('${passB}', '${job}', current_date, 20, 'kept', '${admin}', now()),
        ('${passExtra}', '${job}', current_date, 5, 'kept', '${admin}', now()),
        ('${removed}', '${job}', current_date, 10, 'removed', '${admin}', now());
      INSERT INTO public.job_applied_record_fields (application_record_id, field_id, applied_acres)
      VALUES ('${passA}', '${north}', 30), ('${passB}', '${south}', 20), ('${removed}', '${north}', 10);
      INSERT INTO public.job_applied_record_fields
        (application_record_id, field_id, applied_acres, extra_field, extra_added_under_customer_id)
        VALUES ('${passExtra}', '${extra}', 5, true, '${extraPayer}');
      -- These are the final record snapshots close_field_job writes. A removed pass has no final record.
      INSERT INTO public.application_records (id, record_number, source_type, source_id, customer_id, applicator_id,
        field_id, application_date, application_time, applicator_name, total_acres, stock_deducted, job_applied_record_id, product_data)
      VALUES ('${recordA}', 'AR-N-${tag}', 'job', '${job}', '${customer}', '${admin}', '${north}', '2026-12-08', '07:30:00', 'Invented North Operator', 30, false, '${passA}',
        '[{"product_id":"${PRODUCT}","product_name":"Filed Herbicide","quantity":1.2,"unit":"Gal","rate_per_acre":0.04,"rate_unit":"Gal","epa_registration":"987-654","customer_supplied":true},
          {"product_id":"${PRODUCT}","product_name":"Filed Herbicide","quantity":1.8,"unit":"Gal","rate_per_acre":0.06,"rate_unit":"Gal","epa_registration":"987-654","customer_supplied":false}]'),
        ('${recordB}', 'AR-S-${tag}', 'job', '${job}', '${customer}', '${admin}', '${south}', '2026-12-09', '08:45:00', 'Invented South Operator', 20, false, '${passB}',
        '[{"product_id":"${PRODUCT}","product_name":"Filed Herbicide","quantity":2,"unit":"Gal","rate_per_acre":0.1,"rate_unit":"Gal","epa_registration":"987-654"}]'),
        ('${recordExtra}', 'AR-E-${tag}', 'job', '${job}', '${extraPayer}', '${admin}', '${extra}', '2026-12-09', '10:00:00', 'Invented South Operator', 5, false, '${passExtra}',
        '[{"product_id":"${actualOnlyProduct}","product_name":"Filed Extra Product","quantity":6,"unit":"Gal","rate_per_acre":1.2,"rate_unit":"Gal","customer_supplied":false,"source_vendor_name":"Invented Outside Vendor"},
          {"product_id":"${carryoverProduct}","product_name":"Filed Carryover","quantity":0.00004,"unit":"Gal","rate_per_acre":0.000008,"rate_unit":"Gal","customer_supplied":false}]');
      INSERT INTO public.application_record_fields (application_record_id, field_id, acres, sort_order) VALUES
        ('${recordA}', '${north}', 30, 0), ('${recordB}', '${south}', 20, 0), ('${recordExtra}', '${extra}', 5, 0);
      COMMIT;`);
    const northInvoicePayer = () => localSql(`SELECT customer_id FROM public._job_transfer_shares_20270207('${job}')
      WHERE field_id = '${north}';`);
    expect(northInvoicePayer()).toBe(customer);
    await signIn(page);
    await page.goto('/jobs');
    const filter = page.getByRole('textbox', { name: 'Filter by job number' });
    await filter.fill(number);
    await filter.press('Enter');
    const row = page.locator('tbody tr').filter({ has: page.getByRole('button', { name: number, exact: true }) });
    await expect(row).toHaveCount(1);

    const print = async (click: () => Promise<void>, name: string) => {
      const download = page.waitForEvent('download', { timeout: 60_000, predicate: (d) => d.suggestedFilename().toLowerCase().endsWith('.pdf') });
      await click();
      const path = test.info().outputPath(name);
      await (await download).saveAs(path);
      const result = await pdfText(path);
      test.info().annotations.push({ type: name, description: result.slice(0, 1850) });
      return result;
    };
    const chemical = await print(() => row.getByRole('button', { name: `Print chemical application report for job ${number}` }).click(), 'batch-chemical.pdf');
    const originalSheet = await print(() => row.getByRole('button', { name: `Print applicator sheet for job ${number}` }).click(), 'batch-original-sheet.pdf');
    await row.getByRole('checkbox').check();
    const summary = await print(() => page.getByRole('button', { name: 'Chemical Summary Report', exact: true }).click(), 'batch-summary.pdf');
    await page.getByRole('button', { name: 'Applicator Sheets', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Print Applicator Field Sheet' });
    const printEnhanced = async () => {
      await dialog.getByRole('combobox', { name: 'Sheet format' }).selectOption('enhanced');
      await dialog.getByRole('combobox', { name: 'Map pages' }).selectOption('none');
      for (const label of ['Show previous applications on these fields', 'Show company banner/header', 'Print safety sheet']) {
        await dialog.getByLabel(label, { exact: false }).selectOption('no');
      }
      await dialog.getByRole('button', { name: 'Print', exact: true }).click();
    };
    const sheet = await print(printEnhanced, 'batch-sheet.pdf');
    // A later crop and plan edit must not rewrite the filed extra field's crop or payer.
    localSql(`BEGIN; SET LOCAL session_replication_role = replica;
      UPDATE public.fields SET crop_type = 'Soybeans' WHERE id IN ('${north}', '${extra}');
      INSERT INTO public.job_fields (job_id, field_id, acres_to_treat, sort_order, crop)
        VALUES ('${job}', '${extra}', 5, 2, 'Sorghum');
      INSERT INTO public.job_field_shares (job_id, field_id, customer_id, split_pct)
        VALUES ('${job}', '${extra}', '${customer}', 100);
      DELETE FROM public.job_chemicals WHERE job_id = '${job}';
      UPDATE public.jobs SET total_acres = 105 WHERE id = '${job}';
      COMMIT;`);
    await page.goto(`/jobs/${job}`);
    await expect(page.getByRole('heading', { name: number, exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'WPS Notice', exact: true })).toHaveCount(0);
    const detailChemical = await print(() => page.getByRole('button', { name: 'Chem Report', exact: true }).click(), 'batch-detail-chemical.pdf');
    await page.getByRole('button', { name: 'Field Sheet', exact: true }).click();
    const detailSheet = await print(printEnhanced, 'batch-detail-sheet.pdf');
    for (const report of [chemical, sheet, detailChemical, detailSheet]) {
      expect.soft(report).toMatch(/Total acres: 55\b/);
      expect.soft(report).toMatch(/Invented North.{0,28}\b30\b/);
      expect.soft(report).toMatch(/Invented South.{0,28}\b20\b/);
      expect.soft(report).toMatch(/Invented Extra Field.{0,28}\b5\b/);
      expect.soft(report).toContain('Invented Extra Payer');
      expect.soft(report).not.toContain('Invented Late Payer');
      expect.soft(report).toContain('Wheat');
      expect.soft(report).not.toMatch(/\b(?:Corn|Soybeans|Sorghum)\b/);
    }
    expect.soft(sheet).toMatch(/Billing Splits.{0,150}Invented Extra Payer 5\b/);
    expect.soft(detailSheet).toMatch(/Billing Splits.{0,150}Invented Extra Payer 5\b/);
    expect.soft(detailSheet).toMatch(/Billing Splits.{0,150}Invented Batch Report Farm 50\b/);
    for (const report of [chemical, detailChemical]) {
      expect.soft(report).toMatch(/Filed Spray Passes.{0,180}Invented North 30 acres 12\/8\/2026 07:30 Invented North Operator AR-N-.{0,25}Filed Herbicide 987-654 0\.04 Gal\/ac 1\.2 Gal Customer-supplied/);
      expect.soft(report).toMatch(/Invented North 30 acres 12\/8\/2026 07:30 Invented North Operator AR-N-.{0,25}Filed Herbicide 987-654 0\.06 Gal\/ac 1\.8 Gal CRX stock/);
      expect.soft(report).toMatch(/Invented South 20 acres 12\/9\/2026 08:45 Invented South Operator AR-S-.{0,25}Filed Herbicide.{0,30}2 Gal Unrecorded source/);
      expect.soft(report).toMatch(/Invented Extra Field 5 acres 12\/9\/2026 10:00 Invented South Operator AR-E-.{0,25}Filed Extra Product.{0,40}6 Gal CRX stock Invented Outside Vendor/);
      expect.soft(report).toMatch(/Filed Carryover — 0\.000008 Gal\/ac 0\.00004 Gal CRX stock/);
      expect.soft(report).toContain('The filed passes do not record REI or PHI');
    }
    expect.soft(summary).toMatch(/Filed Herbicide \(987-654\).{0,30}5 Gal/);
    for (const report of [chemical, summary, originalSheet, sheet, detailChemical, detailSheet]) {
      expect.soft(report).toMatch(/Filed Herbicide.{0,60}\b5\s*Gal/i);
      expect.soft(report).toMatch(/Filed Extra Product.{0,60}\b6\s*Gal/i);
      expect.soft(report).toMatch(/Filed Carryover.{0,60}\b0\.00004\s*Gal/i);
      expect.soft(report).not.toMatch(/\b200\s*Gal/i);
    }
    // Exercise a legacy field with no saved split and a current default that differs from the spray date.
    localSql(`BEGIN; SET LOCAL session_replication_role = replica;
      DELETE FROM public.job_field_shares WHERE job_id = '${job}' AND field_id = '${north}';
      UPDATE public.field_billing_split_versions SET effective_from = '2026-12-10' WHERE id = '${currentSplit}';
      COMMIT;`);
    expect(northInvoicePayer()).toBe(latePayer);
    await page.getByRole('button', { name: 'Chem Report', exact: true }).click();
    await expect(page.getByText(/Ask the office to confirm the batch payers/)).toBeVisible();
    await page.getByRole('button', { name: 'Field Sheet', exact: true }).click();
    const unverifiedSheet = await print(printEnhanced, 'batch-unverified-sheet.pdf');
    expect(unverifiedSheet).toContain('Payer not verified');
    expect(unverifiedSheet).toMatch(/Filed Herbicide.{0,60}\b5\s*Gal/i);
    expect(unverifiedSheet).not.toContain('Billing Splits');

    await page.goto('/jobs');
    await filter.fill(number);
    await filter.press('Enter');
    await row.getByRole('checkbox').check();
    const unverifiedSummary = await print(() => page.getByRole('button', { name: 'Chemical Summary Report', exact: true }).click(), 'batch-unverified-summary.pdf');
    expect(unverifiedSummary).toContain('Payer not verified');
    expect(unverifiedSummary).toMatch(/Filed Herbicide \(987-654\).{0,30}5 Gal/);

    localSql(`BEGIN; SET LOCAL session_replication_role = replica;
      UPDATE public.field_billing_defaults SET customer_id = '${customer}' WHERE field_id = '${north}';
      COMMIT;`);
    const matching = await print(() => row.getByRole('button', { name: `Print chemical application report for job ${number}` }).click(), 'batch-matching-fallback.pdf');
    expect(matching).toContain('Invented Batch Report Farm');

    // Only this invented fixture changes an import timestamp to exercise a period with unverified history.
    localSql(`BEGIN; SET LOCAL session_replication_role = replica;
      UPDATE public.field_billing_split_versions SET created_at = '2026-12-09T03:00:00Z' WHERE id = '${filedSplit}';
      COMMIT;`);
    await row.getByRole('button', { name: `Print chemical application report for job ${number}` }).click();
    await expect(page.getByText(/Ask the office to confirm the batch payers/)).toBeVisible();
  } finally {
    localSql(`BEGIN; SET LOCAL session_replication_role = replica;
      DELETE FROM public.application_record_fields WHERE application_record_id IN ('${recordA}', '${recordB}', '${recordExtra}');
      DELETE FROM public.application_records WHERE id IN ('${recordA}', '${recordB}', '${recordExtra}');
      DELETE FROM public.job_applied_record_fields WHERE application_record_id IN ('${passA}', '${passB}', '${passExtra}', '${removed}');
      DELETE FROM public.job_applied_records WHERE id IN ('${passA}', '${passB}', '${passExtra}', '${removed}');
      DELETE FROM public.job_chemicals WHERE job_id = '${job}';
      DELETE FROM public.job_field_shares WHERE job_id = '${job}';
      DELETE FROM public.job_fields WHERE job_id = '${job}';
      DELETE FROM public.jobs WHERE id = '${job}';
      DELETE FROM public.field_billing_defaults WHERE field_id = '${north}';
      DELETE FROM public.field_billing_split_payers WHERE version_id IN ('${filedSplit}', '${currentSplit}');
      DELETE FROM public.field_billing_split_versions WHERE id IN ('${filedSplit}', '${currentSplit}');
      DELETE FROM public.fields WHERE id IN ('${north}', '${south}', '${extra}');
      DELETE FROM public.customers WHERE id IN ('${customer}', '${extraPayer}', '${latePayer}');
      COMMIT;`);
  }
});
