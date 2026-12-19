import { appendFileSync, readFileSync } from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { parseEnv } from 'node:util';
import { IS_SCREEN_WALK, STATE_FOLDER, assertLocalState } from '../target.mjs';
import { localSql } from './local-db';

// Only the checkout-bound walkthrough uses this invented catalog and its disposable test logins.
const id = (n: number) => '7c7a0000-0000-4000-8000-' + String(n).padStart(12, '0');
const route = '/brand-vs-generic';
const readRpc = '/rest/v1/rpc/get_brand_vs_generic';
const row = (page: Page, n = 301) => page.getByRole('article').filter({ has: page.locator('#rate-' + id(n)) });
const screenshot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(name + '.png'), fullPage: true });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).filter({ visible: true });
const chooseDropdown = async (page: Page, label: string, value: string, scope: Page | Locator = page) => {
  const trigger = scope.getByLabel(label, { exact: true });
  await expect(trigger).toHaveCount(1);
  await expect(trigger).toBeVisible();
  await trigger.click();
  const option = page.locator(`[role="option"][data-key="${value}"]`);
  await expect(option).toHaveCount(1);
  await option.click();
};
const state = () => localSql(`
  SELECT jsonb_build_array(
    (SELECT jsonb_agg(g ORDER BY parent_id) FROM public.cmp_generic_parents g),
    (SELECT jsonb_agg(r ORDER BY acid_ingredient_id) FROM public.cmp_reference_generics r),
    (SELECT jsonb_agg(c ORDER BY brand_parent_id) FROM public.cmp_copy_overrides c),
    (SELECT jsonb_agg(h ORDER BY h.created_at, h.event_type, h.related_entity_id, h.row_version) FROM public.cmp_choice_history h),
    (SELECT jsonb_agg(r ORDER BY r.id) FROM public.product_rates r WHERE parent_id = '${id(101)}')
  );`);

function seed(actor: string) {
  if (localSql(`SELECT count(*) FROM public.product_parents WHERE id = '${id(101)}';`) === '0') {
    localSql(readFileSync(new URL('../../smoke/fixtures/cmp2-brand-vs-generic.sql', import.meta.url), 'utf8'));
  }
  // The shared fixture supplies products only. Start with one automatic copy and three reviewed picks.
  localSql(`BEGIN;
    INSERT INTO public.cmp_generic_parents(parent_id, enabled, set_by) VALUES
      ${[102, 104, 105, 106, 107, 111, 113].map(n => `('${id(n)}', true, '${actor}')`).join(',')}
      ON CONFLICT (parent_id) DO NOTHING;
    INSERT INTO public.cmp_reference_generics(acid_ingredient_id, product_id, picked_parent_id, set_by) VALUES
      ${[1, 2, 3].map(n => `('${id(n)}', '${id(321 + n * 10)}', '${id(103 + n)}', '${actor}')`).join(',')}
      ON CONFLICT (acid_ingredient_id) DO NOTHING;
    COMMIT;`);
}

async function login(page: Page, dedicated = false) {
  const local = parseEnv(readFileSync(new URL('../' + STATE_FOLDER + '/local.env', import.meta.url), 'utf8'));
  assertLocalState(local);
  if (dedicated) {
    expect(localSql(`SELECT role FROM public.profiles WHERE email = '${local.LOCAL_REP_EMAIL}' AND is_active;`)).toBe('sales_rep');
  }
  await page.goto('/login');
  await page.locator('#email').fill(dedicated ? local.LOCAL_REP_EMAIL! : local.LOCAL_TEST_EMAIL!);
  await page.locator('#password').fill(dedicated ? local.LOCAL_REP_PASSWORD! : local.LOCAL_TEST_PASSWORD!);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/login/, { timeout: 30_000 });
  await page.goto(route);
}

async function selectBrand(page: Page) {
  await page.getByLabel('Add a brand').fill('Three-active brand');
  await page.getByRole('option', { name: /Three-active brand/ }).click();
  await expect(page.getByRole('article')).toHaveCount(4);
  await expect(row(page)).toContainText('$10.00 selling price/acre');
}

function restrictedFields(value: unknown, path = '$'): string[] {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, nested]) => {
    const field = path + '.' + key;
    return /cost|margin|profit|price_date/i.test(key) ? [field] : restrictedFields(nested, field);
  });
}

function checkRepPayload(value: unknown) {
  expect(restrictedFields(value)).toEqual([]);
}

const choicesRpc = '/rest/v1/rpc/list_cmp_options';
type Scope = { session: 'shared' | 'signed-out' | 'relogin' | 'dedicated'; role: LocalRole };

// Attribute each reply at dispatch, before a role change can turn an admin read into an apparent rep read.
function traceReads(page: Page, scope: Scope) {
  const captured: Promise<{ session: Scope['session']; path: string; payload: unknown }>[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'OPTIONS' || !path.startsWith('/rest/v1/rpc/')) return;
    const origin = { start: Date.now(), ...scope };
    if (origin.role === 'admin' && path !== readRpc) return;
    const reply = request.response().then(async response => {
      const observed = Date.now();
      const arrival = { ...scope };
      const payload = response ? await response.json().catch(() => null) : null;
      const fields = restrictedFields(payload);
      appendFileSync(test.info().outputPath('cmp-reads.jsonl'), JSON.stringify({ ...origin, sent: request.timing().startTime, observed, arrival, path, status: response?.status(),
        is_admin: payload?.is_admin, count: fields.length, fields: origin.role === 'admin' ? fields.slice(0, 1) : fields }) + '\n');
      return { session: origin.session, path, payload };
    });
    if (origin.role === 'sales_rep') captured.push(reply);
  });
  return async () => {
    const responses = await Promise.all(captured);
    for (const { path, payload } of responses) {
      if (path === readRpc) expect(payload).toMatchObject({ is_admin: false });
      expect(payload).not.toBeNull();
      checkRepPayload(payload);
    }
    return responses.filter(({ session, path }) => session === scope.session && (path === readRpc || path === choicesRpc));
  };
}

