import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { API_URL, APP_URL, IS_SCREEN_WALK } from '../target.mjs';
import { localSql } from './local-db';

const baselineReproduction = false;
const original = 'The order that was sent';
const edited = 'Newer draft after the order was sent';
const draftKey = 'crx_form_draft_new-order';
const createRpc = /\/rest\/v1\/rpc\/(create_direct_order_with_credit_notice|create_rush_order)$/;

type Recovery = 'unchanged' | 'edited' | 'reload' | 'new tab' | 'changed mode' | 'late success' | 'two tabs together' | 'stale tab';
const cases: Recovery[] = ['unchanged', 'edited', 'reload', 'new tab', 'changed mode', 'late success', 'two tabs together', 'stale tab'];

function noteField(page: Page) {
  return page.getByPlaceholder('Additional notes...');
}

async function savedDraftNotes(page: Page) {
  return page.evaluate((key) => {
    const draft = JSON.parse(window.localStorage.getItem(key) ?? '{}');
    return draft.data?.notes ?? null;
  }, draftKey);
}

function createButton(page: Page) {
  return page.getByRole('button', { name: 'Create Order', exact: true }).filter({ visible: true });
}

function finishButton(page: Page) {
  return page.getByRole('button', { name: 'Finish previous order', exact: true }).filter({ visible: true });
}

