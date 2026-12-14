#!/usr/bin/env node
/**
 * Real-schema proof for 20270422120000_merge_zeta_cypermethrin_duplicates.sql (#2515,
 * contract docs/plans/2026-12-09-zeta-cypermethrin-merge-CONTRACT.md).
 *
 * Builds the production baseline plus every post-baseline migration before the candidate in a network-disabled
 * PostgreSQL container (scripts/smoke/undo-paths/harness.mjs), then seeds live's shape with live's IDs (read-only
 * check 2026-12-09): three Zeta-Cypermethrin records with no CAS, one EPA-numbered product row on each, Bifenthrin
 * as Hero's second ingredient, Mason's admin profile. Proves:
 *   - refusals change nothing: a duplicate with a CAS, an ingredient-level group, a drifted strength, a product
 *     with no EPA number, the approver not an admin, and a failure on the second product undoing the first;
 *   - the merge: one active record; Hero, Gen Mustang Maxx and Mustang Maxx each on it with the same strength,
 *     unit, basis, source and note; old product rows retired, not deleted; Hero keeps Bifenthrin; two 'corrected'
 *     chemistry events and two 'retired' ingredient events by Mason; chemistry versions 2; no claims left behind;
 *   - a second run writes nothing and says already merged.
 *
 * Run: node scripts/smoke/prove-zeta-cypermethrin-merge-real-schema.mjs   (needs Docker; never touches live)
 * Prints ZETA_MERGE_PROOF_PASS on success.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { buildContainer, removeContainer, seedUsers, applyAsOneMessage, psql, scalar, USERS, ROOT } from './undo-paths/harness.mjs';

const CANDIDATE = '20270422120000_merge_zeta_cypermethrin_duplicates.sql';
const FILE = path.join(ROOT, 'supabase', 'migrations', CANDIDATE);
const body = readFileSync(FILE, 'utf8').replaceAll('\r\n', '\n');
const MASON = '22c1fc50-4d2a-4baa-8ff8-341c0c7edd4f';
const KEEP = 'adbebef3-03f3-487d-b69e-e1754c903a8f';
const DUP_HERO = '44eeb632-988b-4cac-beb2-0ad9f3505209';
const DUP_GEN = '8f53f9ff-7675-4b36-895e-5ba30deed017';
const BIFENTHRIN = 'aa3b938c-9372-4cb0-af92-9476409b08ab';
const P_MAXX = 'affadb16-5b89-4f14-b691-5d43dc39f635';
const P_HERO = '35431542-4886-445c-ac75-17ed4459d895';
const P_GEN = '8e5bc16d-dccb-4ccb-b038-21a2b2b6d322';
const R_MAXX = '5116346f-d3ff-4331-9c57-025f3cbfca4d';
const R_HERO = 'cf843e34-7821-44bd-a8db-4880f50e55a8';
const R_GEN = '6e64d860-af78-4246-b8fd-cdb46aee5a26';
const ADMIN = USERS.admin;

/** Runs `tweak` then the candidate in one rolled-back transaction; returns everything psql printed. */
const refusedRun = (tweak) => {
  const r = psql(`BEGIN;\nSET session_replication_role = replica;\n${tweak}\nSET session_replication_role = origin;\n${body}\nROLLBACK;`, { allowFailure: true });
  return `${r.stdout}${r.stderr}`;
};
const snapshot = () => scalar(`SELECT md5(string_agg(t, '|' ORDER BY t)) FROM (
  SELECT a::text t FROM public.active_ingredients a UNION ALL SELECT p::text FROM public.product_parent_ingredients p
  UNION ALL SELECT s::text FROM public.product_parent_chemistry_state s UNION ALL SELECT e::text FROM public.product_chemistry_events e
  UNION ALL SELECT e::text FROM public.active_ingredient_events e) x;`);