async function holdAdminComparison(page: Page) {
  const held = Promise.withResolvers<import('@playwright/test').Request>();
  const release = Promise.withResolvers<void>();
  await page.route('**' + readRpc + '*', async route => {
    const response = await route.fetch();
    held.resolve(route.request());
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  return {
    ready: held.promise,
    release: release.resolve,
    async deliver() {
      const request = await held.promise;
      release.resolve();
      const late = await request.response();
      const payload = await late?.json();
      expect(payload).toMatchObject({ is_admin: true });
      expect(restrictedFields(payload)).toContain('$.rows.0.copy.margin');
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    },
  };
}

async function verifyLateAdmin(page: Page, setLocalRole: (role: LocalRole) => void) {
  const old = await holdAdminComparison(page);
  try {
    await button(page, 'Refresh').click();
    await old.ready;
    setLocalRole('sales_rep');
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await verifySharedResult(page, 'original', 'sales_rep');
    await old.deliver();
    await verifySharedResult(page, 'original', 'sales_rep');
    await expectRepScreen(page);
    await screenshot(page, 'rep-after-late-admin');
  } finally {
    old.release();
    setLocalRole('admin');
  }
  await page.reload();
  await selectBrand(page);
}

async function expectRepScreen(page: Page) {
  await expect(button(page, 'Reference generics')).toHaveCount(0);
  await expect(page.getByLabel('Compare by', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('article').filter({ hasText: /cost|profit|margin/i })).toHaveCount(0);
  await expect(page.getByRole('option', { name: /cost|profit|margin/i })).toHaveCount(0);
}

async function verifyScenarios(page: Page, role: 'admin' | 'sales_rep') {
  const before = state();
  const writes: string[] = [];
  const observe = (request: import('@playwright/test').Request) => {
    const path = new URL(request.url()).pathname;
    if (/\/rpc\/set_cmp_|\/rest\/v1\/(cmp_|product_rates|products|activity_feed)/.test(path)
        && !['GET', 'OPTIONS', 'HEAD'].includes(request.method())) writes.push(path);
  };
  page.on('request', observe);
  const compare = () => page.waitForResponse(response =>
    new URL(response.url()).pathname === readRpc && response.request().method() === 'POST');
  const first = compare();
  await selectBrand(page);
  const original = await (await first).json();
  expect(original.is_admin).toBe(role === 'admin');
  expect(original.rows).toHaveLength(4);
  const main = row(page);
  await expect(main).toContainText('33.44 fl oz/acre');
  await expect(main).toContainText('3.34 fl oz/acre');
  await expect(main).toContainText('1.09 pt/acre');
  await expect(main).toContainText('Build saves $5.70/acre');
  await expect(main).toContainText('Copy one 1 gal');
  await expect(main).toContainText('Generic copy saves $1.00/acre');
  await expect(row(page, 302)).toContainText('$12.00 selling price/acre');
  await expect(row(page, 303)).toContainText('Unavailable selling price/acre');
  await expect(row(page, 304)).toContainText('$9.00 selling price/acre');
  if (role === 'admin') {
    await expect(main).toContainText('Brand earns more per acre');
    await expect(main).toContainText('$6.00 profit/acre');
    await chooseDropdown(page, 'Compare by', 'cost');
    await expect(main).toContainText('$4.00 catalog cost/acre');
    expect(original.rows[0].brand).toHaveProperty('cost_per_acre');
  } else {
    checkRepPayload(original);
    await expect(button(page, 'Reference generics')).toHaveCount(0);
    await expect(main).not.toContainText(/cost|profit|margin/i);
  }
  if (role === 'sales_rep') await expectRepScreen(page);
  await screenshot(page, role + '-sizes');
  const rate = main.locator('#rate-' + id(301));
  for (const draft of ['', '0', '-1', '1.']) {
    await rate.fill(draft);
    await expect(main).toContainText('Comparison rate required');
    await expect(main).not.toContainText('selling price/acre');
  }
  await rate.fill('32');
  await expect(main).toContainText('$5.00 selling price/acre');
  await expect(row(page, 302)).toContainText('$6.00 selling price/acre');
  const swapped = compare();
  await chooseDropdown(page, 'CMP2 Proof Glyphosate · try a generic', id(361), main);
  const response = await swapped;
  const body = await response.json();
  expect(response.request().postDataJSON()).toMatchObject({
    p_rates: [{ parent_id: id(101), rate: '32', unit: 'fl_oz' }],
    p_swaps: [{ brand_product_id: id(301), acid_ingredient_id: id(1), product_id: id(361) }],
  });
  expect(body.rows.filter((r: { components: { swapped: boolean }[] }) => r.components.some(p => p.swapped))).toHaveLength(1);
  if (role === 'sales_rep') {
    checkRepPayload(body);
    await test.info().attach('Rep comparison and swap response', { body: JSON.stringify(body, null, 2), contentType: 'application/json' });
  }
  await expect(main.getByText(/Alternate glyphosate ref.*what-if/)).toBeVisible();
  await expect(row(page, 302).getByText(/Alternate glyphosate ref.*what-if/)).toHaveCount(0);
  if (role === 'sales_rep') await expectRepScreen(page);
  await screenshot(page, role + '-what-if');
  await button(page, 'Refresh').click();
  await expect(main.getByText(/Alternate glyphosate ref.*what-if/)).toBeVisible();
  await expect(rate).toHaveValue('32');
  await main.getByRole('button', { name: 'Reset generic' }).click();
  await expect(main.getByLabel('CMP2 Proof Glyphosate · try a generic')).toContainText('Use saved reference');
  await expect(main).toContainText('$5.00 selling price/acre');
  await main.getByRole('button', { name: 'Reset', exact: true }).click();
  await expect(rate).toHaveValue('64');
  await expect(main).toContainText('Build saves $5.70/acre');
  await rate.fill('32');
  await expect(main).toContainText('$5.00 selling price/acre');
  await button(page, 'Reset all what-ifs').click();
  await expect(rate).toHaveValue('64');
  await expect(main).toContainText('Build saves $5.70/acre');
  await chooseDropdown(page, 'Selling tier', '3');
  await expect(main).toContainText('Generic copy offers no saving');
  await chooseDropdown(page, 'Selling tier', '1');
  await expect(main).toContainText('Build saves $5.70/acre');
  page.off('request', observe);
  expect(writes).toEqual([]);
  expect(state()).toEqual(before);
  await verifyManualConflict(page, role);
}

// All experiments below operate only on IDs in the disposable walkthrough fixture.
// Snapshot the edited columns first, including any original values set by an earlier run.
function snapshotCatalog() {
  return localSql(`
    SELECT jsonb_build_object(
      'prices', (SELECT jsonb_agg(p ORDER BY p.id) FROM (
        SELECT id, tier1_price, tier2_price, tier3_price, current_cost, is_active FROM public.products
        WHERE id IN (${[301, 331, 341, 351, 361].map(n => "'" + id(n) + "'").join(',')})
      ) p),
      'ingredients', (SELECT jsonb_agg(i ORDER BY i.id) FROM (
        SELECT id, strength_value, source, source_note, label_decimal_places,
          label_precision_registration, label_precision_date, label_precision_url, label_precision_registration_version
        FROM public.product_parent_ingredients
        WHERE parent_id IN (${[101, 102, 104, 105, 106, 112, 113].map(n => "'" + id(n) + "'").join(',')})
      ) i),
      'rates', (SELECT jsonb_agg(r ORDER BY r.id) FROM (
        SELECT id, unit, low, recommended, high FROM public.product_rates WHERE parent_id = '${id(101)}'
      ) r),
      'safeners', (SELECT jsonb_agg(jsonb_build_object('id', id, 'safener', safener) ORDER BY id)
        FROM public.product_parents WHERE id IN ('${id(101)}', '${id(104)}'))
    );`);
}

function restoreCatalog(snapshot: string) {
  const original = "'" + snapshot.replaceAll("'", "''") + "'::jsonb";
  localSql(`BEGIN; SET LOCAL session_replication_role = replica;
    UPDATE public.products p SET tier1_price = f.tier1_price, tier2_price = f.tier2_price,
      tier3_price = f.tier3_price, current_cost = f.current_cost, is_active = f.is_active
      FROM jsonb_populate_recordset(null::public.products, ${original}->'prices') f WHERE p.id = f.id;
    UPDATE public.product_parent_ingredients i SET strength_value = f.strength_value, source = f.source,
      source_note = f.source_note, label_decimal_places = f.label_decimal_places,
      label_precision_registration = f.label_precision_registration,
      label_precision_date = f.label_precision_date, label_precision_url = f.label_precision_url,
      label_precision_registration_version = f.label_precision_registration_version
      FROM jsonb_populate_recordset(null::public.product_parent_ingredients, ${original}->'ingredients') f WHERE i.id = f.id;
    UPDATE public.product_rates r SET unit = f.unit, low = f.low, recommended = f.recommended, high = f.high
      FROM jsonb_populate_recordset(null::public.product_rates, ${original}->'rates') f WHERE r.id = f.id;
    UPDATE public.product_parents p SET safener = f.safener
      FROM jsonb_populate_recordset(null::public.product_parents, ${original}->'safeners') f WHERE p.id = f.id;
    COMMIT;`);
  expect(snapshotCatalog()).toBe(snapshot);
}

async function verifyManualConflict(page: Page, role: string) {
  const original = snapshotCatalog();
  try {
    localSql(`BEGIN; SET LOCAL session_replication_role = replica;
      UPDATE public.product_parent_ingredients SET source = 'supplier', strength_value = 25
        WHERE parent_id IN ('${id(112)}', '${id(113)}') AND ingredient_id = '${id(4)}';
      COMMIT;`);
    await page.reload();
    await page.getByLabel('Add a brand').fill('Dry brand');
    await page.getByRole('option', { name: /Dry brand/ }).click();
    const dry = row(page, 411);
    await expect(dry).toContainText('Generic copy saves $2.00/acre');
    await expect(dry).toContainText('Manual strength differs from EPA for brand');
    await expect(dry).toContainText('Manual strength differs from EPA for generic copy');
    await expect(dry).toContainText('provisional');
    if (role === 'sales_rep') await expectRepScreen(page);
    await screenshot(page, role + '-manual-strength');
    const desktop = page.viewportSize();
    if (desktop) {
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(dry.getByRole('alert', { name: 'Manual strength warnings' })).toBeVisible();
      await screenshot(page, role + '-manual-phone');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await page.setViewportSize(desktop);
    }
  } finally {
    restoreCatalog(original);
  }
  await page.reload();
  await selectBrand(page);
  await expect(row(page)).not.toContainText('Manual strength differs from EPA');
}

async function verifyCatalogChanges(page: Page) {
  const main = row(page);
  const refresh = button(page, 'Refresh');
  const rate = main.locator('#rate-' + id(301));
  await rate.fill('0.001');
  await expect(main).toContainText('<0.01 fl oz/acre');
  await rate.fill('32');
  await expect(main).toContainText('$5.00 selling price/acre');
  const swap = main.getByLabel('CMP2 Proof Glyphosate · try a generic');
  await chooseDropdown(page, 'CMP2 Proof Glyphosate · try a generic', id(361), main);
  await expect(main.getByText(/Alternate glyphosate ref.*what-if/)).toBeVisible();
  localSql(`BEGIN; SET LOCAL session_replication_role = replica;
    UPDATE public.products SET is_active = false WHERE id IN ('${id(331)}', '${id(361)}');
    UPDATE public.product_rates SET unit = 'pt', recommended = 4, low = 4, high = 4 WHERE parent_id = '${id(101)}';
    COMMIT;`);
  await refresh.click();
  await expect(page.getByText(/approved rate unit changed/)).toBeVisible();
  await expect(rate).toHaveValue('4');
  await expect(main).toContainText('4 pt/acre');
  await expect(swap).toContainText('Alternate glyphosate ref');
  await expect(main).toContainText('Product is inactive or missing');
  await expect(main).not.toContainText('Build saves');
  await expect(row(page, 302)).toContainText('Product is inactive or missing');
  await screenshot(page, 'admin-inactive-choice');
  await button(page, 'Reset all what-ifs').click();
  await expect(swap).toContainText('Use saved reference');
  await expect(main).toContainText('Product is inactive or missing');
}

async function verifyLateTier(page: Page) {
  const tier = page.getByLabel('Selling tier');
  const pattern = '**' + readRpc + '*';
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  await page.route(pattern, async route => {
    if (route.request().method() !== 'POST' || route.request().postDataJSON().p_tier !== 2) return route.continue();
    const response = await route.fetch();
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
    delivered.resolve();
  });
  try {
    await chooseDropdown(page, 'Selling tier', '2');
    await held.promise;
    await expect(row(page)).not.toContainText('selling price/acre');
    await chooseDropdown(page, 'Selling tier', '3');
    await expect(row(page)).toContainText('Not a saving to build ($0.00/acre)');
    release.resolve();
    await delivered.promise;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(tier).toContainText('Tier 3');
    await expect(row(page)).toContainText('Not a saving to build ($0.00/acre)');
  } finally {
    release.resolve();
    await page.unroute(pattern);
  }
}

async function verifySellerExamples(page: Page) {
  // Half a gallon per acre of the brand and each reference. The three generic prices sum to
  // $16, $20 and $16 per gallon at tiers 1, 2 and 3. Their costs total $14.40.
  localSql(`BEGIN; SET LOCAL session_replication_role = replica;
    UPDATE public.product_parents SET safener = 'Proof safener' WHERE id = '${id(101)}';
    UPDATE public.product_parents SET safener = 'Different proof safener' WHERE id = '${id(104)}';
    UPDATE public.product_parent_ingredients SET strength_value = 1
      WHERE parent_id IN (${[101, 104, 105, 106].map(n => "'" + id(n) + "'").join(',')});
    UPDATE public.products SET current_cost = 14, tier1_price = 20, tier2_price = 16, tier3_price = 16
      WHERE id = '${id(301)}';
    UPDATE public.products SET current_cost = 4.80, tier1_price = CASE WHEN id = '${id(331)}' THEN 4 ELSE 6 END,
      tier2_price = CASE WHEN id = '${id(331)}' THEN 8 ELSE 6 END,
      tier3_price = CASE WHEN id = '${id(331)}' THEN 4 ELSE 6 END
      WHERE id IN ('${id(331)}', '${id(341)}', '${id(351)}');
    COMMIT;`);
  await button(page, 'Refresh').click();
  const main = row(page);
  await expect(main).toContainText('Build saves $2.00/acre (20% off the brand price)');
  await expect(main).toContainText('$10.00 selling price/acre');
  await expect(main).toContainText('$8.00 selling price/acre');
  await expect(main).toContainText('$16.00 per equivalent brand gal');
  await expect(main).toContainText('$3.00 profit/acre · 30% margin');
  await expect(main).toContainText('$0.80 profit/acre · 10% margin');
  await expect(main).toContainText('Profit difference vs brand · -$2.20/acre · -20 margin points');
  await expect(main).toContainText('$7.00 catalog cost/acre');
  await expect(main).toContainText('$7.20 catalog cost/acre');
  await expect(main).toContainText('No cost saving · $0.20/acre extra');
  await expect(main).toContainText('Safener differs');
  await screenshot(page, 'admin-seller-example');
  await chooseDropdown(page, 'Selling tier', '2');
  await expect(main).toContainText('Not a saving to build ($2.00/acre)');
  await expect(main.getByText(/Selling price difference .*Not a saving to build/)).toHaveClass(/text-red-700/);
  await expect(main).toContainText('$7.00 catalog cost/acre');
  await expect(main).toContainText('$7.20 catalog cost/acre');
  await expect(main).toContainText('$1.00 profit/acre · 12.5% margin');
  await expect(main).toContainText('$2.80 profit/acre · 28% margin');
  await chooseDropdown(page, 'Selling tier', '3');
  await expect(main).toContainText('Not a saving to build ($0.00/acre)');
  await expect(main.getByText(/Selling price difference .*Not a saving to build/)).toHaveClass(/text-red-700/);
  await chooseDropdown(page, 'Selling tier', '1');
  await expect(main).toContainText('Build saves $2.00/acre');
  await verifyLateTier(page);
  await chooseDropdown(page, 'Selling tier', '1');
  await expect(main).toContainText('Build saves $2.00/acre');
}

async function verifyRepSession(page: Page, responsesForLogin: ReturnType<typeof traceReads>, dedicated = false) {
  const before = snapshotCatalog();
  try {
    await login(page, dedicated);
    await verifyScenarios(page, 'sales_rep');
    const baseline = await responsesForLogin();
    const baselinePicker = baseline.find(r => r.path === choicesRpc);
    const baselineComparison = baseline.find(r => r.path === readRpc);
    expect(baselinePicker).toBeDefined();
    expect(baselineComparison).toBeDefined();
    localSql(`BEGIN; SET LOCAL session_replication_role = replica;
      UPDATE public.products SET current_cost = current_cost + 5 WHERE id IN ('${id(301)}', '${id(331)}');
      COMMIT;`);
    expect(snapshotCatalog()).not.toBe(before);
    await button(page, 'Refresh').click();
    await expect(row(page)).toContainText('Build saves $5.70/acre');
    const all = await responsesForLogin();
    const fresh = all.slice(baseline.length);
    expect(fresh.find(r => r.path === readRpc)).toEqual(baselineComparison);
    expect(fresh.find(r => r.path === choicesRpc)).toEqual(baselinePicker);
    const swaps = all.filter(r => r.path === readRpc && JSON.stringify(r.payload).includes('"swapped":true'));
    expect(swaps.length).toBeGreaterThan(0);
    const rate = row(page).locator('#rate-' + id(301));
    await rate.fill('32');
    await expect(row(page)).toContainText('$5.00 selling price/acre');
    const repeated = page.waitForResponse(res => new URL(res.url()).pathname === readRpc && res.request().method() === 'POST');
    await chooseDropdown(page, 'CMP2 Proof Glyphosate · try a generic', id(361), row(page));
    const swapped = await (await repeated).json();
    checkRepPayload(swapped);
    expect(swapped).toEqual(swaps[0].payload);
    await expect(row(page).getByText(/Alternate glyphosate ref.*what-if/)).toBeVisible();
    await expectRepScreen(page);
    const responses = await responsesForLogin();
    await test.info().attach('All rep picker and comparison responses', {
      body: JSON.stringify(responses), contentType: 'application/json',
    });
  } finally {
    restoreCatalog(before);
  }
}

async function concurrentRefresh(page: Page) {
  const pattern = '**' + readRpc + '*';
  const pair: Promise<import('@playwright/test').APIResponse>[] = [];
  const both = Promise.withResolvers<void>();
  await page.route(pattern, async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const task = route.fetch();
    pair.push(task);
    if (pair.length === 2) both.resolve();
    await both.promise;
    await route.fulfill({ response: await task });
  });
  try {
    const first = page.waitForRequest(request => new URL(request.url()).pathname === readRpc && request.method() === 'POST');
    await button(page, 'Refresh').click();
    await first;
    await button(page, 'Refresh').click();
    await both.promise;
    const replies = await Promise.all(pair);
    const bytes = await Promise.all(replies.map(async reply => (await reply.body()).byteLength));
    expect(bytes[0]).toBeGreaterThan(0);
    expect(bytes[1]).toEqual(bytes[0]);
    const [firstResult, secondResult] = await Promise.all(replies.map(reply => reply.json()));
    expect(firstResult.rows.length).toBeGreaterThan(100);
    expect(secondResult).toEqual(firstResult);
    await test.info().attach('Concurrent refresh response sizes in bytes', { body: JSON.stringify(bytes), contentType: 'application/json' });
    await expect(page.getByRole('article').first()).toContainText('Build saves $92.00/acre');
  } finally {
    both.resolve();
    await page.unroute(pattern);
  }
}

async function verifyLargeCategory(page: Page) {
  // Add exactly 100 invented packages with the same chemistry. Only the final size sells
  // at $200/gal, so at 0.5 gal/acre it saves $100 - $8 = $92, regardless of pagination.
  const ids = Array.from({ length: 100 }, (_, i) => "'" + id(701 + i) + "'").join(',');
  localSql(`BEGIN; SET LOCAL session_replication_role = replica;
    INSERT INTO public.products
      (id, product_name, sku, category, manufacturer, container_size, unit_size, current_cost,
       tier1_price, tier2_price, tier3_price, is_active, epa_registration, product_form,
       inventory_unit, container_unit, container_type, rate_per_acre, rate_unit)
    SELECT ('7c7a0000-0000-4000-8000-' || lpad((700 + n)::text, 12, '0'))::uuid,
      '[CMP2 PROOF] Walkthrough package ' || n, 'CMP2-WALK-' || n, category, manufacturer, n, unit_size, current_cost,
      CASE WHEN n = 100 THEN 200 ELSE 20 END, tier2_price, tier3_price, true, epa_registration, product_form,
      inventory_unit, container_unit, container_type, rate_per_acre, rate_unit
    FROM public.products CROSS JOIN generate_series(1, 100) AS n WHERE id = '${id(301)}';
    INSERT INTO public.product_parent_members (product_id, parent_id, size_role, added_by, added_at)
    SELECT p.id, m.parent_id, m.size_role, m.added_by, m.added_at
    FROM public.products p CROSS JOIN public.product_parent_members m
    WHERE m.product_id = '${id(301)}' AND p.id IN (${ids});
    COMMIT;`);
  try {
    await page.reload();
    await chooseDropdown(page, 'Or compare a category', 'Herbicide');
    await chooseDropdown(page, 'Per page', '5');
    await chooseDropdown(page, 'Sort by', 'price_savings');
    await expect(page.getByText(/5 shown · \d{3,} matching/)).toBeVisible({ timeout: 30_000 });
    const first = page.getByRole('article').first();
    await expect(first).toContainText('Walkthrough package 100');
    await expect(first).toContainText('Build saves $92.00/acre');
    await screenshot(page, 'admin-large-category');
    await concurrentRefresh(page);
    // An invalid rate ranks this package below page one. Its own Reset must stay clickable.
    const winner = row(page, 800);
    const editor = page.locator('#rate-' + id(800));
    await editor.fill('1.');
    await expect(editor).toBeFocused();
    const outside = page.getByRole('region', { name: 'Editing outside this page' });
    await expect(outside).toContainText('Comparison rate required');
    await outside.getByRole('button', { name: 'Reset', exact: true }).click();
    await expect(editor).toHaveValue('64');
    await expect(winner).toContainText('Build saves $92.00/acre');
    await editor.press('Enter');
    await chooseDropdown(page, 'Per page', '50');
    await expect(first).toContainText('Walkthrough package 100');
    await page.getByLabel('Filter results').fill('Walkthrough package');
    await expect(page.getByText(/50 shown · 100 matching/)).toBeVisible();
    await button(page, 'Next').click();
    await expect(page.getByRole('article')).toHaveCount(50);
    await expect(row(page, 800)).toHaveCount(0);
  } finally {
    localSql(`BEGIN; SET LOCAL session_replication_role = replica;
      DELETE FROM public.product_parent_members WHERE parent_id = '${id(101)}' AND product_id IN (${ids});
      DELETE FROM public.products WHERE sku LIKE 'CMP2-WALK-%' AND id IN (${ids});
      COMMIT;`);
  }
}

async function verifyIncomplete(page: Page) {
  // Category ranking must keep every incomplete family visible, after the verified deals.
  await page.getByLabel('Filter results').fill('[CMP2 PROOF]');
  await chooseDropdown(page, 'Per page', '50');
  await chooseDropdown(page, 'Sort by', 'price_savings');
  const articles = page.getByRole('article');
  for (const [name, ingredient] of [
    ['Incomplete premix brand', 'CMP2 Proof Mesotrione'],
    ['Truncated premix brand', 'CMP2 Proof S-Metolachlor'],
  ]) {
    const missing = articles.filter({ hasText: name });
    await expect(missing).toContainText(/Ingredient list not confirmed/);
    await expect(missing).toContainText(ingredient);
    await expect(missing).not.toContainText(/Build saves|Generic copy saves/);
    const labels = await articles.allTextContents();
    const rowIndex = labels.findIndex(t => t.includes(name));
    const benchmarkIndex = labels.findIndex(t => t.includes('Brand 1 gal'));
    expect(benchmarkIndex, 'completed benchmark comparison row must exist').toBeGreaterThanOrEqual(0);
    expect(rowIndex, `${name} row must exist`).toBeGreaterThanOrEqual(0);
    expect(labels[benchmarkIndex]).not.toMatch(/comparison unavailable|unavailable selling price/i);
    expect(rowIndex).toBeGreaterThan(benchmarkIndex);
  }
  await chooseDropdown(page, 'Sort by', 'name');
}

async function reviewCopy(page: Page, choice: string) {
  await button(page, 'Reference generics').click();
  await expect(page.getByRole('article')).toHaveCount(0);
  await chooseDropdown(page, 'Brand', id(101));
  await chooseDropdown(page, 'Generic copy', choice);
  await button(page, 'Review copy').click();
  await expect(page.getByRole('alertdialog')).toContainText('every size of this brand');
}

async function submitCopy(page: Page, name = 'Save for everyone') {
  const response = page.waitForResponse(res => res.url().includes('/rpc/set_cmp_copy') && res.request().method() === 'POST');
  await button(page, name).click();
  return response;
}

async function changeCopy(page: Page, choice: string) {
  await reviewCopy(page, choice);
  expect(await (await submitCopy(page)).json()).toMatchObject({ success: true, changed: true });
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await page.getByLabel('Brand', { exact: true }).waitFor();
  await button(page, 'Reference generics').click();
  await expect(row(page)).toContainText('Build saves $5.70/acre');
}

// Hold real local replies independently. A matching request reaching the server
// must not, by itself, release any old economics.
async function holdRpc(page: Page, operation: string, deny = false) {
  const pattern = '**/rest/v1/rpc/' + operation + '*';
  let requests = 0;
  const release = Promise.withResolvers<void>();
  const handler = async (intercept: import('@playwright/test').Route) => {
    if (intercept.request().method() !== 'POST') return intercept.continue();
    requests++;
    const response = await intercept.fetch();
    await release.promise;
    if (deny) {
      await intercept.fulfill({ response, status: 403, json: { code: '42501', message: 'CMP_ACCESS_DENIED' } });
    } else await intercept.fulfill({ response });
  };
  await page.route(pattern, handler);
  return {
    count: () => requests,
    // StrictMode can mount the read effect twice. Hold both responses. Writes are counted separately.
    reached: () => expect.poll(() => requests, { timeout: 15_000 }).toBeGreaterThan(0),
    release: release.resolve,
    async dispose() {
      release.resolve();
      await page.unroute(pattern, handler);
    },
  };
}

async function noComparison(page: Page) {
  await expect(page.getByRole('article')).toHaveCount(0);
  await expect(page.getByText(/catalog cost\/acre|selling price\/acre|profit\/acre|margin points/)).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: 'Comparison pages' })).toHaveCount(0);
  for (const label of ['Add a brand', 'Or compare a category', 'Selling tier', 'Compare by', 'Sort by', 'Filter results']) {
    await expect(page.getByLabel(label, { exact: true })).toHaveCount(0);
  }
  await expect(page.getByText(/Unsaved what-ifs/)).toHaveCount(0);
  await expect(button(page, 'Reset all what-ifs')).toHaveCount(0);
}

