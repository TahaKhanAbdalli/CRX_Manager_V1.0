import { randomUUID } from 'node:crypto';
import { expect, test as base, type Page } from '@playwright/test';
import { localSql } from './local-db';

type Role = 'sales_rep' | 'office';

const test = base.extend<{ role: Role; denials: string[]; user: { id: string; name: string; email: string; password: string } }>({
  role: ['sales_rep', { option: true }],
  denials: [[], { option: true }],
  user: async ({ role, denials }, runWithUser) => {
    const id = randomUUID();
    const name = `Invented Access User ${id.slice(0, 8)}`;
    const email = `access-${id}@fixture.example.test`;
    const password = randomUUID();
    localSql(`BEGIN;
      SET LOCAL session_replication_role = replica;
      INSERT INTO auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
        confirmation_token, recovery_token, email_change, email_change_token_new, email_change_token_current,
        reauthentication_token, phone_change, phone_change_token, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
      SELECT '${id}', instance_id, 'authenticated', 'authenticated', '${email}',
        extensions.crypt('${password}', extensions.gen_salt('bf')), now(), '', '', '', '', '', '', '', '',
        '{"provider":"email","providers":["email"]}'::jsonb, jsonb_build_object('full_name', '${name}'), now(), now()
      FROM auth.users ORDER BY created_at LIMIT 1;
      INSERT INTO auth.identities (id, provider_id, user_id, identity_data, provider, created_at, updated_at)
      SELECT gen_random_uuid(), id::text, id, jsonb_build_object('sub', id, 'email', email, 'email_verified', true),
        'email', now(), now() FROM auth.users WHERE id = '${id}';
      INSERT INTO public.profiles (id, email, full_name, role, is_active, denied_pages)
        VALUES ('${id}', '${email}', '${name}', '${role}', true, ARRAY[${denials.map((key) => `'${key}'`).join(',')}]::text[]);
      INSERT INTO public.profile_public_directory (id, full_name, role, is_active)
        VALUES ('${id}', '${name}', '${role}', true);
      COMMIT;`);
    try {
      await runWithUser({ id, name, email, password });
    } finally {
      localSql(`BEGIN;
        DELETE FROM public.profile_public_directory WHERE id = '${id}';
        DELETE FROM public.profiles WHERE id = '${id}';
        DELETE FROM auth.users WHERE id = '${id}';
        COMMIT;`);
    }
  },
});

async function signIn(page: Page, email: string, password: string) {
  await page.goto('/login');
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(password);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/login/);
}

async function openUser(page: Page, name: string) {
  await page.getByRole('button', { name: `Edit ${name}`, exact: true }).filter({ visible: true }).click();
  return page.getByRole('dialog', { name: /Edit\s*User/ });
}

async function openSettings(page: Page) {
  await signIn(page, process.env.LOCAL_TEST_EMAIL!, process.env.LOCAL_TEST_PASSWORD!);
  await page.goto('/settings');
}

function savedProfile(id: string) {
  return JSON.parse(localSql(`SELECT json_build_object('role', role, 'name', full_name, 'denials', denied_pages)
    FROM public.profiles WHERE id = '${id}';`));
}

async function confirmOneGrant(page: Page) {
  const confirm = page.getByRole('alertdialog', { name: 'Confirm User Changes' });
  await expect(confirm).toContainText('access to 1 more page.');
  await confirm.getByRole('button', { name: 'Save Changes' }).click();
  await expect(page.getByText('User updated successfully')).toBeVisible();
}

async function expectDenied(page: Page, paths: string[], landing: string) {
  for (const path of paths) {
    await page.goto(path);
    await expect(page).toHaveURL((url) => url.pathname === landing);
  }
}