try {
  buildContainer({ stopBefore: CANDIDATE });
  seedUsers();
  const fresh = psql(body, { allowFailure: true });
  assert.match(fresh.stderr, /ZETA_MERGE: the Zeta-Cypermethrin records are not in this database; skipping/, `fresh database must skip:
${fresh.stderr}`);
  console.log('[skip] fresh/staging database without the records -> skipped');
  psql(`INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
    ('${MASON}', 'zeta-approver@example.invalid', '{"full_name":"[PROVER] Approver","role":"admin"}'::jsonb);`);
  psql(`SET session_replication_role = replica;
    UPDATE public.profiles SET role = 'admin', is_active = true WHERE id IN ('${MASON}', '${ADMIN}');
    INSERT INTO public.product_parents (id, name, product_form, category, generic_epa_registration, is_active, created_by, updated_by) VALUES
      ('${P_MAXX}', '[PROVER] Mustang Maxx', 'liquid', 'Insecticide', '279-3426', true, '${ADMIN}', '${ADMIN}'),
      ('${P_HERO}', '[PROVER] Hero', 'liquid', 'Insecticide', '279-3315', true, '${ADMIN}', '${ADMIN}'),
      ('${P_GEN}', '[PROVER] Gen Mustang Maxx', 'liquid', 'Insecticide', '91234-259', true, '${ADMIN}', '${ADMIN}');
    INSERT INTO public.active_ingredients (id, name, cas, created_by, updated_by) VALUES
      ('${KEEP}', 'Zeta-Cypermethrin', NULL, '${ADMIN}', '${ADMIN}'),
      ('${DUP_HERO}', 'Zeta-Cypermethrin', NULL, '${ADMIN}', '${ADMIN}'),
      ('${DUP_GEN}', 'Zeta-Cypermethrin', NULL, '${ADMIN}', '${ADMIN}'),
      ('${BIFENTHRIN}', 'Bifenthrin', '82657-04-3', '${ADMIN}', '${ADMIN}');
    INSERT INTO public.product_parent_ingredients (id, parent_id, ingredient_id, strength_value, strength_unit, strength_basis, source, source_note, created_by, updated_by) VALUES
      ('${R_MAXX}', '${P_MAXX}', '${KEEP}', 9.15, 'pct_ww', 'active_ingredient', 'epa_lookup', 'EPA lookup of 279-3426', '${ADMIN}', '${ADMIN}'),
      ('${R_HERO}', '${P_HERO}', '${DUP_HERO}', 3.75, 'pct_ww', 'active_ingredient', 'epa_lookup', 'EPA lookup of 279-3315', '${ADMIN}', '${ADMIN}'),
      ('${R_GEN}', '${P_GEN}', '${DUP_GEN}', 9.15, 'pct_ww', 'active_ingredient', 'epa_lookup', 'EPA lookup of 91234-259', '${ADMIN}', '${ADMIN}'),
      (gen_random_uuid(), '${P_HERO}', '${BIFENTHRIN}', 11.25, 'pct_ww', 'active_ingredient', 'epa_lookup', 'EPA lookup of 279-3315', '${ADMIN}', '${ADMIN}');
    INSERT INTO public.product_parent_chemistry_state (parent_id, chemistry_version, updated_by) VALUES
      ('${P_MAXX}', 1, '${ADMIN}'), ('${P_HERO}', 1, '${ADMIN}'), ('${P_GEN}', 1, '${ADMIN}');`);
  assert.equal(scalar(`SELECT count(*) FROM public.active_ingredients WHERE name_key = 'zeta-cypermethrin' AND status = 'active';`), '3', 'fixture: three records');

  // Refusals: each leaves the database exactly as it was.
  const before = snapshot();
  const cases = [
    ['a duplicate has a CAS', `UPDATE public.active_ingredients SET cas = '1315501-18-8' WHERE id = '${DUP_GEN}';`, /ZETA_MERGE_PREFLIGHT: the Zeta-Cypermethrin records/],
    ['a duplicate has a group', `INSERT INTO public.active_ingredient_modes_of_action (ingredient_id, scheme, group_code, source_note, created_by, updated_by) VALUES ('${DUP_HERO}', 'IRAC', '3A', 'x', '${ADMIN}', '${ADMIN}');`, /ZETA_MERGE_PREFLIGHT: the Zeta-Cypermethrin records/],
    ['a strength drifted', `UPDATE public.product_parent_ingredients SET strength_value = 3.8 WHERE id = '${R_HERO}';`, /ZETA_MERGE_PREFLIGHT: the Zeta-Cypermethrin records/],
    ['a source note drifted', `UPDATE public.product_parent_ingredients SET source_note = NULL WHERE id = '${R_GEN}';`, /ZETA_MERGE_PREFLIGHT: the Zeta-Cypermethrin records/],
    ['a fourth record appeared', `INSERT INTO public.active_ingredients (name, created_by, updated_by) VALUES ('zeta-cypermethrin', '${ADMIN}', '${ADMIN}');`, /ZETA_MERGE_PREFLIGHT: the Zeta-Cypermethrin records/],
    ['a product has no EPA number', `UPDATE public.product_parents SET generic_epa_registration = NULL WHERE id = '${P_GEN}';`, /ZETA_MERGE_PREFLIGHT: Hero and Gen Mustang Maxx must both carry an EPA number/],
    ['the approver is not an admin', `UPDATE public.profiles SET role = 'sales_rep' WHERE id = '${MASON}';`, /ZETA_MERGE_PREFLIGHT: the approver profile/],
    ['a record was renamed', `UPDATE public.active_ingredients SET name = 'Zeta Cypermethrin 2' WHERE id = '${DUP_GEN}';`, /ZETA_MERGE_PREFLIGHT: the Zeta-Cypermethrin records/],
    ['a record is missing', `DELETE FROM public.product_parent_ingredients WHERE ingredient_id = '${DUP_GEN}'; DELETE FROM public.active_ingredients WHERE id = '${DUP_GEN}';`, /ZETA_MERGE_PREFLIGHT: the Zeta-Cypermethrin records/],
    ['the kept record has a group', `INSERT INTO public.active_ingredient_modes_of_action (ingredient_id, scheme, group_code, source_note, created_by, updated_by) VALUES ('${KEEP}', 'IRAC', '3A', 'x', '${ADMIN}', '${ADMIN}');`, /ZETA_MERGE_PREFLIGHT: the Zeta-Cypermethrin records/],
    ['a product group on a duplicate', `INSERT INTO public.product_parent_modes_of_action (parent_id, ingredient_id, scheme, group_code, source, created_by, updated_by) VALUES ('${P_HERO}', '${DUP_HERO}', 'IRAC', '3A', 'typed', '${ADMIN}', '${ADMIN}');`, /ZETA_MERGE_PREFLIGHT: the Zeta-Cypermethrin records/],
    ['Hero gained an ingredient', `INSERT INTO public.active_ingredients (id, name, created_by, updated_by) VALUES ('7c7a0000-0000-4000-8000-0000000000e1', 'Prover Other', '${ADMIN}', '${ADMIN}'); INSERT INTO public.product_parent_ingredients (parent_id, ingredient_id, strength_value, strength_unit, strength_basis, source, created_by, updated_by) VALUES ('${P_HERO}', '7c7a0000-0000-4000-8000-0000000000e1', 1, 'pct_ww', 'active_ingredient', 'label', '${ADMIN}', '${ADMIN}');`, /ZETA_MERGE_PREFLIGHT: the Zeta-Cypermethrin records/],
    ['a chemistry version moved', `UPDATE public.product_parent_chemistry_state SET chemistry_version = 2 WHERE parent_id = '${P_HERO}';`, /ZETA_MERGE_PREFLIGHT: the Zeta-Cypermethrin records/],
    // Passes preflight; both swaps and the first retirement run, then the second retirement's event insert fails:
    // everything before it must be undone too.
    ['the last step fails', `CREATE FUNCTION pg_temp.zeta_fail() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
        IF NEW.ingredient_id = '${DUP_GEN}' THEN RAISE EXCEPTION 'ZETA_PROVER_LATE_FAILURE'; END IF; RETURN NEW; END $f$;
      CREATE TRIGGER zeta_fail BEFORE INSERT ON public.active_ingredient_events FOR EACH ROW EXECUTE FUNCTION pg_temp.zeta_fail();`, /ZETA_PROVER_LATE_FAILURE/],
  ];
  for (const [label, tweak, want] of cases) {
    assert.match(refusedRun(tweak), want, label);
    assert.equal(snapshot(), before, `${label}: nothing may change`);
    console.log(`[refuse] ${label} -> refused, nothing changed`);
  }
  // The late failure really ran the earlier steps first (so the rollback above undid real writes).
  const late = refusedRun(`CREATE FUNCTION pg_temp.zeta_fail() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
      IF NEW.ingredient_id = '${DUP_GEN}' THEN RAISE EXCEPTION 'ZETA_PROVER_LATE_FAILURE %', (SELECT count(*) FROM public.active_ingredient_events WHERE ingredient_id = '${DUP_HERO}' AND event_type = 'retired'); END IF; RETURN NEW; END $f$;
    CREATE TRIGGER zeta_fail BEFORE INSERT ON public.active_ingredient_events FOR EACH ROW EXECUTE FUNCTION pg_temp.zeta_fail();`);
  assert.match(late, /ZETA_PROVER_LATE_FAILURE 1/, 'Hero was swapped and its record retired before the failure');

  // A session that already names another signed-in user cannot change who the merge is recorded under.
  const hijack = psql(`BEGIN;
SELECT set_config('request.jwt.claim.sub', '${ADMIN}', false);
${body}
`
    + `SELECT 'ACTORS ' || string_agg(DISTINCT changed_by::text, ',') FROM public.product_chemistry_events WHERE reason LIKE 'Duplicate Zeta%';
ROLLBACK;`, { allowFailure: true });
  assert.match(hijack.stdout, new RegExp(`ACTORS ${MASON}[ \\t]*\\r?$`, 'm'), `actor must be the approver:
${hijack.stdout}
${hijack.stderr}`);
  assert.equal(snapshot(), before);
  console.log('[actor] a pre-set different user still records the merge under the approver');

  // The merge, applied the way the live apply script sends it.
  const once = applyAsOneMessage(FILE, { allowFailure: true });
  assert.equal(once.status, 0, `apply failed:\n${once.stdout}\n${once.stderr}`);
  assert.match(once.stderr, /ZETA_MERGE: Hero and Gen Mustang Maxx now use Zeta-Cypermethrin record adbebef3/);

  assert.equal(scalar(`SELECT string_agg(id::text, ',') FROM public.active_ingredients WHERE name_key = 'zeta-cypermethrin' AND status = 'active';`), KEEP, 'one active record, the kept one');
  assert.equal(scalar(`SELECT string_agg(status || ':' || (retire_reason LIKE '%adbebef3%')::text, ',' ORDER BY id) FROM public.active_ingredients WHERE id IN ('${DUP_HERO}', '${DUP_GEN}');`), 'retired:true,retired:true', 'duplicates retired, not deleted');
  assert.equal(scalar(`SELECT string_agg(pp.name || '=' || p.strength_value::numeric(6,2) || '|' || p.strength_unknown || '|' || p.strength_unit || '|' || p.strength_basis || '|' || p.source || '|' || p.source_note, '; ' ORDER BY pp.name)
                         FROM public.product_parent_ingredients p JOIN public.product_parents pp ON pp.id = p.parent_id
                        WHERE p.ingredient_id = '${KEEP}' AND p.status = 'active';`),
    '[PROVER] Gen Mustang Maxx=9.15|false|pct_ww|active_ingredient|epa_lookup|EPA lookup of 91234-259; '
    + '[PROVER] Hero=3.75|false|pct_ww|active_ingredient|epa_lookup|EPA lookup of 279-3315; '
    + '[PROVER] Mustang Maxx=9.15|false|pct_ww|active_ingredient|epa_lookup|EPA lookup of 279-3426', 'all three on the kept record, values unchanged');
  assert.equal(scalar(`SELECT string_agg(status, ',' ORDER BY id) FROM public.product_parent_ingredients WHERE id IN ('${R_HERO}', '${R_GEN}', '${R_MAXX}');`), 'active,retired,retired', 'Mustang Maxx row active, Gen and Hero old rows retired (ID order 5116, 6e64, cf84)');
  assert.equal(scalar(`SELECT count(*) FROM public.product_parent_ingredients WHERE parent_id IN ('${P_MAXX}', '${P_HERO}', '${P_GEN}');`), '6', 'four rows plus two new: nothing deleted');
  assert.equal(scalar(`SELECT count(*) FROM public.product_parent_ingredients WHERE parent_id = '${P_HERO}' AND ingredient_id = '${BIFENTHRIN}' AND status = 'active' AND strength_value = 11.25;`), '1', 'Hero keeps Bifenthrin');
  assert.equal(scalar(`SELECT string_agg(parent_id || ':' || chemistry_version || ':' || event_type || ':' || changed_by, ',' ORDER BY parent_id) FROM public.product_chemistry_events WHERE reason LIKE 'Duplicate Zeta-Cypermethrin%';`),
    `${P_HERO}:2:corrected:${MASON},${P_GEN}:2:corrected:${MASON}`, 'one corrected event per product, by Mason');
  assert.equal(scalar(`SELECT string_agg(parent_id || ':' || chemistry_version, ',' ORDER BY parent_id) FROM public.product_parent_chemistry_state WHERE parent_id IN ('${P_MAXX}', '${P_HERO}', '${P_GEN}');`),
    `${P_HERO}:2,${P_GEN}:2,${P_MAXX}:1`, 'chemistry versions');
  assert.equal(scalar(`SELECT string_agg(ingredient_id || ':' || event_type || ':' || changed_by, ',' ORDER BY ingredient_id) FROM public.active_ingredient_events WHERE ingredient_id IN ('${DUP_HERO}', '${DUP_GEN}', '${KEEP}');`),
    `${DUP_HERO}:retired:${MASON},${DUP_GEN}:retired:${MASON}`, 'one retired event per duplicate, by Mason; nothing on the kept record');
  console.log('[merge] one Zeta-Cypermethrin record; all three products on it with unchanged strength, source and note; old rows retired; events by Mason');

  // Second run: nothing written.
  const after = snapshot();
  const again = psql(body, { allowFailure: true });
  assert.equal(again.status, 0, `re-run failed: ${again.stderr}`);
  assert.match(again.stderr, /ZETA_MERGE: already merged; nothing written/);
  assert.equal(snapshot(), after, 're-run writes nothing');
  console.log('[re-run] already merged; nothing written');

  console.log('\nZETA_MERGE_PROOF_PASS');
} finally {
  if (process.env.KEEP_CONTAINER !== '1') removeContainer();
}