async function verifyManagementTransitions(page: Page) {
  const main = row(page);
  const rate = page.locator('#rate-' + id(301));
  const swap = main.getByLabel('CMP2 Proof Glyphosate · try a generic');
  await rate.fill('32');
  await expect(main).toContainText('$5.00 selling price/acre');
  await chooseDropdown(page, 'CMP2 Proof Glyphosate · try a generic', id(361), main);
  await expect(main.getByText(/Alternate glyphosate ref.*what-if/)).toBeVisible();
  const access = await holdRpc(page, 'list_cmp_reference_generics');
  const picker = await holdRpc(page, 'list_cmp_options');
  const comparison = await holdRpc(page, 'get_brand_vs_generic');
  const manage = button(page, 'Reference generics');
  try {
    await manage.click();
    await access.reached();
    await noComparison(page);
    await manage.click();
    await noComparison(page);
    expect(picker.count()).toBe(0);
    access.release();
    await picker.reached();
    await noComparison(page);
    expect(comparison.count()).toBe(0);
    picker.release();
    await comparison.reached();
    await noComparison(page);
    comparison.release();
    await expect(main).toContainText('$5.00 selling price/acre');
    await expect(rate).toHaveValue('32');
    await expect(swap).toContainText('Alternate glyphosate ref');
    await expect(main.getByText(/Alternate glyphosate ref.*what-if/)).toBeVisible();
  } finally {
    await Promise.all([access.dispose(), picker.dispose(), comparison.dispose()]);
  }
  const refusal = await holdRpc(page, 'list_cmp_reference_generics', true);
  try {
    await manage.click();
    await refusal.reached();
    await manage.click();
    await button(page, 'Refresh').click();
    await noComparison(page);
    refusal.release();
    await expect(page.getByText(/Comparison unavailable/)).toBeVisible();
    await noComparison(page);
  } finally {
    await refusal.dispose();
  }
  await button(page, 'Refresh').click();
  await expect(main).toContainText('$5.00 selling price/acre');
  await expect(rate).toHaveValue('32');
  await expect(swap).toContainText('Alternate glyphosate ref');
  await button(page, 'Reset all what-ifs').click();
  await expect(main).toContainText('Build saves $5.70/acre');
}

