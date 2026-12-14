import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { localSql } from './local-db';

const cases = [
  { name: 'blank', status: 'in_progress', wind: null, temperature: null, humidity: null, gallons: null, direction: '', notes: '' },
  { name: 'partly entered', status: 'scheduled', wind: 0, temperature: -5.5, humidity: null, gallons: 12.5, direction: 'NW', notes: 'Recorded by the office' },
];

for (const { name, status, wind, temperature, humidity, gallons, direction, notes } of cases) {
  test(`the office can complete a job with ${name} weather and gallons`, async ({ page }) => {
    const [customer, field, job] = [randomUUID(), randomUUID(), randomUUID()];
    const jobNumber = `OW-${job.slice(0, 8)}`;
    const keys: string[] = [];
    const email = process.env.LOCAL_TEST_EMAIL!;
    expect(localSql(`SELECT role FROM public.profiles WHERE email = '${email.replaceAll("'", "''")}';`)).toBe('admin');
    expect(localSql(`SELECT COALESCE(
      (SELECT setting_value FROM public.app_settings WHERE setting_key = 'auto_draft_invoice_on_job_completion'),
      'false'
    );`)).toBe('false');
    page.on('request', (request) => {
      if (/\/rpc\/(start_job|complete_job)$/.test(new URL(request.url()).pathname)) {
        const key = request.postDataJSON().p_idempotency_key;
        if (typeof key === 'string') keys.push(key);
      }
    });

    try {
      localSql(`BEGIN; SET LOCAL session_replication_role = replica;
        INSERT INTO public.customers (id, farm_name) VALUES ('${customer}', 'Invented Office Weather Farm');
        INSERT INTO public.jobs (id, job_number, customer_id, status, job_date, total_acres)
          VALUES ('${job}', '${jobNumber}', '${customer}', '${status}', current_date, 40);
        INSERT INTO public.fields (id, customer_id, field_name, total_acres)
          VALUES ('${field}', '${customer}', 'Invented Office Weather Field', 40);
        INSERT INTO public.job_fields (job_id, field_id, acres_to_treat, sort_order)
          VALUES ('${job}', '${field}', 40, 0);
        INSERT INTO public.job_applied_info (job_id, actual_start_time)
          SELECT id, now() FROM public.jobs WHERE id = '${job}' AND status = 'in_progress';
        COMMIT;`);

      await page.goto('/login');
      await page.locator('#email').fill(email);
      await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
      await page.getByRole('button', { name: /sign in/i }).click();
      await expect(page).not.toHaveURL(/login/);
      await page.goto(`/jobs/${job}`);
      await expect(page.getByText(jobNumber).first()).toBeVisible({ timeout: 20_000 });

      const complete = { name: 'Complete Job', exact: true };
      await page.getByRole('button', complete).click();
      const form = page.getByRole('dialog', complete);
      const confirm = page.getByRole('alertdialog', complete);
      const windInput = form.getByLabel('Wind Speed (mph)');
      if (name === 'blank') {
        await windInput.pressSequentially('-');
        expect(await windInput.evaluate((input: HTMLInputElement) => input.validity.badInput)).toBe(true);
        await form.getByRole('button', complete).click();
        await expect(confirm).toHaveCount(0);
        expect(keys).toEqual([]);
        await windInput.press('Backspace');
        expect(await windInput.evaluate((input: HTMLInputElement) => input.validity.valid)).toBe(true);
      }
      await windInput.fill(wind?.toString() ?? '');
      await form.getByLabel('Temperature (°F)').fill(temperature?.toString() ?? '');
      await form.getByLabel('Humidity (%)').fill(humidity?.toString() ?? '');
      await form.getByLabel('Actual Gallons Applied').fill(gallons?.toString() ?? '');
      await form.getByLabel('Wind Direction').fill(direction);
      await form.locator('textarea').fill(notes);
      await form.getByRole('button', complete).click();
      const requested = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/rpc/complete_job'));
      await confirm.getByRole('button', complete).click();
      const response = await requested;
      expect(response.status(), await response.text()).toBe(200);
      expect(response.request().postDataJSON().p_applied_info).toEqual({
        wind_speed: wind?.toString() ?? null,
        temperature: temperature?.toString() ?? null,
        humidity: humidity?.toString() ?? null,
        actual_gallons_applied: gallons?.toString() ?? null,
        wind_direction: direction,
        notes,
      });

      expect(JSON.parse(localSql(`SELECT jsonb_build_array(j.status, a.wind_speed, a.temperature,
        a.humidity, a.actual_gallons_applied, a.wind_direction, a.notes, a.actual_start_time IS NOT NULL)
        FROM public.jobs j JOIN public.job_applied_info a ON a.job_id = j.id WHERE j.id = '${job}';`)))
        .toEqual(['completed', wind, temperature, humidity, gallons, direction, notes, true]);
      expect(JSON.parse(localSql(`SELECT jsonb_agg(jsonb_build_array(weather_conditions->'wind_speed',
        weather_conditions->'temperature', weather_conditions->'humidity', total_volume, total_acres))
        FROM public.application_records WHERE source_type = 'job' AND source_id = '${job}';`)))
        .toEqual([[wind, temperature, humidity, gallons, 40]]);
      await page.reload();
      await expect(page.getByRole('heading', { name: 'Completion Weather Snapshot' })).toBeVisible();
      await expect(page.getByText(`${wind ?? '-'} mph`, { exact: true })).toBeVisible();
      await expect(page.getByText(`${temperature ?? '-'}°F`, { exact: true })).toBeVisible();
      await expect(page.getByRole('button', complete)).toHaveCount(0);
    } finally {
      const sqlKeys = keys.map((key) => `'${key.replaceAll("'", "''")}'`).join(', ') || 'NULL';
      localSql(`BEGIN; SET LOCAL session_replication_role = replica;
        DELETE FROM public.idempotency_keys WHERE operation IN ('start_job', 'complete_job')
          AND idempotency_key IN (${sqlKeys});
        DELETE FROM public.activity_feed WHERE related_entity_id = '${job}' OR description LIKE 'Job ${jobNumber} %';
        DELETE FROM public.application_record_fields WHERE application_record_id IN
          (SELECT id FROM public.application_records WHERE source_type = 'job' AND source_id = '${job}');
        DELETE FROM public.application_records WHERE source_type = 'job' AND source_id = '${job}';
        DELETE FROM public.job_applied_info WHERE job_id = '${job}';
        DELETE FROM public.job_fields WHERE job_id = '${job}';
        DELETE FROM public.jobs WHERE id = '${job}';
        DELETE FROM public.fields WHERE id = '${field}';
        DELETE FROM public.customers WHERE id = '${customer}';
        COMMIT;`);
    }
  });
}
