import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { localSql } from './local-db';

test('a phone completion refuses an acreage edit but survives an office reprint', async ({ page }) => {
  test.setTimeout(75_000);
  await provePhoneCompletion(page, false);
});

test('a committed phone completion survives a lost reply without taking stock twice', async ({ page }) => {
  test.setTimeout(75_000);
  await provePhoneCompletion(page, true);
});

async function provePhoneCompletion(page: Page, loseReply: boolean) {
  const [crew, customer, job, field, jobField, product, officeKey] = Array.from({ length: 7 }, () => randomUUID());
  const tag = job.slice(0, 8);
  const email = `phone-crew-${tag}@fixture.example.test`;
  const password = randomUUID();
  const jobNumber = `Legacy-phone-${tag}`;
  const fieldName = `Invented Phone Field ${tag}`;
  const adminEmail = process.env.LOCAL_TEST_EMAIL?.replaceAll("'", "''");
  expect(adminEmail).toBeTruthy();
  // Office-side printing uses an admin account, independent of the billing-only Office role.
  const office = localSql(`SELECT id FROM public.profiles WHERE email = '${adminEmail}' AND role = 'admin';`);
  expect(office).toMatch(/^[0-9a-f-]{36}$/i);

  try {
    localSql(`BEGIN; SET LOCAL session_replication_role = replica;
      INSERT INTO auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
        confirmation_token, recovery_token, email_change, email_change_token_new, email_change_token_current,
        reauthentication_token, phone_change, phone_change_token, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
      SELECT '${crew}', instance_id, 'authenticated', 'authenticated', '${email}',
        extensions.crypt('${password}', extensions.gen_salt('bf')), now(), '', '', '', '', '', '', '', '',
        '{"provider":"email","providers":["email"]}'::jsonb, '{"full_name":"Invented Applicator"}'::jsonb, now(), now()
      FROM auth.users ORDER BY created_at LIMIT 1;
      INSERT INTO auth.identities (id, provider_id, user_id, identity_data, provider, created_at, updated_at)
      SELECT gen_random_uuid(), id::text, id, jsonb_build_object('sub', id, 'email', email, 'email_verified', true),
        'email', now(), now() FROM auth.users WHERE id = '${crew}';
      INSERT INTO public.profiles (id, email, full_name, role, is_active)
        VALUES ('${crew}', '${email}', 'Invented Applicator', 'applicator', true);
      INSERT INTO public.profile_public_directory (id, full_name, role, is_active)
        VALUES ('${crew}', 'Invented Applicator', 'applicator', true);
      INSERT INTO public.customers (id, farm_name, assigned_tier) VALUES ('${customer}', 'Invented Phone Farm', 1);
      INSERT INTO public.jobs (id, job_number, customer_id, job_date, status, applicator_id, total_acres, stock_path)
        VALUES ('${job}', '${jobNumber}', '${customer}', (now() AT TIME ZONE 'America/Chicago')::date,
          'in_progress', '${crew}', 80, 'at_completion');
      INSERT INTO public.fields (id, customer_id, field_name, total_acres)
        VALUES ('${field}', '${customer}', '${fieldName}', 100);
      INSERT INTO public.job_fields (id, job_id, field_id, acres_to_treat, sort_order)
        VALUES ('${jobField}', '${job}', '${field}', 80, 0);
      INSERT INTO public.job_location_dispatches (job_id, job_field_id, applicator_id, dispatch_status)
        VALUES ('${job}', '${jobField}', '${crew}', 'dispatched');
      INSERT INTO public.products (id, product_name, sku, product_form, inventory_unit, unit_size, rate_unit, container_unit,
        rate_per_acre, current_cost, tier1_price, tier2_price, tier3_price, pricing_version, is_active)
        VALUES ('${product}', 'Invented Phone Chemical', 'PHONE-${tag}', 'liquid', 'Gal', 'Gal', 'Gal', 'Gal', 1, 5, 15, 15, 15, 1, true);
      INSERT INTO public.inventory (product_id, location, unit_size, quantity_available, quantity_prebooked, quantity_on_order)
        VALUES ('${product}', 'Main Warehouse', 'Gal', 1000, 0, 0);
      INSERT INTO public.job_chemicals (job_id, product_id, quantity, unit, rate_per_acre, rate_unit,
        price_per_unit_cents, cost_per_unit_cents, sort_order, customer_supplied)
        VALUES ('${job}', '${product}', 80, 'Gal', 1, 'Gal', 1500, 500, 0, false);
      COMMIT;`);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/login');
    await page.locator('#email').fill(email);
    await page.locator('#password').fill(password);
    await page.getByRole('button', { name: /sign in/i }).click();
    await expect(page).not.toHaveURL(/login/);
    const dispatched = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/rpc/get_dispatched_list'));
    await page.goto('/field');
    const shown = (await (await dispatched).json()).find((row: { job_id: string }) => row.job_id === job);
    expect(shown.location_acres).toBe(80);
    expect(shown.job_updated_at).toEqual(expect.any(String));
    await expect(page.getByText(jobNumber, { exact: true })).toBeVisible();
    const complete = { name: 'Complete Job', exact: true };
    await page.getByRole('button', complete).click();
    await expect(page.getByRole('spinbutton', { name: fieldName })).toHaveValue('80');
    const seenJobVersion = shown.job_updated_at;

    // Use the office actor's actual save RPC in this isolated database while the phone form is open.
    const officeResult = localSql(`BEGIN;
      SET LOCAL ROLE authenticated;
      SET LOCAL request.jwt.claims = '{"sub":"${office}","role":"authenticated"}';
      SELECT public.save_job('${job}', jsonb_build_object('customer_id', '${customer}', 'status', 'in_progress',
        'applicator_id', '${crew}', 'job_date', (now() AT TIME ZONE 'America/Chicago')::date, 'total_acres', 40,
        'field_shares', '[]'::jsonb, 'expected_version', public.job_edit_version('${job}')),
        jsonb_build_array(jsonb_build_object('field_id', '${field}', 'acres_to_treat', 40, 'sort_order', 0)),
        jsonb_build_array(jsonb_build_object('product_id', '${product}', 'quantity', 40, 'unit', 'Gal',
          'rate_per_acre', 1, 'rate_unit', 'Gal', 'price_per_unit_cents', 1500, 'cost_per_unit_cents', 500,
          'sort_order', 0, 'customer_supplied', false)), '${office}', '${officeKey}');
      COMMIT;`);
    expect(JSON.parse(officeResult).job_id).toBe(job);
    const editedVersion = localSql(`SELECT to_jsonb(updated_at) FROM public.jobs WHERE id = '${job}';`);
    expect(JSON.parse(editedVersion)).not.toBe(seenJobVersion);
    expect(Number(localSql(`SELECT acres_to_treat FROM public.job_fields WHERE job_id = '${job}';`))).toBe(40);
    await expect(page.getByRole('spinbutton', { name: fieldName })).toHaveValue('80');

    // A new list read must not upgrade the open form to the office's newer version.
    const refreshed = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/jobs_crew')
      && new URL(response.url()).searchParams.get('applicator_id') === `eq.${crew}`);
    await page.getByRole('button', { name: 'Map', exact: true }).click();
    const refreshedJobs = await (await refreshed).json();
    expect(refreshedJobs.find((row: { id: string }) => row.id === job).updated_at).toBe(JSON.parse(editedVersion));
    await page.getByRole('button', { name: 'List', exact: true }).click();
    await expect(page.getByText(jobNumber, { exact: true })).toBeVisible();
    await expect(page.getByRole('spinbutton', { name: fieldName })).toHaveValue('80');

    await page.getByRole('button', complete).last().click();
    const confirm = page.getByRole('alertdialog', { name: 'Complete this job?' });
    const sent = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/rpc/complete_job'));
    await confirm.getByRole('button', { name: 'Complete', exact: true }).click();
    const response = await sent;
    // Check the temporary warning before waiting for a separate Docker query.
    await expect(page.getByText(/Cancel this form, tap Reload my jobs/)).toBeVisible();
    const result = JSON.parse(localSql(`SELECT jsonb_build_object(
      'status', (SELECT status FROM public.jobs WHERE id = '${job}'),
      'acresRecorded', (SELECT total_acres FROM public.application_records WHERE source_type = 'job' AND source_id = '${job}'),
      'stock', (SELECT quantity_available FROM public.inventory WHERE product_id = '${product}' AND location = 'Main Warehouse'),
      'stockWrites', (SELECT count(*) FROM public.inventory_transactions WHERE job_id = '${job}'),
      'invoices', (SELECT count(*) FROM public.invoices WHERE job_id = '${job}')
    );`));
    expect(response.ok(), `Phone returned ${response.status()}, resulting state ${JSON.stringify(result)}`).toBe(false);
    expect(await response.text()).toContain('JOB_CHANGED_SINCE_LOADED');
    expect(response.request().postDataJSON().p_applied_info).toMatchObject({
      expected_job_updated_at: seenJobVersion,
      field_acres: [{ field_id: field, acres_applied: 80 }],
    });
    expect(result).toEqual({ status: 'in_progress', acresRecorded: null, stock: 1000, stockWrites: 0, invoices: 0 });

    // Follow the recovery steps without reloading the whole app.
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    const jobsReloaded = page.waitForResponse((res) => new URL(res.url()).pathname.endsWith('/rpc/get_dispatched_list'));
    await page.getByRole('button', { name: 'Reload my jobs' }).click();
    const currentRows = await (await jobsReloaded).json();
    expect(currentRows.find((row: { job_id: string }) => row.job_id === job).location_acres).toBe(40);
    await page.getByRole('button', complete).click();
    await expect(page.getByRole('spinbutton', { name: fieldName })).toHaveValue('40');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();

    // Exercise the separate whole-job view for the fresh completion.
    localSql(`DELETE FROM public.job_location_dispatches WHERE job_id = '${job}';`);
    const wholeJobVersion = JSON.parse(localSql(`SELECT to_jsonb(updated_at) FROM public.jobs WHERE id = '${job}';`));
    await page.reload();
    await expect(page.getByText('Whole job assigned to you', { exact: true })).toBeVisible();
    await page.getByRole('button', complete).click();
    await expect(page.getByRole('heading', complete)).toBeVisible();
    if (!loseReply) {
      await page.getByLabel('Notes', { exact: true }).fill('Stopped at the creek');
      const printed = localSql(`BEGIN;
        SET LOCAL ROLE authenticated;
        SET LOCAL request.jwt.claims = '{"sub":"${office}","role":"authenticated"}';
        SELECT public.stamp_job_printed('${job}');
        COMMIT;`);
      expect(JSON.parse(printed).success).toBe(true);
      expect(localSql(`SELECT printed_at IS NOT NULL AND last_printed_by = '${office}' AND updated_at = '${wholeJobVersion}'::timestamptz
        FROM public.jobs WHERE id = '${job}';`)).toBe('t');
    }
    await page.getByRole('button', complete).last().click();
    if (loseReply) {
      await completeAfterLostReply(page, job, wholeJobVersion);
    } else {
      const freshSent = page.waitForResponse((res) => new URL(res.url()).pathname.endsWith('/rpc/complete_job'));
      await confirm.getByRole('button', { name: 'Complete', exact: true }).click();
      const freshResponse = await freshSent;
      expect(freshResponse.ok(), await freshResponse.text()).toBe(true);
      expect(localSql(`SELECT r.notes FROM public.application_records r JOIN public.jobs j ON j.id = r.source_id
        WHERE r.source_type = 'job' AND j.id = '${job}' AND j.last_printed_by = '${office}' AND j.printed_at IS NOT NULL;`))
        .toBe('Stopped at the creek');
      expect(freshResponse.request().postDataJSON().p_applied_info).toMatchObject({
        expected_job_updated_at: wholeJobVersion,
        field_acres: [],
      });
    }
    expect(Number(localSql(`SELECT total_acres FROM public.application_records WHERE source_type = 'job' AND source_id = '${job}';`))).toBe(40);
    expect(Number(localSql(`SELECT quantity_available FROM public.inventory WHERE product_id = '${product}' AND location = 'Main Warehouse';`))).toBe(960);
    expect(Number(localSql(`SELECT count(*) FROM public.offline_action_receipts WHERE entity_id = '${job}';`))).toBe(loseReply ? 1 : 0);
  } finally {
    localSql(`BEGIN; SET LOCAL session_replication_role = replica;
      DELETE FROM public.offline_action_receipts WHERE entity_id = '${job}';
      DELETE FROM public.idempotency_keys WHERE idempotency_key = '${officeKey}' OR result->>'job_id' = '${job}';
      DELETE FROM public.activity_feed WHERE related_entity_id = '${job}';
      DELETE FROM public.application_record_fields WHERE application_record_id IN
        (SELECT id FROM public.application_records WHERE source_type = 'job' AND source_id = '${job}');
      DELETE FROM public.application_records WHERE source_type = 'job' AND source_id = '${job}';
      DELETE FROM public.job_applied_info WHERE job_id = '${job}';
      DELETE FROM public.inventory_transactions WHERE job_id = '${job}' OR product_id = '${product}';
      DELETE FROM public.inventory_holds WHERE customer_id = '${customer}' OR product_id = '${product}';
      DELETE FROM public.job_location_dispatches WHERE job_id = '${job}';
      DELETE FROM public.job_chemicals WHERE job_id = '${job}';
      DELETE FROM public.job_fields WHERE job_id = '${job}';
      DELETE FROM public.jobs WHERE id = '${job}';
      DELETE FROM public.inventory WHERE product_id = '${product}';
      DELETE FROM public.products WHERE id = '${product}';
      DELETE FROM public.fields WHERE id = '${field}';
      DELETE FROM public.customers WHERE id = '${customer}';
      DELETE FROM public.profile_public_directory WHERE id = '${crew}';
      DELETE FROM public.profiles WHERE id = '${crew}';
      DELETE FROM auth.sessions WHERE user_id = '${crew}';
      DELETE FROM auth.identities WHERE user_id = '${crew}';
      DELETE FROM auth.users WHERE id = '${crew}';
      COMMIT;`);
  }
}

