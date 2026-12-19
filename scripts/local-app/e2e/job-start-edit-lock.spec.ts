import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { localSql } from './local-db';

// #3804: Start Job reloads the job when it succeeds. While Start is saving, the job form is locked, so nothing
// typed then can be lost; once the started job has loaded the form opens again and Start has worked normally.
const email = process.env.LOCAL_TEST_EMAIL!;
const run = randomUUID().slice(0, 8);
const customer = randomUUID();
const farmField = randomUUID();
const fieldName = `Invented Start Lock Field ${run}`;
const sql = (text: string) => localSql(text);

async function signIn(page: Page) {
  await page.goto('/login');
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/login/);
}

test.beforeAll(() => {
  sql(`INSERT INTO public.customers (id, farm_name, assigned_tier) VALUES ('${customer}', 'Invented Start Lock Farm ${run}', 1);
    INSERT INTO public.fields (id, customer_id, field_name, total_acres) VALUES ('${farmField}', '${customer}', '${fieldName}', 10);`);
});

test.afterAll(() => {
  const ids = `SELECT id FROM public.jobs WHERE customer_id = '${customer}'`;
  // Invented test rows only, in the local test database.
  sql(`BEGIN; SET LOCAL session_replication_role = replica;
    DELETE FROM public.idempotency_keys WHERE (result->>'job_id')::uuid IN (${ids});
    DELETE FROM public.activity_feed WHERE related_entity_id IN (${ids});
    DELETE FROM public.job_chemicals WHERE job_id IN (${ids});
    DELETE FROM public.job_fields WHERE job_id IN (${ids});
    DELETE FROM public.jobs WHERE customer_id = '${customer}';
    DELETE FROM public.fields WHERE id = '${farmField}';
    DELETE FROM public.customers WHERE id = '${customer}';
    COMMIT;`);
});

test('editing pauses while a slow Start saves, then Start has worked and editing resumes', async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  await signIn(page);

  // An invented scheduled job, made through the screen.
  await page.goto(`/jobs/new?customer_id=${customer}`);
  await expect(page.getByRole('heading', { name: /New Job/ })).toBeVisible();
  await page.getByRole('button', { name: 'Add Field' }).click();
  await page.getByPlaceholder('Select field...').fill(fieldName);
  await page.getByRole('option', { name: fieldName }).click();
  await page.locator('div:has(> label:text-is("Acres")) input').first().fill('10');
  const notes = page.getByPlaceholder('Job notes...');
  await notes.fill('typed before start');
  await page.getByRole('button', { name: /Save Job/ }).click();
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/, { timeout: 20_000 });
  const jobId = page.url().split('/').pop()!;
  await expect(page.getByRole('button', { name: 'Start Job' })).toBeVisible({ timeout: 20_000 });
  await expect(notes).toBeEnabled();
  await expect(notes).toHaveValue('typed before start');

  await page.getByRole('button', { name: 'Save as worksheet' }).click();
  const worksheetTank = page.getByLabel('Tank capacity (gal)', { exact: true });
  await worksheetTank.fill('777');

  // Hold Start's reply for 4 seconds, as a slow connection would.
  let releaseStart = () => {};
  const startHeld = new Promise<void>((resolve) => { releaseStart = resolve; });
  await page.route('**/rest/v1/rpc/start_job', async (route) => { await startHeld; await route.continue(); });
  const startReply = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith('/rpc/start_job'), { timeout: 30_000 });
  await page.getByRole('button', { name: 'Start Job' }).click();

  // While Start is saving, the form cannot be changed.
  await expect(notes).toBeDisabled();
  await expect(page.getByLabel('Ground crew')).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Save Changes' })).toHaveCount(0);
  // Complete Job waits too: its dialog's weather and notes would be replaced by Start's reload.
  await expect(page.getByRole('button', { name: 'Complete Job' })).toBeDisabled();
  // An open loader worksheet draft (saved separately from the job) stays open and keeps its value.
  await expect(worksheetTank).toHaveValue('777');
  await page.screenshot({ path: testInfo.outputPath('1-while-start-saves.png'), fullPage: true });
  expect(sql(`SELECT status FROM public.jobs WHERE id = '${jobId}';`)).toBe('scheduled');

  setTimeout(releaseStart, 4000);
  expect((await startReply).ok()).toBe(true);
  await expect(page.getByText('Job started')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('button', { name: 'Complete Job' })).toBeEnabled({ timeout: 20_000 });
  await expect(worksheetTank).toHaveValue('777');
  await expect(page.getByRole('button', { name: 'Start Job' })).toHaveCount(0);
  expect(sql(`SELECT status FROM public.jobs WHERE id = '${jobId}';`)).toBe('in_progress');

  // The started job has loaded: the form opens again with the saved notes, and a new edit saves.
  await expect(notes).toBeEnabled({ timeout: 20_000 });
  await expect(notes).toHaveValue('typed before start');
  await page.screenshot({ path: testInfo.outputPath('2-after-start.png'), fullPage: true });
  await notes.fill('typed after start');
  await page.getByRole('button', { name: 'Save Changes' }).click();
  await expect.poll(() => sql(`SELECT notes FROM public.jobs WHERE id = '${jobId}';`), { timeout: 20_000 }).toBe('typed after start');
  await page.reload();
  await expect(notes).toHaveValue('typed after start', { timeout: 20_000 });
});
