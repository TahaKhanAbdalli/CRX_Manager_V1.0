import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { IS_SCREEN_WALK } from '../target.mjs';
import { localSql } from './local-db';

function seedTickets() {
  const admin = localSql("SELECT id FROM public.profiles WHERE role = 'admin' AND is_active ORDER BY created_at LIMIT 1;");
  expect(admin).toMatch(/^[0-9a-f-]{36}$/);
  const customer = randomUUID();
  const field = randomUUID();
  const service = randomUUID();
  const first = randomUUID();
  const second = randomUUID();
  const tag = first.slice(0, 8);
  const numberA = `Invented Blend A ${tag}`;
  const numberB = `Invented Blend B ${tag}`;
  localSql(`BEGIN;
    INSERT INTO public.customers (id, farm_name) VALUES ('${customer}', 'Invented Blend Farm ${tag}');
    INSERT INTO public.fields (id, customer_id, field_name, total_acres)
      VALUES ('${field}', '${customer}', 'Invented Field ${tag}', 25);
    INSERT INTO public.application_services (id, name, created_by)
      VALUES ('${service}', 'Invented Ground Service ${tag}', '${admin}');
    INSERT INTO public.blend_tickets (id, ticket_number, uploaded_by, customer_id, status, review_status, payment_status,
      ticket_date, total_acres, application_service_id, source, notes) VALUES
      ('${first}', '${numberA}', '${admin}', '${customer}', 'completed', 'unreviewed', 'unbilled', current_date, 25, '${service}', 'ocr', 'Prior ticket notes'),
      ('${second}', '${numberB}', '${admin}', '${customer}', 'completed', 'unreviewed', 'unbilled', current_date, 25, NULL, 'manual', '');
    INSERT INTO public.blend_ticket_products (blend_ticket_id, product_name, quantity, unit, sequence_order)
      VALUES ('${first}', 'Invented product ${tag}', 17, 'Gal', 1);
    INSERT INTO public.blend_ticket_fields (blend_ticket_id, field_id, customer_id, planned_acres, sort_order)
      VALUES ('${first}', '${field}', '${customer}', 21, 1);
    COMMIT;`);
  return { first, second, numberA, numberB, tag, service, cleanup: () => {
    localSql(`BEGIN;
      DELETE FROM public.activity_feed WHERE related_entity_type = 'blend_ticket' AND related_entity_id IN ('${first}', '${second}');
      DELETE FROM public.blend_ticket_fields WHERE blend_ticket_id IN ('${first}', '${second}');
      DELETE FROM public.blend_ticket_products WHERE blend_ticket_id IN ('${first}', '${second}');
      DELETE FROM public.blend_tickets WHERE id IN ('${first}', '${second}');
      DELETE FROM public.application_services WHERE id = '${service}';
      DELETE FROM public.fields WHERE id = '${field}';
      DELETE FROM public.customers WHERE id = '${customer}';
      COMMIT;`);
  } };
}

async function openTicket(page: Page, id: string, number: string) {
  await page.routeWebSocket(/\/realtime\/v1\/websocket/, () => {});
  await page.goto('/login');
  await page.locator('#email').fill(process.env.LOCAL_TEST_EMAIL!);
  await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/login/);
  await page.goto(`/blend-tickets/${id}`);
  await expect(page.getByRole('heading', { name: number, exact: true })).toBeVisible();
}

