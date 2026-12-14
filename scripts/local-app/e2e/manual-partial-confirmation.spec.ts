import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { localSql } from './local-db';

test('manual confirmation reports a partial trip without promising another shipment', async ({ page }) => {
  const actor = localSql(`SELECT id FROM public.profiles WHERE email = '${process.env.LOCAL_TEST_EMAIL!.replaceAll("'", "''")}' AND role = 'admin'`);
  expect(actor).toMatch(/^[0-9a-f-]{36}$/);
  const id = { customer: randomUUID(), product: randomUUID(), order: randomUUID(), orderLine: randomUUID(), delivery: randomUUID(), line: randomUUID() };
  const number = `SYN-RECEIPT-${id.delivery.slice(0, 8)}`;
  const productName = `Synthetic receipt product ${id.product.slice(0, 8)}`;
  localSql(`BEGIN; SET LOCAL session_replication_role = replica;
    INSERT INTO public.customers(id,farm_name,email,is_active) VALUES ('${id.customer}','Synthetic receipt farm','receipt@example.invalid',true);
    INSERT INTO public.products(id,product_name,product_form,inventory_unit) VALUES ('${id.product}','${productName}','liquid','Gal');
    INSERT INTO public.orders(id,order_number,customer_id,order_date,status,booking_draw,salesman_id) VALUES ('${id.order}','${number}-ORDER','${id.customer}',CURRENT_DATE,'confirmed',false,'${actor}');
    INSERT INTO public.order_items(id,order_id,product_id,product_name,price_per_unit,total_units_needed,total_price) VALUES ('${id.orderLine}','${id.order}','${id.product}','${productName}',2,4,8);
    INSERT INTO public.deliveries(id,delivery_number,order_id,customer_id,created_by,status,completed_at,updated_at) VALUES ('${id.delivery}','${number}','${id.order}','${id.customer}','${actor}','completed',now(),now());
    INSERT INTO public.delivery_items(id,delivery_id,order_item_id,product_id,quantity,quantity_delivered) VALUES ('${id.line}','${id.delivery}','${id.orderLine}','${id.product}',4,2);
    COMMIT;`);

  try {
    let html = '';
    await page.route('**/functions/v1/send-email', async (route) => {
      const body = route.request().postDataJSON() as { html: string };
      html = body.html;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
    });
    await page.goto('/login');
    await page.locator('#email').fill(process.env.LOCAL_TEST_EMAIL!);
    await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
    await page.locator('button[type="submit"]').click();
    await expect(page).not.toHaveURL(/login/);
    await page.goto(`/deliveries/${id.delivery}`);
    await page.getByRole('button', { name: /Email Confirmation/ }).click();
    await expect.poll(() => html).toContain('This was a partial delivery.');
    expect(html).not.toContain('Remaining items will be delivered separately.');
    expect(html).toContain(productName);
    await expect(page.getByText(/Confirmation email sent/)).toBeVisible();
  } finally {
    // The local database volume persists, so remove this run's synthetic rows.
    localSql(`BEGIN; SET LOCAL session_replication_role = replica;
      DELETE FROM public.activity_feed WHERE customer_id = '${id.customer}' OR related_entity_id IN ('${id.delivery}','${id.order}');
      DELETE FROM public.delivery_receipt_queue WHERE delivery_id = '${id.delivery}';
      DELETE FROM public.delivery_items WHERE delivery_id = '${id.delivery}';
      DELETE FROM public.deliveries WHERE id = '${id.delivery}';
      DELETE FROM public.order_items WHERE order_id = '${id.order}';
      DELETE FROM public.orders WHERE id = '${id.order}';
      DELETE FROM public.products WHERE id = '${id.product}';
      DELETE FROM public.customers WHERE id = '${id.customer}';
      COMMIT;`);
  }
});