async function verifyRenewalDuringSave(page: Page) {
  const gate = await holdRpc(page, 'set_cmp_copy');
  const manage = button(page, 'Reference generics');
  try {
    const saved = submitCopy(page);
    await gate.reached();
    await expect(page.getByText(/Saving shared choice/)).toBeVisible();
    // Use the same foreground notification the local auth client receives on tab return.
    const recheck = page.waitForRequest(request => new URL(request.url()).pathname === '/rest/v1/profiles'
      && request.method() === 'GET', { timeout: 15_000 });
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await recheck;
    await expect(page.getByLabel('Brand', { exact: true })).toHaveCount(0);
    await expect(button(page, 'Save for everyone')).toHaveCount(0);
    await expect(manage).toBeDisabled();
    await expect(manage).toHaveAttribute('aria-expanded', 'true');
    await expect(button(page, 'Refresh')).toBeDisabled();
    await noComparison(page);
    expect(gate.count()).toBe(1);
    gate.release();
    expect(await (await saved).json()).toMatchObject({ success: true, changed: true });
    await expect(page.getByText(/Comparison choice saved/)).toBeVisible();
    await page.getByLabel('Brand', { exact: true }).waitFor();
    await expect(manage).toBeEnabled();
    await manage.click();
    await expect(row(page)).toContainText('Build saves $5.70/acre');
    expect(gate.count()).toBe(1);
  } finally {
    await gate.dispose();
  }
}

