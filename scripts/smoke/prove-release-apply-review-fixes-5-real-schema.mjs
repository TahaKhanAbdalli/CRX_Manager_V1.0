#!/usr/bin/env node
/**
 * Real-schema proof for 20270429120000_release_apply_review_fixes_5.sql (release v0.5.0 apply review 5: H1, H2).
 *
 * Builds the checked-in production baseline plus every post-baseline migration BEFORE the candidate in a
 * network-disabled PostgreSQL container (scripts/smoke/undo-paths/harness.mjs), then:
 *   BEFORE: smoke-release-apply-review-5.sql fails on each finding in turn (H1e a fresh connection with neither field-work
 *           marker ever set starts a batch job that has an old load link; H1a save_job creates a batch job already in
 *           progress; H1b a plain update moves a scheduled batch job to in progress; H1d so does one on a job with an
 *           old load link; H2 a sales rep reads the earlier
 *           receipt in an admin's Record Anyway entry), while H1c (the three field-work transitions) passes;
 *           verify item (a): no quote line holds a non-finite oz or $ per acre and both finite CHECKs are validated;
 *   APPLY:  refused outside one transaction (nothing changed) and when the stock-path trigger or the feed is not as
 *           reviewed (incl. a new member of service_role); applied as one message, a second apply refused; any failure
 *           after apply runs the reverse;
 *   AFTER:  the smoke passes (H1c too); a committed pre-fix override entry now carries the generic text; the earlier receipt, Start, job and payment smokes still pass (round 3's
 *           smoke reads which override text to expect from the catalog);
 *   ROLLBACK: the reverse refuses autocommit, restores the exact earlier body and trigger, removes the ledger row,
 *           H1e is back, a second reverse is refused; the committed historical entry is removed even on failure.
 *
 * Run: node scripts/smoke/prove-release-apply-review-fixes-5-real-schema.mjs   (needs Docker; never touches live)
 * Prints RELEASE_APPLY_REVIEW_FIXES_5_PROOF_PASS on success. KEEP_CONTAINER=1 keeps the container. Reuse a container built
 * up to (not including) the candidate: UNDO_PATHS_CONTAINER=<name> RAR5_PROOF_REUSE=1 (the reverse leaves it there again).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

process.env.UNDO_PATHS_CONTAINER ||= `crx-rar5-${process.pid}-${Date.now().toString(36)}`;
const { ROOT, USERS, applyAsOneMessage, buildContainer, psql, removeContainer, scalar, seedUsers } =
  await import('./undo-paths/harness.mjs');

const CANDIDATE = '20270429120000_release_apply_review_fixes_5.sql';
const FILE = path.join(ROOT, 'supabase', 'migrations', CANDIDATE);
const smokeText = (name) => readFileSync(path.join(ROOT, 'scripts', 'smoke', name), 'utf8');
const SMOKE = smokeText('smoke-release-apply-review-5.sql');
const REVERSE = smokeText('release-apply-review-fixes-5-reverse.sql');
const STOCK = 'public._assign_and_lock_job_stock_path()';
const FEED = 'public._activity_duplicate_override_generic_text()';
const LOAD = 'public._field_work_advance_on_load_link()';
const OLD = { stock: 'b683f6324edb48c0d4403c8dea2926a0', load: '331dc2f57782c06db6590ffab3a4a69a', feed: 'none' };
const NEW = { stock: '2404002cb0baeb20bee0e054f487a584', load: 'e7a6d8bd30bcf5ed52d439efcc5e2afd', feed: '3f0b4878062d77746f55ebb098e66789' };
const GENERIC = 'A receipt was recorded again on purpose after a duplicate warning (Record Anyway). Admins can see the matching receipt in the financial audit log.';

const md5 = (sig) => scalar(`SELECT COALESCE((SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = to_regprocedure('${sig}')), 'none');`);
function runSmoke(text, pre = '') {
  const r = psql(pre + text, { allowFailure: true });
  return `${r.stdout}\n${r.stderr}`.match(/ERROR:\s+((?:SMOKE_\w+)[^\n]*)/)?.[1] ?? `${r.stdout}\n${r.stderr}`;
}
const without = (...parts) => parts.reduce((s, p) => s.replace(new RegExp(` {2}-- \\[${p}\\][\\s\\S]*?-- \\[/${p}\\]\\n`), ''), SMOKE);
const only = (...parts) => without(...['H1e', 'H1a', 'H1b', 'H1c', 'H1d', 'H2'].filter((p) => !parts.includes(p)));
const bodies = () => ({ stock: md5(STOCK), load: md5(LOAD), feed: md5(FEED) });
// Set once the candidate is applied, cleared once the reverse ran: a failure in between still reverses (reuse mode
// would otherwise leave the container past the candidate).
let applied = false;
let historical = null;
const H1E_RED = /SMOKE_FAIL: with no field-work marker ever set, a batch job with an old load link moved to in progress \(H1e; markers unset\/unset\)/;

try {
  if (process.env.RAR5_PROOF_REUSE !== '1') { buildContainer({ stopBefore: CANDIDATE }); seedUsers(); }
  assert.deepEqual(bodies(), OLD, 'the database is not at the pre-candidate bodies');

  // ---- BEFORE
  // runSmoke is a fresh psql connection, so H1e (first in the smoke) runs with neither field-work marker ever set.
  assert.match(runSmoke(SMOKE), H1E_RED);
  assert.match(runSmoke(without('H1e')), /SMOKE_FAIL: save_job created a batch job already in progress \(H1a\)/);
  assert.match(runSmoke(without('H1e', 'H1a')), /SMOKE_FAIL: a batch job moved to in progress without field work \(H1b\)/);
  assert.match(runSmoke(without('H1e', 'H1a', 'H1b')), /SMOKE_FAIL: a batch job with an old load link moved to in progress without field work \(H1d\)/);
  assert.match(runSmoke(without('H1e', 'H1a', 'H1b', 'H1d')), /SMOKE_FAIL: a sales rep reads the earlier receipt in the override entry \(H2\): Check R5-1 for \$250\.00 recorded again on purpose; an earlier payment dated \d{4}-\d\d-\d\d/);
  assert.match(runSmoke(only('H1c')), /SMOKE_PASS_ROLLBACK/, 'H1c: the field-work transitions work before the fix');
  console.log('[rar5] BEFORE smoke: H1e a fresh session (no marker ever set) starts a batch job with an old load link by a plain update; H1a save_job creates a batch job already in progress; H1b a plain update starts a scheduled batch job; H1d so does a plain update of a job with an old load link; H2 a sales rep reads the earlier payment kind and date, number and amount in an admin\'s Record Anyway entry; H1c the load, work pass and Job done transitions work');
  assert.equal(scalar(`SELECT count(*) FROM public.quote_items WHERE NOT (oz_per_acre > '-Infinity'::numeric AND oz_per_acre < 'Infinity'::numeric)
    OR NOT (price_per_acre > '-Infinity'::numeric AND price_per_acre < 'Infinity'::numeric);`), '0');
  assert.equal(scalar(`SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.quote_items'::regclass AND convalidated
    AND conname IN ('quote_items_oz_per_acre_finite_chk', 'quote_items_price_per_acre_finite_chk');`), '2');
  console.log('[rar5] verify (a): no quote line has a non-finite oz or $ per acre after the 170000 backfill; both finite CHECKs (100200) are validated');

  // A committed override entry written before the fix, with the earlier receipt's details, so the rewrite is exercised.
  historical = scalar(`INSERT INTO public.activity_feed (event_type, description, performed_by, related_entity_type)
    VALUES ('duplicate_check_recorded_anyway', 'Check R5-H for $1.00 recorded again on purpose; an earlier payment dated 2026-12-01 has the same check number and amount',
            '${USERS.admin}', 'allocation_set') RETURNING id;`);

  // ---- APPLY
  const auto = psql(readFileSync(FILE, 'utf8'), { allowFailure: true });
  assert.match(`${auto.stdout}${auto.stderr}`, /RELEASE_APPLY_REVIEW_5_PREFLIGHT: run as one transaction/);
  assert.deepEqual(bodies(), OLD, 'the refused autocommit run changed a body');
  for (const [label, pre, refusal] of [
    ['stock-path trigger insert only', `DROP TRIGGER a0_assign_and_lock_job_stock_path ON public.jobs;
CREATE TRIGGER a0_assign_and_lock_job_stock_path BEFORE INSERT ON public.jobs FOR EACH ROW EXECUTE FUNCTION public._assign_and_lock_job_stock_path();`,
      /RELEASE_APPLY_REVIEW_5_PREFLIGHT: unexpected stock-path or load-link trigger/],
    ['load-link trigger disabled', 'ALTER TABLE public.field_load_jobs DISABLE TRIGGER field_work_advance_on_first_load;',
      /RELEASE_APPLY_REVIEW_5_PREFLIGHT: unexpected stock-path or load-link trigger/],
    ['feed already has a trigger', `CREATE FUNCTION public.r5_noop() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RETURN NEW; END$$;
CREATE TRIGGER x BEFORE INSERT ON public.activity_feed FOR EACH ROW EXECUTE FUNCTION public.r5_noop();`,
      /RELEASE_APPLY_REVIEW_5_PREFLIGHT: activity_feed has triggers this review did not see/],
    ['an extra prepay inserter', 'GRANT INSERT (notes) ON public.prepay_credits TO metabase_ro;',
      /RELEASE_APPLY_REVIEW_5_PREFLIGHT: roles that can insert prepay credits are not the reviewed set: authenticator,metabase_ro,pg_write_all_data,postgres,service_role,supabase_storage_admin/],
    ['a member of service_role', 'CREATE ROLE r5_member NOLOGIN; GRANT service_role TO r5_member;',
      /RELEASE_APPLY_REVIEW_5_PREFLIGHT: roles that can insert prepay credits are not the reviewed set: .*r5_member/],
  ]) {
    const bad = psql(`BEGIN;\n${pre}\n${readFileSync(FILE, 'utf8')}\nROLLBACK;`, { allowFailure: true });
    assert.match(`${bad.stdout}${bad.stderr}`, refusal, label);
  }
  const result = applyAsOneMessage(FILE, { allowFailure: true });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  applied = true;
  assert.deepEqual(bodies(), NEW);
  const again = applyAsOneMessage(FILE, { allowFailure: true });
  assert.notEqual(again.status, 0);
  assert.match(`${again.stdout}${again.stderr}`, /RELEASE_APPLY_REVIEW_5_PREFLIGHT: already applied/);
  console.log('[rar5] APPLY: refused in autocommit, with an insert-only stock-path trigger, a disabled load-link trigger, an unseen feed trigger, an extra prepay inserter or a member of service_role; applied as one message, a second apply refused (already applied)');

  // ---- AFTER
  assert.equal(scalar(`SELECT description FROM public.activity_feed WHERE id = '${historical}';`), GENERIC, 'the historical entry was rewritten');
  console.log('[rar5] AFTER: the committed pre-fix override entry (earlier receipt kind, date, number, amount) now carries only the generic text');
  assert.match(runSmoke(SMOKE), /SMOKE_PASS_ROLLBACK: release apply review 5/);
  console.log('[rar5] AFTER smoke passes (fresh connection): H1e refused with no marker ever set, H1a refused BATCH_JOB_MUST_BE_BORN_OPEN (no status still saves scheduled), H1b refused BATCH_JOB_IN_PROGRESS_FROM_FIELD_WORK (plain update, work-pass marker without a work record, load marker without a link; at-completion still moves), H1d an old load link is not enough, H1c load / work pass / Job done still start the job, H2 the rep reads only the generic text and none of the admin audit, which keeps the matched receipt');
  for (const [name, text, pre] of [['smoke-release-apply-review-4.sql', null, ''], ['smoke-release-apply-review-3.sql', null, ''],
    ['smoke-release-apply-review-2.sql', null, ''], ['smoke-check-receipt-scope.sql', null, ''], ['smoke-payment-method-required.sql', null, ''],
    ['smoke-office-start-job-batch-path.sql', null, ''], ['smoke-field-job-authority.sql', null, "SET crx.smoke_seller_draft = 'on';\n"]]) {
    assert.match(runSmoke(text ?? smokeText(name), pre), /SMOKE_PASS_ROLLBACK/, name);
  }
  console.log('[rar5] AFTER: release-apply-review-4, -3 (now expects the generic text), -2, check-receipt-scope, payment-method-required, office-start-job-batch-path and field-job-authority still pass');

  // ---- ROLLBACK
  const reversed = psql(`BEGIN;\n${REVERSE}\nCOMMIT;`, { allowFailure: true });
  assert.equal(reversed.status, 0, reversed.stderr);
  applied = false;
  assert.deepEqual(bodies(), OLD, 'the reverse restores the exact earlier bodies');
  assert.equal(scalar(`SELECT count(*) FROM supabase_migrations.schema_migrations WHERE version = '${CANDIDATE.slice(0, 14)}';`), '0',
    'the reverse removes the ledger row');
  assert.match(runSmoke(SMOKE), H1E_RED);
  const reverseAuto = psql(REVERSE, { allowFailure: true });
  assert.match(`${reverseAuto.stdout}${reverseAuto.stderr}`, /RELEASE_APPLY_REVIEW_5_REVERSE_PREFLIGHT: run as one transaction/);
  const reverseAgain = psql(`BEGIN;\n${REVERSE}\nCOMMIT;`, { allowFailure: true });
  assert.notEqual(reverseAgain.status, 0);
  assert.match(reverseAgain.stderr, /RELEASE_APPLY_REVIEW_5_REVERSE_PREFLIGHT/);
  psql(`DELETE FROM public.activity_feed WHERE id = '${historical}';`);
  historical = null;
  console.log('[rar5] ROLLBACK: earlier bodies and trigger restored (md5), feed trigger gone, ledger row removed, H1e is back; the reverse refuses autocommit and a second run');
  console.log('RELEASE_APPLY_REVIEW_FIXES_5_PROOF_PASS');
} finally {
  if (applied) {
    const back = psql(`BEGIN;\n${REVERSE}\nCOMMIT;`, { allowFailure: true });
    console.error(`[rar5] a step failed after apply; reverse ${back.status === 0 ? 'ran' : `failed: ${back.stderr}`}`);
  }
  if (historical) psql(`DELETE FROM public.activity_feed WHERE id = '${historical}';`, { allowFailure: true });
  if (process.env.KEEP_CONTAINER !== '1') removeContainer();
}
