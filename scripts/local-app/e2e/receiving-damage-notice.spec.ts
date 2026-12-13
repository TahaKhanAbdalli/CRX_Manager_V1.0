import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { localSql } from './local-db';

test('Purchase Order Detail and Quick Receive send one notice per admin for a Short receipt and its retry', async ({ page, browser }) => {
  test.setTimeout(120_000);
  const email = process.env.LOCAL_TEST_EMAIL!.replaceAll("'", "''");
  const admin = localSql(`SELECT id FROM public.profiles WHERE email = '${email}' AND role = 'admin' AND is_active;`);
  expect(admin).toMatch(/^[0-9a-f-]{36}$/);
  const activeAdmins = Number(localSql("SELECT count(*) FROM public.profiles WHERE role = 'admin' AND is_active;"));
  const fixture = (label: string) => {
    const [po, line, product] = Array.from({ length: 3 }, randomUUID);
    const tag = po.slice(0, 8);
    const productName = `Invented ${label} Receiving ${tag}`;
    const poNumber = `LOCAL-DAMAGE-${tag}`;
    localSql(`BEGIN;
      INSERT INTO public.products (id, product_name, category, product_form, inventory_unit)
        VALUES ('${product}', '${productName}', 'Herbicide', 'liquid', 'Gal');
      INSERT INTO public.purchase_orders (id, po_number, vendor, status, created_by)
        VALUES ('${po}', '${poNumber}', 'Invented Vendor', 'submitted', '${admin}');
      INSERT INTO public.purchase_order_items (id, purchase_order_id, product_id, quantity_ordered, quantity_received, unit_cost, unit_size)
        VALUES ('${line}', '${po}', '${product}', 10, 0, 1.00, 'gal');
      COMMIT;`);
    return { po, line, product, productName, poNumber };
  };
  const detail = fixture('PO Detail');
  const quick = fixture('Quick');
  const firstPo = randomUUID();
  const firstLine = randomUUID();
  const detailExtraName = `${detail.productName} Extra`;
  const unmatchedName = `Invented Unmatched Receiving ${randomUUID().slice(0, 8)}`;
  const extraProduct = randomUUID();
  localSql(`BEGIN;
    INSERT INTO public.purchase_orders (id, po_number, vendor, status, created_by, submitted_date)
      VALUES ('${firstPo}', 'FIRST-${firstPo.slice(0, 8)}', 'Invented Vendor', 'submitted', '${admin}', current_date - 1);
    INSERT INTO public.purchase_order_items (id, purchase_order_id, product_id, quantity_ordered, quantity_received, unit_cost, unit_size)
      VALUES ('${firstLine}', '${firstPo}', '${quick.product}', 10, 0, 1.00, 'gal');
    UPDATE public.purchase_order_items SET quantity_ordered = 6 WHERE id = '${quick.line}';
    INSERT INTO public.products (id, product_name, category, product_form, inventory_unit)
      VALUES ('${extraProduct}', '${detailExtraName}', 'Herbicide', 'liquid', 'Gal');
    INSERT INTO public.products (product_name, category, product_form, inventory_unit)
      VALUES ('${unmatchedName}', 'Herbicide', 'liquid', 'Gal');
    INSERT INTO public.purchase_order_items (purchase_order_id, product_id, quantity_ordered, quantity_received, unit_cost, unit_size)
      VALUES ('${detail.po}', '${extraProduct}', 10, 0, 1.00, 'gal');
    COMMIT;`);
  const conditionPicker = page.locator('select').filter({ has: page.locator('option[value="short"]') });
  let successfulNoticePairs = 0;
  await page.route('**/rest/v1/rpc/notify_damaged_receiving', async route => {
    const [notice, retry] = await Promise.all([route.fetch(), route.fetch()]);
    expect(notice.ok()).toBe(true);
    expect(retry.ok()).toBe(true);
    successfulNoticePairs += 1;
    await route.fulfill({ response: notice });
  });
  const checkNotice = async ({ po, line, productName, poNumber }: ReturnType<typeof fixture>, quantity: number) => {
    await expect.poll(() => localSql(`SELECT count(*) FROM public.notifications
      WHERE related_entity_id = '${po}' AND notification_type = 'po_damaged_received'
        AND created_by IS NULL AND message LIKE '%${productName}%' AND message LIKE '%${poNumber}%';`))
      .toBe(String(activeAdmins));
    expect(localSql(`SELECT count(*) FROM public.receiving_records
      WHERE po_item_id = '${line}' AND condition = 'short' AND quantity_received = ${quantity};`)).toBe('1');
  };

  await page.goto('/login');
  await page.fill('#email', process.env.LOCAL_TEST_EMAIL!);
  await page.fill('#password', process.env.LOCAL_TEST_PASSWORD!);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/login/);
  await page.goto('/getting-started');
  await page.getByRole('button', { name: /Supplier Purchase Orders/i }).click();
  await expect(page.getByText(/Enter only usable goods.*Choose Short.*Create Task/i)).toBeVisible();
  await page.goto(`/purchase-orders/${detail.po}`);
  await page.getByRole('button', { name: 'Receive Items', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Receive Items' });
  for (const input of await dialog.getByRole('spinbutton').all()) await input.fill('2');
  for (const picker of await conditionPicker.all()) await picker.selectOption('short');
  await dialog.getByRole('spinbutton').first().fill('10');
  await dialog.getByRole('button', { name: 'Review (2 items)' }).click();
  await expect(page.getByText(/choose Good.*balance/i)).toBeVisible();
  await dialog.getByRole('spinbutton').first().fill('2');
  await dialog.getByRole('button', { name: 'Review (2 items)' }).click();
  await dialog.getByRole('button', { name: 'Confirm & Receive' }).click();
  await expect(dialog).toHaveCount(0);
  await checkNotice(detail, 2);
  expect(localSql(`SELECT count(*) FROM public.notifications WHERE notification_type = 'po_damaged_received'
    AND related_entity_id = '${detail.po}' AND message LIKE '%${detailExtraName}%';`)).toBe(String(activeAdmins));

  await page.goto('/receiving?tab=quick');
  await page.getByRole('button', { name: 'Add First Product' }).click();
  const chooseProduct = async (name: string, quantity: string) => {
    await page.getByRole('button', { name: /select product/i }).last().click();
    await page.getByPlaceholder('Search by name, SKU, or vendor...').fill(name);
    await page.getByRole('button', { name: new RegExp(name) }).click();
    await page.getByRole('spinbutton', { name: /quantity received/i }).last().fill(quantity);
  };
  await chooseProduct(unmatchedName, '1');
  await page.getByRole('button', { name: 'Add Product', exact: true }).click();
  await chooseProduct(quick.productName, '16');
  await page.getByRole('button', { name: 'Expand details' }).last().click();
  await conditionPicker.selectOption('short');
  await page.getByRole('button', { name: /review & match \(2 items\)/i }).click();
  await expect(page.getByText(/choose Good.*balance/i)).toBeVisible();
  await expect(page.getByRole('button', { name: /confirm & receive/i })).toBeDisabled();
  await page.getByRole('button', { name: /back to edit/i }).click();
  await page.getByRole('spinbutton', { name: /quantity received/i }).last().fill('13');
  await page.getByRole('button', { name: /review & match \(2 items\)/i }).click();
  await expect(page.getByText('10 Gal · Good')).toBeVisible();
  await expect(page.getByText('3 Gal · Short')).toBeVisible();
  await page.getByRole('radio', { name: 'Skip this product entirely' }).check();
  await page.getByRole('button', { name: /confirm & receive/i }).click();
  await expect(page.getByRole('button', { name: 'Receive Another Shipment' })).toBeVisible();
  await checkNotice(quick, 3);
  expect(localSql(`SELECT count(*) FROM public.receiving_records WHERE po_item_id = '${firstLine}'
    AND condition = 'good' AND quantity_received = 10;`)).toBe('1');
  expect(localSql(`SELECT count(*) FROM public.notifications WHERE related_entity_id = '${firstPo}'
    AND notification_type = 'po_damaged_received';`)).toBe('0');
  expect(successfulNoticePairs).toBe(2);
  await page.reload();
  await page.getByRole('button', { name: /^Notifications(,|$)/i }).click();
  await page.getByRole('button', { name: new RegExp(quick.poNumber) }).click();
  await expect(page).toHaveURL(new RegExp('/purchase-orders/' + quick.po + '$'));

  for (const mode of ['shared', 'during-check', 'independent']) {
    const shared = mode !== 'independent';
    const stale = fixture('Balance changed');
    const url = `/purchase-orders/${stale.po}`;
    await page.goto(url);
    await page.getByRole('button', { name: 'Receive Items', exact: true }).click();
    await dialog.getByRole('spinbutton').fill(mode === 'during-check' ? '2' : '5');
    await conditionPicker.selectOption('short');
    await dialog.getByRole('button', { name: 'Review (1 item)' }).click();
    let resumeCheck = () => {};
    if (mode === 'during-check') {
      const held = new Promise<void>(resolve => { resumeCheck = resolve; });
      const match = '**/rest/v1/purchase_order_items?*';
      await page.route(match, async route => {
        await held;
        await route.continue();
      }, { times: 1 });
      const checking = page.waitForRequest(match);
      await dialog.getByRole('button', { name: 'Confirm & Receive' }).click();
      await checking;
    }
    const other = shared ? await page.context().newPage() : await browser.newPage();
    if (!shared) {
      await other.goto('/login');
      await other.fill('#email', process.env.LOCAL_TEST_EMAIL!);
      await other.fill('#password', process.env.LOCAL_TEST_PASSWORD!);
      await other.getByRole('button', { name: /sign in/i }).click();
      await expect(other).not.toHaveURL(/login/);
    }
    await other.goto(url);
    await other.getByRole('button', { name: 'Receive Items', exact: true }).click();
    const secondDialog = other.getByRole('dialog', { name: 'Receive Items' });
    await secondDialog.getByRole('spinbutton').fill('5');
    await secondDialog.getByRole('button', { name: 'Review (1 item)' }).click();
    await secondDialog.getByRole('button', { name: 'Confirm & Receive' }).click();
    await expect(secondDialog).toHaveCount(0);
    await other.close();
    resumeCheck();
    if (mode === 'during-check') {
      // Five remaining would still permit a new Short of two. The peer save must stop it.
      await expect(dialog.getByRole('alert')).toContainText(/Receiving activity changed/i);
      await expect(dialog.getByRole('button', { name: 'Confirm & Receive' })).toBeDisabled();
    } else if (shared) {
      await expect(dialog.getByText(/no longer pending/i)).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Confirm & Receive' })).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await page.getByRole('button', { name: 'Receive Items', exact: true }).click();
      await expect(dialog.getByRole('spinbutton')).toHaveCount(0);
      await dialog.getByRole('button', { name: 'Reload order' }).click();
      await expect(page.getByRole('button', { name: 'Receive Items', exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Receive Items', exact: true }).click();
      await expect(dialog.getByText(/5 remaining/)).toBeVisible();
    } else {
      await dialog.getByRole('button', { name: 'Confirm & Receive' }).click();
      await expect(dialog.getByRole('alert')).toContainText(/PO balance changed/i);
      await expect(dialog.getByRole('button', { name: 'Confirm & Receive' })).toBeDisabled();
      await dialog.getByRole('button', { name: 'Reload order' }).click();
      await page.getByRole('button', { name: 'Receive Items', exact: true }).click();
      await expect(dialog.getByText(/5 remaining/)).toBeVisible();
    }
    expect(localSql(`SELECT count(*) FROM public.receiving_records WHERE po_item_id = '${stale.line}';`)).toBe('1');
    expect(localSql(`SELECT quantity_received = 5 FROM public.purchase_order_items WHERE id = '${stale.line}';`)).toBe('t');
  }

  const sharedQuick = fixture('Shared Quick');
  await page.goto('/receiving?tab=quick');
  await expect(page.getByRole('button', { name: 'Add First Product' })).toBeVisible();
  const quickTab = await page.context().newPage();
  await quickTab.goto('/receiving?tab=quick');
  await quickTab.getByRole('button', { name: 'Add First Product' }).click();
  await quickTab.getByRole('button', { name: /select product/i }).click();
  await quickTab.getByPlaceholder('Search by name, SKU, or vendor...').fill(sharedQuick.productName);
  await quickTab.getByRole('button', { name: new RegExp(sharedQuick.productName) }).click();
  await quickTab.getByRole('spinbutton', { name: /quantity received/i }).fill('5');
  await quickTab.getByRole('button', { name: /review & match/i }).click();
  await quickTab.getByRole('button', { name: /confirm & receive/i }).click();
  await expect(quickTab.getByRole('button', { name: 'Receive Another Shipment' })).toBeVisible();
  await quickTab.close();
  await expect(page.getByText(/no longer pending/i)).toBeVisible();
  await expect(page.getByRole('button', { name: /confirm & receive|back to edit/i })).toHaveCount(0);
  await page.getByRole('button', { name: 'Reload receiving' }).click();
  await expect(page.getByRole('button', { name: 'Add First Product' })).toBeVisible();
  expect(localSql(`SELECT count(*) FROM public.receiving_records WHERE po_item_id = '${sharedQuick.line}';`)).toBe('1');

  // A truly mismatched line is refused by the database. Exercise the warning before save.
  await page.goto(`/purchase-orders/new?product=${detail.product}`);
  const unitField = page.getByPlaceholder('Gal', { exact: true });
  await expect(unitField).toHaveValue('Gal');
  await unitField.fill('case');
  const mismatch = page.getByText(/PO unit.*case.*stock unit.*Gal.*without conversion/i);
  await expect(mismatch).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save as Draft' })).toBeEnabled();
  await unitField.fill('Gal');
  await expect(mismatch).toHaveCount(0);
});