type LocalRole = 'admin' | 'sales_rep';
type GenericChange = 'withdraw' | 'restore' | 'clear' | 'alternate' | 'original';

async function changeSharedGeneric(page: Page, change: GenericChange) {
  const family = change === 'withdraw' || change === 'restore';
  const rpc = family ? 'set_cmp_generic_parent' : 'set_cmp_reference_generic';
  await button(page, 'Reference generics').click();
  await noComparison(page);
  if (family) {
    await chooseDropdown(page, 'Reviewed generics', id(104));
    await button(page, change === 'withdraw' ? 'Review withdrawal' : 'Review confirmation').click();
    await expect(page.getByRole('alertdialog')).toContainText(`Reference for ID ${id(1)} · CMP2 Proof Glyphosate`);
    await expect(page.getByRole('alertdialog')).toContainText(change === 'withdraw' ? 'Will be unavailable' : 'Will be available');
  } else {
    await chooseDropdown(page, 'Chemical', id(1));
    await chooseDropdown(page, 'Reference size', change === 'clear' ? 'clear' : id(change === 'alternate' ? 361 : 331));
    await button(page, 'Review reference').click();
    await expect(page.getByRole('alertdialog')).toContainText('all brands that use this chemical');
  }
  const reply = page.waitForResponse(res => res.url().includes('/rpc/' + rpc) && res.request().method() === 'POST');
  await button(page, 'Save for everyone').click();
  const response = await reply;
  expect(await response.json()).toMatchObject({ success: true, changed: true });
  expect(response.request().postDataJSON()).toMatchObject(family
    ? { p_parent_id: id(104), p_enabled: change === 'restore' }
    : { p_acid_ingredient_id: id(1), p_product_id: change === 'clear' ? null : id(change === 'alternate' ? 361 : 331),
        p_expected_parent_id: change === 'clear' ? null : id(change === 'alternate' ? 107 : 104) });
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await page.getByLabel('Reviewed generics').waitFor();
  await button(page, 'Reference generics').click();
}

