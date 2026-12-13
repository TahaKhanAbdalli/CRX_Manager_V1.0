import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { IS_SCREEN_WALK } from '../target.mjs';
import { localSql } from './local-db';

async function openFinancing(page: Page, customer: string) {
  await page.goto('/customers/' + customer);
  await expect(page.getByRole('heading', { name: 'Billing', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Show account numbers', exact: true }).click();
  await expect(page.getByLabel('CFA', { exact: true })).toBeVisible();
}

test('customer financing references persist without losing leading zeros or overwriting newer edits', async ({ page, context }) => {
  test.skip(!IS_SCREEN_WALK, 'Requires the checkout-owned walkthrough lane.');
  test.setTimeout(90_000);
  await page.addInitScript(() => {
    Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true });
  });
  const customer = randomUUID();
  localSql(`INSERT INTO public.customers (id, farm_name) VALUES ('${customer}', 'Invented Financing Farm ${customer.slice(0, 8)}');`);

  await page.goto('/login');
  await page.locator('#email').fill(process.env.LOCAL_TEST_EMAIL!);
  await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/login/, { timeout: 30_000 });

  await openFinancing(page, customer);
  const cfa = page.getByLabel('CFA', { exact: true });
  await expect(cfa).toHaveValue('');
  const otherTab = await context.newPage();
  await openFinancing(otherTab, customer);
  await expect(otherTab.getByLabel('CFA', { exact: true })).toHaveValue('');

  const pasteWasPrevented = (text: string) => cfa.evaluate((input, pastedText) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', pastedText);
    return !input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
  }, text);

  const unicodeNumber = '𝟘'.repeat(128) + ' ';
  expect(await pasteWasPrevented(unicodeNumber)).toBe(false);
  await cfa.fill(unicodeNumber);
  await expect(cfa).toHaveValue(unicodeNumber);

  await cfa.fill('001-CFA');
  for (const [text, message] of [
    ['001-CFA\r\nOther reference', 'Paste just one line'],
    ['0'.repeat(129), 'up to 128 characters'],
  ]) {
    expect(await pasteWasPrevented(text)).toBe(true);
    await expect(page.getByRole('alert').filter({ hasText: message })).toBeVisible();
    await expect(cfa).toHaveValue('001-CFA');
  }

  await page.emulateMedia({ media: 'print' });
  await expect(cfa).toBeHidden();
  await page.emulateMedia({ media: 'screen' });
  await expect(cfa).toBeVisible();

  await page.getByLabel('John Deere Financial', { exact: true }).fill('00 JD-123');
  await page.getByLabel('DLL', { exact: true }).fill('004DLL');
  const signOut = page.getByRole('button', { name: /^sign out$/i }).filter({ visible: true });
  await signOut.click();
  const signOutPrompt = page.getByRole('alertdialog', { name: 'Sign out of CRX?' });
  await expect(signOutPrompt).toBeVisible();
  await signOutPrompt.getByRole('button', { name: 'Keep working' }).click();
  await expect(cfa).toHaveValue('001-CFA');
  await expect(page.getByLabel('DLL', { exact: true })).toHaveValue('004DLL');

  await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('button', { name: 'Customers' }).click();
  const leavePrompt = page.getByRole('alertdialog', { name: 'Leave without saving?' });
  await expect(leavePrompt).toBeVisible();
  await leavePrompt.getByRole('button', { name: 'Keep editing' }).click();

  let lostSaveResponse = false;
  const releaseSave = Promise.withResolvers<void>();
  await page.route('**/rest/v1/customer_financing_accounts?*', async (route) => {
    if (route.request().method() !== 'POST' || lostSaveResponse) {
      await route.continue();
      return;
    }
    await releaseSave.promise;
    const result = await route.fetch();
    expect(result.ok()).toBe(true);
    lostSaveResponse = true;
    await route.abort('connectionreset');
  });
  try {
    await page.getByRole('button', { name: 'Save account numbers', exact: true }).click();
    await signOut.click();
    await expect(page.getByText('Wait for the financing save to finish before signing out.')).toBeVisible();
    await expect(page).toHaveURL('/customers/' + customer);

    await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('button', { name: 'Customers' }).click();
    await expect(leavePrompt.getByText('Wait for the save to finish', { exact: false })).toBeVisible();
    await expect(leavePrompt.getByRole('button', { name: 'Discard changes' })).toBeDisabled();
  } finally {
    releaseSave.resolve();
  }
  await expect(page.getByText('Financing account numbers saved.')).toBeVisible();
  await expect(leavePrompt).toHaveCount(0);
  await expect(page).toHaveURL('/customers/' + customer);

  expect(lostSaveResponse).toBe(true);

  await otherTab.getByLabel('CFA', { exact: true }).fill('STALE-INSERT');
  await otherTab.getByRole('button', { name: 'Save account numbers', exact: true }).click();
  await expect(otherTab.getByText('Someone else saved these financing details.', { exact: false })).toBeVisible();
  await expect(otherTab.getByLabel('CFA', { exact: true })).toHaveValue('STALE-INSERT');
  await otherTab.getByRole('button', { name: 'Discard edits and reload', exact: true }).click();
  const discardPrompt = otherTab.getByRole('alertdialog', { name: 'Discard financing edits?' });
  await expect(discardPrompt).toBeVisible();
  await discardPrompt.getByRole('button', { name: 'Discard edits and reload', exact: true }).click();
  await expect(otherTab.getByLabel('CFA', { exact: true })).toHaveValue('001-CFA');
  await expect(otherTab.getByLabel('John Deere Financial', { exact: true })).toHaveValue('00 JD-123');
  await expect(otherTab.getByLabel('DLL', { exact: true })).toHaveValue('004DLL');

  await page.getByLabel('CFA', { exact: true }).fill('000-NEW');
  await page.getByLabel('DLL', { exact: true }).fill('');
  await page.getByRole('button', { name: 'Save account numbers', exact: true }).click();
  await expect(page.getByText('Financing account numbers saved.')).toBeVisible();
  await otherTab.getByLabel('CFA', { exact: true }).fill('STALE-DRAFT');
  await otherTab.getByRole('button', { name: 'Save account numbers', exact: true }).click();
  await expect(otherTab.getByText('Someone else saved these financing details.', { exact: false })).toBeVisible();
  await expect(otherTab.getByLabel('CFA', { exact: true })).toHaveValue('STALE-DRAFT');
  await otherTab.getByRole('button', { name: 'Discard edits and reload', exact: true }).click();
  await expect(discardPrompt).toBeVisible();
  await discardPrompt.getByRole('button', { name: 'Discard edits and reload', exact: true }).click();
  await expect(otherTab.getByLabel('CFA', { exact: true })).toHaveValue('000-NEW');
  await expect(otherTab.getByLabel('John Deere Financial', { exact: true })).toHaveValue('00 JD-123');
  await expect(otherTab.getByLabel('DLL', { exact: true })).toHaveValue('');

  const rejectedNumber = 'INVENTED-PRIVATE-ERROR-DETAIL';
  const consoleMessages: string[] = [];
  otherTab.on('console', (message) => consoleMessages.push(message.text()));
  let rejected = false;
  await otherTab.route('**/rest/v1/customer_financing_accounts?*', async (route) => {
    if (route.request().method() !== 'PATCH' || rejected) {
      await route.continue();
      return;
    }
    rejected = true;
    await route.fulfill({
      status: 400,
      json: { code: '23514', message: 'FINANCING_ACCOUNT_NUMBER_INVALID', details: rejectedNumber },
    });
  });
  await otherTab.getByLabel('DLL', { exact: true }).fill('005DLL');
  await otherTab.getByRole('button', { name: 'Save account numbers', exact: true }).click();
  const failure = otherTab.getByRole('alert').filter({ hasText: 'An account number contains a character that is not allowed' });
  await expect(failure).toBeVisible();
  await expect(failure).not.toContainText(rejectedNumber);
  expect(consoleMessages.join(' ')).not.toContain(rejectedNumber);
  await expect(otherTab.getByLabel('DLL', { exact: true })).toHaveValue('005DLL');
  await otherTab.getByRole('button', { name: 'Discard edits', exact: true }).click();
  await discardPrompt.getByRole('button', { name: 'Keep editing' }).click();
  await expect(otherTab.getByLabel('DLL', { exact: true })).toHaveValue('005DLL');
  await otherTab.getByRole('button', { name: 'Discard edits', exact: true }).click();
  await discardPrompt.getByRole('button', { name: 'Discard edits', exact: true }).click();
  await expect(otherTab.getByLabel('DLL', { exact: true })).toHaveValue('');

  const secondCustomer = randomUUID();
  const secondFarm = 'Other Invented Financing Farm ' + secondCustomer.slice(0, 8);
  localSql("INSERT INTO public.customers (id, farm_name) VALUES ('" + secondCustomer + "', '" + secondFarm + "');");
  const waitingOnRead = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  await page.getByRole('button', { name: 'Hide account numbers', exact: true }).click();
  await page.route('**/rest/v1/customer_financing_accounts?*', async (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() === 'GET' && url.searchParams.get('customer_id') === 'eq.' + customer) {
      waitingOnRead.resolve();
      await releaseRead.promise;
    }
    await route.continue().catch(() => undefined);
  });
  try {
    await page.getByRole('button', { name: 'Show account numbers', exact: true }).click();
    await waitingOnRead.promise;
    await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('button', { name: 'Customers' }).click();
    await page.getByPlaceholder('Search customers...').filter({ visible: true }).fill(secondFarm);
    await page.getByText(secondFarm, { exact: true }).filter({ visible: true }).click();
    await expect(page).toHaveURL('/customers/' + secondCustomer);
    releaseRead.resolve();
    await page.getByRole('button', { name: 'Show account numbers', exact: true }).click();
    await expect(page.getByLabel('CFA', { exact: true })).toHaveValue('');
  } finally {
    releaseRead.resolve();
  }

  await page.getByLabel('CFA', { exact: true }).fill('UNSAVED-TEST-NUMBER');
  await otherTab.getByRole('button', { name: /^sign out$/i }).filter({ visible: true }).click();
  const otherTabPrompt = otherTab.getByRole('alertdialog', { name: 'Sign out of CRX?' });
  await expect(otherTabPrompt).toContainText('Signing out applies to every open CRX tab.');
  await expect(otherTabPrompt).toContainText('Unsaved edits will be lost.');
  await expect(page.getByLabel('CFA', { exact: true })).toHaveValue('UNSAVED-TEST-NUMBER');
  await otherTabPrompt.getByRole('button', { name: /^sign out$/i }).click();
  await expect(otherTab).toHaveURL(/login/, { timeout: 30_000 });
  await expect(page).toHaveURL(/login/, { timeout: 30_000 });
  expect(localSql(`SELECT count(*) FROM public.customer_financing_accounts WHERE customer_id = '${secondCustomer}';`)).toBe('0');
});

