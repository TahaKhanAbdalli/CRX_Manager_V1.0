// Quote Page Upgrades PR 10 (per-acre PDF: F2-PDF, F7), browser proof on the local test database.
// Contract: docs/plans/2026-12-13-quote-per-acre-pdf-CONTRACT.md. The email is caught before it leaves.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { localSql } from './local-db';

const run = randomUUID().slice(0, 8);
const customerId = randomUUID();
const farm = `Per Acre Proof Farm ${run}`;
const growerEmail = `per-acre-${run}@fixture.example.test`;
const A = { id: randomUUID(), name: `PerAcre Alpha ${run}`, price: '10.00', rate: 2 };
const B = { id: randomUUID(), name: `PerAcre Beta ${run}`, price: '2.37', rate: 0.333 };

// The three saved layouts as production has them (read-only query, 2026-12-13); the local baseline has none.
const LAYOUTS = [
  ['Program Detail', '["product", "notes", "sug_rate", "actual_rate", "acres", "qty", "price_unit", "price_per_acre"]', true],
  ['Simple Pricing', '["product", "notes", "price_unit", "price_per_acre"]', false],
  ['Summary', '["product", "qty", "total_price"]', false],
] as const;
const layoutIds: string[] = [];

function seed() {
  if (localSql('SELECT count(*) FROM public.quote_pdf_templates') === '0') {
    for (const [name, columns, isDefault] of LAYOUTS) {
      layoutIds.push(localSql(`INSERT INTO public.quote_pdf_templates (template_name, columns, is_default, is_system)
        VALUES ('${name}', '${columns}', ${isDefault}, true) RETURNING id`).split('\n')[0]);
    }
  }
  localSql(`BEGIN;
    INSERT INTO public.customers (id, farm_name, contact_name, email, assigned_tier, default_commission_split)
      VALUES ('${customerId}', '${farm}', 'Invented Contact', '${growerEmail}', 1, '{"splits":[]}');
    INSERT INTO public.products (id, product_name, product_form, inventory_unit, unit_size, rate_per_acre, rate_unit, is_active)
      VALUES ${[A, B].map((p) => `('${p.id}', '${p.name}', 'liquid', 'Gal', 'Gal', ${p.rate}, 'Gal', true)`).join(', ')};
    SET LOCAL session_replication_role = replica;
    ${[A, B].map((p) => `UPDATE public.products SET tier1_price = ${p.price}, current_cost = 1.00 WHERE id = '${p.id}';`).join('\n')}
    COMMIT;`);
}