async function verifySharedResult(page: Page, change: GenericChange, role: LocalRole) {
  const main = row(page);
  await expect(main).toContainText('$10.00 selling price/acre');
  if (change === 'withdraw' || change === 'clear') {
    await expect(main).toContainText(change === 'withdraw' ? 'Parent is not a reviewed generic' : 'No reference generic chosen');
    await expect(main).not.toContainText('Build saves');
  } else {
    const alternate = change === 'alternate';
    await expect(main).toContainText(alternate ? 'Build saves $5.44/acre' : 'Build saves $5.70/acre');
    if (alternate) await expect(main.getByText(/Alternate glyphosate ref/).filter({ visible: true }).first()).toBeVisible();
  }
  await expect(main).not.toContainText('Unsaved what-if');
  if (role === 'sales_rep') {
    await expect(button(page, 'Reference generics')).toHaveCount(0);
    await expect(main).not.toContainText(/cost|profit|margin/i);
  } else await expect(main).toContainText('catalog cost/acre');
}

async function verifySharedGenerics(page: Page, setLocalRole: (role: LocalRole) => void) {
  // Check shared choices across role changes using the checkout-owned profile.
  const family = () => localSql(`SELECT enabled FROM public.cmp_generic_parents WHERE parent_id = '${id(104)}';`);
  const reference = () => localSql(`SELECT product_id FROM public.cmp_reference_generics WHERE acid_ingredient_id = '${id(1)}';`);
  expect(family()).toBe('t');
  expect(reference()).toBe(id(331));
  try {
    for (const change of ['withdraw', 'restore', 'clear', 'alternate', 'original'] as const) {
      await changeSharedGeneric(page, change);
      await verifySharedResult(page, change, 'admin');
      setLocalRole('sales_rep');
      try {
        await page.reload();
        await selectBrand(page);
        await verifySharedResult(page, change, 'sales_rep');
      } finally {
        setLocalRole('admin');
      }
      await page.reload();
      await selectBrand(page);
    }
  } finally {
    // Restore the invented choices even when an assertion fails after a real commit.
    if (family() !== 't' || reference() !== id(331)) {
      await page.goto(route);
      await selectBrand(page);
      if (family() !== 't') await changeSharedGeneric(page, 'restore');
      if (reference() !== id(331)) await changeSharedGeneric(page, 'original');
    }
  }
  expect(family()).toBe('t');
  expect(reference()).toBe(id(331));
}

