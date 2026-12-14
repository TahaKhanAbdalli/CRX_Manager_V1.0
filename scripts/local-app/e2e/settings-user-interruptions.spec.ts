import { expect, test } from '@playwright/test';

test('Escape keeps the draft and a delayed, failed reload cannot reopen stale details', async ({ page }, info) => {
  test.setTimeout(90_000);
  await page.goto('/login');
  await page.fill('#email', process.env.LOCAL_TEST_EMAIL!);
  await page.fill('#password', process.env.LOCAL_TEST_PASSWORD!);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/login/);
  await page.goto('/settings');
  const edit = page.getByRole('row').filter({ hasText: process.env.LOCAL_TEST_EMAIL! }).getByRole('button', { name: /^Edit / });
  const draft = page.getByRole('dialog', { name: /Edit\s*User/ });
  const phone = draft.getByLabel('Phone');
  const save = draft.getByRole('button', { name: 'Save Changes' });
  const active = draft.getByLabel('Active (can sign in)');
  await edit.click();
  const original = await phone.inputValue();
  const changed = original === '555-0142' ? '555-0143' : '555-0142';
  await phone.fill(changed);
  await active.uncheck();
  await save.focus();
  await page.keyboard.press('Enter');
  const confirm = page.getByRole('alertdialog', { name: 'Confirm User Changes' });
  await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(confirm).toBeHidden();
  await expect(save).toBeFocused();
  await expect(active).not.toBeChecked();
  await expect(phone).toHaveValue(changed);
  await page.screenshot({ path: info.outputPath('draft.png') });
  await active.check();

  const release = Promise.withResolvers<void>();
  await page.route('**/rest/v1/profiles?*', async route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('role') !== 'neq.entity_recipient') return route.continue();
    await release.promise;
    await route.fulfill({ status: 400, json: { message: 'Simulated list failure' } });
  });
  await save.click();
  await expect(page.getByText('Refreshing users…')).toBeVisible();
  await expect(edit).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('refresh.png') });
  release.resolve();
  await expect(page.getByText('Users could not be loaded')).toBeVisible();
  await expect(edit).toHaveCount(0);
  await page.unroute('**/rest/v1/profiles?*');
  await page.getByRole('button', { name: 'Try again' }).click();
  await edit.click();
  await expect(phone).toHaveValue(changed);
  await expect(active).toBeChecked();
  await page.screenshot({ path: info.outputPath('reopened.png') });
  await phone.fill(original);
  await save.click();
  await expect(edit).toBeVisible();
  await page.reload();
  await edit.click();
  await expect(phone).toHaveValue(original);
});

for (const sent of [false, true]) {
  test('recovery interrupted ' + (sent ? 'after dispatch' : 'before dispatch'), async ({ page }, info) => {
    // Invented recovery link and account. No password update ever reaches an auth service.
    const account = { id: '00000000-0000-4000-8000-000000003434', email: 'reset@example.test' };
    let writes = 0;
    const reply = Promise.withResolvers<void>();
    await page.route('**/auth/v1/user*', async route => {
      if (route.request().method() === 'PUT') {
        writes++;
        await reply.promise;
      }
      await route.fulfill({ json: account });
    });
    await page.route('**/auth/v1/logout*', route => route.fulfill({ status: 204 }));
    await page.route('**/rest/v1/profiles?*', route => route.fulfill({ json: { ...account, role: 'office', is_active: true } }));
    await page.goto('/reset-password#type=recovery&access_token=invented&refresh_token=invented&expires_in=3600&token_type=bearer');
    await page.getByLabel('New Password').fill('invented-only');
    await page.getByLabel('Confirm Password').fill('invented-only');
    if (!sent) {
      await page.evaluate(async () => {
        const { supabase } = await import(/* @vite-ignore */ '/src/lib/db.ts');
        supabase.auth.getSession = async () => ({ data: { session: null }, error: null });
      });
    }
    await page.getByRole('button', { name: 'Update Password' }).click();
    if (sent) {
      await expect.poll(() => writes).toBe(1);
      await page.evaluate(async () => {
        const { supabase } = await import(/* @vite-ignore */ '/src/lib/db.ts');
        await supabase.auth.signOut({ scope: 'local' });
      });
      reply.resolve();
    }
    await expect(page.getByRole('heading', { name: 'Your sign-in changed' })).toBeVisible();
    await expect(page.getByText(sent ? /may have been saved/ : /was not sent/)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Request New Link' })).toHaveAttribute('href', '/forgot-password');
    await expect(page.getByRole('link', { name: /Back to/ })).toBeVisible();
    expect(writes).toBe(sent ? 1 : 0);
    await page.screenshot({ path: info.outputPath('interrupted.png') });
  });
}
