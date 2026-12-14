import { randomInt, randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { IS_SCREEN_WALK } from '../target.mjs';
import { deleteLocalProducts, localSql } from './local-db';

test('Product Chemistry keeps lookup refusals beside the affected EPA number', async ({ page }) => {
  test.skip(!IS_SCREEN_WALK, 'Requires the checkout-owned walkthrough lane.');
  test.setTimeout(90_000);
  const parent = randomUUID();
  const product = randomUUID();
  const number = `${randomInt(900_000, 1_000_000)}-98765`;
  const name = `Invented EPA Lookup ${product.slice(0, 8)}`;
  const email = process.env.LOCAL_TEST_EMAIL!.replaceAll("'", "''");
  const actor = localSql(`SELECT id FROM public.profiles WHERE email = '${email}' AND role = 'admin';`);
  expect(actor).toMatch(/^[0-9a-f-]{36}$/);
  expect(localSql(`SELECT count(*) FROM public.epa_registrations WHERE epa_registration = '${number}';`)).toBe('0');
  localSql(`BEGIN;
    INSERT INTO public.product_parents (id, name, product_form, formulation_type, category, generic_epa_registration, created_by, updated_by)
      VALUES ('${parent}', '${name} family', 'liquid', 'SL', 'Herbicide', '${number}', '${actor}', '${actor}');
    INSERT INTO public.products (id, product_name, product_form, inventory_unit)
      VALUES ('${product}', '${name}', 'liquid', 'Gal');
    INSERT INTO public.product_parent_members (product_id, parent_id, added_by) VALUES ('${product}', '${parent}', '${actor}');
    COMMIT;`);

  try {
    await page.routeWebSocket(/\/realtime\/v1\/websocket/, () => {});
    await page.goto('/login');
    await page.locator('#email').fill(process.env.LOCAL_TEST_EMAIL!);
    await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
    await page.getByRole('button', { name: /sign in/i }).click();
    await expect(page).not.toHaveURL(/login/);
    await page.goto(`/products/${product}`);
    const panel = page.getByTestId('epa-lookup-panel');
    const row = panel.getByRole('listitem').filter({ hasText: `EPA ${number}` });
    const run = row.getByRole('button', { name: 'Run lookup' });
    const lookupResponse = page.waitForResponse((response) => response.url().endsWith('/rpc/start_epa_lookup'));
    await run.click();
    const refused = await lookupResponse;
    expect(refused.ok()).toBe(false);
    expect(await refused.json()).toMatchObject({ message: expect.stringContaining('EPA_REGISTRATION_MISSING') });
    await expect(run).toBeEnabled();
    await page.screenshot({ path: test.info().outputPath('epa-lookup-refusal.png') });
    await expect(row.getByRole('alert')).toHaveText('This EPA registration has not been added. Add it on the registration screen, then try again.');
    await expect(panel.getByText('EPA_REGISTRATION_MISSING', { exact: false })).toHaveCount(0);
    expect(localSql(`SELECT count(*) FROM public.epa_lookups WHERE parent_id = '${parent}';`)).toBe('0');

    // Another admin can remove the number after this screen reads it.
    localSql(`BEGIN;
      INSERT INTO public.epa_registrations (epa_registration, source, created_by, updated_by)
        VALUES ('${number}', 'invented lookup refusal proof', '${actor}', '${actor}');
      UPDATE public.product_parents SET generic_epa_registration = NULL WHERE id = '${parent}';
      COMMIT;`);
    const staleResponse = page.waitForResponse((response) => response.url().endsWith('/rpc/start_epa_lookup'));
    await run.click();
    const stale = await staleResponse;
    expect(stale.ok()).toBe(false);
    expect(await stale.json()).toMatchObject({ message: expect.stringContaining('EPA_NUMBER_NOT_ON_PARENT') });
    await expect(panel.getByText('This product has no EPA number to look up.')).toBeVisible();
    await expect(row.getByRole('alert')).toHaveText('This product or its EPA number changed. Reload the product, then try again.');
    await expect(run).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath('epa-lookup-removed-number.png') });
    expect(localSql(`SELECT count(*) FROM public.epa_lookups WHERE parent_id = '${parent}';`)).toBe('0');
  } finally {
    try {
      localSql(`BEGIN;
        DELETE FROM public.product_parent_members WHERE product_id = '${product}';
        DELETE FROM public.product_size_net_weight_state WHERE product_id = '${product}';
        COMMIT;`);
      deleteLocalProducts([product]);
      localSql(`BEGIN;
        DELETE FROM public.product_parent_density_state WHERE parent_id = '${parent}';
        DELETE FROM public.product_parents WHERE id = '${parent}';
        DELETE FROM public.epa_registrations WHERE epa_registration = '${number}' AND source = 'invented lookup refusal proof';
        COMMIT;`);
    } catch (error) {
      expect.soft(error, 'Invented EPA fixture cleanup').toBeUndefined();
    }
  }
});