async function verifyCopyManagement(page: Page) {
  const initialChoice = localSql(`SELECT mode || ':' || coalesce(product_id::text, '') FROM public.cmp_copy_overrides WHERE brand_parent_id = '${id(101)}';`);
  const sibling = (active: boolean) => localSql(`BEGIN; SET LOCAL session_replication_role = replica;
    UPDATE public.products SET is_active = ${active} WHERE id = '${id(312)}'; COMMIT;`);
  sibling(true);
  const peer = await page.context().newPage();
  try {
    await button(page, 'Refresh').click();
    await expect(row(page)).toContainText('Several copies match, admin picks');
    await expect(row(page)).toContainText('Copy one inactive size');
    await expect(row(page)).toContainText('Copy one 1 gal');
    await peer.goto(route);
    await reviewCopy(peer, id(311));
    await changeCopy(page, 'suppressed');
    await expect(row(page)).toContainText('Matching turned off by an admin');
    const stale = await submitCopy(peer);
    expect(await stale.text()).toContain('CMP_STALE');
    await expect(peer.getByText(/Another change affected this choice/)).toBeVisible();
    await button(page, 'Refresh').click();
    await expect(row(page)).toContainText('Matching turned off by an admin');

    // Send the real save but withhold the acknowledgement once. Replaying the same
    // intent must use the same receipt and leave just one private history record.
    const count = () => Number(localSql('SELECT count(*) FROM public.cmp_choice_history;'));
    const before = count();
    await reviewCopy(page, 'automatic');
    const pattern = '**/rest/v1/rpc/set_cmp_copy*';
    await page.route(pattern, async intercept => {
      if (intercept.request().method() !== 'POST') return intercept.continue();
      const actual = await intercept.fetch();
      expect(await actual.json()).toMatchObject({ success: true, changed: true });
      await intercept.fulfill({ response: actual, json: {} });
    });
    const first = await submitCopy(page);
    await page.unroute(pattern);
    await expect(page.getByText(/save could not be confirmed/)).toBeVisible();
    const retry = await submitCopy(page, 'Retry same save');
    expect(await retry.json()).toMatchObject({ success: true });
    expect(retry.request().postDataJSON()).toEqual(first.request().postDataJSON());
    expect(count()).toBe(before + 1);
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await page.getByLabel('Brand', { exact: true }).waitFor();
    await button(page, 'Reference generics').click();
    await expect(row(page)).toContainText('Several copies match, admin picks');
  } finally {
    await peer.close();
    sibling(false);
    const currentChoice = localSql(`SELECT mode || ':' || coalesce(product_id::text, '') FROM public.cmp_copy_overrides WHERE brand_parent_id = '${id(101)}';`);
    if (currentChoice !== initialChoice) {
      const [initialMode, initialProduct] = (initialChoice ?? 'automatic:').split(':');
      await changeCopy(page, initialMode === 'selected' ? initialProduct : initialMode);
    }
  }
  await button(page, 'Refresh').click();
  await expect(row(page)).toContainText(/Copy one 1 gal.*automatic/);
}

async function correctPrintedStrength(page: Page, product: number, printed: string) {
  await page.goto('/products/' + id(product));
  await button(page, 'Correct from label').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('checkbox', { name: /CMP2 Proof Glyphosate/i }).check();
  await dialog.getByLabel('Strength on the label').fill(printed);
  await dialog.locator('#label-url').fill('https://example.invalid/cmp2-proof-label.pdf');
  await dialog.locator('#label-fix-reason').fill('Invented comparison precision walkthrough');
  await dialog.getByRole('button', { name: 'Preview', exact: true }).click();
  const preview = dialog.locator('section[aria-live="polite"]');
  await expect(preview).toContainText(printed + ' lb/gal');
  await expect(preview).toContainText('Printed precision verified');
  const response = page.waitForResponse(res => res.url().includes('/rpc/correct_parent_chemistry_from_label')
    && res.request().method() === 'POST');
  await dialog.getByRole('button', { name: 'Save correction' }).click();
  const saved = await response;
  expect(saved.request().postDataJSON().p_corrections[0].printed_strength).toBe(printed);
  expect(saved.ok()).toBe(true);
  await expect(dialog).toHaveCount(0);
}