for (const rush of [false, true]) {
  for (const recovery of cases) {
    test(`${rush ? 'Rush' : 'Direct'} order keeps one sale through ${recovery}`, async ({ context, page, baseURL }) => {
      test.setTimeout(60_000);
      expect(IS_SCREEN_WALK, 'Run only in a checkout-owned screen-walk lane').toBe(true);
      expect(baseURL).toBe(APP_URL);
      const customer = randomUUID();
      const product = randomUUID();
      const suffix = customer.slice(0, 8);
      const customerName = `Invented Order 2826 Farm ${suffix}`;
      const productName = `Invented Order 2826 Product ${suffix}`;
      let firstOrderId = '';
      const requestKeys: string[] = [];
      let releaseReply!: () => void;
      const holdReply = new Promise<void>((resolve) => { releaseReply = resolve; });

      try {
        localSql(`BEGIN;
          SET LOCAL session_replication_role = replica;
          INSERT INTO public.customers (id,farm_name,credit_limit_cents,assigned_tier)
            VALUES ('${customer}','${customerName}',1000000,1);
          INSERT INTO public.products (
            id,product_name,product_form,inventory_unit,unit_size,rate_unit,container_unit,
            current_cost,tier1_price,tier2_price,tier3_price,is_active
          ) VALUES ('${product}','${productName}','liquid','Gal','Gal','Gal','Gal',10,30,30,30,true);
          COMMIT;`);

        await page.goto('/login');
        await page.locator('#email').fill(process.env.LOCAL_TEST_EMAIL!);
        await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
        await page.getByRole('button', { name: /sign in/i }).click();
        await expect(page).not.toHaveURL(/login/);

        await context.route((url) => url.origin === API_URL && createRpc.test(url.pathname), async (route) => {
          const args = route.request().postDataJSON() as { p_idempotency_key: string; p_customer_id: string };
          expect(args.p_customer_id).toBe(customer);
          requestKeys.push(args.p_idempotency_key);
          if (requestKeys.length > 1) {
            await route.continue();
            return;
          }

          const response = await route.fetch();
          expect(response.ok(), await response.text()).toBe(true);
          const data = await response.json() as { order_id: string };
          expect(data.order_id).toMatch(/^[0-9a-f-]{36}$/i);
          firstOrderId = data.order_id;
          if (recovery === 'late success') {
            await holdReply;
            await route.fulfill({ response });
          } else {
            await route.abort('connectionreset');
          }
        });

        await page.goto(`/orders/new?customer_id=${customer}`);
        await expect(page.getByRole('combobox', { name: 'Customer' })).toHaveValue(customerName);
        const rushToggle = (target: Page) => target.getByRole('checkbox', { name: /Ship now, price later/ });
        if (rush) await rushToggle(page).check();
        await page.getByRole('button', { name: /select product/i }).click();
        await page.getByPlaceholder('Search products...').fill(productName);
        await page.getByRole('button', { name: new RegExp(productName) }).click();
        await page.getByRole('spinbutton').first().fill('1');
        await noteField(page).fill(original);
        await expect.poll(() => savedDraftNotes(page)).toBe(original);
        // P17: a second tab opened on the same draft before anything was sent (it will be stale later).
        let staleTab: Page | null = null;
        if (recovery === 'stale tab') {
          staleTab = await context.newPage();
          await staleTab.goto('/orders/new');
          await expect(noteField(staleTab)).toHaveValue(original);
        }
        await createButton(page).click();
        await expect.poll(() => firstOrderId).toMatch(/^[0-9a-f-]{36}$/i);

        if (recovery === 'late success') {
          await noteField(page).fill(edited);
          await expect.poll(() => savedDraftNotes(page)).toBe(edited);
          const response = page.waitForResponse((response) => createRpc.test(new URL(response.url()).pathname));
          releaseReply();
          await response;
          await expect(page.getByRole('button', { name: 'Creating...', exact: true })).toHaveCount(0);
          await expect.poll(() => savedDraftNotes(page)).toBe(baselineReproduction ? null : edited);
        } else {
          // An unconfirmed create switches Create off and offers Finish previous order instead (Mason D1 = B).
          await expect(createButton(page)).toBeDisabled();
          await expect(finishButton(page)).toBeEnabled();
          let retryPage = page;
          if (recovery === 'edited') await noteField(page).fill(edited);
          if (recovery === 'reload') await page.reload();
          if (recovery === 'new tab') {
            retryPage = await context.newPage();
            await retryPage.goto('/orders/new');
            expect(await retryPage.evaluate(() => window.opener === null)).toBe(true);
          }
          if (recovery === 'changed mode') await rushToggle(page).setChecked(!rush);
          const expectedDraft = recovery === 'edited' ? edited : original;
          await expect(noteField(retryPage)).toHaveValue(expectedDraft);
          if (recovery === 'two tabs together') {
            // P16: Direct in this tab and Rush (or the reverse) in a second tab, both finished at the same moment.
            const second = await context.newPage();
            await second.goto('/orders/new');
            await expect(finishButton(second)).toBeEnabled();
            await rushToggle(second).setChecked(!rush);
            await expect(finishButton(second)).toBeEnabled();
            await Promise.all([finishButton(page).click(), finishButton(second).click()]);
            await expect.poll(() => page.url() + ' ' + second.url(), { timeout: 20_000 }).toMatch(/\/orders\/[0-9a-f-]{36}/i);
            expect(new Set(requestKeys).size).toBe(1);
          } else if (recovery === 'stale tab') {
            await finishButton(page).click();
            await expect(page).toHaveURL(new RegExp(`/orders/${firstOrderId}$`));
            // P17: the stale tab presses Create; nothing is sent and it says the order exists.
            const sentBefore = requestKeys.length;
            await createButton(staleTab!).click();
            await expect(staleTab!.getByText(/already created/i).first()).toBeVisible();
            expect(requestKeys.length).toBe(sentBefore);
          } else {
            await finishButton(retryPage).click();
            // Edited since the send (notes, or Direct/Rush switched): the page stays and links to the order (contract 4.2).
            if (!baselineReproduction && (recovery === 'edited' || recovery === 'changed mode')) {
              await expect(retryPage.getByRole('button', { name: 'Open the order' })).toBeVisible();
              await expect(retryPage).toHaveURL(/\/orders\/new/);
              await retryPage.getByRole('button', { name: 'Open the order' }).click();
            }
          }

          if (recovery === 'two tabs together' || recovery === 'stale tab') {
            // The checks below are for the single-tab recoveries.
          } else await expect(retryPage).toHaveURL(/\/orders\/[0-9a-f-]{36}$/i);
          const duplicateExpected = baselineReproduction && recovery !== 'unchanged';
          const originalUrl = new RegExp(`/orders/${firstOrderId}$`);
          if (recovery !== 'two tabs together' && recovery !== 'stale tab') {
            if (duplicateExpected) await expect(retryPage).not.toHaveURL(originalUrl);
            else await expect(retryPage).toHaveURL(originalUrl);
            expect(new Set(requestKeys).size).toBe(duplicateExpected ? 2 : 1);
          }
          if (!baselineReproduction && recovery === 'edited') {
            await expect.poll(() => savedDraftNotes(retryPage)).toBe(edited);
          }
        }

        const tally = localSql(`SELECT count(*) || ':' || count(*) FILTER (WHERE id='${firstOrderId}' AND notes='${original}')
          FROM public.orders WHERE customer_id='${customer}'`);
        // P22: the one order carries exactly the one line (quantity 1 at the tier price of 30) and that total, and
        // stock rows exist at most once.
        const rows = localSql(`SELECT (SELECT count(*) FROM public.order_items WHERE order_id='${firstOrderId}')
          || ':' || (SELECT total_price FROM public.orders WHERE id='${firstOrderId}')
          || ':' || (SELECT count(*) FROM public.inventory_transactions WHERE product_id='${product}' AND order_id='${firstOrderId}' AND transaction_type='booked')
          || ':' || (SELECT count(*) FROM public.inventory_transactions WHERE product_id='${product}')
          || ':' || (SELECT count(*) FROM public.notifications WHERE related_entity_id='${firstOrderId}' AND notification_type='needs_pricing')
          || ':' || (SELECT count(*) FROM public.profiles WHERE role='admin' AND is_active)`);
        const [lineCount, orderTotal, bookedRows, anyStockRows, pricingAlerts, adminCount] = rows.split(':');
        expect(lineCount).toBe('1');
        if (!rush) expect(Number(orderTotal)).toBe(30);
        // Exactly one 'booked' stock row for the one line, and no other stock row of any kind.
        expect(bookedRows).toBe('1');
        expect(anyStockRows).toBe('1');
        // A Rush order alerts every active admin exactly once; a Direct order sends no pricing alert.
        expect(Number(pricingAlerts)).toBe(rush ? Number(adminCount) : 0);
        if (rush) expect(Number(adminCount)).toBeGreaterThan(0);
        const duplicateExpected = baselineReproduction && recovery !== 'unchanged' && recovery !== 'late success';
        expect(tally).toBe(duplicateExpected ? '2:1' : '1:1');
        await test.info().attach('outcome.json', {
          body: JSON.stringify({
            orderMode: rush ? 'rush' : 'direct',
            scenario: recovery,
            databaseOrderCount: Number(tally.split(':')[0]),
            originalOrderAndNotesKept: tally.endsWith(':1'),
            uniqueRequestKeys: new Set(requestKeys).size,
            newerDraftKept: await savedDraftNotes(page) === edited,
          }, null, 2),
          contentType: 'application/json',
        });
      } finally {
        releaseReply();
        localSql(`BEGIN;
          SET LOCAL session_replication_role = replica;
          DELETE FROM public.notifications WHERE related_entity_type='order'
            AND related_entity_id IN (SELECT id FROM public.orders WHERE customer_id='${customer}');
          DELETE FROM public.activity_feed WHERE customer_id='${customer}'
            OR (related_entity_type='order' AND related_entity_id IN (SELECT id FROM public.orders WHERE customer_id='${customer}'));
          DELETE FROM public.idempotency_keys WHERE idempotency_key IN (
            SELECT key FROM unnest(ARRAY[${requestKeys.map((key) => "'"+key.replaceAll("'", "''")+"'").join(',')}]::text[]) AS key
          ) OR (operation IN ('create_direct_order','create_rush_order')
            AND result->>'order_id' IN (SELECT id::text FROM public.orders WHERE customer_id='${customer}'));
          DELETE FROM public.inventory_transactions WHERE product_id='${product}';
          DELETE FROM public.inventory WHERE product_id='${product}';
          DELETE FROM public.commissions WHERE customer_id='${customer}';
          DELETE FROM public.order_items WHERE order_id IN (SELECT id FROM public.orders WHERE customer_id='${customer}');
          DELETE FROM public.orders WHERE customer_id='${customer}';
          DELETE FROM public.customers WHERE id='${customer}';
          DELETE FROM public.products WHERE id='${product}';
          COMMIT;`);
      }
    });
  }
}



