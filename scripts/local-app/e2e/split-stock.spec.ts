import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { localSql } from './local-db';

// Split stock screen (#2835 database, this PR's screen): Office splits with a refusal and a same-key retry; a rep
// never sees the action. Fixture rows are append-only stock history, so they stay in this private test database.
const email = process.env.LOCAL_TEST_EMAIL!;

function setRole(actor: string, role: string) {
  localSql(`BEGIN;
    SET LOCAL session_replication_role = replica;
    UPDATE public.profiles SET role = '${role}' WHERE id = '${actor}';
    UPDATE public.profile_public_directory SET role = '${role}' WHERE id = '${actor}';
    COMMIT;`);
}

async function signIn(page: Page) {
  await page.goto('/login');
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(process.env.LOCAL_TEST_PASSWORD!);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/login/);
}

test('Office splits stock (refusal, lost reply retried with the same key); a rep sees no Split stock', async ({ page }, info) => {
  const actor = localSql(`SELECT id FROM public.profiles WHERE email = '${email.replaceAll("'", "''")}' AND role = 'admin';`);
  expect(actor).toMatch(/^[0-9a-f-]{36}$/i);
  const tag = randomUUID().replaceAll('-', '').slice(0, 8);
  const shared = `Invented Split Shared ${tag} 2.5 gal`;
  const player = `Invented Split Player ${tag} 2.5 gal`;
  // Through the app's own writers, as the admin: shared size (Player + Derecho), Player-only size, 20 Gal received on the shared size.
  const ids = localSql(`BEGIN;
    SELECT set_config('request.jwt.claim.sub', '${actor}', true);
    SELECT set_config('request.jwt.claims', '{"sub":"${actor}","role":"authenticated"}', true);
    SET LOCAL ROLE authenticated;
    DO $fixture$
    DECLARE v_p jsonb; v_q jsonb; v_po uuid; v_line uuid;
    BEGIN
      v_p := public.create_product_with_parent(
        jsonb_build_object('name', 'Invented Split Shared ${tag}', 'product_form', 'liquid', 'category', 'Herbicide'),
        jsonb_build_object('product_name', '${shared}', 'sku', 'SPLIT-S-${tag}', 'inventory_unit', 'Gal', 'container_size', 2.5,
          'container_unit', 'Gal', 'container_type', 'Jug'), '${tag}-product-s');
      v_q := public.create_product_with_parent(
        jsonb_build_object('name', 'Invented Split Player ${tag}', 'product_form', 'liquid', 'category', 'Herbicide'),
        jsonb_build_object('product_name', '${player}', 'sku', 'SPLIT-P-${tag}', 'inventory_unit', 'Gal', 'container_size', 2.5,
          'container_unit', 'Gal', 'container_type', 'Jug'), '${tag}-product-p');
      PERFORM public.upsert_parent_brand((v_p->>'parent_id')::uuid, (v_p->>'product_id')::uuid, 'Player', '100-1',
        'Invented Manufacturer', true, NULL, NULL, p_idempotency_key => '${tag}-brand-s1');
      PERFORM public.upsert_parent_brand((v_p->>'parent_id')::uuid, (v_p->>'product_id')::uuid, 'Derecho', '200-2',
        'Invented Manufacturer', true, NULL, NULL, p_idempotency_key => '${tag}-brand-s2');
      PERFORM public.upsert_parent_brand((v_q->>'parent_id')::uuid, (v_q->>'product_id')::uuid, 'Player', '100-1',
        'Invented Manufacturer', true, NULL, NULL, p_idempotency_key => '${tag}-brand-p1');
      v_po := (public.save_purchase_order(NULL, jsonb_build_object('vendor', 'Invented Split Vendor ${tag}', 'status', 'draft'),
        jsonb_build_array(jsonb_build_object('product_id', v_p->>'product_id', 'product_name', '${shared}',
          'quantity_ordered', 20, 'unit_cost_cents', 1000, 'unit_size', 'Gal')), '${actor}', '${tag}-po')->>'po_id')::uuid;
      PERFORM public.submit_purchase_order(v_po, '${actor}', '${tag}-submit');
      SELECT id INTO STRICT v_line FROM public.purchase_order_items WHERE purchase_order_id = v_po;
      PERFORM public.receive_po_items_with_excess_notice(jsonb_build_array(jsonb_build_object('po_item_id', v_line, 'quantity', 20,
        'storage_location', 'Main Warehouse', 'condition', 'good', 'lot_number', 'LOT-${tag}')), '${actor}', '${tag}-receive', false);
    END
    $fixture$;
    RESET ROLE;
    SELECT string_agg(id::text, ',' ORDER BY sku DESC) FROM public.products WHERE sku IN ('SPLIT-S-${tag}', 'SPLIT-P-${tag}');
    COMMIT;`).split(/\r?\n/).filter((line) => /^[0-9a-f-]{36},/.test(line))[0].split(',');
  const [source, target] = ids;
  const stock = () => localSql(`SELECT string_agg(quantity_available::text, ',' ORDER BY product_id = '${source}' DESC)
    FROM public.inventory WHERE product_id IN ('${source}', '${target}') AND location = 'Main Warehouse';`);
  expect(stock()).toBe('20');

  try {
    setRole(actor, 'office');
    await signIn(page);
    await page.goto(`/products/${source}`);
    await page.getByRole('button', { name: 'Split stock…' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText(/even if you split it back/)).toBeVisible();
    await dialog.getByLabel('Move stock to').selectOption({ label: player });
    await dialog.getByLabel('Lot number (optional)').fill(`LOT-${tag}`);
    await dialog.getByLabel(/Reason/).fill('Invented: Player stock received under the shared product');

    // Refusal: 9 jugs is 22.5 Gal, more than the 20 Gal free.
    await dialog.getByLabel('Containers to move').fill('9');
    await dialog.getByRole('button', { name: 'Preview' }).click();
    await expect(dialog.getByRole('alert')).toHaveText(/Not enough free stock: only 20 Gal .* is free/);
    await page.screenshot({ path: info.outputPath('1-refusal.png') });

    await dialog.getByLabel('Containers to move').fill('2');
    await dialog.getByRole('button', { name: 'Preview' }).click();
    await expect(dialog.getByTestId('split-preview')).toContainText('2 × 2.5 Gal Jug = 5 Gal');
    await expect(dialog.getByTestId('split-preview')).toContainText('20 → 15 Gal');
    await page.screenshot({ path: info.outputPath('2-preview.png') });

    // The first confirm commits, but its reply is lost on the way back.
    const keys: string[] = [];
    let lose = true;
    await page.route('**/rest/v1/rpc/split_product_stock', async (route) => {
      keys.push(JSON.parse(route.request().postData() ?? '{}').p_idempotency_key);
      const reply = await route.fetch();
      expect(reply.ok(), await reply.text()).toBe(true);
      if (lose) { lose = false; await route.abort('failed'); } else await route.fulfill({ response: reply });
    });
    await dialog.getByRole('button', { name: 'Confirm split' }).click();
    await expect(dialog.getByRole('alert')).toHaveText(/the same split is never moved twice/);
    await page.screenshot({ path: info.outputPath('3-lost-reply.png') });
    expect(stock()).toBe('15,5');
    // Reloaded before the retry: the saved split and its key survive, locked, with the preview it was sent with.
    await page.reload();
    await page.getByRole('button', { name: 'Split stock…' }).click();
    await expect(dialog.getByLabel('Containers to move')).toHaveValue('2');
    await expect(dialog.getByLabel('Containers to move')).toBeDisabled();
    await expect(dialog.getByTestId('split-preview')).toContainText('20 → 15 Gal');
    await dialog.getByRole('button', { name: 'Confirm split' }).click();
    await expect(dialog.getByRole('status')).toContainText(`Split already recorded: 5 Gal moved to ${player}`);
    await page.screenshot({ path: info.outputPath('4-retried.png') });
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(stock()).toBe('15,5');
    expect(localSql(`SELECT count(*) || ',' || min(lot_number) || ',' || min(reason) FROM public.product_stock_splits
      WHERE source_product_id = '${source}' AND target_product_id = '${target}' AND performed_by = '${actor}';`))
      .toBe(`1,LOT-${tag},Invented: Player stock received under the shared product`);

    // Reopened as the same Office user: the page loads cleanly and offers a new split (stock checked above).
    await page.getByRole('button', { name: 'Done' }).click();
    await page.reload();
    await expect(page.getByRole('button', { name: 'Split stock…' })).toBeVisible();
    // Both stock cards show the moved stock after a reload; Office cannot open Inventory, so no link to it.
    await expect(page.getByText('On hand: 15 Gal')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Open in Inventory' })).toHaveCount(0);
    await page.goto(`/products/${target}`);
    await expect(page.getByText('On hand: 5 Gal')).toBeVisible();
    await page.goto(`/products/${source}`);

    setRole(actor, 'sales_rep');
    await page.reload();
    await expect(page.getByTestId('product-parent-panel')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Open in Inventory' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Split stock…' })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('5-rep-no-split.png'), fullPage: true });
  } finally {
    setRole(actor, 'admin');
  }
});