async function completeAfterLostReply(page: Page, job: string, jobVersion: string) {
  let onlineKey: string | undefined;
  let onlineStatus: number | undefined;
  const completeRoute = '**/rest/v1/rpc/complete_job';
  await page.route(completeRoute, async (route) => {
    const sent = route.request().postDataJSON();
    onlineKey = sent.p_idempotency_key;
    const committed = await route.fetch();
    onlineStatus = committed.status();
    if (!committed.ok()) return route.fulfill({ response: committed });
    await route.abort('failed');
  });

  const replayed = page.waitForResponse((res) => new URL(res.url()).pathname.endsWith('/rpc/stage_offline_action')
    && res.request().postDataJSON().p_entity_id === job);
  const confirm = page.getByRole('alertdialog', { name: 'Complete this job?' });
  await confirm.getByRole('button', { name: 'Complete', exact: true }).click();
  const replayResponse = await replayed;
  expect(onlineStatus).toBe(200);
  expect(onlineKey).toEqual(expect.any(String));
  expect(replayResponse.ok(), await replayResponse.text()).toBe(true);
  const staged = replayResponse.request().postDataJSON();
  expect(staged.p_idempotency_key).toBe(onlineKey);
  expect(staged.p_entity_snapshot_at).toBe(jobVersion);
  expect(staged.p_payload).toMatchObject({ field_acres: [] });
  expect(staged.p_payload).not.toHaveProperty('expected_job_updated_at');
  expect(await replayResponse.json()).toMatchObject({ status: 'succeeded' });
  await page.unroute(completeRoute);
}
