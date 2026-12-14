import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { localSql } from './local-db';

test('New Order recovers lost save and notice replies without a duplicate alert', async ({ page }) => {
  test.setTimeout(60_000);
  const email = process.env.LOCAL_TEST_EMAIL!;
  const actor = localSql(`SELECT id FROM public.profiles WHERE email='${email.replaceAll("'", "''")}' AND role='admin'`);
  expect(actor).toMatch(/^[0-9a-f-]{36}$/i);
  const [farm, product, recipient] = Array.from({ length: 3 }, randomUUID);
  const tag = farm.slice(0, 8);
  const farmName = `Invented Browser Credit Farm ${tag}`;
  const productName = `Invented Browser Credit Product ${tag}`;
  const orderKeys: string[] = [];
  const noticeKeys: string[] = [];
  const browserWrites: string[] = [];

  try {
    localSql(`BEGIN;
      SET LOCAL session_replication_role = replica;
      UPDATE public.profiles SET role='sales_rep' WHERE id='${actor}';
      UPDATE public.profile_public_directory SET role='sales_rep' WHERE id='${actor}';
      INSERT INTO auth.users (id,email) VALUES ('${recipient}','${recipient}@fixture.example.test');
      INSERT INTO public.profiles (id,email,full_name,role,is_active)
        VALUES ('${recipient}','${recipient}@fixture.example.test','Invented Credit Recipient','admin',true);
      INSERT INTO public.customers (id,farm_name,credit_limit_cents,assigned_tier,assigned_sales_rep)
        VALUES ('${farm}','${farmName}',100000,1,'${actor}');
      INSERT INTO public.invoices (invoice_number,customer_id,invoice_type,status,invoice_date,due_date,total_amount_cents,created_by,salesman_id)
        VALUES ('INVENTED-CREDIT-${tag}','${farm}','chemical_sale','unposted',current_date,current_date+30,100001,'${actor}','${actor}');
      INSERT INTO public.products (id,product_name,product_form,inventory_unit,unit_size,rate_unit,container_unit,current_cost,tier1_price,tier2_price,tier3_price,is_active)
        VALUES ('${product}','${productName}','liquid','Gal','Gal','Gal','Gal',10,30,30,30,true);
      COMMIT;`);

    await page.goto('/login');
    await page.locator('#email').fill(email);
    await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
    await page.getByRole('button', { name: /sign in/i }).click();
    await expect(page).not.toHaveURL(/login/);

    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/rest/v1/notifications')) {
        browserWrites.push(request.method());
      }
    });
    for (const [operation, keys] of [
      ['create_direct_order_with_credit_notice', orderKeys],
      ['send_direct_order_credit_notice', noticeKeys],
    ] as const) {
      await page.route(`**/rest/v1/rpc/${operation}`, async route => {
        const request = route.request().postDataJSON() as { p_idempotency_key: string };
        keys.push(request.p_idempotency_key);
        if (keys.length === 1) {
          const saved = await route.fetch();
          expect(saved.ok(), await saved.text()).toBe(true);
          await route.abort('failed');
          return;
        }
        await route.continue();
      });
    }

    await page.goto(`/orders/new?customer_id=${farm}`);
    await page.getByRole('button', { name: /select product/i }).click();
    await page.getByPlaceholder('Search products...').fill(productName);
    await page.getByRole('button', { name: new RegExp(productName) }).click();
    await page.getByRole('spinbutton').first().fill('1');
    await expect(page.getByRole('spinbutton', { name: 'Price per unit' })).toHaveValue('30');

    const create = page.getByRole('button', { name: 'Create Order', exact: true }).filter({ visible: true }).first();
    const confirmCredit = page.getByRole('button', { name: 'Continue Anyway' });
    await create.click();
    await confirmCredit.click();
    await create.click();
    await expect.poll(() => localSql(`SELECT count(*) FROM public.orders WHERE customer_id='${farm}'`)).toBe('1');
    // After a lost reply Create stays off and Finish previous order resends the saved request (#2826).
    await expect(create).toBeDisabled();
    await page.getByRole('button', { name: 'Finish previous order' }).filter({ visible: true }).first().click();
    await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/i);
    expect(orderKeys).toHaveLength(2);
    expect(noticeKeys).toEqual(orderKeys);
    expect(orderKeys[0]).toBe(orderKeys[1]);
    await expect(page.getByText(new RegExp(`Credit limit warning: ${farmName}`))).toBeVisible();
    await page.reload();
    await expect(page.getByText(farmName, { exact: true }).first()).toBeVisible();

    expect(localSql(`SELECT count(*) FROM public.orders WHERE customer_id='${farm}'`)).toBe('1');
    expect(localSql(`SELECT count(*) || ':' || count(*) FILTER (WHERE user_id='${recipient}' AND created_by='${actor}')
      FROM public.notifications
      WHERE notification_type='credit_limit_exceeded' AND related_entity_id='${farm}'`)).toBe('1:1');
    expect(browserWrites).toEqual([]);
  } finally {
    localSql(`BEGIN;
      SET LOCAL session_replication_role = replica;
      UPDATE public.profiles SET role='admin' WHERE id='${actor}';
      UPDATE public.profile_public_directory SET role='admin' WHERE id='${actor}';
      DELETE FROM public.notifications WHERE notification_type='credit_limit_exceeded' AND related_entity_id='${farm}';
      DELETE FROM public.activity_feed WHERE customer_id='${farm}';
      DELETE FROM public.idempotency_keys WHERE operation='create_direct_order'
        AND result->>'order_id' IN (SELECT id::text FROM public.orders WHERE customer_id='${farm}');
      DELETE FROM public.inventory_transactions WHERE product_id='${product}';
      DELETE FROM public.inventory WHERE product_id='${product}';
      DELETE FROM public.commissions WHERE customer_id='${farm}';
      DELETE FROM public.order_items WHERE order_id IN (SELECT id FROM public.orders WHERE customer_id='${farm}');
      DELETE FROM public.orders WHERE customer_id='${farm}';
      DELETE FROM public.invoices WHERE customer_id='${farm}';
      DELETE FROM public.customers WHERE id='${farm}';
      DELETE FROM public.products WHERE id='${product}';
      DELETE FROM public.profiles WHERE id='${recipient}';
      DELETE FROM auth.users WHERE id='${recipient}';
      COMMIT;`);
  }
});
