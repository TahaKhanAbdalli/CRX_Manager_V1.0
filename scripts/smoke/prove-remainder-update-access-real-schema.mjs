#!/usr/bin/env node
/**
 * #3636 on the real schema in a disposable, network-disabled Docker container: who may change a delivery remainder.
 * Run: node scripts/smoke/prove-remainder-update-access-real-schema.mjs
 * Prints REMAINDER_UPDATE_ACCESS_PROOF_PASS on success.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// The shared harness reads the name on import. Always create a fresh container.
process.env.UNDO_PATHS_CONTAINER = `crx-remainder-update-${process.pid}-${Date.now().toString(36)}`;
const { buildContainer, removeContainer, seedUsers, applyAsOneMessage, psql, asUser, attempt, claims, USERS, ROOT } =
  await import('./undo-paths/harness.mjs');
const CANDIDATE = '20270426130000_remainder_status_changes_through_rpcs_only.sql';
const { admin: ADMIN, driver: DRIVER, rep: OPEN_REP } = USERS;
const REMAINDERS_ONLY = randomUUID();
const DELIVERIES_ONLY = randomUUID();
const BOTH_DENIED = randomUUID();
const INACTIVE_REP = randomUUID();
const OFFICE = randomUUID();
const CUSTOMER = randomUUID();
const PRODUCT = randomUUID();
const ORDER = randomUUID();
const LINE = randomUUID();
const ORIGIN = randomUUID();
const TODAY = "(now() AT TIME ZONE 'America/Chicago')::date";
const REMAINDER = `(SELECT id FROM public.delivery_remainders WHERE original_delivery_id = '${ORIGIN}')`;

// Rows a direct status change touched as `authenticated` (RLS hides a refused row, so a refusal is 0), then the
// status postgres sees. Rolled back by attempt().
const directUpdate = () => `${asUser(`UPDATE public.delivery_remainders SET status = 'cancelled' WHERE id = ${REMAINDER};
  GET DIAGNOSTICS n = ROW_COUNT;`)}
  v := n::text || ':' || (SELECT status FROM public.delivery_remainders WHERE id = ${REMAINDER});`;
// A direct new remainder row as `authenticated`; v is the remainder count afterwards (1 = refused or not added).
const directInsert = () => `${asUser(`INSERT INTO public.delivery_remainders
    (original_delivery_id, order_id, order_item_id, customer_id, product_id, quantity_remaining, unit_size)
    VALUES ('${ORIGIN}', '${ORDER}', '${LINE}', '${CUSTOMER}', '${PRODUCT}', 1, 'Gal');`)}
  v := (SELECT count(*)::text FROM public.delivery_remainders WHERE original_delivery_id = '${ORIGIN}');`;
// The app's path: scheduling a follow-up moves the remainder from pending to scheduled, and cancelling that
// follow-up puts it back to pending. v = status after scheduling, then after cancelling.
const scheduleThenCancel = (actor, key) => `${asUser(`r := public.create_followup_delivery('${ORIGIN}', ${TODAY}, '${actor}', '${key}');`)}
  t := (SELECT status FROM public.delivery_remainders WHERE id = ${REMAINDER});
  ${asUser(`r2 := public.cancel_delivery((r->>'delivery_id')::uuid, '[PROVER] cancel follow-up', '${actor}', '${key}-cancel');`)}
  v := t || '>' || (SELECT status FROM public.delivery_remainders WHERE id = ${REMAINDER});`;
const schedule = (actor, key) => `${asUser(`r := public.create_followup_delivery('${ORIGIN}', ${TODAY}, '${actor}', '${key}');`)}
  v := (SELECT status FROM public.delivery_remainders WHERE id = ${REMAINDER});`;

function setup() {
  const people = [[REMAINDERS_ONLY, 'sales_rep'], [DELIVERIES_ONLY, 'sales_rep'], [BOTH_DENIED, 'sales_rep'],
    [INACTIVE_REP, 'sales_rep'], [OFFICE, 'office']];
  psql(`INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES ${people.map(([id, role]) =>
    `('${id}', '${id}@example.invalid', '${JSON.stringify({ full_name: '[PROVER] ' + role + ' ' + id.slice(0, 8), role })}')`).join(',')};`);
  psql(`BEGIN;
    ${claims(ADMIN)}
    UPDATE public.profiles SET denied_pages = ARRAY['deliveries'] WHERE id = '${REMAINDERS_ONLY}';
    UPDATE public.profiles SET denied_pages = ARRAY['delivery-remainders'] WHERE id = '${DELIVERIES_ONLY}';
    UPDATE public.profiles SET denied_pages = ARRAY['deliveries', 'delivery-remainders'] WHERE id = '${BOTH_DENIED}';
    UPDATE public.profiles SET is_active = false WHERE id = '${INACTIVE_REP}';
    ALTER TABLE public.products DISABLE TRIGGER trigger_y_require_governed_product_pricing;
    INSERT INTO public.products (id, product_name, unit_size, current_cost, tier1_price, inventory_unit, product_form)
      VALUES ('${PRODUCT}', '[PROVER] Remainder product', 'Gal', 3, 10, 'Gal', 'liquid');
    ALTER TABLE public.products ENABLE TRIGGER trigger_y_require_governed_product_pricing;
    INSERT INTO public.customers (id, farm_name) VALUES ('${CUSTOMER}', '[PROVER] Remainder farm');
    INSERT INTO public.inventory (product_id, location, quantity_available, quantity_prebooked, unit_size)
      VALUES ('${PRODUCT}', 'Main Warehouse', 200, 100, 'Gal');
    COMMIT;`);
  // One delivery that left 4 of 10 owed, which the delivery function records as one pending remainder.
  assert.equal(attempt(ADMIN, `
    INSERT INTO public.orders (id, order_number, customer_id, status)
      VALUES ('${ORDER}', 'PROOF-REMUPD', '${CUSTOMER}', 'confirmed');
    INSERT INTO public.order_items (id, order_id, product_id, product_name, unit_size,
      total_units_needed, quantity_delivered, quantity_remaining, price_per_unit, cost_per_unit)
      VALUES ('${LINE}', '${ORDER}', '${PRODUCT}', '[PROVER] Remainder product', 'Gal', 10, 0, 10, 10, 3);
    INSERT INTO public.deliveries (id, delivery_number, order_id, customer_id, status,
      scheduled_date, assigned_driver, created_by, is_quick_delivery)
      VALUES ('${ORIGIN}', 'PROOF-REMUPD-ORIGIN', '${ORDER}', '${CUSTOMER}', 'scheduled', ${TODAY}, '${DRIVER}', '${ADMIN}', false);
    INSERT INTO public.delivery_items (delivery_id, order_item_id, product_id, quantity, unit_size)
      VALUES ('${ORIGIN}', '${LINE}', '${PRODUCT}', 10, 'Gal');
    ${asUser(`r3 := public.start_and_complete_delivery(
      p_delivery_id => '${ORIGIN}', p_signed_by => 'No proof — recorded by office', p_delivered_on => ${TODAY},
      p_performed_by => '${ADMIN}',
      p_quantities => (SELECT jsonb_object_agg(id::text, 6) FROM public.delivery_items WHERE delivery_id = '${ORIGIN}'),
      p_idempotency_key => 'remupd-original', p_evidence => 'no_proof', p_evidence_ref => '[PROVER] remainder access');`)}
    v := (SELECT count(*)::text || ':' || min(status) FROM public.delivery_remainders WHERE original_delivery_id = '${ORIGIN}');
  `, { commit: true }), 'ok|1:pending');
}

function verifyHoleBeforeFix() {
  // The reported problem: before the candidate, a rep denied both pages can change or add a remainder directly.
  assert.equal(attempt(BOTH_DENIED, directUpdate()), 'ok|1:cancelled');
  assert.equal(attempt(BOTH_DENIED, directInsert()), 'ok|2');
}

function verify() {
  // Direct status changes: only an admin; every rep (whatever their pages), office, driver and inactive rep touch nothing.
  assert.equal(attempt(ADMIN, directUpdate()), 'ok|1:cancelled');
  for (const actor of [BOTH_DENIED, OPEN_REP, REMAINDERS_ONLY, DELIVERIES_ONLY, INACTIVE_REP, OFFICE, DRIVER]) {
    assert.equal(attempt(actor, directUpdate()), 'ok|0:pending', actor);
  }
  // Direct new rows: only an admin; every other role is refused by the insert policy.
  assert.equal(attempt(ADMIN, directInsert()), 'ok|2');
  for (const actor of [BOTH_DENIED, OPEN_REP, REMAINDERS_ONLY, DELIVERIES_ONLY, INACTIVE_REP, OFFICE, DRIVER]) {
    assert.match(attempt(actor, directInsert()), /^42501\|new row violates row-level security policy/, actor);
  }
  // The app's path keeps working: admin and every rep with Deliveries or Remainders allowed move the remainder to
  // scheduled, and cancelling the follow-up returns it to pending.
  for (const actor of [ADMIN, OPEN_REP, REMAINDERS_ONLY, DELIVERIES_ONLY]) {
    assert.equal(attempt(actor, scheduleThenCancel(actor, 'remupd-ok-' + actor)), 'ok|scheduled>pending', actor);
  }
  // A rep denied both pages is refused on the app's path by the follow-up page rule (#3557, 20270424060000).
  assert.equal(attempt(BOTH_DENIED, schedule(BOTH_DENIED, 'remupd-denied')),
    '42501|PAGE_ACCESS_DENIED: deliveries, delivery-remainders');
  // Inactive, office and driver stay refused on the app's path too.
  for (const actor of [INACTIVE_REP, OFFICE, DRIVER]) {
    assert.equal(attempt(actor, schedule(actor, 'remupd-role-' + actor)), 'P0001|INSUFFICIENT_ROLE', actor);
  }
}

function verifyPreflightRefusesDrift() {
  // A policy changed since the reviewed definition stops the candidate before it alters anything. The session ends
  // inside the failed transaction, so nothing here persists.
  const candidate = readFileSync(path.join(ROOT, 'supabase', 'migrations', CANDIDATE), 'utf8').replaceAll('\r\n', '\n');
  const res = psql(`BEGIN;
    ALTER POLICY del_rem_update ON public.delivery_remainders USING (true) WITH CHECK (true);
    ${candidate}
    COMMIT;`, { allowFailure: true });
  assert.match(res.stderr, /REMAINDER_WRITE_PREFLIGHT: del_rem_update differs/);
}

try {
  buildContainer({ stopBefore: CANDIDATE });
  seedUsers();
  setup();
  verifyHoleBeforeFix();
  verifyPreflightRefusesDrift();
  applyAsOneMessage('supabase/migrations/' + CANDIDATE);
  verify();
  console.log('REMAINDER_UPDATE_ACCESS_PROOF_PASS');
} finally {
  removeContainer();
}
