import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { IS_SCREEN_WALK } from '../target.mjs';
import { localSql } from './local-db';

for (const report of [
  { label: 'chemical application report', filename: 'chemical-application-report' },
  { label: 'applicator sheet', filename: 'applicator-sheet-original' },
  { label: 'loader worksheet', filename: 'loader-worksheet' },
]) {
  test(`overlapping ${report.label} prints each download and stamp once`, async ({ page }) => {
    test.skip(!IS_SCREEN_WALK, 'Requires the checkout-owned walkthrough lane.');
    test.setTimeout(90_000);
    const prefix = `ROW-PRINT-${randomUUID().slice(0, 8)}`;
    const customerId = randomUUID();
    const fieldId = randomUUID();
    const jobs = [
      { id: randomUUID(), number: `${prefix}-A`, stamp: Promise.withResolvers<void>() },
      { id: randomUUID(), number: `${prefix}-B`, stamp: Promise.withResolvers<void>() },
    ];
    const ids = jobs.map(({ id }) => `'${id}'`).join(', ');
    const downloads: string[] = [];
    const stampRequests: string[] = [];
    const stampResponses: number[] = [];
    const pageErrors: string[] = [];
    const stampPath = '**/rest/v1/rpc/stamp_job_printed';
    const failedStamp = Promise.withResolvers<void>();
    const printer = process.env.LOCAL_TEST_EMAIL!.replaceAll("'", "''");

    localSql(`BEGIN;
      INSERT INTO public.customers (id, farm_name) VALUES ('${customerId}', 'Invented Row Print Farm');
      INSERT INTO public.fields (id, customer_id, field_name, total_acres)
        VALUES ('${fieldId}', '${customerId}', 'Invented Row Print Field', 10);
      ${jobs.map(({ id, number }) => `
        INSERT INTO public.jobs (id, job_number, customer_id, job_date, status, total_acres)
          VALUES ('${id}', '${number}', '${customerId}', CURRENT_DATE, 'scheduled', 10);
        INSERT INTO public.job_fields (job_id, field_id, acres_to_treat, sort_order)
          VALUES ('${id}', '${fieldId}', 10, 0);
        INSERT INTO public.job_chemicals (job_id, product_id, quantity, unit, rate_per_acre, rate_unit, customer_supplied)
          VALUES ('${id}', 'c0ca1000-0000-4000-8000-000000000002', 2.5, 'Gal', 0.25, 'Gal', true);`).join('\n')}
      COMMIT;`);

    try {
      await page.routeWebSocket(/\/realtime\/v1\/websocket/, () => {});
      page.on('download', (download) => downloads.push(download.suggestedFilename()));
      page.on('pageerror', (error) => pageErrors.push(error.message));
      page.on('response', (response) => {
        if (response.url().endsWith('/rpc/stamp_job_printed')) stampResponses.push(response.status());
      });
      await page.route(stampPath, async (route) => {
        const body = route.request().postDataJSON() as { p_job_id?: string } | null;
        const job = jobs.find(({ id }) => id === body?.p_job_id);
        if (job) {
          stampRequests.push(job.id);
          await job.stamp.promise;
        }
        await route.continue();
      });
      await page.goto('/login');
      await page.locator('#email').fill(process.env.LOCAL_TEST_EMAIL!);
      await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
      await page.getByRole('button', { name: /sign in/i }).click();
      await expect(page).not.toHaveURL(/login/);
      await page.goto('/jobs');
      const filter = page.getByRole('textbox', { name: 'Filter by job number' });
      await filter.fill(prefix);
      await filter.press('Enter');

      const [first, second] = jobs.map(({ number }) =>
        page.getByRole('button', { name: `Print ${report.label} for job ${number}`, exact: true }));
      await first.click();
      await expect.poll(() => stampRequests, { timeout: 15_000 }).toEqual([jobs[0].id]);
      await expect(first).toBeDisabled();
      await second.click();
      await expect.poll(() => stampRequests, { timeout: 15_000 }).toEqual(jobs.map(({ id }) => id));
      const firstStayedDisabled = await first.isDisabled();
      await expect(second).toBeDisabled();

      jobs[0].stamp.resolve();
      await expect.poll(() => stampResponses).toEqual([200]);
      await expect(page.getByText(`${report.label[0].toUpperCase()}${report.label.slice(1)} generated`, { exact: true })).toBeVisible();
      await expect(first).toBeEnabled();
      const secondStayedDisabled = await second.isDisabled();
      await page.screenshot({ path: test.info().outputPath('first-finished-second-pending.png') });
      // A native activation is ignored by a disabled button and reaches the broken handler on the old code.
      await second.evaluate((button: HTMLButtonElement) => button.click());
      // On the broken build, let the duplicate reach the server before releasing either request.
      if (!secondStayedDisabled) await expect.poll(() => stampRequests.length, { timeout: 15_000 }).toBe(3);

      jobs[1].stamp.resolve();
      await expect.poll(() => stampResponses.length).toBe(stampRequests.length);
      await expect(second).toBeEnabled();
      expect.soft(firstStayedDisabled, 'Starting the second print keeps the first button disabled').toBe(true);
      expect.soft(secondStayedDisabled, 'Finishing the first print keeps the second button disabled').toBe(true);
      expect.soft(stampRequests, 'One real stamp request per job').toEqual(jobs.map(({ id }) => id));
      expect.soft(stampResponses, 'Both stamps succeeded').toEqual([200, 200]);
      expect.soft(downloads, 'One PDF per job').toEqual(jobs.map(({ number }) => `${report.filename}-${number}.pdf`));
      expect(pageErrors).toEqual([]);
      expect(localSql(`SELECT count(*) FROM public.jobs j JOIN public.profiles p ON p.id = j.last_printed_by
        WHERE j.id IN (${ids}) AND j.printed_at IS NOT NULL AND p.email = '${printer}';`)).toBe('2');

      if (report.filename === 'chemical-application-report') {
        await test.step('fast double click, another report on the same job, and failed stamp recovery', async () => {
          let attempts = 0;
          const before = downloads.length;
          await page.route(stampPath, async (route) => {
            attempts += 1;
            if (attempts === 1) {
              await failedStamp.promise;
              await route.fulfill({ status: 500, json: { message: 'Invented stamp outage' } });
            } else {
              await route.continue();
            }
          });
          await first.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
          await expect.poll(() => attempts, { timeout: 15_000 }).toBe(1);
          const sheet = page.getByRole('button', { name: `Print applicator sheet for job ${jobs[0].number}`, exact: true });
          await sheet.press('Enter');
          await expect.poll(() => stampResponses).toEqual([200, 200, 200]);
          await expect(first).toBeDisabled();
          await expect(sheet).toBeEnabled();
          failedStamp.resolve();
          await expect.poll(() => stampResponses).toEqual([200, 200, 200, 500]);
          await expect(first).toBeEnabled();
          expect(attempts).toBe(2);
          expect(downloads.slice(before)).toEqual([
            `chemical-application-report-${jobs[0].number}.pdf`, `applicator-sheet-original-${jobs[0].number}.pdf`,
          ]);
        });
      }
    } finally {
      failedStamp.resolve();
      for (const job of jobs) job.stamp.resolve();
      await page.unrouteAll({ behavior: 'wait' });
      localSql(`BEGIN;
        DELETE FROM public.activity_feed WHERE related_entity_type = 'job' AND related_entity_id IN (${ids});
        DELETE FROM public.jobs WHERE id IN (${ids});
        DELETE FROM public.fields WHERE id = '${fieldId}';
        DELETE FROM public.customers WHERE id = '${customerId}';
        COMMIT;`);
    }
  });
}
