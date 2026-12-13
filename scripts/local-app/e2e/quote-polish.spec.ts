import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { localSql } from './local-db';

// PR 9: category filter and "Show more" in the product picker, and the notes printed above and below a section.
const run = randomUUID().slice(0, 8);
const customerId = randomUUID();
const farm = `Polish Farm ${run}`;
const fertilizers = Array.from({ length: 55 }, (_, i) => ({ id: randomUUID(), name: `Polish ${run} Fert ${String(i + 1).padStart(2, '0')}`, category: i % 2 ? 'Liquid Fertilizer' : 'Foliar Fertilizer' }));
const herbicide = { id: randomUUID(), name: `Polish ${run} Herb`, category: 'Herbicide' };
const all = [...fertilizers, herbicide];

function seed() {
  localSql(`BEGIN;
    INSERT INTO public.customers (id, farm_name, contact_name, assigned_tier, default_commission_split)
      VALUES ('${customerId}', '${farm}', 'Invented Contact', 1, '{"splits":[]}');
    INSERT INTO public.products (id, product_name, category, product_form, inventory_unit, unit_size, rate_per_acre, rate_unit, quoting_notes, is_active)
      VALUES ${all.map((p) => `('${p.id}', '${p.name}', '${p.category}', 'liquid', 'Gal', 'Gal', 1, 'Gal', 'Default grower note', true)`).join(', ')};
    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET tier1_price = 7.25, current_cost = 2.25 WHERE id IN (${all.map((p) => `'${p.id}'`).join(', ')});
    SET LOCAL session_replication_role = origin;
    COMMIT;`);
}

async function signIn(page: Page) {
  await page.goto('/login');
  await page.locator('#email').fill(process.env.LOCAL_TEST_EMAIL!);
  await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

const sectionNotes = (quoteId: string) => localSql(`SELECT coalesce(section_notes, '<null>') FROM public.quote_sections WHERE quote_id = '${quoteId}'`);
const headerNotes = (quoteId: string) => localSql(`SELECT coalesce(section_header_notes, '<null>') FROM public.quote_sections WHERE quote_id = '${quoteId}'`);

test.beforeAll(seed);
test.beforeEach(async ({ page }) => signIn(page));

test('picker filters by category and shows 50 at a time; section notes above and below the products', async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto('/quotes/new');
  await page.getByRole('combobox', { name: 'Customer', exact: true }).fill(farm);
  await page.getByRole('option', { name: new RegExp(`^${farm}`) }).click();
  await page.getByRole('button', { name: 'Add one', exact: true }).click();
  await page.getByRole('button', { name: 'Select product', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Select Product' });
  await dialog.getByPlaceholder(/search by name, SKU, category, or vendor/i).fill(`Polish ${run}`);
  const rows = dialog.getByRole('button', { name: new RegExp(`^Polish ${run}`) });
  await expect(rows).toHaveCount(50);
  await dialog.getByRole('button', { name: 'Show 50 more (6 left)' }).click();
  await expect(rows).toHaveCount(56);
  const toggle = (name: string) => dialog.getByRole('group', { name: 'Product category' }).getByRole('button', { name, exact: true });
  await toggle('Herbicide').click();
  await expect(toggle('Herbicide')).toHaveAttribute('aria-pressed', 'true');
  await expect(rows).toHaveCount(1);
  await toggle('Fertilizer').click();
  await expect(rows).toHaveCount(50);
  await test.info().attach('picker-fertilizer', { body: await page.screenshot(), contentType: 'image/png' });
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth), `picker overflow at ${width}px`).toBeLessThanOrEqual(0);
    if (width === 390) await test.info().attach('picker-390px', { body: await page.screenshot(), contentType: 'image/png' });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await toggle('Herbicide').click();
  await rows.first().click();
  await expect(dialog).toBeHidden();

  // The picked product's default note shows; E9's blank-note behavior is proven in QuoteBuilder.test.tsx.
  await expect(page.getByText('Note: Default grower note')).toBeVisible();
  await page.getByLabel('Acres', { exact: true }).fill('80');
  const saved = page.waitForResponse((r) => r.url().endsWith('/rpc/save_quote'));
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  expect((await saved).ok()).toBe(true);
  await expect(page).toHaveURL(/\/quotes\/[0-9a-f-]{36}$/i);
  const quoteId = page.url().split('/').at(-1)!;

  // B5: a note printed below the section (older quotes, rollover, templates) gets a box.
  localSql(`UPDATE public.quote_sections SET section_notes = 'Old rollover note' WHERE quote_id = '${quoteId}'`);
  await page.reload();
  const below = page.getByRole('textbox', { name: 'Note printed below this section' });
  await expect(below).toHaveValue('Old rollover note');
  await below.fill('');
  await expect(below).toBeVisible();
  await below.fill('Edited below note');
  await test.info().attach('below-section-note', { body: await page.screenshot(), contentType: 'image/png' });
  let resave = page.waitForResponse((r) => r.url().endsWith('/rpc/save_quote'));
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  expect((await resave).ok()).toBe(true);
  await expect.poll(() => sectionNotes(quoteId)).toBe('Edited below note');

  await page.getByRole('button', { name: 'Remove the note printed below this section' }).click();
  await expect(below).toHaveCount(0);
  resave = page.waitForResponse((r) => r.url().endsWith('/rpc/save_quote'));
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  expect((await resave).ok()).toBe(true);
  await expect.poll(() => sectionNotes(quoteId)).toBe('<null>');

  // Mason 2026-12-12: add a note above and a note below the products; each box sits where it prints.
  await page.getByRole('button', { name: 'Add note above products', exact: true }).click();
  const above = page.getByRole('textbox', { name: 'Note printed above this section' });
  await expect(above).toBeFocused();
  await above.fill('Apply before 10am');
  await page.getByRole('button', { name: 'Add note below products', exact: true }).click();
  await below.fill('Keep from freezing');
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const [aboveBox, acresBox, belowBox] = await Promise.all([above, page.getByLabel('Acres', { exact: true }), below].map((l) => l.boundingBox()));
    expect(aboveBox!.y, `above note over the products at ${width}px`).toBeLessThan(acresBox!.y);
    expect(belowBox!.y, `below note under the products at ${width}px`).toBeGreaterThan(acresBox!.y);
    await above.scrollIntoViewIfNeeded();
    await test.info().attach(`section-notes-${width}px`, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  resave = page.waitForResponse((r) => r.url().endsWith('/rpc/save_quote'));
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  expect((await resave).ok()).toBe(true);
  await expect.poll(() => headerNotes(quoteId)).toBe('Apply before 10am');
  await expect.poll(() => sectionNotes(quoteId)).toBe('Keep from freezing');

  // Clear keeps the box open; Remove closes it. Both save as no note and stay gone after a reload.
  await page.getByRole('button', { name: 'Clear the note printed above this section' }).click();
  await expect(above).toHaveValue('');
  await expect(above).toBeVisible();
  await page.getByRole('button', { name: 'Remove the note printed below this section' }).click();
  await expect(below).toHaveCount(0);
  resave = page.waitForResponse((r) => r.url().endsWith('/rpc/save_quote'));
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  expect((await resave).ok()).toBe(true);
  await expect.poll(() => headerNotes(quoteId)).toBe('<null>');
  await expect.poll(() => sectionNotes(quoteId)).toBe('<null>');
  await page.reload();
  await expect(page.getByRole('button', { name: 'Add note above products', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add note below products', exact: true })).toBeVisible();
  await expect(above).toHaveCount(0);
  await expect(below).toHaveCount(0);
});