test.describe('legacy Receiving', () => {
  test.use({ denials: ['receiving-hub', 'quotes'] });

  test('matches blocked routes and grants exactly one page when confirmed', async ({ page, browser, baseURL, user }) => {
    await openSettings(page);
    let editor = await openUser(page, user.name);
    await expect(editor.getByRole('checkbox', { name: 'Receiving', exact: true })).not.toBeChecked();
    await expect(editor.getByRole('checkbox', { name: 'Quotes & Bookings' })).not.toBeChecked();
    const switchCount = await editor.getByRole('checkbox').count() - 1; // Exclude Active.
    await expect(editor.getByText(`Page Access (${switchCount - 2}/${switchCount})`)).toBeVisible();

    const rep = await browser.newPage({ baseURL, proxy: { server: 'http://127.0.0.1:9', bypass: '127.0.0.1' } });
    try {
      await signIn(rep, user.email, user.password);
      await expectDenied(rep, ['/receiving', '/receiving-hub', '/settings'], '/office-cockpit');

      const newName = `${user.name} Renamed`;
      await editor.getByLabel('Full Name').fill(newName);
      await editor.getByRole('button', { name: 'Save Changes' }).click();
      await expect(page.getByText('User updated successfully')).toBeVisible();
      expect(savedProfile(user.id)).toEqual({ name: newName, role: 'sales_rep', denials: ['receiving-hub', 'quotes'] });

      editor = await openUser(page, newName);
      await editor.getByRole('checkbox', { name: 'Receiving', exact: true }).check();
      await editor.getByRole('button', { name: 'Save Changes' }).click();
      await confirmOneGrant(page);
      expect(savedProfile(user.id).denials).toEqual(['quotes']);
      editor = await openUser(page, newName);
      await expect(editor.getByRole('checkbox', { name: 'Receiving', exact: true })).toBeChecked();
      await expect(editor.getByRole('checkbox', { name: 'Quotes & Bookings' })).not.toBeChecked();
      await rep.reload();
      await rep.goto('/receiving');
      await expect(rep).toHaveURL(/\/receiving(?:[/?#]|$)/);
      await expect(rep.getByRole('heading', { name: 'Receiving', exact: true })).toBeVisible();
    } finally {
      await rep.close();
    }
  });
});

test.describe('temporary roles', () => {
  test.use({ denials: ['quotes', 'retired-example-page'] });

  test('keeps original restrictions through unsaved Admin and Office selections', async ({ page, user }) => {
    await openSettings(page);
    const editor = await openUser(page, user.name);
    const role = editor.getByLabel('Role', { exact: true });
    const quotes = editor.getByRole('checkbox', { name: 'Quotes & Bookings' });
    const save = editor.getByRole('button', { name: 'Save Changes' });

    await role.selectOption('admin');
    await role.selectOption('sales_rep');
    await expect(quotes).not.toBeChecked();
    await expect(save).toBeDisabled();
    await role.selectOption('office');
    await editor.getByRole('button', { name: 'Enable All' }).click();
    await editor.getByRole('checkbox', { name: 'Prepayments', exact: true }).uncheck();
    await role.selectOption('sales_rep');
    await expect(quotes).not.toBeChecked();
    await expect(save).toBeDisabled();

    const newName = `${user.name} Renamed`;
    await editor.getByLabel('Full Name').fill(newName);
    await save.click();
    await expect(page.getByText('User updated successfully')).toBeVisible();
    expect(savedProfile(user.id)).toEqual({ name: newName, role: 'sales_rep', denials: ['quotes', 'retired-example-page'] });
  });
});

test.describe('Office Customers cleanup', () => {
  test.use({ role: 'office', denials: ['customers', 'prepayments'] });

  test('keeps old Prepayments denied and confirms the Customers cleanup', async ({ page, browser, baseURL, user }) => {
    await openSettings(page);
    const editor = await openUser(page, user.name);
    await expect(editor.getByText('Always on for this role: Customers.')).toBeVisible();
    await expect(editor.getByRole('checkbox', { name: 'Prepayments', exact: true })).not.toBeChecked();
    await editor.getByRole('button', { name: 'Save Changes' }).click();
    await confirmOneGrant(page);
    expect(savedProfile(user.id).denials).toEqual(['prepay']);
    const reopened = await openUser(page, user.name);
    await expect(reopened.getByRole('checkbox', { name: 'Prepayments', exact: true })).not.toBeChecked();

    const office = await browser.newPage({ baseURL, proxy: { server: 'http://127.0.0.1:9', bypass: '127.0.0.1' } });
    try {
      await signIn(office, user.email, user.password);
      await expectDenied(office, ['/prepay', '/prepayments', '/prepay-workspace'], '/invoices');
    } finally {
      await office.close();
    }
  });
});