test('Blend Ticket keeps its saved service while service options are unavailable', async ({ page }) => {
  test.skip(!IS_SCREEN_WALK, 'Requires the checkout-owned walkthrough lane.');
  test.setTimeout(80_000);
  const fixture = seedTickets();
  try {
    let unavailable = true;
    await page.route(/\/rest\/v1\/application_services\?/, (route) => {
      const columns = new URL(route.request().url()).searchParams.get('select');
      if (!unavailable || columns !== 'id,name,vehicle_id' || route.request().method() !== 'GET') return route.continue();
      return route.fulfill({
        status: 400, headers: { 'access-control-allow-origin': '*' },
        json: { code: 'P0001', message: 'Invented unavailable service read' },
      });
    });
    const service = page.getByRole('combobox', { name: 'Application Service' });
    const serviceError = page.getByText('Application services could not be loaded.', { exact: true });
    await openTicket(page, fixture.second, fixture.numberB);
    await expect(serviceError).toBeVisible();
    await expect(service).toBeDisabled();
    await expect(service.locator('option:checked')).toHaveText('None (no application fee)');

    await page.goto(`/blend-tickets/${fixture.first}`);
    await expect(page.getByRole('heading', { name: fixture.numberA, exact: true })).toBeVisible();
    await expect(serviceError).toBeVisible();
    await expect(service).toBeDisabled();
    await expect(service).toHaveValue(fixture.service);
    const notes = page.getByPlaceholder('Add notes...');
    await notes.fill('Draft note keeps its edit');
    unavailable = false;
    const retry = page.getByRole('button', { name: 'Retry application services' });
    await retry.focus();
    await expect(retry).toBeFocused();
    await retry.press('Enter');
    await expect(service).toBeEnabled();
    await expect(service).toHaveValue(fixture.service);
    await expect(service.locator('option:checked')).toHaveText(`Invented Ground Service ${fixture.tag}`);
    await expect(notes).toHaveValue('Draft note keeps its edit');
    for (const width of [360, 390, 430, 820, 1180, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(service).toBeVisible();
      await expect(service).toHaveValue(fixture.service);
    }
    await page.screenshot({ path: test.info().outputPath('recovered-service-and-draft.png') });
  } finally {
    await page.unrouteAll({ behavior: 'wait' });
    fixture.cleanup();
  }
});

test('a failed Blend Ticket refresh keeps the just-saved draft and locks actions until retry', async ({ page }) => {
  test.skip(!IS_SCREEN_WALK, 'Requires the checkout-owned walkthrough lane.');
  test.setTimeout(100_000);
  const fixture = seedTickets();
  try {
    let failFieldsRead = false;
    await page.route(/\/rest\/v1\/blend_ticket_fields\?/, (route) => {
      if (!failFieldsRead || route.request().method() !== 'GET') return route.continue();
      return route.fulfill({
        status: 400, headers: { 'access-control-allow-origin': '*' },
        json: { code: 'P0001', message: 'Invented unavailable stored fields' },
      });
    });
    await page.route('**/rest/v1/rpc/save_blend_ticket', async (route) => {
      const response = await route.fetch();
      expect(response.ok(), 'The authored draft must save in the actual local database').toBe(true);
      localSql(`UPDATE public.blend_ticket_products SET quantity = 39 WHERE blend_ticket_id = '${fixture.first}';`);
      failFieldsRead = true;
      await route.fulfill({ response });
    });
    await openTicket(page, fixture.first, fixture.numberA);
    const notes = page.getByPlaceholder('Add notes...');
    await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeEnabled();
    await notes.fill('Saved before the failed refresh');
    const failedRead = page.waitForResponse((response) =>
      new URL(response.url()).pathname.endsWith('/rest/v1/blend_ticket_fields') && response.status() === 400,
    );
    await page.getByRole('button', { name: 'Save Changes', exact: true }).click();
    await (await failedRead).finished();

    await expect(page.getByText(/Could not refresh this ticket/)).toBeVisible({ timeout: 15_000 });
    await expect(notes).toHaveValue('Saved before the failed refresh');
    await expect(page.locator('input[type="number"][value="17"]')).toHaveCount(1);
    await expect(page.locator('input[type="number"][value="39"]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeDisabled();
    expect(localSql(`SELECT notes FROM public.blend_tickets WHERE id = '${fixture.first}';`)).toBe('Saved before the failed refresh');

    failFieldsRead = false;
    await page.getByRole('button', { name: 'Retry ticket refresh' }).click();
    await expect(page.locator('input[type="number"][value="39"]')).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeEnabled();
    await expect(notes).toHaveValue('Saved before the failed refresh');
  } finally {
    await page.unrouteAll({ behavior: 'wait' });
    fixture.cleanup();
  }
});

for (const { action, rpc, state } of [
  { action: 'Approve', rpc: 'batch_approve_blend_tickets', state: 'approved' },
  { action: 'Reject', rpc: 'batch_reject_blend_tickets', state: 'rejected' },
]) {
  test(`a late ${action} reply leaves the newer Blend Ticket on screen`, async ({ page }) => {
    test.skip(!IS_SCREEN_WALK, 'Requires the checkout-owned walkthrough lane.');
    test.setTimeout(90_000);
    const fixture = seedTickets();
    const reachedServer = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    try {
      await page.route(`**/rest/v1/rpc/${rpc}`, async (route) => {
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        reachedServer.resolve();
        await release.promise;
        await route.fulfill({ response });
      });
      await openTicket(page, fixture.first, fixture.numberA);
      await page.getByRole('button', { name: action, exact: true }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: action, exact: true }).click();
      await reachedServer.promise;
      await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('button', { name: 'Blend Tickets', exact: true }).click();
      await page.getByRole('link', { name: fixture.numberB, exact: true }).click();
      await expect(page.getByRole('heading', { name: fixture.numberB, exact: true })).toBeVisible();
      release.resolve();
      await expect(page.getByText(`Blend ticket ${fixture.numberA} was ${state}.`, { exact: true })).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`/blend-tickets/${fixture.second}$`));
      expect(localSql(`SELECT review_status FROM public.blend_tickets WHERE id = '${fixture.first}';`)).toBe(state);
      expect(localSql(`SELECT review_status FROM public.blend_tickets WHERE id = '${fixture.second}';`)).toBe('unreviewed');
    } finally {
      release.resolve();
      await page.unrouteAll({ behavior: 'wait' });
      fixture.cleanup();
    }
  });
}

