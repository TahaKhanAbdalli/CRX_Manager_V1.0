import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { IS_SCREEN_WALK } from '../target.mjs';
import { localSql } from './local-db';

async function openDocuments(page: Page) {
  const section = page.getByRole('heading', { name: 'Documents', exact: true }).getByRole('button');
  await expect(section).toBeVisible();
  if (await section.getAttribute('aria-expanded') === 'false') await section.click();
}

test('customer document upload completion leaves the next file and its fields intact', async ({ page }) => {
  test.skip(!IS_SCREEN_WALK, 'Requires the checkout-owned walkthrough lane.');
  test.setTimeout(75_000);
  const customer = randomUUID();
  const name = `Invented Documents Farm ${customer.slice(0, 8)}`;
  const first = { filename: 'first-invented.pdf', document_type: 'license', effective_date: '2026-01-01', expiration_date: '2027-01-01', notes: 'First invented note' };
  const second = { filename: 'second-invented.pdf', document_type: 'map', effective_date: '2026-03-01', expiration_date: '2027-03-01', notes: 'Second invented note' };
  const releaseFirst = Promise.withResolvers<void>();
  const firstStarted = Promise.withResolvers<void>();
  const releaseSecond = Promise.withResolvers<void>();
  const secondStarted = Promise.withResolvers<void>();
  const transfers: string[] = [];
  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, apikey, content-type, x-client-info, x-upsert',
    'access-control-allow-methods': 'POST, PUT, OPTIONS',
  };
  localSql(`INSERT INTO public.customers (id, farm_name) VALUES ('${customer}', '${name}');`);

  try {
    await page.routeWebSocket(/\/realtime\/v1\/websocket/, () => {});
    // The normal walkthrough lane does not run this Edge Function. Simulate the byte transfer only.
    await page.route('**/functions/v1/customer-document-files', async (route) => {
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
      const request = route.request().postDataJSON() as { action: string; customer_id: string; filename: string };
      expect(request.action).toBe('prepare_upload');
      expect(request.customer_id).toBe(customer);
      expect([first.filename, second.filename]).toContain(request.filename);
      await route.fulfill({ headers: cors, json: { storage_path: `${customer}/${randomUUID()}-${request.filename}`, token: 'invented-local-token' } });
    });
    await page.route(/\/storage\/v1\/object\/upload\/sign\/customer-documents\//, async (route) => {
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
      const path = new URL(route.request().url()).pathname;
      const filename = [first.filename, second.filename].find((file) => path.endsWith(file));
      expect(filename).toBeDefined();
      transfers.push(filename!);
      if (filename === first.filename) {
        firstStarted.resolve();
        await releaseFirst.promise;
      } else {
        secondStarted.resolve();
        await releaseSecond.promise;
      }
      await route.fulfill({ headers: cors, json: { Key: path } });
    });

    await page.goto('/login');
    await page.locator('#email').fill(process.env.LOCAL_TEST_EMAIL!);
    await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
    await page.getByRole('button', { name: /sign in/i }).click();
    await expect(page).not.toHaveURL(/login/);
    await page.goto(`/customers/${customer}`);
    await openDocuments(page);

    const file = page.getByLabel('File', { exact: true });
    const type = page.getByLabel('Document type', { exact: true });
    const effective = page.getByLabel('Effective date', { exact: true });
    const expires = page.getByLabel('Expiration date', { exact: true });
    const notes = page.getByLabel('Notes (optional)', { exact: true });
    const upload = page.getByRole('button', { name: 'Upload document', exact: true });
    const selectFile = (draft: typeof first) => file.setInputFiles({
      name: draft.filename, mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\nInvented proof'),
    });
    await selectFile(first);
    await type.selectOption(first.document_type);
    await effective.fill(first.effective_date);
    await expires.fill(first.expiration_date);
    await notes.fill(first.notes);
    await upload.click();
    await firstStarted.promise;
    await expect(upload).toBeDisabled();
    await selectFile(second);
    await type.selectOption(second.document_type);
    await effective.fill(second.effective_date);
    await notes.fill(second.notes);
    releaseFirst.resolve();
    await expect(page.getByRole('button', { name: `Download ${first.filename}` })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('first-saved-next-selection.png') });
    await expect(page.getByText(`Selected: ${second.filename}`, { exact: false })).toBeVisible();
    await expect(type).toHaveValue(second.document_type);
    await expect(effective).toHaveValue(second.effective_date);
    await expect(expires).toHaveValue('');
    await expect(notes).toHaveValue(second.notes);

    await expires.fill(second.expiration_date);
    await upload.click();
    await secondStarted.promise;
    await notes.fill('Notes for a later file');
    releaseSecond.resolve();
    await expect(page.getByRole('button', { name: `Download ${second.filename}` })).toBeVisible();
    await expect(file).toHaveValue('');
    await expect(type).toHaveValue('other');
    await expect(effective).toHaveValue('');
    await expect(expires).toHaveValue('');
    await expect(notes).toHaveValue('Notes for a later file');
    expect(transfers).toEqual([first.filename, second.filename]);
    const saved = localSql(`SELECT json_agg(row_to_json(d) ORDER BY d.filename) FROM (
      SELECT filename, document_type, effective_date, expiration_date, notes
      FROM public.customer_documents WHERE customer_id = '${customer}'
    ) d;`);
    expect(JSON.parse(saved)).toEqual([first, second]);
    await page.reload();
    await openDocuments(page);
    await expect(page.getByRole('button', { name: `Download ${first.filename}` })).toBeVisible();
    await expect(page.getByRole('button', { name: `Download ${second.filename}` })).toBeVisible();
  } finally {
    releaseFirst.resolve();
    releaseSecond.resolve();
    await page.unrouteAll({ behavior: 'wait' });
    try {
      localSql(`BEGIN;
        DELETE FROM public.activity_feed WHERE customer_id = '${customer}';
        DELETE FROM public.customer_documents WHERE customer_id = '${customer}';
        DELETE FROM public.customers WHERE id = '${customer}';
        COMMIT;`);
    } catch (error) {
      expect.soft(error, 'Invented customer and metadata cleanup').toBeUndefined();
    }
  }
});