async function verifyLabelPrecision(page: Page) {
  const before = snapshotCatalog();
  try {
    await correctPrintedStrength(page, 311, '2.14');
    await correctPrintedStrength(page, 301, '2.1');
    await page.goto(route);
    await selectBrand(page);
    await expect(row(page)).toContainText(/Copy one 1 gal.*automatic/);
    await correctPrintedStrength(page, 301, '2.10');
    await page.goto(route);
    await selectBrand(page);
    await expect(row(page)).toContainText('No verified copy');
    await expect(row(page)).not.toContainText('Copy one 1 gal');
    await screenshot(page, 'admin-precision-changed');
  } finally {
    restoreCatalog(before);
  }
  await page.goto(route);
  await selectBrand(page);
  await expect(row(page)).toContainText(/Copy one 1 gal.*automatic/);
}

async function verifyAdditionalExamples(page: Page) {
  const before = snapshotCatalog();
  try {
    await verifyCatalogChanges(page);
    restoreCatalog(before);
    await verifySellerExamples(page);
    await verifyLargeCategory(page);
  } finally {
    restoreCatalog(before);
  }
  await page.reload();
  await chooseDropdown(page, 'Or compare a category', 'Herbicide');
  await verifyIncomplete(page);
  await page.getByLabel('Filter results').fill('Single-active brand');
  await expect(row(page, 392)).toContainText('$0.00 selling price/acre');
  await expect(row(page, 392)).toContainText('Generic copy offers no saving ($8.00/acre) · Percentage unavailable');
  await expect(row(page, 391)).toContainText('Brand form CMP2 Proof Single Active. Copy form CMP2 Proof Single Active.');
  await page.getByLabel('Filter results').fill('Dry brand');
  await expect(row(page, 411)).toContainText('$8.00 per equivalent brand lb');
  await expect(row(page, 411)).toContainText('Generic copy saves $2.00/acre');
  await page.getByLabel('Filter results').fill('Salt-form brand');
  await expect(row(page, 431)).toContainText('Form differs: premix uses CMP2 Proof Glyphosate Salt, build uses CMP2 Proof Glyphosate');
  await screenshot(page, 'admin-form-difference');
}

test('CMP-2 compares each size, saves an admin copy, and keeps sales rep what-ifs private', async ({ page, context, browser, baseURL }) => {
  test.skip(!IS_SCREEN_WALK, 'Requires the checkout-owned walkthrough lane.');
  test.setTimeout(480_000);
  const loginEmail = process.env.LOCAL_TEST_EMAIL!.replaceAll("'", "''");
  const actor = localSql(`SELECT id FROM public.profiles WHERE email = '${loginEmail}' AND role = 'admin' AND is_active;`);
  expect(actor).toMatch(/^[0-9a-f-]{36}$/);
  const scope: Scope = { session: 'shared', role: 'admin' };
  const responsesForLogin = traceReads(page, scope);
  const setLocalRole = (role: LocalRole) => {
    expect(localSql(`BEGIN; SET LOCAL session_replication_role = replica;
      UPDATE public.profiles SET role = '${role}' WHERE id = '${actor}' RETURNING role; COMMIT;`)).toBe(role);
    scope.role = role;
  };
  seed(actor);
  await login(page);
  await verifyScenarios(page, 'admin');
  await verifyManagementTransitions(page);
  await verifySharedGenerics(page, setLocalRole);
  await verifyLateAdmin(page, setLocalRole);
  await responsesForLogin();
  await button(page, 'Reference generics').click();
  await chooseDropdown(page, 'Brand', id(101));
  const current = localSql(`SELECT mode FROM public.cmp_copy_overrides WHERE brand_parent_id = '${id(101)}';`);
  const mode = current === 'selected' ? 'automatic' : 'selected';
  await chooseDropdown(page, 'Generic copy', mode === 'selected' ? id(311) : mode);
  await button(page, 'Review copy').click();
  await expect(page.getByRole('alertdialog')).toContainText('every size of this brand');
  await verifyRenewalDuringSave(page);
  await page.reload();
  await selectBrand(page);
  await expect(row(page)).toContainText(new RegExp('Copy one 1 gal.*' + mode));
  await screenshot(page, 'admin-reloaded');
  if (mode === 'selected') await changeCopy(page, 'automatic');
  await verifyCopyManagement(page);
  await verifyLabelPrecision(page);
  await verifyAdditionalExamples(page);
  await page.getByLabel('Filter results').fill('Glyphosate');
  await page.getByLabel('Mode of action', { exact: true }).click();
  await page.getByRole('option', { name: /HRAC.*9/i }).first().click();
  await expect(row(page)).toContainText('33.44 fl oz/acre');
  await screenshot(page, 'admin-filtered');
  const old = await holdAdminComparison(page);
  await row(page).locator('#rate-' + id(301)).fill('32');
  await old.ready;
  await button(page, 'Sign out').click();
  await button(page, 'Keep working').click();
  await expect(row(page).locator('#rate-' + id(301))).toHaveValue('32');
  const tab = await context.newPage();
  await tab.goto(route);
  await button(tab, 'Sign out').click();
  await tab.getByRole('alertdialog').getByRole('button', { name: /^sign out$/i }).click();
  await expect(page).toHaveURL(/login/, { timeout: 30_000 });
  await tab.close();

  try {
    setLocalRole('sales_rep');
    scope.session = 'signed-out';
    await old.deliver();
    await expect(page).toHaveURL(/login/);
    scope.session = 'relogin';
    await verifyRepSession(page, responsesForLogin);
  } finally {
    old.release();
    setLocalRole('admin');
  }

  const rep = await browser.newPage({ baseURL, proxy: { server: 'http://127.0.0.1:9', bypass: '127.0.0.1' } });
  try {
    const dedicated = traceReads(rep, { session: 'dedicated', role: 'sales_rep' });
    await verifyRepSession(rep, dedicated, true);
    await screenshot(rep, 'dedicated-rep-what-if');
  } finally {
    await rep.close();
  }
});