test('a late invoice approval refusal stays off the newer Blend Ticket', async ({ page }) => {
  test.skip(!IS_SCREEN_WALK, 'Requires the checkout-owned walkthrough lane.');
  test.setTimeout(85_000);
  const fixture = seedTickets();
  localSql(`UPDATE public.blend_tickets SET review_status = 'approved' WHERE id = '${fixture.first}';`);
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let invoiceRequests = 0;
  try {
    await page.route('**/rest/v1/rpc/create_invoice_from_blend_ticket', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      invoiceRequests += 1;
      expect(route.request().postDataJSON()).toMatchObject({ p_blend_ticket_id: fixture.first });
      requested.resolve();
      await release.promise;
      await route.fulfill({
        status: 400,
        headers: { 'access-control-allow-origin': '*' },
        json: {
          code: 'P0001',
          message: 'BELOW_COST_REASON_REQUIRED:{"product_name":"Invented line","unit_price_cents":300,"locked_unit_cost_cents":500}',
        },
      });
    });
    await openTicket(page, fixture.first, fixture.numberA);
    await page.getByRole('button', { name: 'Create Invoice', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Create Invoice', exact: true }).click();
    await requested.promise;
    await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('button', { name: 'Blend Tickets', exact: true }).click();
    await page.getByRole('link', { name: fixture.numberB, exact: true }).click();
    await expect(page.getByRole('heading', { name: fixture.numberB, exact: true })).toBeVisible();
    const refused = page.waitForResponse((response) => response.url().endsWith('/rpc/create_invoice_from_blend_ticket'));
    release.resolve();
    await (await refused).finished();
    await expect(page.getByRole('dialog', { name: 'Approve a below-cost price?' })).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`/blend-tickets/${fixture.second}$`));
    expect(invoiceRequests).toBe(1);
    expect(localSql(`SELECT count(*) FROM public.invoices WHERE blend_ticket_id IN ('${fixture.first}', '${fixture.second}');`)).toBe('0');
  } finally {
    release.resolve();
    await page.unrouteAll({ behavior: 'wait' });
    fixture.cleanup();
  }
});