test('a sales rep can edit financing only on their assigned customer', async ({ page }) => {
  test.skip(!IS_SCREEN_WALK, 'Requires the checkout-owned walkthrough lane.');
  test.setTimeout(90_000);
  const [rep, assignedCustomer, otherCustomer] = [randomUUID(), randomUUID(), randomUUID()];
  const repEmail = `financing-${rep}@fixture.example.test`;
  const repName = `Invented Financing Rep ${rep.slice(0, 8)}`;
  const adminEmail = process.env.LOCAL_TEST_EMAIL!.replaceAll("'", "''");
  const otherFarm = `Invented Other Rep Farm ${otherCustomer.slice(0, 8)}`;
  localSql(`BEGIN;
    INSERT INTO auth.users (id, instance_id, email, encrypted_password, aud, role, email_confirmed_at,
      confirmation_token, recovery_token, email_change, email_change_token_new, raw_user_meta_data, created_at, updated_at)
    SELECT '${rep}', instance_id, '${repEmail}', encrypted_password, aud, role, now(), '', '', '', '',
      jsonb_build_object('full_name', '${repName}'), now(), now() FROM auth.users WHERE email = '${adminEmail}';
    INSERT INTO public.customers (id, farm_name, default_commission_split)
    VALUES ('${assignedCustomer}', 'Invented Assigned Rep Farm ${assignedCustomer.slice(0, 8)}',
      '{"splits":[{"recipient":"${repName}","recipient_user_id":"${rep}","percentage":100}]}'),
      ('${otherCustomer}', '${otherFarm}',
      (SELECT jsonb_build_object('splits', jsonb_build_array(jsonb_build_object(
        'recipient', full_name, 'recipient_user_id', id, 'percentage', 100)))
        FROM public.profiles WHERE email = '${adminEmail}'));
    COMMIT;`);

  await page.goto('/login');
  await page.locator('#email').fill(repEmail);
  await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/login/, { timeout: 30_000 });

  await openFinancing(page, assignedCustomer);
  await page.getByLabel('CFA', { exact: true }).fill('000-REP');
  await page.getByRole('button', { name: 'Save account numbers', exact: true }).click();
  await expect(page.getByText('Financing account numbers saved.')).toBeVisible();
  await openFinancing(page, assignedCustomer);
  await expect(page.getByLabel('CFA', { exact: true })).toHaveValue('000-REP');

  await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('button', { name: 'Customers' }).click();
  await page.getByPlaceholder('Search customers...').filter({ visible: true }).fill(otherFarm);
  await page.getByText(otherFarm, { exact: true }).filter({ visible: true }).click();
  await expect(page).toHaveURL('/customers/' + otherCustomer);
  await expect(page.getByRole('heading', { name: 'Billing', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Financing accounts', exact: true })).toHaveCount(0);
});