// P14 and P21 run straight on the local database as a real signed-in admin (no browser): a replay of an approved
// below-cost Direct order without the reason returns the stored order, and a request an admin cleared is refused
// when it arrives late as a first send.
test('Direct replay without the below-cost reason returns the stored order, and a cleared request is refused (P14, P21)', async () => {
  test.setTimeout(60_000);
  expect(IS_SCREEN_WALK, 'Run only in a checkout-owned screen-walk lane').toBe(true);
  const customer = randomUUID();
  const product = randomUUID();
  const suffix = customer.slice(0, 8);
  const admin = localSql(`SELECT id FROM public.profiles WHERE role='admin' AND is_active ORDER BY created_at LIMIT 1`);
  expect(admin).toMatch(/^[0-9a-f-]{36}$/i);
  const keyFor = () => `create_direct_order:${admin}:${randomUUID()}`;
  const replayKey = keyFor();
  const retiredKey = keyFor();
  const asAdmin = `SET LOCAL ROLE authenticated;
    SELECT set_config('request.jwt.claims', '{"sub":"${admin}","role":"authenticated"}', true);
    SELECT set_config('request.jwt.claim.sub', '${admin}', true);`;
  const createCall = (key: string, reason: string) => `public.create_direct_order_with_credit_notice(
    p_customer_id => '${customer}', p_order_date => current_date, p_notes => 'Invented 2826 replay',
    p_items => '[{"product_id":"${product}","product_name":"Invented 2826 ${suffix}","quantity":1,"price_per_unit":5,"unit_cost":10,"unit_size":null}]'::jsonb,
    p_performed_by => '${admin}', p_idempotency_key => '${key}'${reason ? `, p_below_cost_reason => '${reason}'` : ''})`;
  try {
    localSql(`BEGIN;
      SET LOCAL session_replication_role = replica;
      INSERT INTO public.customers (id,farm_name,credit_limit_cents,assigned_tier) VALUES ('${customer}','Invented Order 2826 Farm ${suffix}',1000000,1);
      INSERT INTO public.products (id,product_name,product_form,inventory_unit,unit_size,rate_unit,container_unit,current_cost,tier1_price,tier2_price,tier3_price,is_active)
        VALUES ('${product}','Invented 2826 ${suffix}','liquid','Gal','Gal','Gal','Gal',10,30,30,30,true);
      COMMIT;`);
    // P14: first send with the reason, then the same key again with no reason.
    const first = localSql(`BEGIN; ${asAdmin} SELECT (${createCall(replayKey, 'Invented approved reason')})->>'order_id'; COMMIT;`).split('\n').filter((line) => /^[0-9a-f-]{36}$/i.test(line.trim())).slice(-1);
    expect(first).toHaveLength(1);
    const replay = localSql(`BEGIN; ${asAdmin} SELECT (${createCall(replayKey, '')})->>'order_id'; COMMIT;`).split('\n').filter((line) => /^[0-9a-f-]{36}$/i.test(line.trim())).slice(-1);
    expect(replay).toEqual(first);
    expect(localSql(`SELECT count(*) FROM public.orders WHERE customer_id='${customer}'`)).toBe('1');

    // P21: the admin clears a request on the server (retired), then it arrives as a first send.
    localSql(`INSERT INTO public.retired_uncertain_requests (request_key, retired_by, reason) VALUES ('${retiredKey}','${admin}','not_recorded_after_wait');`);
    let refusal = '';
    try {
      localSql(`BEGIN; ${asAdmin} SELECT (${createCall(retiredKey, 'Invented approved reason')})->>'order_id'; COMMIT;`);
    } catch (error) {
      refusal = String((error as { stderr?: unknown }).stderr ?? error);
    }
    expect(refusal).toContain('IDEMPOTENCY_REQUEST_RETIRED');
    expect(localSql(`SELECT count(*) FROM public.orders WHERE customer_id='${customer}'`)).toBe('1');
  } finally {
    localSql(`BEGIN;
      SET LOCAL session_replication_role = replica;
      DELETE FROM public.retired_uncertain_requests WHERE request_key='${retiredKey}';
      DELETE FROM public.notifications WHERE related_entity_type='order' AND related_entity_id IN (SELECT id FROM public.orders WHERE customer_id='${customer}');
      DELETE FROM public.activity_feed WHERE customer_id='${customer}' OR (related_entity_type='order' AND related_entity_id IN (SELECT id FROM public.orders WHERE customer_id='${customer}'));
      DELETE FROM public.idempotency_keys WHERE idempotency_key IN ('${replayKey}','${retiredKey}')
        OR (operation='create_direct_order' AND result->>'order_id' IN (SELECT id::text FROM public.orders WHERE customer_id='${customer}'));
      DELETE FROM public.inventory_transactions WHERE product_id='${product}';
      DELETE FROM public.inventory WHERE product_id='${product}';
      DELETE FROM public.commissions WHERE customer_id='${customer}';
      DELETE FROM public.order_items WHERE order_id IN (SELECT id FROM public.orders WHERE customer_id='${customer}');
      DELETE FROM public.orders WHERE customer_id='${customer}';
      DELETE FROM public.customers WHERE id='${customer}';
      DELETE FROM public.products WHERE id='${product}';
      COMMIT;`);
  }
});
