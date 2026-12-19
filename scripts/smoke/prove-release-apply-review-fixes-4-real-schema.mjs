#!/usr/bin/env node
/**
 * Real-schema proof for 20270429110000_release_apply_review_fixes_4.sql (release v0.5.0 apply review 4: H1-H4).
 *
 * Builds the checked-in production baseline plus every post-baseline migration BEFORE the candidate in a
 * network-disabled PostgreSQL container (scripts/smoke/undo-paths/harness.mjs), then:
 *   BEFORE: smoke-release-apply-review-4.sql fails on each finding in turn (H1 an ACH payment saves with a check
 *           number; H2 Record Anyway accepts a token after only a receipt's matching set changes, and after only the
 *           redaction changes; H3 an admin starts a batch
 *           job), and H4: save_job brings a zero-quantity 'gal/ac' line back with a quantity, and a direct update gives
 *           a zero-quantity 'gal/ac' line a quantity, both on a booking job, both accepted;
 *   APPLY:  refused outside one transaction (nothing changed) and when the guard trigger skips quantity updates or
 *           inserts or is disabled; applied as one message, a second apply refused;
 *   AFTER:  the smoke passes (it also shows a signed-in admin and rep cannot insert, change or delete an override
 *           activity entry); activity_feed's policies are exactly the reviewed ones (no UPDATE, DELETE or ALL policy;
 *           the insert check excludes the override event); H4: both zero-to-positive paths are refused
 *           CHEM_STOCK_UNIT_IS_A_RATE (lines kept), while a counting 'gal/ac' line put back unchanged and a quantity
 *           update of a counting line still save; the earlier receipt, Start and payment-method smokes still pass;
 *   ROLLBACK: the reverse refuses autocommit, restores the exact earlier bodies (md5), removes the ledger row, H1 is
 *           back, a second reverse is refused. A rerun on a kept container works (fresh fixture ids).
 *
 * Run: node scripts/smoke/prove-release-apply-review-fixes-4-real-schema.mjs   (needs Docker; never touches live)
 * Prints RELEASE_APPLY_REVIEW_FIXES_4_PROOF_PASS on success. KEEP_CONTAINER=1 keeps the container. Reuse a container built
 * up to (not including) the candidate: UNDO_PATHS_CONTAINER=<name> RAR4_PROOF_REUSE=1 (the reverse leaves it there again).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

process.env.UNDO_PATHS_CONTAINER ||= `crx-rar4-${process.pid}-${Date.now().toString(36)}`;
const { ROOT, USERS, applyAsOneMessage, attempt, buildContainer, psql, refuse, removeContainer, scalar, seedUsers } =
  await import('./undo-paths/harness.mjs');

const CANDIDATE = '20270429110000_release_apply_review_fixes_4.sql';
const FILE = path.join(ROOT, 'supabase', 'migrations', CANDIDATE);
const smokeText = (name) => readFileSync(path.join(ROOT, 'scripts', 'smoke', name), 'utf8');
const SMOKE = smokeText('smoke-release-apply-review-4.sql');
const REVERSE = smokeText('release-apply-review-fixes-4-reverse.sql');
const SIGS = {
  lookup: 'public._check_duplicate_receipt_20261213(uuid,text[],bigint,text,uuid,text,text,jsonb)',
  start: 'public._start_job_replay_impl_20261015(uuid,uuid,text)',
  unit: 'public._job_chemical_unit_convertible()',
};
const OLD = { lookup: '760de195ab69790ae515e4e090065dc8', start: 'c6c8f8bdfa6df84d2b37d1c660e382e8', unit: '03bc7e8d81db29da252f3c450ebbb7d3' };
const NEW = { lookup: '8b8bdbb533516a29701f842f92737a4e', start: 'ed05015351598b428fc58cea215c53c1', unit: 'f72fb15c8e5e5274f6e5ea9a659d2ca1' };
const ADMIN = USERS.admin;

const md5s = () => Object.fromEntries(Object.entries(SIGS).map(([k, s]) =>
  [k, scalar(`SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = '${s}'::regprocedure;`)]));
function runSmoke(text, pre = '') {
  const r = psql(pre + text, { allowFailure: true });
  return `${r.stdout}\n${r.stderr}`.match(/ERROR:\s+((?:SMOKE_\w+)[^\n]*)/)?.[1] ?? `${r.stdout}\n${r.stderr}`;
}
const without = (...parts) => parts.reduce((s, p) => s.replace(new RegExp(` {2}-- \\[${p}\\][\\s\\S]*?-- \\[/${p}\\]\\n`), ''), SMOKE);

// H4 fixture: two booking jobs, one holding a zero-quantity 'gal/ac' line, one a counting (quantity 5) 'gal/ac' line.
// Fresh ids each run, so a rerun on a kept container does not collide with the last run's committed fixture.
const [customer, gal, quote, section, jobZero, jobPos, zeroLine, posLine, field] = Array.from({ length: 9 }, () => randomUUID());
const runTag = customer.slice(0, 8);

let key = 0;
/** save_job on `job` (a notes edit) with one zero-priced quantity-5 line per unit; the outcome and the job's lines after. */
function saveJob(job, ...units) {
  key += 1;
  return attempt(ADMIN, `
    SELECT jsonb_build_object('customer_id', j.customer_id, 'status', j.status, 'total_acres', 5, 'quote_id', j.quote_id,
        'quote_section_id', j.quote_section_id, 'job_date', j.job_date, 'notes', 'rate unit proof r4', 'field_shares', '[]'::jsonb,
        'expected_version', public._job_edit_version(j.id))
      INTO r FROM public.jobs j WHERE j.id = '${job}';
    SELECT jsonb_agg(jsonb_build_object('product_id', '${gal}', 'quantity', 5, 'unit', x.unit_text, 'rate_per_acre', 1,
      'rate_unit', 'gal/ac', 'price_per_unit_cents', 0, 'cost_per_unit_cents', 0)) INTO r2
      FROM unnest(ARRAY[${units.map((u) => `'${u}'`).join(', ')}]::text[]) AS x(unit_text);
    ${refuse(`r3 := public.save_job('${job}', r, '[{"field_id":"${field}","acres_to_treat":5}]'::jsonb, r2, '${ADMIN}', 'rar4-job-${key}');`)}
    SELECT t || ' / lines: ' || COALESCE(string_agg(unit || ':' || quantity::text, ',' ORDER BY unit), '') INTO v
      FROM public.job_chemicals WHERE job_id = '${job}';`);
}
/** A direct update as postgres (every writer reaches the trigger); 'NOT REFUSED' or the error. */
const update = (line, set) => attempt(ADMIN, `
  BEGIN UPDATE public.job_chemicals SET ${set} WHERE id = '${line}'; t := 'NOT REFUSED'; EXCEPTION WHEN OTHERS THEN t := SQLERRM; END;
  v := t;`);
