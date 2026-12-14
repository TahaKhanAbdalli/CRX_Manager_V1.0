import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { localSql } from './local-db';

// Office opens a customer, sees the Call Prep card (both reads answer 200), and logs a call, at desktop, iPad and phone
// widths. Invented data only; the lane's seeded user is moved to the office role for the test and put back.
const email = process.env.LOCAL_TEST_EMAIL!;
const emailSql = email.replaceAll("'", "''");
const me = `(SELECT id FROM public.profiles WHERE email = '${emailSql}')`;
// LOW 17: put the seeded user back to the role it had, not always admin.
let originalRole = 'admin';
const setMyRole = (role: string) => localSql(`BEGIN; SET LOCAL session_replication_role = replica;
  UPDATE public.profiles SET role = '${role}' WHERE email = '${emailSql}'; COMMIT;`);
const [customer, contact] = [randomUUID(), randomUUID()];
const farm = `Invented Prep Card Farm ${customer.slice(0, 6)}`;
const summary = `Invented prep card call ${customer.slice(0, 8)}`;

// One shared customer and user: the three widths run one after another (the lane's config already runs one worker).
test.describe.configure({ mode: 'serial' });

test.beforeEach(() => {
  originalRole = localSql(`SELECT role FROM public.profiles WHERE email = '${emailSql}';`);
});

test.afterEach(() => {
  setMyRole(originalRole);
  localSql(`BEGIN; SET LOCAL session_replication_role = replica;
    DELETE FROM public.activity_feed WHERE related_entity_type = 'customer_interaction'
      AND related_entity_id IN (SELECT id FROM public.customer_interactions WHERE customer_id = '${customer}');
    DELETE FROM public.customer_interactions WHERE customer_id = '${customer}';
    DELETE FROM public.customer_contacts WHERE customer_id = '${customer}';
    DELETE FROM public.customer_facts WHERE customer_id = '${customer}';
    DELETE FROM public.customers WHERE id = '${customer}'; COMMIT;`);
});

for (const [name, width, height] of [['desktop', 1280, 900], ['ipad', 820, 1180], ['phone', 390, 844]] as const) {
  test(`office: opens a customer, sees the Call Prep card and logs a call (${name})`, async ({ page }) => {
    localSql(`BEGIN; SET LOCAL session_replication_role = replica;
      INSERT INTO public.customers (id, farm_name, is_active, credit_limit_cents) VALUES ('${customer}', '${farm}', true, 500000);
      INSERT INTO public.customer_contacts (id, customer_id, name, is_primary, is_active, phone_display, phone_e164)
        VALUES ('${contact}', '${customer}', 'Invented Contact', true, true, '(555) 010-0000', '+15550100000');
      -- One verified fact with text, one with only a structured value (Office must see the first, never the second).
      INSERT INTO public.customer_facts (customer_id, category, fact_key, value_text, status, reviewed_by, reviewed_at)
        VALUES ('${customer}', 'communication', 'prefers_text', 'Prefers texts', 'verified', ${me}, now() - interval '2 minutes');
      INSERT INTO public.customer_facts (customer_id, category, fact_key, value_json, status, reviewed_by, reviewed_at)
        VALUES ('${customer}', 'agronomy', 'program_notes', '{"margin_cents": 4200, "note": "JSON-ONLY-MARKER"}'::jsonb, 'verified', ${me}, now() - interval '1 minute'); COMMIT;`);
    setMyRole('office');
    await page.setViewportSize({ width, height });
    const reads: string[] = [];
    page.on('response', (response) => {
      const path = new URL(response.url()).pathname;
      if (/\/rpc\/(get_customer_prep_card|get_customer_purchase_summary)$/.test(path)) reads.push(`${path.split('/').pop()}:${response.status()}`);
    });

    await page.addLocatorHandler(page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: /What's new/i }) }),
      async dialog => { await dialog.getByRole('button', { name: 'Got it' }).click(); });
    await page.goto('/login');
    await page.fill('#email', email);
    await page.fill('#password', process.env.LOCAL_TEST_PASSWORD!);
    await page.getByRole('button', { name: /sign in/i }).click();
    await expect(page).not.toHaveURL(/login/);
    await page.goto(`/customers/${customer}`);

    // The card: contact, balance badges and the open-work counts, with no error shown.
    await expect(page.getByRole('heading', { name: /Call\s*Prep/ })).toBeVisible();
    await expect(page.getByText('Invented Contact', { exact: false }).first()).toBeVisible();
    await expect(page.getByText(/^AR \$0\.00$/)).toBeVisible();
    await expect(page.getByText(/^Credit \$5,000\.00$/)).toBeVisible();
    await expect(page.getByText(/open orders/)).toBeVisible();
    // Office cannot read quotes: no open-quote badge (Taha, 10 Dec).
    await expect(page.getByText(/open quotes/)).toHaveCount(0);
    await expect(page.getByText(/PURCHASE_INTELLIGENCE_ACCESS_DENIED/)).toHaveCount(0);
    await expect(page.getByText('prefers text:')).toBeVisible();
    await expect(page.getByText('Prefers texts')).toBeVisible();
    await expect(page.getByText(/JSON-ONLY-MARKER|margin cents/)).toHaveCount(0);
    // The page may ask for the card more than once; every answer is 200 and both reads were made.
    await page.waitForLoadState('networkidle');
    expect(new Set(reads)).toEqual(new Set(['get_customer_prep_card:200', 'get_customer_purchase_summary:200']));
    await page.screenshot({ path: test.info().outputPath(`office-prep-card-${name}.png`) });

    // Office logs a call from the same page.
    await page.getByRole('button', { name: 'Log call' }).click();
    const form = page.getByRole('dialog');
    await form.getByLabel('Summary').fill(summary);
    await form.getByRole('button', { name: 'Log Call' }).click();
    await expect(form).toBeHidden();
    expect(localSql(`SELECT count(*) || '|' || bool_and(created_by = ${me}) FROM public.customer_interactions
      WHERE customer_id = '${customer}' AND summary = '${summary}';`)).toBe('1|true');
  });
}
