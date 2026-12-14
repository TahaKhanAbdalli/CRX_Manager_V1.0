// Quote Page Upgrades PR 5 (E4, one shared Save-check), browser proof on the local test database:
// Save lists every form problem at once, jumps to the first (opening a collapsed section), asks the
// acres question only once the form is clear, and a clean quote saves.
import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { localSql } from './local-db';

const run = randomUUID().slice(0, 8);
const customerId = randomUUID();
const farm = `Save Check Farm ${run}`;
const product = { id: randomUUID(), name: `Save Check Product ${run}` };

test.beforeAll(() => {
  localSql(`BEGIN;
    INSERT INTO public.customers (id, farm_name, contact_name, assigned_tier, default_commission_split)
      VALUES ('${customerId}', '${farm}', 'Invented Contact', 1, '{"splits":[]}');
    INSERT INTO public.products (id, product_name, product_form, inventory_unit, unit_size, rate_per_acre, rate_unit, is_active)
      VALUES ('${product.id}', '${product.name}', 'liquid', 'Gal', 'Gal', 2, 'Gal', true);
    SET LOCAL session_replication_role = replica;
    UPDATE public.products SET tier1_price = 10.00, current_cost = 6.00 WHERE id = '${product.id}';
    COMMIT;`);
});

async function signIn(page: Page) {
  await page.goto('/login');
  await page.locator('#email').fill(process.env.LOCAL_TEST_EMAIL!);
  await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

async function chooseProduct(page: Page) {
  await page.getByRole('button', { name: 'Select product', exact: true }).last().click();
  await page.getByPlaceholder(/search by name, SKU, category, or vendor/i).fill(product.name);
  await page.getByRole('dialog', { name: 'Select Product' }).getByRole('button', { name: new RegExp(product.name) }).click();
}

const shot = async (page: Page, name: string) =>
  test.info().attach(name, { body: await page.screenshot(), contentType: 'image/png' });

for (const viewport of [{ name: 'desktop', width: 1280, height: 800 }, { name: 'phone', width: 390, height: 844 }]) {
  test(`Save lists every problem and jumps to the first (${viewport.name})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    let saveRequests = 0;
    page.on('request', (request) => { if (request.url().endsWith('/rpc/save_quote')) saveRequests += 1; });
    await signIn(page);
    await page.goto('/quotes/new');
    const save = page.getByRole('button', { name: 'Save draft', exact: true }).first();
    const problems = page.getByRole('region', { name: 'Problems to fix before saving' });

    // No customer yet: it is listed with the rest, not on its own.
    // "Add one" does nothing but say so while products are still loading.
    await expect(async () => {
      await page.getByRole('button', { name: 'Add one' }).click({ timeout: 1000 });
      await expect(page.getByRole('button', { name: 'Select product', exact: true })).toBeVisible({ timeout: 5000 });
    }).toPass();
    await chooseProduct(page);
    await page.getByLabel('Actual rate').fill('');
    await page.getByLabel('Acres', { exact: true }).fill('40');
    await page.getByRole('button', { name: /^Add a section/ }).click();
    await page.getByRole('button', { name: 'Collapse section' }).first().click();
    await expect(page.getByLabel('Actual rate')).toHaveCount(0);

    await save.click();
    await expect(problems.getByRole('listitem')).toHaveText([
      'Please select a customer',
      `"${product.name}" in "Section 1" has acres but no rate. Both are required.`,
      'Section "Section 2" has no products. Add items or remove the section.',
    ]);
    await expect(page.getByRole('alert').filter({ hasText: 'Not saved: fix 3 items.' })).toBeVisible();
    // The first problem in page order is the customer box.
    await expect(page.locator('#quote-customer')).toBeFocused();
    await shot(page, `${viewport.name}-three-problems`);

    await page.getByRole('combobox', { name: 'Customer', exact: true }).fill(farm);
    await page.getByRole('option', { name: new RegExp(`^${farm}`) }).click();
    await expect(problems.getByRole('listitem')).toHaveCount(2);

    // Now the first problem is inside the collapsed section: Save opens it and focuses the box.
    await save.click();
    await expect(page.getByLabel('Actual rate')).toBeFocused();
    await expect(page.getByLabel('Actual rate')).toBeInViewport();
    await shot(page, `${viewport.name}-jumped-to-rate`);

    // Tapping a listed problem goes to it.
    await problems.getByRole('button', { name: /Section 2/ }).click();
    await expect(page.getByRole('group', { name: 'Section 2', exact: true })).toBeFocused();

    // A second line copies the acres above, which the page asks about; not while the form has problems.
    await page.getByRole('button', { name: 'Add one' }).click();
    await chooseProduct(page);
    const section1 = page.getByRole('group', { name: 'Section 1', exact: true });
    await section1.getByRole('button', { name: 'Add product', exact: true }).click();
    await section1.getByRole('button', { name: 'Select product', exact: true }).click();
    await page.getByPlaceholder(/search by name, SKU, category, or vendor/i).fill(product.name);
    await page.getByRole('dialog', { name: 'Select Product' }).getByRole('button', { name: new RegExp(product.name) }).click();
    await page.getByLabel('Acres', { exact: true }).last().fill('10');
    await save.click();
    const acresQuestion = page.getByRole('button', { name: "Yes, they're right" });
    await expect(problems.getByRole('listitem')).toHaveCount(1);
    await expect(acresQuestion).toHaveCount(0);
    expect(saveRequests).toBe(0);

    // Save quote inside the preview pop-up: the pop-up closes so the list and the box are in sight.
    await page.getByRole('button', { name: /Preview/ }).first().click();
    const preview = page.getByRole('dialog', { name: 'Preview and send' });
    await preview.getByRole('button', { name: 'Save quote', exact: true }).click();
    await expect(preview).toHaveCount(0);
    await expect(section1.getByLabel('Actual rate').first()).toBeFocused();
    await shot(page, `${viewport.name}-from-preview`);

    await problems.getByRole('button', { name: 'Hide' }).click();
    await expect(problems).toHaveCount(0);
    await section1.getByLabel('Actual rate').first().fill('2');
    await save.click();
    await expect(acresQuestion).toBeVisible();
    await acresQuestion.click();
    await expect(page).toHaveURL(/\/quotes\/[a-f0-9-]{36}$/);
    await expect(problems).toHaveCount(0);
    expect(saveRequests).toBe(1);
    await shot(page, `${viewport.name}-saved`);
  });
}

// #3798 and #3797: a sub-cent price is refused on screen (never sent to the database), and a line's
// negative rate and negative acres are listed together.
test('Save refuses a sub-cent price and lists both negatives on a line', async ({ page }) => {
  let saveRequests = 0;
  page.on('request', (request) => { if (request.url().endsWith('/rpc/save_quote')) saveRequests += 1; });
  await signIn(page);
  await page.goto('/quotes/new');
  await page.getByRole('combobox', { name: 'Customer', exact: true }).fill(farm);
  await page.getByRole('option', { name: new RegExp(`^${farm}`) }).click();
  await expect(async () => {
    await page.getByRole('button', { name: 'Add one' }).click({ timeout: 1000 });
    await expect(page.getByRole('button', { name: 'Select product', exact: true })).toBeVisible({ timeout: 1000 });
  }).toPass();
  await chooseProduct(page);
  await page.getByLabel('Price per unit').fill('10.005');
  await page.getByLabel('Actual rate').fill('-2');
  await page.getByLabel('Acres', { exact: true }).fill('-40');

  await page.getByRole('button', { name: 'Save draft', exact: true }).first().click();
  const problems = page.getByRole('region', { name: 'Problems to fix before saving' });
  await expect(problems.getByRole('listitem')).toHaveText([
    `"${product.name}" in "Section 1" has a price with more than two decimal places. Enter an amount with no more than two decimal places.`,
    `"${product.name}" in "Section 1" has a negative rate.`,
    `"${product.name}" in "Section 1" has negative acres.`,
  ]);
  await expect(page.getByLabel('Price per unit')).toBeFocused();
  await shot(page, 'sub-cent-price-and-negatives');

  await page.getByLabel('Price per unit').fill('10.01');
  await page.getByLabel('Actual rate').fill('2');
  await page.getByLabel('Acres', { exact: true }).fill('40');
  await expect(problems).toHaveCount(0);
  expect(saveRequests).toBe(0);
});
