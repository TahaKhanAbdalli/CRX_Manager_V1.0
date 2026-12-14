#!/usr/bin/env node
/**
 * #3557 on the real schema in a disposable, network-disabled Docker container: who may schedule a follow-up delivery.
 * Run: node scripts/smoke/prove-followup-scheduling-page-access-real-schema.mjs
 * Prints FOLLOWUP_SCHEDULING_PAGE_ACCESS_PROOF_PASS on success.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// The shared harness reads the name on import. Always create a fresh container.
process.env.UNDO_PATHS_CONTAINER = `crx-followup-page-${process.pid}-${Date.now().toString(36)}`;
const { buildContainer, removeContainer, seedUsers, applyAsOneMessage, psql, asUser, attempt, claims, USERS, ROOT } =
  await import('./undo-paths/harness.mjs');
const CANDIDATE = '20270424060000_require_followup_scheduling_page.sql';
const { admin: ADMIN, driver: DRIVER, rep: OPEN_REP } = USERS;
const REMAINDERS_ONLY = randomUUID();
const DELIVERIES_ONLY = randomUUID();
const BOTH_DENIED = randomUUID();
const INACTIVE_REP = randomUUID();
const REVOKED_REP = randomUUID();
const OFFICE = randomUUID();
const CUSTOMER = randomUUID();
const PRODUCT = randomUUID();
const ORDER = randomUUID();
const LINE = randomUUID();
const ORIGIN = randomUUID();
const TODAY = "(now() AT TIME ZONE 'America/Chicago')::date";

const schedule = (actor, key) => asUser(`r := public.create_followup_delivery('${ORIGIN}', ${TODAY}, '${actor}', '${key}');
  v := ((r->>'delivery_id') IS NOT NULL)::text;`);

function setup() {
  const people = [[REMAINDERS_ONLY, 'sales_rep'], [DELIVERIES_ONLY, 'sales_rep'], [BOTH_DENIED, 'sales_rep'],
    [INACTIVE_REP, 'sales_rep'], [REVOKED_REP, 'sales_rep'], [OFFICE, 'office']];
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
      VALUES ('${PRODUCT}', '[PROVER] Follow-up product', 'Gal', 3, 10, 'Gal', 'liquid');
    ALTER TABLE public.products ENABLE TRIGGER trigger_y_require_governed_product_pricing;
    INSERT INTO public.customers (id, farm_name) VALUES ('${CUSTOMER}', '[PROVER] Follow-up farm');
    INSERT INTO public.inventory (product_id, location, quantity_available, quantity_prebooked, unit_size)
      VALUES ('${PRODUCT}', 'Main Warehouse', 200, 100, 'Gal');
    COMMIT;`);
  // One delivery that left 4 of 10 owed, so a follow-up can be scheduled from it.
  assert.equal(attempt(ADMIN, `
    INSERT INTO public.orders (id, order_number, customer_id, status)
      VALUES ('${ORDER}', 'PROOF-FUPAGE', '${CUSTOMER}', 'confirmed');
    INSERT INTO public.order_items (id, order_id, product_id, product_name, unit_size,
      total_units_needed, quantity_delivered, quantity_remaining, price_per_unit, cost_per_unit)
      VALUES ('${LINE}', '${ORDER}', '${PRODUCT}', '[PROVER] Follow-up product', 'Gal', 10, 0, 10, 10, 3);
    INSERT INTO public.deliveries (id, delivery_number, order_id, customer_id, status,
      scheduled_date, assigned_driver, created_by, is_quick_delivery)
      VALUES ('${ORIGIN}', 'PROOF-FUPAGE-ORIGIN', '${ORDER}', '${CUSTOMER}', 'scheduled', ${TODAY}, '${DRIVER}', '${ADMIN}', false);
    INSERT INTO public.delivery_items (delivery_id, order_item_id, product_id, quantity, unit_size)
      VALUES ('${ORIGIN}', '${LINE}', '${PRODUCT}', 10, 'Gal');
    ${asUser(`r3 := public.start_and_complete_delivery(
      p_delivery_id => '${ORIGIN}', p_signed_by => 'No proof — recorded by office', p_delivered_on => ${TODAY},
      p_performed_by => '${ADMIN}',
      p_quantities => (SELECT jsonb_object_agg(id::text, 6) FROM public.delivery_items WHERE delivery_id = '${ORIGIN}'),
      p_idempotency_key => 'fupage-original', p_evidence => 'no_proof', p_evidence_ref => '[PROVER] page access');`)}
  `, { commit: true }), 'ok|<null>');
}

function verify() {
  // Allowed: admin, and a rep with either scheduling page. Each attempt rolls back.
  for (const actor of [ADMIN, OPEN_REP, REMAINDERS_ONLY, DELIVERIES_ONLY]) {
    assert.equal(attempt(actor, schedule(actor, 'fupage-ok-' + actor)), 'ok|true', actor);
  }
  // A rep with both pages denied gets the page error the app explains; other roles keep INSUFFICIENT_ROLE,
  // while an allowed active rep (OPEN_REP) exists in the same database.
  assert.equal(attempt(BOTH_DENIED, schedule(BOTH_DENIED, 'fupage-denied')),
    '42501|PAGE_ACCESS_DENIED: deliveries, delivery-remainders');
  for (const actor of [INACTIVE_REP, OFFICE, DRIVER]) {
    assert.equal(attempt(actor, schedule(actor, 'fupage-role-' + actor)), 'P0001|INSUFFICIENT_ROLE', actor);
  }
  // A rep revoked after a saved follow-up cannot replay it either: the page gate runs before the replay check.
  assert.equal(attempt(REVOKED_REP, schedule(REVOKED_REP, 'fupage-revoked'), { commit: true }), 'ok|true');
  psql(`BEGIN; ${claims(ADMIN)}
    UPDATE public.profiles SET denied_pages = ARRAY['deliveries', 'delivery-remainders'] WHERE id = '${REVOKED_REP}'; COMMIT;`);
  assert.equal(attempt(REVOKED_REP, schedule(REVOKED_REP, 'fupage-revoked')),
    '42501|PAGE_ACCESS_DENIED: deliveries, delivery-remainders');
}

function verifyPreflightRefusesDrift() {
  // A wrapper changed since the reviewed body stops the candidate before it replaces anything. The session ends
  // inside the failed transaction, so nothing here persists.
  const candidate = readFileSync(path.join(ROOT, 'supabase', 'migrations', CANDIDATE), 'utf8').replaceAll('\r\n', '\n');
  const res = psql(`BEGIN;
    CREATE OR REPLACE FUNCTION public.create_followup_delivery(p_original_delivery_id uuid, p_scheduled_date date DEFAULT NULL::date,
        p_performed_by uuid DEFAULT NULL::uuid, p_idempotency_key text DEFAULT NULL::text) RETURNS jsonb
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $f$ BEGIN RAISE EXCEPTION 'DRIFTED'; END; $f$;
    ${candidate}
    COMMIT;`, { allowFailure: true });
  assert.match(res.stderr, /FOLLOWUP_PAGE_ACCESS_PREFLIGHT: public\.create_followup_delivery/);
}

try {
  buildContainer({ stopBefore: CANDIDATE });
  seedUsers();
  setup();
  verifyPreflightRefusesDrift();
  applyAsOneMessage('supabase/migrations/' + CANDIDATE);
  verify();
  console.log('FOLLOWUP_SCHEDULING_PAGE_ACCESS_PROOF_PASS');
} finally {
  removeContainer();
}
