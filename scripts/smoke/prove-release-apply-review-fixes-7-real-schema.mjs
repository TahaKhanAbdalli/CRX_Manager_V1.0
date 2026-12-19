#!/usr/bin/env node
/**
 * Real-schema proof for 20270429130000_release_apply_review_fixes_7.sql (release v0.5.0 apply review 7: Rule A, Rule B).
 *
 * Builds the checked-in production baseline plus every post-baseline migration BEFORE the candidate in a
 * network-disabled PostgreSQL container (scripts/smoke/undo-paths/harness.mjs), then:
 *   BEFORE: smoke-release-apply-review-7.sql fails on each finding in turn (A1 a sales rep reads a returned-check entry;
 *           A1b a payment_allocated entry; A2 billing event types a rep can read; B1 service_role starts a batch job by a
 *           direct update setting field_work_done_at; B2 save_job creates an at-completion job already completed), while
 *           B3 (save_job with no status, Start, Cancel) passes;
 *   APPLY:  refused outside one transaction (nothing changed), when the feed read path or the jobs writers are not as
 *           reviewed, and (postflight) when a role other than the owner could write jobs; applied as one message, a
 *           second apply refused;
 *   AFTER:  the smoke passes; the round 5, 4, 3 and 2 smokes and the Start, Complete, Cancel and receipt smokes still pass;
 *   ROLLBACK: the reverse refuses autocommit, restores the exact earlier bodies and service_role's grants, removes the
 *           ledger row, A1 is back, a second reverse is refused.
 *
 * Run: node scripts/smoke/prove-release-apply-review-fixes-7-real-schema.mjs   (needs Docker; never touches live)
 * Prints RELEASE_APPLY_REVIEW_FIXES_7_PROOF_PASS on success. KEEP_CONTAINER=1 keeps the container. Reuse a container built
 * up to (not including) the candidate: UNDO_PATHS_CONTAINER=<name> RAR7_PROOF_REUSE=1 (the reverse leaves it there again).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

process.env.UNDO_PATHS_CONTAINER ||= `crx-rar7-${process.pid}-${Date.now().toString(36)}`;
const { ROOT, applyAsOneMessage, buildContainer, psql, removeContainer, scalar, seedUsers } =
  await import('./undo-paths/harness.mjs');

const CANDIDATE = '20270429130000_release_apply_review_fixes_7.sql';
const FILE = path.join(ROOT, 'supabase', 'migrations', CANDIDATE);
const smokeText = (name) => readFileSync(path.join(ROOT, 'scripts', 'smoke', name), 'utf8');
const SMOKE = smokeText('smoke-release-apply-review-7.sql');
const REVERSE = smokeText('release-apply-review-fixes-7-reverse.sql');
const HIDDEN = 'public._activity_row_hidden_from_caller(text,text)';
const STOCK = 'public._assign_and_lock_job_stock_path()';
const OLD = { hidden: 'd7927b65c75fbb88f68a643e86ec57cb', stock: '2404002cb0baeb20bee0e054f487a584', srWrite: 't' };
const NEW = { hidden: '819dbf02732897fc8799a023b254c8fe', stock: '47a216283ed49a6bbb6da3504d572586', srWrite: 'f' };
const PARTS = ['A1', 'A1b', 'A1c', 'A2', 'B1', 'B2', 'B3'];

const md5 = (sig) => scalar(`SELECT COALESCE((SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = to_regprocedure('${sig}')), 'none');`);
const state = () => ({ hidden: md5(HIDDEN), stock: md5(STOCK),
  srWrite: scalar("SELECT has_table_privilege('service_role', 'public.jobs', 'UPDATE');") });
function runSmoke(text, pre = '') {
  const r = psql(pre + text, { allowFailure: true });
  return `${r.stdout}\n${r.stderr}`.match(/ERROR:\s+((?:SMOKE_\w+)[^\n]*)/)?.[1] ?? `${r.stdout}\n${r.stderr}`;
}
const without = (...parts) => parts.reduce((s, p) => s.replace(new RegExp(` {2}-- \\[${p}\\][\\s\\S]*?-- \\[/${p}\\]\\n`), ''), SMOKE);
const only = (...parts) => without(...PARTS.filter((p) => !parts.includes(p)));
// Set once the candidate is applied, cleared once the reverse ran: a failure in between still reverses.
let applied = false;
const A1_RED = /SMOKE_FAIL: a sales rep reads the returned-check entry \(A1\)/;

try {
  if (process.env.RAR7_PROOF_REUSE !== '1') { buildContainer({ stopBefore: CANDIDATE }); seedUsers(); }
  assert.deepEqual(state(), OLD, 'the database is not at the pre-candidate state');

  // ---- BEFORE
  assert.match(runSmoke(SMOKE), A1_RED);
  assert.match(runSmoke(only('A1b')), /SMOKE_FAIL: a sales rep reads the payment_allocated entry \(A1b\)/);
  assert.match(runSmoke(only('A2')), /SMOKE_FAIL: billing event types a sales rep can read \(A2\): .*payment_returned/);
  assert.match(runSmoke(only('B1')), /SMOKE_FAIL: service_role started a batch job by a direct update \(B1\): in_progress/);
  assert.match(runSmoke(only('B2')), /SMOKE_FAIL: save_job created an at-completion job already completed \(B2\): at_completion:completed/);
  assert.match(runSmoke(only('B3')), /SMOKE_PASS_ROLLBACK/, 'B3: save_job, Start and Cancel work before the fix');
  console.log('[rar7] BEFORE smoke: A1 a sales rep reads a returned-check entry (reference, amount); A1b a payment_allocated entry; A2 billing event types written by functions and screens are readable by a rep; B1 service_role starts a batch job by a direct update setting field_work_done_at; B2 save_job creates an at-completion job already completed; B3 save_job with no status, Start and Cancel work');

  // ---- APPLY
  const auto = psql(readFileSync(FILE, 'utf8'), { allowFailure: true });
  assert.match(`${auto.stdout}${auto.stderr}`, /RELEASE_APPLY_REVIEW_7_PREFLIGHT: run as one transaction/);
  assert.deepEqual(state(), OLD, 'the refused autocommit run changed something');
  for (const [label, pre, refusal] of [
    ['a second feed read policy', 'CREATE POLICY r7_extra ON public.activity_feed FOR SELECT TO authenticated USING (true);',
      /RELEASE_APPLY_REVIEW_7_PREFLIGHT: activity_feed read policy or views are not the ones reviewed/],
    ['a view over the feed', 'CREATE VIEW public.r7_feed AS SELECT id, description FROM public.activity_feed;',
      /RELEASE_APPLY_REVIEW_7_PREFLIGHT: activity_feed read policy or views are not the ones reviewed/],
    ['a feed reader without the rule', `CREATE FUNCTION public.r7_reader() RETURNS SETOF text LANGUAGE sql SECURITY DEFINER
      SET search_path = public, pg_temp AS $$ SELECT description FROM public.activity_feed $$;`,
      /RELEASE_APPLY_REVIEW_7_PREFLIGHT: functions read activity_feed without the feed rule: .*r7_reader/],
    ['an invoker jobs writer', `CREATE FUNCTION public.r7_writer() RETURNS void LANGUAGE sql
      SET search_path = public, pg_temp AS $$ UPDATE public.jobs SET notes = notes WHERE false $$;`,
      /RELEASE_APPLY_REVIEW_7_PREFLIGHT: functions write jobs without running as the owner: .*r7_writer/],
    ['a fourth jobs insert path', `CREATE FUNCTION public.r7_inserter() RETURNS void LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = public, pg_temp AS $$ BEGIN INSERT INTO public.jobs (job_number) SELECT 'x' WHERE false; END $$;`,
      /RELEASE_APPLY_REVIEW_7_PREFLIGHT: jobs insert paths are not the three reviewed/],
    ['authenticated can update jobs', 'GRANT UPDATE (notes) ON public.jobs TO authenticated;',
      /RELEASE_APPLY_REVIEW_7_PREFLIGHT: jobs owner changed or an API role can write jobs directly/],
    ['another role can update jobs', 'GRANT UPDATE (notes) ON public.jobs TO metabase_ro;',
      /RELEASE_APPLY_REVIEW_7_POSTFLIGHT: roles other than the owner can write jobs: metabase_ro/],
    ['a SET-only member of a role that can update jobs', `CREATE ROLE r7_holder NOLOGIN; GRANT UPDATE (notes) ON public.jobs TO r7_holder;
      CREATE ROLE r7_member NOLOGIN; GRANT r7_holder TO r7_member WITH INHERIT FALSE;`,
      /RELEASE_APPLY_REVIEW_7_POSTFLIGHT: roles other than the owner can write jobs: r7_holder,r7_member/],
  ]) {
    const bad = psql(`BEGIN;\n${pre}\n${readFileSync(FILE, 'utf8')}\nROLLBACK;`, { allowFailure: true });
    assert.match(`${bad.stdout}${bad.stderr}`, refusal, label);
  }
  const result = applyAsOneMessage(FILE, { allowFailure: true });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  applied = true;
  assert.deepEqual(state(), NEW);
  const again = applyAsOneMessage(FILE, { allowFailure: true });
  assert.notEqual(again.status, 0);
  assert.match(`${again.stdout}${again.stderr}`, /RELEASE_APPLY_REVIEW_7_PREFLIGHT: already applied/);
  console.log('[rar7] APPLY: refused in autocommit, with a second feed read policy, a view over the feed, a feed reader without the rule, an invoker jobs writer, a fourth jobs insert path, an API role able to update jobs, and (postflight) another role or a SET-only member of one able to write jobs; applied as one message, a second apply refused (already applied)');

  // ---- AFTER
  assert.match(runSmoke(SMOKE), /SMOKE_PASS_ROLLBACK: release apply review 7/);
  console.log('[rar7] AFTER smoke passes: A1/A1b the rep reads neither entry (policy and dashboard), still reads an ordinary one, admin and Office read all three; A2 every billing-looking event type is hidden from the rep; B1 service_role gets permission denied on update, insert and delete and still reads jobs; B2 save_job and the table owner are refused JOB_MUST_START_SCHEDULED; B3 save_job with no status, Start and Cancel still work');
  for (const [name, pre] of [['smoke-release-apply-review-5.sql', ''], ['smoke-release-apply-review-4.sql', ''],
    ['smoke-release-apply-review-3.sql', ''], ['smoke-release-apply-review-2.sql', ''], ['smoke-check-receipt-scope.sql', ''],
    ['smoke-payment-method-required.sql', ''], ['smoke-office-start-job-batch-path.sql', ''],
    ['smoke-field-job-authority.sql', "SET crx.smoke_seller_draft = 'on';\n"]]) {
    assert.match(runSmoke(smokeText(name), pre), /SMOKE_PASS_ROLLBACK/, name);
  }
  console.log('[rar7] AFTER: release-apply-review-5 (load, work pass and Job done start a batch job), -4, -3, -2, check-receipt-scope, payment-method-required, office-start-job-batch-path, and field-job-authority (Start, Complete) still pass');

  // ---- ROLLBACK
  const reversed = psql(`BEGIN;\n${REVERSE}\nCOMMIT;`, { allowFailure: true });
  assert.equal(reversed.status, 0, reversed.stderr);
  applied = false;
  assert.deepEqual(state(), OLD, 'the reverse restores the exact earlier bodies and grants');
  assert.equal(scalar(`SELECT count(*) FROM supabase_migrations.schema_migrations WHERE version = '${CANDIDATE.slice(0, 14)}';`), '0',
    'the reverse removes the ledger row');
  assert.match(runSmoke(SMOKE), A1_RED);
  const reverseAuto = psql(REVERSE, { allowFailure: true });
  assert.match(`${reverseAuto.stdout}${reverseAuto.stderr}`, /RELEASE_APPLY_REVIEW_7_REVERSE_PREFLIGHT: run as one transaction/);
  const reverseAgain = psql(`BEGIN;\n${REVERSE}\nCOMMIT;`, { allowFailure: true });
  assert.notEqual(reverseAgain.status, 0);
  assert.match(reverseAgain.stderr, /RELEASE_APPLY_REVIEW_7_REVERSE_PREFLIGHT/);
  console.log('[rar7] ROLLBACK: earlier bodies (md5) and service_role grants restored, ledger row removed, A1 is back; the reverse refuses autocommit and a second run');
  console.log('RELEASE_APPLY_REVIEW_FIXES_7_PROOF_PASS');
} finally {
  if (applied) {
    const back = psql(`BEGIN;\n${REVERSE}\nCOMMIT;`, { allowFailure: true });
    console.error(`[rar7] a step failed after apply; reverse ${back.status === 0 ? 'ran' : `failed: ${back.stderr}`}`);
  }
  if (process.env.KEEP_CONTAINER !== '1') removeContainer();
}