async function signIn(page: Page) {
  await page.goto('/login');
  await page.locator('#email').fill(process.env.LOCAL_TEST_EMAIL!);
  await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

const names = (page: Page) => page.getByRole('combobox', { name: 'Section name' });

async function addLine(page: Page, p: typeof A, acres: number, first = false) {
  await page.getByRole('button', { name: first ? 'Add one' : 'Add product', exact: true }).last().click();
  await page.getByRole('button', { name: 'Select product', exact: true }).last().click();
  await page.getByPlaceholder(/search by name, SKU, category, or vendor/i).fill(p.name);
  await page.getByRole('dialog', { name: 'Select Product' }).getByRole('button', { name: new RegExp(p.name) }).click();
  const box = page.getByLabel('Acres', { exact: true }).last();
  await box.fill('');
  await box.fill(String(acres));
}

async function pdfText(bytes: Uint8Array) {
  const load = getDocument({ data: bytes });
  const pdf = await load.promise;
  try {
    const pages = await Promise.all(Array.from({ length: pdf.numPages }, async (_, i) => (await pdf.getPage(i + 1)).getTextContent()));
    // pdf.js collapses the PDF's double spaces, so compare with single spaces.
    return pages.flatMap((pg) => pg.items.map((item) => ('str' in item ? item.str : ''))).join(' | ').replace(/ {2,}/g, ' ');
  } finally {
    await load.destroy();
  }
}

async function download(page: Page, preview: Locator) {
  await expect(preview.getByRole('img', { name: /Quote .*page 1 of/ })).toBeVisible();
  const [file] = await Promise.all([page.waitForEvent('download'), preview.getByRole('button', { name: 'Download', exact: true }).click()]);
  return pdfText(new Uint8Array(readFileSync((await file.path())!)));
}

async function pickLayout(page: Page, preview: Locator, name: string) {
  await preview.getByRole('button', { name: /PDF layout/ }).click();
  await page.getByRole('option', { name, exact: true }).click();
  await expect(preview.getByRole('button', { name: /PDF layout/ })).toContainText(name);
  // Email waits for the preview to finish redrawing with the new columns.
  await expect(preview.getByRole('button', { name: 'Email to grower', exact: true })).toBeEnabled();
}

// Burndown, 7 ac each: Alpha 2 Gal/ac x 7 x $10.00 = $140.00; Beta 0.333 Gal/ac x 7 = 2.331 Gal x $2.37 = $5.52.
// $145.52 / 7 = $20.7886, so $20.79 per acre (one rounding of the pass total).
// Post-emerge corn, 100 ac and 80 ac (mixed): Alpha $2,000.00 + Beta 26.64 Gal x $2.37 = $63.14; pass total $2,063.14.
// Its $/acre is price x rate per line whatever the acres (Mason, 2026-12-15): $20.00 + 0.333 x $2.37 = $20.79.
const BURNDOWN_LINE = 'Section total: $145.52 · $20.79 per acre';
const BURNDOWN_ROW = 'Burndown ($20.79/acre)';
const MIXED_LINE = 'Section total: $2,063.14 · $20.79 per acre';
const MIXED_ROW = 'Post-emerge corn ($20.79/acre)';

test.beforeAll(seed);
// Invented rows stay, as in the other quote specs (unique names per run). Only the layouts this run added go.
test.afterAll(() => {
  if (layoutIds.length) localSql(`DELETE FROM public.quote_pdf_templates WHERE id IN (${layoutIds.map((id) => `'${id}'`).join(', ')})`);
});
test.beforeEach(async ({ page }) => signIn(page));

test('the pass $/acre prints on the section line and totals box in preview, download and email; Per Acre has its columns', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto('/quotes/new');
  await page.getByRole('combobox', { name: 'Customer', exact: true }).fill(farm);
  await page.getByRole('option', { name: new RegExp(`^${farm}`) }).click();
  await names(page).first().fill('Burndown');
  await addLine(page, A, 7, true);
  await addLine(page, B, 7);
  await page.getByRole('button', { name: /Add a section/ }).click();
  await names(page).last().fill('Post-emerge corn');
  await addLine(page, A, 100, true);
  await addLine(page, B, 80);

  // The staff screen shows the same figure the PDF will print.
  await expect(page.getByRole('group', { name: 'Burndown', exact: true }).getByText('$20.79 / acre')).toBeVisible();
  await expect(page.getByRole('group', { name: 'Post-emerge corn', exact: true }).getByText('$20.79 / acre')).toBeVisible();

  const saved = page.waitForResponse((r) => r.url().endsWith('/rpc/save_quote'));
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  const yes = page.getByRole('button', { name: "Yes, they're right" });
  await Promise.race([saved, yes.waitFor({ timeout: 10_000 }).then(() => yes.click(), () => undefined)]);
  expect((await saved).ok()).toBe(true);
  await expect(page).toHaveURL(/\/quotes\/[0-9a-f-]{36}$/i);

  await page.getByRole('button', { name: 'Preview & send', exact: true }).click();
  const preview = page.getByRole('dialog', { name: 'Preview and send' });

  // Program Detail (the default, with $/Acre) prints it too.
  const detail = await download(page, preview);
  expect(detail).toContain(BURNDOWN_LINE);
  expect(detail).toContain(BURNDOWN_ROW);
  await test.info().attach('program-detail-preview', { body: await preview.screenshot(), contentType: 'image/png' });

  // Per Acre: its five columns, each pass figure in both places (mixed acres too), no cost.
  await pickLayout(page, preview, 'Per Acre');
  for (const chip of ['Product', 'Rate', 'Acres', '$/Acre', 'Total']) {
    await expect(preview.getByRole('button', { name: chip, exact: true })).toHaveAttribute('aria-pressed', 'true');
  }
  for (const chip of ['Notes', 'Quantity', 'Price', 'Category']) {
    await expect(preview.getByRole('button', { name: chip, exact: true })).toHaveAttribute('aria-pressed', 'false');
  }
  const perAcre = await download(page, preview);
  for (const text of [BURNDOWN_LINE, BURNDOWN_ROW, MIXED_LINE, MIXED_ROW, '$2,208.66', '$/Acre', '$20.00', '$0.79']) {
    expect(perAcre).toContain(text);
  }
  expect(perAcre).not.toMatch(/Mixed acres/);
  expect(perAcre).not.toMatch(/Cost|Margin|Profit/);
  await test.info().attach('per-acre-preview', { body: await preview.screenshot(), contentType: 'image/png' });
  await test.info().attach('per-acre-text', { body: perAcre, contentType: 'text/plain' });

  // Summary has no $/Acre column, so no pass figure.
  await pickLayout(page, preview, 'Summary');
  const summary = await download(page, preview);
  expect(summary).toContain('Section total: $145.52');
  expect(summary).not.toMatch(/per acre|\/acre/);

  // Email (caught locally, never sent) with Per Acre: the attachment carries the same figures.
  await pickLayout(page, preview, 'Per Acre');
  let sent: { to: string; attachments: Array<{ content: string }> } | undefined;
  await page.route('**/functions/v1/send-email', async (route) => {
    sent = route.request().postDataJSON();
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
  });
  await preview.getByRole('button', { name: 'Email to grower', exact: true }).click();
  // Both passes are Just quoting, so the level reminder asks first.
  const reminder = page.locator('[role="dialog"], [role="alertdialog"]').filter({ hasText: 'Email with 2 sections just quoting?' }).last();
  await reminder.getByRole('button', { name: 'Email', exact: true }).click();
  await expect.poll(() => sent?.to).toBe(growerEmail);
  const emailed = await pdfText(new Uint8Array(Buffer.from(sent!.attachments[0].content, 'base64')));
  for (const text of [BURNDOWN_LINE, BURNDOWN_ROW, MIXED_LINE, '$2,208.66']) expect(emailed).toContain(text);
  expect(emailed).not.toMatch(/Mixed acres|Cost|Margin|Profit/);
  await test.info().attach('emailed-text', { body: emailed, contentType: 'text/plain' });
});