const RATE = /^ok\|CHEM_STOCK_UNIT_IS_A_RATE: \[RAR4\] Herbicide \w+ carries a stock Unit of "gal\/ac"/;

try {
  // RAR4_PROOF_REUSE=1 with UNDO_PATHS_CONTAINER=<name>: a container already built (and seeded) up to the candidate.
  if (process.env.RAR4_PROOF_REUSE !== '1') { buildContainer({ stopBefore: CANDIDATE }); seedUsers(); }
  psql(`BEGIN;
    SET LOCAL session_replication_role = replica;
    INSERT INTO public.customers (id, farm_name) VALUES ('${customer}', '[RAR4] Farm ${runTag}');
    INSERT INTO public.fields (id, customer_id, field_name, total_acres, is_active) VALUES ('${field}', '${customer}', '[RAR4] North ${runTag}', 50, true);
    INSERT INTO public.products (id, product_name, unit_size, current_cost, tier1_price, inventory_unit, product_form)
      VALUES ('${gal}', '[RAR4] Herbicide ${runTag}', 'gal', 3.00, 12.00, 'Gal', 'liquid');
    INSERT INTO public.quotes (id, quote_number, customer_id, status, tier, created_by, is_planned)
      VALUES ('${quote}', '[RAR4] Q-${runTag}', '${customer}', 'draft', 1, '${USERS.rep}', true);
    INSERT INTO public.quote_sections (id, quote_id, section_name, sort_order) VALUES ('${section}', '${quote}', 'North', 0);
    INSERT INTO public.jobs (id, job_number, customer_id, job_date, quote_id, quote_section_id) VALUES
      ('${jobZero}', 'RAR4-1-${runTag}', '${customer}', DATE '2027-05-01', '${quote}', '${section}'),
      ('${jobPos}', 'RAR4-2-${runTag}', '${customer}', DATE '2027-05-01', '${quote}', '${section}');
    INSERT INTO public.job_fields (job_id, field_id, acres_to_treat, sort_order) VALUES ('${jobZero}', '${field}', 5, 1), ('${jobPos}', '${field}', 5, 1);
    INSERT INTO public.job_chemicals (id, job_id, product_id, quantity, unit, rate_per_acre, rate_unit, price_per_unit_cents) VALUES
      ('${zeroLine}', '${jobZero}', '${gal}', 0, 'gal/ac', 1, 'gal/ac', 0),
      ('${posLine}', '${jobPos}', '${gal}', 5, 'gal/ac', 1, 'gal/ac', 0);
    COMMIT;`);
  assert.deepEqual(md5s(), OLD, 'the database is not at the pre-candidate bodies');

  // ---- BEFORE
  assert.match(runSmoke(SMOKE), /SMOKE_FAIL: an ACH payment saved with a check number \(H1\)/);
  assert.match(runSmoke(without('H1')), /SMOKE_FAIL: Record Anyway accepted a token after a receipt's matching numbers changed \(H2a\)/);
  assert.match(runSmoke(without('H1', 'H2a')), /SMOKE_FAIL: Record Anyway accepted a token after the warning became redacted \(H2b\)/);
  assert.match(runSmoke(without('H1', 'H2a', 'H2b')), /SMOKE_FAIL: admin batch started \(H3\)/);
  console.log('[rar4] BEFORE smoke: H1 ACH saves with a check number; H2 a stale token saves when only the matching sets change (a) and when only the redaction changes (b); H3 an admin starts a batch job');
  assert.equal(saveJob(jobZero, 'gal/ac'), 'ok|NOT REFUSED / lines: gal/ac:5', 'H4 red: save_job turns the zero line into stock');
  assert.equal(update(zeroLine, 'quantity = 5'), 'ok|NOT REFUSED', 'H4 red: a direct update turns the zero line into stock');
  console.log("[rar4] BEFORE H4: a zero-quantity 'gal/ac' line comes back counting 5 through save_job and through a direct update");

  // ---- APPLY
  const auto = psql(readFileSync(FILE, 'utf8'), { allowFailure: true });
  assert.match(`${auto.stdout}${auto.stderr}`, /RELEASE_APPLY_REVIEW_4_PREFLIGHT: run as one transaction/);
  assert.deepEqual(md5s(), OLD, 'the refused autocommit run changed a body');
  // The catalog check refuses a guard trigger that skips quantity updates (or any other change of its events or state).
  const mainTrigger = (cols, extra = '') => `BEGIN;
DROP TRIGGER job_chemicals_unit_convertible ON public.job_chemicals;
CREATE TRIGGER job_chemicals_unit_convertible BEFORE ${cols} ON public.job_chemicals
  FOR EACH ROW EXECUTE FUNCTION public._job_chemical_unit_convertible();
${extra}
${readFileSync(FILE, 'utf8')}
ROLLBACK;`;
  for (const [label, cols, extra] of [
    ['no quantity', 'INSERT OR UPDATE OF job_id, product_id, unit, customer_supplied', ''],
    ['no insert', 'UPDATE OF job_id, product_id, quantity, unit, customer_supplied', ''],
    ['disabled', 'INSERT OR UPDATE OF job_id, product_id, quantity, unit, customer_supplied',
      'ALTER TABLE public.job_chemicals DISABLE TRIGGER job_chemicals_unit_convertible;'],
  ]) {
    const bad = psql(mainTrigger(cols, extra), { allowFailure: true });
    assert.match(`${bad.stdout}${bad.stderr}`, /RELEASE_APPLY_REVIEW_4_PREFLIGHT: unexpected job chemical unit triggers/, label);
  }
  const applied = applyAsOneMessage(FILE, { allowFailure: true });
  assert.equal(applied.status, 0, `${applied.stdout}\n${applied.stderr}`);
  assert.deepEqual(md5s(), NEW);
  const again = applyAsOneMessage(FILE, { allowFailure: true });
  assert.notEqual(again.status, 0);
  assert.match(`${again.stdout}${again.stderr}`, /RELEASE_APPLY_REVIEW_4_PREFLIGHT: already applied/);
  console.log('[rar4] APPLY: refused in autocommit and on a guard trigger without quantity, without insert or disabled; applied as one message, a second apply refused (already applied)');

  // ---- AFTER
  assert.match(runSmoke(SMOKE), /SMOKE_PASS_ROLLBACK: release apply review 4/);
  console.log('[rar4] AFTER smoke passes: H1 refused PAYMENT_CHECK_NUMBER_NOT_CHECK, H2 stale token refused when only the matching sets or only the redaction change (fresh ones save), H3 every role refused on a batch job, override activity entry untouchable by admin and rep');
  assert.equal(scalar(`SELECT string_agg(polname || ':' || polcmd::text || ':' || array_to_string(polroles::regrole[], ','), ' ' ORDER BY polname)
    FROM pg_policy WHERE polrelid = 'public.activity_feed'::regclass;`), 'activity_insert:a:authenticated activity_select:r:authenticated');
  assert.match(scalar(`SELECT pg_get_expr(polwithcheck, polrelid) FROM pg_policy WHERE polrelid = 'public.activity_feed'::regclass AND polname = 'activity_insert';`),
    /event_type <> 'duplicate_check_recorded_anyway'::text/);
  assert.equal(scalar("SELECT relrowsecurity::text FROM pg_class WHERE oid = 'public.activity_feed'::regclass;"), 'true');
  console.log('[rar4] AFTER activity_feed: row security on; policies only activity_insert (excludes the override event) and activity_select; no UPDATE, DELETE or ALL policy');
  assert.match(saveJob(jobZero, 'gal/ac'), new RegExp(`${RATE.source}.* / lines: gal\\/ac:0$`), 'H4: save_job refuses the zero line coming back counting');
  assert.match(update(zeroLine, 'quantity = 5'), RATE, 'H4: a direct update of the zero line to a quantity is refused');
  assert.equal(saveJob(jobPos, 'gal/ac'), 'ok|NOT REFUSED / lines: gal/ac:5', 'H4: a counting line put back unchanged still saves');
  assert.equal(update(posLine, 'quantity = 6'), 'ok|NOT REFUSED', 'H4: a counting line still updates its quantity');
  assert.equal(update(zeroLine, 'sort_order = 3'), 'ok|NOT REFUSED', 'H4: a zero line still updates while it counts nothing');
  console.log("[rar4] AFTER H4: zero-to-positive refused through save_job and a direct update (lines kept); a counting 'gal/ac' line still saves and updates");
  for (const [name, pre] of [['smoke-release-apply-review-3.sql', ''], ['smoke-release-apply-review-2.sql', ''], ['smoke-check-receipt-scope.sql', ''],
    ['smoke-payment-method-required.sql', ''], ['smoke-office-start-job-batch-path.sql', ''],
    ['smoke-field-job-authority.sql', "SET crx.smoke_seller_draft = 'on';\n"]]) {
    assert.match(runSmoke(smokeText(name), pre), /SMOKE_PASS_ROLLBACK/, name);
  }
  console.log('[rar4] AFTER: release-apply-review-3 and -2, check-receipt-scope, payment-method-required, office-start-job-batch-path and field-job-authority still pass');

  // ---- ROLLBACK
  const reversed = psql(`BEGIN;\n${REVERSE}\nCOMMIT;`, { allowFailure: true });
  assert.equal(reversed.status, 0, reversed.stderr);
  assert.deepEqual(md5s(), OLD, 'the reverse restores the exact earlier bodies');
  assert.equal(scalar(`SELECT count(*) FROM supabase_migrations.schema_migrations WHERE version = '${CANDIDATE.slice(0, 14)}';`), '0',
    'the reverse removes the ledger row');
  assert.match(runSmoke(SMOKE), /SMOKE_FAIL: an ACH payment saved with a check number \(H1\)/);
  const reverseAuto = psql(REVERSE, { allowFailure: true });
  assert.match(`${reverseAuto.stdout}${reverseAuto.stderr}`, /RELEASE_APPLY_REVIEW_4_REVERSE_PREFLIGHT: run as one transaction/);
  const reverseAgain = psql(`BEGIN;\n${REVERSE}\nCOMMIT;`, { allowFailure: true });
  assert.notEqual(reverseAgain.status, 0);
  assert.match(reverseAgain.stderr, /RELEASE_APPLY_REVIEW_4_REVERSE_PREFLIGHT/);
  console.log('[rar4] ROLLBACK: earlier bodies restored (md5), ledger row removed, H1 is back; the reverse refuses autocommit and a second run');
  console.log('RELEASE_APPLY_REVIEW_FIXES_4_PROOF_PASS');
} finally {
  if (process.env.KEEP_CONTAINER !== '1') removeContainer();
}
