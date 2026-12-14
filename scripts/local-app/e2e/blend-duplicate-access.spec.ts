import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { IS_SCREEN_WALK } from '../target.mjs';
import { localSql } from './local-db';

test('Blend Ticket duplicate lookup follows the saved Page Access setting', async ({ page }) => {
  test.skip(!IS_SCREEN_WALK, 'Requires the checkout-owned walkthrough lane.');
  test.setTimeout(100_000);
  const [rep, first, second] = [randomUUID(), randomUUID(), randomUUID()];
  const email = `${rep}@fixture.example.test`;
  const seededEmail = process.env.LOCAL_TEST_EMAIL!.replaceAll("'", "''");
  const admin = localSql(`SELECT id FROM public.profiles WHERE email = '${seededEmail}' AND role = 'admin';`);
  expect(admin).toMatch(/^[0-9a-f-]{36}$/);
  const number = `Invented duplicate check ${first.slice(0, 8)}`;
  const otherNumber = `Invented related ticket ${second.slice(0, 8)}`;
  localSql(`BEGIN;
    INSERT INTO auth.users (id, instance_id, email, encrypted_password, aud, role, email_confirmed_at,
      confirmation_token, recovery_token, email_change, email_change_token_new, raw_user_meta_data, created_at, updated_at)
    SELECT '${rep}', instance_id, '${email}', encrypted_password, aud, role, now(), '', '', '', '',
      '{"role":"sales_rep"}'::jsonb, now(), now() FROM auth.users WHERE id = '${admin}';
    INSERT INTO public.blend_tickets (id, ticket_number, uploaded_by, status, review_status, source, ticket_date)
    VALUES ('${first}', '${number}', '${admin}', 'completed', 'unreviewed', 'manual', current_date),
           ('${second}', '${otherNumber}', '${admin}', 'completed', 'unreviewed', 'manual', current_date);
    COMMIT;`);

  try {
    await page.routeWebSocket(/\/realtime\/v1\/websocket/, () => {});
    await page.goto('/login');
    await page.locator('#email').fill(email);
    await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
    await page.getByRole('button', { name: /sign in/i }).click();
    await expect(page).not.toHaveURL(/login/);

    const rpcPath = '**/rest/v1/rpc/check_duplicate_blend_ticket';
    let denyNextLookup = false;
    let allowedIds: string[] = [];
    await page.route(rpcPath, async (route) => {
      if (route.request().postDataJSON()?.p_ticket_number !== number) return route.continue();
      if (denyNextLookup) {
        localSql(`BEGIN;
          SELECT set_config('request.jwt.claim.sub', '${admin}', true);
          UPDATE public.profiles SET denied_pages = ARRAY['blend-tickets'] WHERE id = '${rep}';
          COMMIT;`);
        return route.continue();
      }

      const response = await route.fetch();
      const matches = await response.json() as Array<{ id: string }>;
      allowedIds = matches.map(({ id }) => id);
      // The current schema keeps ticket numbers unique. Exercise the warning after the real allowed read.
      await route.fulfill({ response, json: [...matches, { id: second, ticket_number: otherNumber }] });
    });

    await page.goto(`/blend-tickets/${first}`);
    await expect(page.getByRole('heading', { name: number })).toBeVisible();
    const view = page.getByRole('button', { name: `View ${otherNumber}` });
    await expect(view).toBeVisible();
    expect(allowedIds).toEqual([first]);
    await view.focus();
    await view.press('Enter');
    await expect(page.getByRole('heading', { name: otherNumber })).toBeVisible();

    // Change permission after the page starts its normal request, before the local database sees it.
    denyNextLookup = true;
    const deniedRead = page.waitForResponse((response) => response.url().endsWith('/rpc/check_duplicate_blend_ticket')
      && response.request().postDataJSON()?.p_ticket_number === number);
    await page.goto(`/blend-tickets/${first}`);
    const denied = await deniedRead;
    expect(denied.ok()).toBe(true);
    expect(await denied.json()).toEqual([]);
    await expect(page.getByText('This may be a duplicate.', { exact: false })).toHaveCount(0);
    await page.reload();
    await expect(page).not.toHaveURL(`/blend-tickets/${first}`);
  } finally {
    await page.unrouteAll({ behavior: 'wait' });
    localSql(`BEGIN;
      DELETE FROM public.blend_tickets WHERE id IN ('${first}', '${second}');
      DELETE FROM public.profiles WHERE id = '${rep}';
      DELETE FROM auth.users WHERE id = '${rep}';
      COMMIT;`);
  }
});
