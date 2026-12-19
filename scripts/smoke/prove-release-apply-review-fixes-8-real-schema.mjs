#!/usr/bin/env node
/**
 * Real-schema proof for 20270429140000_release_apply_review_fixes_8.sql (release v0.5.0 apply review rounds 8 to 15).
 *
 * Builds the checked-in production baseline plus every post-baseline migration BEFORE the candidate in a
 * network-disabled PostgreSQL container (scripts/smoke/undo-paths/harness.mjs), then:
 *   BEFORE: smoke-release-apply-review-8.sql fails on each finding in turn (H1 a REPEATABLE READ transaction saves a
 *           payment; H2 two identical warnings carry the same token; H2r a returned check gives a sales rep no warning;
 *           H3 a sales rep inserts a forged payment_returned entry; H3s a manual write-off writes no feed entry; H4 Start tells
 *           Office "Job not found", Complete tells an applicator "Job not found" and an unassigned applicator
 *           BATCH_JOB_COMPLETION_FORBIDDEN, offline staging tells Office TARGET_NOT_FOUND), while G1 (READ COMMITTED
 *           payment and Prepay Credits check), G2 (Record Anyway with a fresh token), G3 (admin and Office start
 *           at-completion jobs) and G4 (admin re-records a returned check) pass;
 *   APPLY:  refused outside one transaction (nothing changed) and when a catalog check fails; applied as one message, a
 *           second apply refused;
 *   AFTER:  the smoke passes (SERIALIZABLE refused too, a stale token refused, no client billing entry at all, the
 *           database writes exactly one entry per write-off, prepay apply, Prepay Credits check and return credit); the round 7, 5, 4, 3 and 2 smokes and the receipt, Start and Complete smokes still pass;
 *   H4 (round 15, 18 Dec, in the AFTER smoke): a $0 return closure and a credit-memo return write accurate feed text.
 *   H3 (round 16, 18 Dec, in the AFTER smoke, R16H3): an explicit null field_acres never inherits a completion saved with
 *     omitted acres under the same key (online retry, offline staging, offline processing).
 *   H1, H2 (round 17, 18 Dec, in the AFTER smoke, R17): "-0" acres never replay a 0-acre completion (online, staging) while
 *     "0.00", ".0" and 0 do; negative, NaN and Infinity volume are refused online and at staging; omitted, 0 and positive
 *     volume complete online and offline.
 *   Round 18 (18 Dec): H1 at apply, pending legacy completion receipts without field_acres go to Office review; H3 (R18T)
 *     non-finite or unreadable start/end times are refused online and at staging; H5 (R18A) quote line, job field and job
 *     acres must be blank or finite and 0 or more.
 *   Round 19 (18 Dec): H1/H2 at apply, every pending legacy completion receipt goes to Office review; H2 (R19P) stored
 *     work the writer refuses never takes a saved result; H3 (R19A) Complete refuses non-finite or negative planned acres,
 *     and master field and legal record acres must be blank or finite and 0 or more.
 *   Round 20 (18 Dec): H1 (R20L) a completion receipt without staged_version (an earlier stager still running at
 *     apply) goes to Office review at processing; round 7 (R20S) no start time dates by the stored start, a stored
 *     infinite start is refused.
 *   Round 21 (18 Dec): R21P job_applied_info gallons and times and the legal record's volume and date are bounded by
 *     checks, whoever writes them.
 *   Round 22 (18 Dec): R22 0 acres sprayed on a job with product is refused whatever the plan (online and offline,
 *     nothing written); 5 acres on a 0-acre plan draws and records the booked quantity; no product completes as before.
 *   Round 23 (18 Dec): R23 H1 an unrelated sales rep cannot add or change job_applied_info, the selling rep's saved
 *     start dates the record, the crew applicator and admin still write; H2 only the owner writes offline receipts
 *     (service_role keeps SELECT), stage then process still succeeds; H3 non-finite rates are refused on quote and job
 *     lines, the scheduler and Complete (online and offline) refuse older ones, a direct-quantity booking completes.
 *   Round 24 (18 Dec): R24 H1 a rep is refused job_applied_info on their own batch job; H2 a direct start-time
 *     correction after staging sends the offline completion to review, a print does not; H3 another actor's receipt
 *     key or id gets one generic OFFLINE_STAGE_CONFLICT, an own retry returns the receipt.
 *   Round 25 (18 Dec): R25 on completed, invoiced and cancelled jobs the selling rep, the crew applicator and an admin
 *     change no job_applied_info and cannot add a row.
 *   ROLLBACK: the reverse refuses autocommit, restores the exact earlier bodies, policy and write_offs grant, drops the triggers,
 *           removes the ledger row, H1 is back, a second reverse is refused.
 *
 * Run: node scripts/smoke/prove-release-apply-review-fixes-8-real-schema.mjs   (needs Docker; never touches live)
 * Prints RELEASE_APPLY_REVIEW_FIXES_8_PROOF_PASS on success. KEEP_CONTAINER=1 keeps the container. Reuse a container built
 * up to (not including) the candidate: UNDO_PATHS_CONTAINER=<name> RAR8_PROOF_REUSE=1 (the reverse leaves it there again).
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

process.env.UNDO_PATHS_CONTAINER ||= `crx-rar8-${process.pid}-${Date.now().toString(36)}`;
const { NAME, ROOT, applyAsOneMessage, buildContainer, psql, removeContainer, scalar, seedUsers } =
  await import('./undo-paths/harness.mjs');

const CANDIDATE = '20270429140000_release_apply_review_fixes_8.sql';
const FILE = path.join(ROOT, 'supabase', 'migrations', CANDIDATE);
const smokeText = (name) => readFileSync(path.join(ROOT, 'scripts', 'smoke', name), 'utf8');
const SMOKE = smokeText('smoke-release-apply-review-8.sql');
const REVERSE = smokeText('release-apply-review-fixes-8-reverse.sql');
const SIGS = {
  dup: 'public._check_duplicate_receipt_20261213(uuid,text[],bigint,text,uuid,text,text,jsonb)',
  start: 'public._start_job_replay_impl_20261015(uuid,uuid,text)',
  hidden: 'public._activity_row_hidden_from_caller(text,text)',
  billing: 'public._activity_is_billing(text,text)',
  feedTrigger: 'public._activity_feed_from_billing_record()',
  completeBody: 'public._complete_job_replay_impl_20261015(uuid,jsonb,uuid,text)',
  complete: 'public.complete_job(uuid,jsonb,uuid,text)',
  stage: 'public.stage_offline_action(uuid,text,uuid,integer,timestamp with time zone,jsonb,text,timestamp with time zone)',
  visible: 'public._job_visible_to_caller()',
  authorizedNow: 'public._job_action_authorized_now(uuid)',
  canonical: 'public._complete_job_work_canonical(jsonb)',
  workCheck: 'public._complete_job_work_check(jsonb)',
  deliveryNow: 'public._delivery_action_authorized_now(uuid)',
  edit: 'public._edit_prepay_credit_replay_impl_20261015(uuid,bigint,text,text,text,uuid,text)',
  process: 'public.process_offline_action(uuid,text)',
  choice: 'public._cmp_choice(text,jsonb,text)',
  billed: 'public.get_job_billed_customers(uuid)',
  voidPayment: 'public._void_payment_replay_impl_20261015(uuid,text,uuid,text)',
  deletePrepay: 'public._delete_prepay_credit_replay_impl_20261015(uuid,text,uuid,text)',
  label: 'public._apply_label_correction(uuid,jsonb,text,text,text)',
};
const OLD = { dup: '8b8bdbb533516a29701f842f92737a4e', start: 'ed05015351598b428fc58cea215c53c1', hidden: '819dbf02732897fc8799a023b254c8fe',
  billing: 'none', feedTrigger: 'none', completeBody: '86353f999898888cd0bfcc172302f6b7', complete: '841a0b5fc92f5c9245fd3d16fcbca7a8',
  stage: '47e95e851c97a91acef3a3e1196bd2f1', visible: 'none', authorizedNow: 'none', canonical: 'none', workCheck: 'none', deliveryNow: 'none', edit: '4d78fc3bcad1046cfe2bb26610f24270',
  process: '499e9b58a22430b2d657967ec1270699', choice: '3b824226360cc1ff71649c415007efec', billed: '316d0eb63b76ef9a640a70db22b4f40c',
  voidPayment: '9b95839c63cb1d26f3c6d876a7ce7dfc', deletePrepay: '9fb6f352ef7d5d41e21656092198e98b', label: '96e65035c3cff8bf0327686b69d8c8f6' };
const NEW = { dup: '6c8c2e8ddad8ea6eb5e5fed8edf21776', start: '833269ab641feef91bb5be60a91b6351', hidden: 'de72a6298da182991934d9ecbd76c385',
  billing: '4c7b750c10d9ff67a4576986af48578d', feedTrigger: '66c0bca1a0174aba5fa0b5eb2a620bc0', completeBody: 'b96f46e3e15ab6a5955667d1b68f905e',
  complete: '3dee6dec122e07ff0b789abf6f02ac85', stage: '9a4b479ec6dc5833e4adf4bae12357e5', visible: '1ecd2b4b7da59c96bb0773b918bb013f',
  authorizedNow: 'aad1a173925a5eec881c467b0e2b9ff3', canonical: '108aefcc7b180226a529a21447d0da8a', workCheck: 'f9e738c22176b30f1ec10b041a68768b', deliveryNow: 'ba723dfcfa8331f208863d603724a2fd', edit: '81181a0756c347952416b5cbbc7e826b',
  process: '6d6646250fbae1dfe21d519ca289076a', choice: 'd791e395870b5a6075a8b18dbfdc23cb', billed: '25f08d4a89223446bac495ea37446158',
  voidPayment: '798533bfc5dc455eae8e9a4753d71747', deletePrepay: 'cb87a672d825bf750593f32e1050d561', label: '63cf847b865f0109f0bd17b572a6b5f7' };
const PARTS = ['H1', 'G1', 'H2', 'G2', 'H2r', 'G4', 'H3', 'H3s', 'H1n', 'H2p', 'H1e', 'H3p', 'H4r', 'H4c', 'H5d', 'H4', 'H1c', 'H1l', 'H2t', 'H3b', 'R16H3', 'R17', 'R18T', 'R18A', 'R19P', 'R19A', 'R20L', 'R20S', 'R21P', 'R22', 'R23', 'R24', 'R25', 'G3'];

const md5 = (sig) => scalar(`SELECT COALESCE((SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = to_regprocedure('${sig}')), 'none');`);
const state = () => Object.fromEntries(Object.entries(SIGS).map(([k, sig]) => [k, md5(sig)]));
function runSmoke(text, pre = '') {
  const r = psql(pre + text, { allowFailure: true });
  return `${r.stdout}\n${r.stderr}`.match(/ERROR:\s+((?:SMOKE_\w+)[^\n]*)/)?.[1] ?? `${r.stdout}\n${r.stderr}`;
}
const without = (...parts) => parts.reduce((s, p) => s.replace(new RegExp(` {2}-- \\[${p}\\][\\s\\S]*?-- \\[/${p}\\]\\n`), ''), SMOKE);
const only = (...parts) => without(...PARTS.filter((p) => !parts.includes(p)));
let applied = false;
const background = (sql) => new Promise((resolve) => {
  const child = spawn('docker', ['exec', '-i', NAME, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1']);
  let text = '';
  child.stdout.on('data', (x) => { text += x; });
  child.stderr.on('data', (x) => { text += x; });
  child.on('close', (code) => resolve({ code, text }));
  child.stdin.end(sql);
});
async function until(sql, want, label) {
  for (let i = 0; i < 100; i += 1) {
    if (scalar(sql) === want) return;
    await new Promise((r) => { setTimeout(r, 100); });
  }
  throw new Error(`timed out waiting for ${label}`);
}
/**
 * Two real sessions (round 15 H1): an admin's void or prepay delete waits for the customer's receipt lock while someone
 * else demotes that admin. Returns whether the demotion got in during the wait and whether the write was saved.
 */
async function demotedWhileWaiting(kind) {
  const [admin, cust, key] = [1, 2, 3].map(() => scalar('SELECT gen_random_uuid();'));
  const as = (sql) => `BEGIN; SELECT set_config('request.jwt.claim.sub', '${admin}', true), set_config('request.jwt.claims', '{"sub":"${admin}","role":"authenticated"}', true);
    SET LOCAL ROLE authenticated; ${sql} COMMIT;`;
  psql(`INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES ('${admin}', '${admin}@example.invalid', '{"full_name":"[R15] Admin ${admin}","role":"admin"}'::jsonb);
    INSERT INTO public.customers (id, farm_name, is_active) VALUES ('${cust}', '[R15] Invented farm ${cust}', true);`);
  psql(as(kind === 'void'
    ? `SELECT public.allocate_payment('${cust}', 40000, 'check', NULL, 'R15-${cust}', NULL, 'smoke', '[]'::jsonb, '${admin}', gen_random_uuid()::text);`
    : `SELECT public.create_prepay_check_splits('${cust}', 'R15-${cust}', '[{"label":"A","amount_cents":40000}]'::jsonb, '${admin}', gen_random_uuid()::text, 40000);`));
  const target = scalar(kind === 'void' ? `SELECT id FROM public.allocation_sets WHERE customer_id = '${cust}';`
    : `SELECT id FROM public.prepay_credits WHERE customer_id = '${cust}';`);
  const held = background(`BEGIN; SET LOCAL application_name = 'r15-holder'; SELECT pg_advisory_xact_lock(hashtextextended('crx.receipt_customer:${cust}', 0)); SELECT pg_sleep(60); COMMIT;`);
  await until("SELECT count(*) FROM pg_stat_activity WHERE application_name = 'r15-holder' AND wait_event = 'PgSleep';", '1', 'the receipt lock holder');
  const write = background(`SET application_name = 'r15-writer'; ${as(kind === 'void' ? `SELECT public.void_payment('${target}', 'smoke', '${admin}', '${key}');`
    : `SELECT public.delete_prepay_credit('${target}', 'smoke', '${admin}', '${key}');`)}`);
  await until("SELECT count(*) FROM pg_stat_activity WHERE application_name = 'r15-writer' AND wait_event_type = 'Lock';", '1', 'the waiting write');
  const demote = psql(`BEGIN; SET LOCAL lock_timeout = '1s'; SET LOCAL session_replication_role = replica;
    UPDATE public.profiles SET role = 'office' WHERE id = '${admin}'; COMMIT;`, { allowFailure: true });
  if (demote.status !== 0) assert.match(demote.stderr, /lock timeout/);
  scalar("SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE application_name = 'r15-holder';");
  await held;
  const saved = await write;
  assert.equal(saved.code, 0, saved.text);
  return { demotedDuringWait: demote.status === 0, saved: saved.text.includes('"success": true') };
}
const H1_RED = /SMOKE_FAIL: a REPEATABLE READ transaction saved a payment \(H1\)/;

try {
  if (process.env.RAR8_PROOF_REUSE !== '1') { buildContainer({ stopBefore: CANDIDATE }); seedUsers(); }
  assert.deepEqual(state(), OLD, 'the database is not at the pre-candidate state');

  // ---- BEFORE
  assert.match(runSmoke(SMOKE), H1_RED);
  assert.match(runSmoke(only('G1', 'H2')), /SMOKE_FAIL: two identical warnings carry the same Record Anyway token \(H2\): admin/);
  assert.match(runSmoke(only('H2r')), /SMOKE_FAIL: a returned check gave a sales rep no warning \(H2r\)/);
  assert.match(runSmoke(only('G1', 'H3')), /SMOKE_FAIL: a sales_rep inserted a billing payment_returned activity entry \(H3\)/);
  assert.match(runSmoke(only('G1', 'H3').replace(/\(v_rep, 'payment_returned'[\s\S]*?\(office_id, 'prepay_refunded_outside', NULL, false\),\n/, '')),
    /SMOKE_FAIL: a admin inserted a billing apply_write_off activity entry \(H3\)/);
  assert.match(runSmoke(only('G1', 'H3s')), /SMOKE_FAIL: the database did not write exactly one apply_write_off entry by admin \(H3s\)/);
  assert.match(runSmoke(only('H4')), /SMOKE_FAIL: start office missing told something else \(H4\): Job not found/);
  const h4 = (label) => only('H4').replace(/\('start office missing'[\s\S]*?\) t\(label/, (m) => m.split('\n').filter((l) => !/^\s*\('/.test(l) || l.includes(`'${label}'`)).join('\n').replace(/,(\s*\) t\(label)$/, '$1'));
  assert.match(runSmoke(h4('complete applicator missing')), /SMOKE_FAIL: complete applicator missing told something else \(H4\): Job not found/);
  assert.match(runSmoke(h4('complete other applicator batch')), /SMOKE_FAIL: complete other applicator batch told something else \(H4\): BATCH_JOB_COMPLETION_FORBIDDEN/);
  assert.match(runSmoke(h4('stage office missing')), /SMOKE_FAIL: offline staging told stage office missing something else \(H4\): TARGET_NOT_FOUND/);
  assert.match(runSmoke(h4('start assigned applicator batch')), /SMOKE_FAIL: start assigned applicator batch told something else \(H4\): BATCH_JOB_START_FORBIDDEN/);
  assert.match(runSmoke(only('H1e')), /SMOKE_FAIL: the edit lookup answered a caller who is not an admin \(H1e\): sales_rep/);
  assert.match(runSmoke(only('H3p')), /SMOKE_FAIL: offline processing told an applicator who lost the job something else \(H3p\): TARGET_STATE_CONFLICT/);
  assert.match(runSmoke(only('H1n')), /SMOKE_FAIL: a check with no number did not write exactly one entry \(H1n\)/);
  assert.match(runSmoke(only('H2p')), /SMOKE_FAIL: the post-lock role read let applicator save a allocate_payment receipt \(H2p\)/);
  assert.match(runSmoke(only('H2p').replace(/\('allocate_payment', v_admin, true\)[\s\S]*?\) t\(kind, uid, ok\)/, "('allocate_payment', v_admin, true)) t(kind, uid, ok)")),
    /SMOKE_FAIL: an Office user deactivated during the wait still saved a payment \(H2p\)/);
  assert.match(runSmoke(only('H3p').replace(/  RESET ROLE;\n  v_text := \(SELECT updated_at::text FROM public\.jobs WHERE id = j_ok_office\);[\s\S]*?(  -- Round 12 H3:)/, '$1')),
    /SMOKE_FAIL: offline processing told applicator something else for a batch job \(H3p\): TARGET_STATE_CONFLICT/);
  assert.match(runSmoke(only('H4r')), /SMOKE_FAIL: a receipt whose completion is saved did not return it \(H4r\): \{"status": "needs_review"/);
  assert.match(runSmoke(h4('stage assigned applicator batch')), /SMOKE_FAIL: offline staging told stage assigned applicator batch something else \(H4\): <NULL>/);
  assert.match(runSmoke(h4('stage rep not owner missing')), /SMOKE_FAIL: offline staging told stage rep not owner missing something else \(H4\): TARGET_NOT_FOUND/);
  assert.match(runSmoke(h4('complete office scheduled')), /SMOKE_FAIL: complete office scheduled told something else \(H4\): Job must be in_progress before completion\. Current status: scheduled/);
  assert.match(runSmoke(h4('complete office completed')), /SMOKE_FAIL: complete office completed told something else \(H4\): Job must be in_progress before completion\. Current status: completed/);
  assert.match(runSmoke(h4('complete assigned applicator scheduled')), /SMOKE_FAIL: complete assigned applicator scheduled told something else \(H4\): Job must be in_progress before completion\. Current status: scheduled/);
  assert.match(runSmoke(only('H4c')), /SMOKE_FAIL: a completion saved online under the staged key was not this receipt's result \(H4c\): \{"status": "needs_review"/);
  assert.match(runSmoke(only('H5d')), /SMOKE_FAIL: offline staging told the applicator missing delivery case something else \(H5d\): TARGET_NOT_FOUND/);
  assert.match(runSmoke(only('H5d').replace(/  FOR c IN SELECT \* FROM \(VALUES \('applicator missing'[\s\S]*?  END LOOP;\n/, '')),
    /SMOKE_FAIL: offline processing told a driver who lost the changed delivery something else \(H5d\): TARGET_STATE_CONFLICT/);
  assert.match(runSmoke(only('H1c')), /SMOKE_FAIL: a demoted admin got through a comparison choice save \(H1c\)/);
  assert.match(runSmoke(only('H1l')), /SMOKE_FAIL: the label correction writer did not read the admin role again \(H1l\): CHEMISTRY_EMPTY/);
  for (const kind of ['void', 'delete']) {
    assert.deepEqual(await demotedWhileWaiting(kind), { demotedDuringWait: true, saved: true }, `${kind} before`);
  }
  console.log('[rar8] BEFORE race (round 15): an admin demoted while their payment void or prepay delete waits for the receipt lock still completes it; the label writer never reads the role again (H1l)');
  assert.match(runSmoke(only('H3b')), /SMOKE_FAIL: billed customers told office missing something else \(H3b\): P0002/);
  console.log('[rar8] BEFORE smoke (round 15): an admin demoted while a Brand vs Generic choice waited still saves it (H1c); billed customers tells Office a job does not exist (H3b)');
  console.log('[rar8] BEFORE smoke (round 13b): offline staging tells an applicator TARGET_NOT_FOUND for a missing delivery; offline processing tells a driver who lost the delivery TARGET_STATE_CONFLICT once it changed (H5d)');
  console.log('[rar8] BEFORE smoke (round 13): Complete tells Office its at-completion job is scheduled or completed and the assigned applicator that it is scheduled (H4); a completion saved online under the staged key, with the phone\'s field order and decimal strings, sends the receipt to review (H4c)');
  console.log('[rar8] BEFORE smoke (round 12): a Prepay Credits check with no number gets no entry (H1n); the lookup never re-reads the role, so an applicator and a deactivated Office user pass it (H2p); offline processing tells an applicator TARGET_STATE_CONFLICT for a job turned batch (H3p); a receipt whose completion is already saved goes to needs_review (H4r); offline staging receives the assigned applicator\'s batch job and tells a rep who does not own the job TARGET_NOT_FOUND (H4)');
  console.log('[rar8] BEFORE smoke (round 11): the Prepay Credits edit lookup returns no count for a sales rep (H1e); Start tells the assigned applicator BATCH_JOB_START_FORBIDDEN (H4); offline processing tells an applicator who lost the job TARGET_STATE_CONFLICT (H3p)');
  assert.match(runSmoke(only('G1', 'G2', 'G3', 'G4')), /SMOKE_PASS_ROLLBACK/, 'G1-G4 legitimate paths work before the fix');
  console.log('[rar8] BEFORE smoke: H1 a REPEATABLE READ transaction saves a payment; H2 two identical duplicate warnings carry the same token; H2r a returned check gives a sales rep no warning; H3 a sales rep inserts a forged payment_returned entry and an admin an apply_write_off entry by hand; H3s a manual write-off writes no feed entry; H4 Start tells Office "Job not found", Complete tells an applicator "Job not found" and an unassigned applicator BATCH_JOB_COMPLETION_FORBIDDEN, offline staging tells Office TARGET_NOT_FOUND; G1 READ COMMITTED payment and Prepay Credits check, G2 Record Anyway with a fresh token, G3 admin/Office Start and G4 admin re-recording a returned check work');

  // ---- APPLY
  const auto = psql(readFileSync(FILE, 'utf8'), { allowFailure: true });
  assert.match(`${auto.stdout}${auto.stderr}`, /RELEASE_APPLY_REVIEW_8_PREFLIGHT: run as one transaction/);
  assert.deepEqual(state(), OLD, 'the refused autocommit run changed something');
  for (const [label, pre, refusal] of [
    ['a fourth caller of the lookup', `CREATE FUNCTION public.r8_caller() RETURNS jsonb LANGUAGE sql SECURITY DEFINER
      SET search_path = public, pg_temp AS $$ SELECT public._check_duplicate_receipt_20261213(NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL) $$;`,
      /RELEASE_APPLY_REVIEW_8_PREFLIGHT: duplicate lookup callers are not the three reviewed: .*r8_caller/],
    ['a second feed insert policy', 'CREATE POLICY r8_extra ON public.activity_feed FOR INSERT TO authenticated WITH CHECK (true);',
      /RELEASE_APPLY_REVIEW_8_PREFLIGHT: activity_feed insert policy, row security or billing records are not the ones reviewed/],
    ['FORCE ROW LEVEL SECURITY on the feed', 'ALTER TABLE public.activity_feed FORCE ROW LEVEL SECURITY;',
      /RELEASE_APPLY_REVIEW_8_PREFLIGHT: activity_feed insert policy, row security or billing records are not the ones reviewed/],
    ['a third write-off kind', "ALTER TABLE public.write_offs DROP CONSTRAINT write_offs_kind_check, ADD CONSTRAINT write_offs_kind_check CHECK (kind IN ('write_off', 'early_pay_discount', 'r8_other'));",
      /RELEASE_APPLY_REVIEW_8_PREFLIGHT: activity_feed insert policy, row security or billing records are not the ones reviewed/],
    ['anon INSERT on the audit log', 'GRANT INSERT ON public.financial_audit_log TO anon;',
      /RELEASE_APPLY_REVIEW_8_PREFLIGHT: these roles can insert billing records directly: anon:public.financial_audit_log/],
    ['a custom role inserting prepay applications', 'CREATE ROLE r8_writer NOLOGIN; GRANT INSERT (invoice_id) ON public.prepay_applications TO r8_writer;',
      /RELEASE_APPLY_REVIEW_8_PREFLIGHT: these roles can insert billing records directly: r8_writer:public.prepay_applications/],
    ['a drifted offline staging body', "ALTER FUNCTION public.stage_offline_action(uuid,text,uuid,integer,timestamptz,jsonb,text,timestamptz) SET search_path = public;",
      /RELEASE_APPLY_REVIEW_8_PREFLIGHT: body, owner, search_path or grants wrong for: public.stage_offline_action/],
    ['a second caller of the private Complete body', `CREATE FUNCTION public.r8_complete() RETURNS jsonb LANGUAGE sql SECURITY DEFINER
      SET search_path = public, pg_temp AS $$ SELECT public._complete_job_replay_impl_20261015(NULL, NULL, NULL, NULL) $$;`,
      /RELEASE_APPLY_REVIEW_8_PREFLIGHT: unexpected callers of the private Start or Complete body: .*r8_complete/],
    ['Office can read jobs', 'CREATE POLICY r8_office ON public.jobs FOR SELECT TO authenticated USING (public.is_office());',
      /RELEASE_APPLY_REVIEW_8_PREFLIGHT: jobs read policy is not the one reviewed/],
    ['a drifted Start body', `CREATE OR REPLACE FUNCTION public._start_job_replay_impl_20261015(p_job_id uuid, p_performed_by uuid, p_idempotency_key text DEFAULT NULL::text)
      RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$ SELECT NULL::jsonb $$;`,
      /RELEASE_APPLY_REVIEW_8_PREFLIGHT: body, owner, search_path or grants wrong for: public._start_job_replay_impl_20261015/],
  ]) {
    const bad = psql(`BEGIN;\n${pre}\n${readFileSync(FILE, 'utf8')}\nROLLBACK;`, { allowFailure: true });
    assert.match(`${bad.stdout}${bad.stderr}`, refusal, label);
  }
  // Rounds 18-19 H1/H2: completion receipts the earlier stager left pending, one without field_acres (its acres may have
  // been an explicit null it dropped) and one with acres it normalized and a negative volume; and a delivery receipt.
  const [legacyNoAcres, legacyAcres, legacyDelivery] = [1, 2, 3].map(() => scalar('SELECT gen_random_uuid();'));
  psql(`SET session_replication_role = replica;
    INSERT INTO public.offline_action_receipts (client_action_id, actor_id, operation, entity_id, schema_version, client_created_at,
      entity_snapshot_at, request_payload, idempotency_key)
    VALUES ('${legacyNoAcres}', (SELECT id FROM public.profiles LIMIT 1), 'complete_job', gen_random_uuid(), 1, now(), now(), '{"notes": "[R18] legacy"}', 'r18-${legacyNoAcres}'),
           ('${legacyAcres}', (SELECT id FROM public.profiles LIMIT 1), 'complete_job', gen_random_uuid(), 1, now(), now(), '{"field_acres": [], "actual_gallons_applied": -5}', 'r18-${legacyAcres}'),
           ('${legacyDelivery}', (SELECT id FROM public.profiles LIMIT 1), 'complete_delivery', gen_random_uuid(), 1, now(), now(), '{}', 'r18-${legacyDelivery}');`);
  const result = applyAsOneMessage(FILE, { allowFailure: true });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  applied = true;
  assert.deepEqual(state(), NEW);
  const receiptWrites = `SELECT string_agg(r || ':' || has_table_privilege(r, 'public.offline_action_receipts', 'INSERT')
      || has_table_privilege(r, 'public.offline_action_receipts', 'UPDATE') || has_table_privilege(r, 'public.offline_action_receipts', 'DELETE')
      || has_any_column_privilege(r, 'public.offline_action_receipts', 'INSERT, UPDATE') || has_table_privilege(r, 'public.offline_action_receipts', 'SELECT'), ' ' ORDER BY r)
    FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r;`;
  assert.equal(scalar(receiptWrites), 'anon:falsefalsefalsefalsefalse authenticated:falsefalsefalsefalsefalse service_role:falsefalsefalsefalsetrue',
    'round 23 H2: only the owner writes offline receipts, service_role still reads them');
  assert.equal(scalar(`SELECT has_table_privilege('service_role', 'public.job_applied_info', 'SELECT')::text
      || has_table_privilege('service_role', 'public.job_applied_info', 'INSERT, UPDATE, DELETE, TRUNCATE')
      || has_table_privilege('anon', 'public.job_applied_info', 'INSERT, UPDATE, DELETE, TRUNCATE');`), 'truefalsefalse',
    'round 25b: service_role keeps SELECT on job_applied_info and no longer writes it; anon cannot write it');
  console.log('[rar8] APPLY (round 25b): service_role reads job_applied_info but cannot INSERT, UPDATE, DELETE or TRUNCATE it; anon cannot write it');
  assert.equal(scalar(`SELECT count(*)::text FROM unnest(ARRAY['public.allocation_sets', 'public.invoice_line_allocations', 'public.order_line_allocations', 'public.prepay_credits', 'public.prepay_applications', 'public.write_offs', 'public.application_records', 'public.application_record_fields']::regclass[]) AS t(rel), unnest(ARRAY['service_role', 'anon']) AS r(role) WHERE has_table_privilege(r.role, t.rel, 'INSERT, UPDATE, DELETE, TRUNCATE');`), '0',
    'round 26: service_role and anon cannot write the eight money and filed-acreage tables');
  assert.equal(scalar(`SELECT bool_and(has_table_privilege('service_role', t, 'SELECT'))::text FROM unnest(ARRAY['public.allocation_sets', 'public.invoice_line_allocations', 'public.order_line_allocations', 'public.prepay_credits', 'public.prepay_applications', 'public.write_offs', 'public.application_records', 'public.application_record_fields']::regclass[]) AS t;`), 'true',
    'round 26: service_role still reads the eight money and filed-acreage tables');
  console.log('[rar8] APPLY (round 26): service_role reads allocation_sets, invoice_line_allocations, order_line_allocations, prepay_credits, prepay_applications, write_offs, application_records and application_record_fields but cannot write them');
  console.log('[rar8] APPLY (round 23 H2): anon, authenticated and service_role have no INSERT, UPDATE or DELETE (table or column) on offline_action_receipts; service_role keeps SELECT');
  assert.equal(scalar(`SELECT string_agg(r || ':' || has_table_privilege(r, 'public.offline_action_receipts', 'INSERT, UPDATE, DELETE, TRUNCATE')::text, ' ' ORDER BY r)
    FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r;`), 'anon:false authenticated:false service_role:false');
  assert.equal(scalar(`SELECT string_agg(operation || ':' || status || ':' || COALESCE(failure_code, '-') || ':' || COALESCE(failure_summary, '-'), ' | '
      ORDER BY client_action_id = '${legacyDelivery}', client_action_id = '${legacyAcres}')
    FROM public.offline_action_receipts WHERE client_action_id IN ('${legacyNoAcres}', '${legacyAcres}', '${legacyDelivery}');`),
  ['complete_job', 'complete_job'].map((op) => `${op}:needs_review:PAYLOAD_INVALID:Saved offline before v0.5.0. Check the acres sprayed, times and gallons before completing this job.`)
    .concat('complete_delivery:received:-:-').join(' | '),
  'rounds 18-19 H1/H2: every pending legacy completion goes to Office review, a delivery receipt stays');
  psql(`DELETE FROM public.offline_action_receipts WHERE client_action_id IN ('${legacyNoAcres}', '${legacyAcres}', '${legacyDelivery}');`);
  console.log('[rar8] APPLY (rounds 18-19 H1/H2): every completion receipt the earlier stager left pending (with or without field_acres) goes to Office review (PAYLOAD_INVALID) at apply; a pending delivery receipt stays received');
  const again = applyAsOneMessage(FILE, { allowFailure: true });
  assert.notEqual(again.status, 0);
  assert.match(`${again.stdout}${again.stderr}`, /RELEASE_APPLY_REVIEW_8_PREFLIGHT: already applied/);
  console.log('[rar8] APPLY: refused in autocommit, with a fourth duplicate-lookup caller, a second feed insert policy, FORCE ROW LEVEL SECURITY on the feed, a third write-off kind, anon INSERT on the audit log, a custom role inserting prepay applications, a drifted offline staging body, a second caller of the private Complete body, an Office jobs read policy and a drifted Start body; applied as one message, a second apply refused (already applied)');

  // ---- AFTER
  assert.match(runSmoke(SMOKE), /SMOKE_PASS_ROLLBACK: release apply review 8/);
  console.log('[rar8] AFTER smoke passes: H1 REPEATABLE READ and SERIALIZABLE payment and Prepay Credits check refused RECEIPT_NEEDS_READ_COMMITTED, nothing saved; H2 identical warnings (admin and redacted rep) carry different tokens, a stale token is refused; H2r a returned check still warns a sales rep (redacted) while G4 admin re-records it; H3 every client billing entry is refused for rep, Office and admin (the four the screens wrote included), a rep still logs an ordinary entry; H3s the database writes exactly one entry, as the actor and with the screens\' text, for a manual write-off, a prepay apply by admin and by Office, a Prepay Credits check and a return credit, none for an early-pay discount, and an admin cannot insert a write-off directly; H1e the edit lookup gives an admin the unredacted count and refuses a rep or no profile (RECEIPT_NOT_AUTHORIZED), an edit into another check\'s number is refused and a fresh number saves; H3p an applicator who lost the job, and an applicator or Office whose job turned batch or is gone, get NOT_AUTHORIZED from offline processing; H1n a check with no number saves with one entry ("Prepay check (no number)"), a check record with no number, total or split count and records with no actor commit; H2p the lookup re-reads the role after the locks (each writer\'s roles; a deactivated Office user refused RECEIPT_NOT_AUTHORIZED); H5d offline staging gives an applicator and an unassigned driver NOT_AUTHORIZED for a missing delivery and for one not theirs (admin keeps TARGET_NOT_FOUND), offline processing gives a driver who lost the delivery NOT_AUTHORIZED whether or not it changed, and the assigned driver still reaches complete_delivery; H4c the lost-reply path with fields out of order and decimal strings (stage, complete online under the same key, process) returns the saved completion, a receipt in the earlier fingerprint form still replays online and at staging, and Office completes a live at-completion job in progress; H4 Complete gives Office and the assigned applicator the common refusal for a scheduled or completed job while an admin keeps the status message; H4r a receipt whose exact completion is saved returns it twice, status succeeded, while other work or an expired completion is not taken; H4 the assigned applicator gets the common refusal on a batch job; offline staging gives the assigned applicator\'s batch job and a rep who does not own the job (missing, batch, other job) NOT_AUTHORIZED; H4 Start, Complete and offline staging give Office and applicators one refusal for missing, hidden and batch jobs, admin keeps BATCH_JOB_*_FORBIDDEN and TARGET_NOT_FOUND; G1-G4 pass');
  for (const kind of ['void', 'delete']) {
    assert.deepEqual(await demotedWhileWaiting(kind), { demotedDuringWait: false, saved: true }, `${kind} after`);
  }
  console.log('[rar8] AFTER race: the demotion waits until the payment void or prepay delete has committed');
  console.log('[rar8] AFTER (round 25, 18 Dec) release review round 12 H2, in the AFTER smoke: on completed, invoiced and cancelled jobs the selling rep, the crew applicator and an admin update 0 job_applied_info rows (start, gallons and wind unchanged) and are refused a new row (42501); pre-completion writes (R23, R24) and Complete still work');
  console.log('[rar8] AFTER (round 24, 18 Dec) release review round 11, in the AFTER smoke: H1 the selling rep is refused (42501) adding job_applied_info on their own batch job and still adds it on their at-completion job; H2 an admin\'s direct start-time correction after staging advances the job version, so the offline completion goes to needs_review with no record, while a print-only update keeps the version and the other completion succeeds; H3 another actor reusing the applicator\'s receipt key or its id gets the identical P0001 OFFLINE_STAGE_CONFLICT, and the applicator\'s own retry returns their receipt');
  console.log('[rar8] AFTER (round 23, 18 Dec) release review round 10, in the AFTER smoke: H1 an unrelated active sales rep is refused adding job_applied_info (42501) and changes 0 rows; the selling rep saves the start, the crew applicator and an admin still write, Start keeps the saved start and the legal record is dated 2026-12-01; H2 service_role is refused an UPDATE of offline receipts (42501), an offline completion stages (received, staged_version 1) and processes (succeeded, rate 1.6 filed); H3 NaN, Infinity and -Infinity rates are refused on quote_items and job_chemicals, a direct-quantity booking (8 Gal, no rate) schedules and completes with 8 Gal and a blank rate, an older NaN booking rate makes the scheduler refuse with no job made, an older NaN job rate is refused by Complete (JOB_RATE_INVALID, nothing written) and goes to Office review offline (PAYLOAD_INVALID)');
  console.log('[rar8] AFTER (round 22, 18 Dec) round 8 H1, in the AFTER smoke: on a booking-backed 0-acre plan with an 8 Gal line, typed 0 and acres not sent are refused (NOTHING_SPRAYED) with the job in progress, no record and stock unchanged, and offline go to Office review; 5 acres completes, draws 8 Gal (stock 100 to 92) with sprayed_revision 1 and 5 acres on the record; a 0-acre plan with no product completes with 0 acres as before');
  console.log('[rar8] AFTER (round 21, 18 Dec) privileges, in the AFTER smoke: the job applicator\'s direct job_applied_info writes of -5, NaN or Infinity gallons and infinite start or end are refused, 12.5, blank and real times save; the legal record refuses -1, NaN and Infinity volume and an infinite date');
  console.log('[rar8] AFTER (round 20, 18 Dec) H1, round 7, in the AFTER smoke: a completion receipt inserted after the apply without staged_version (field_acres omitted, snapshot matching) goes to Office review (PAYLOAD_INVALID) and the job stays in progress; receipts from the new stager carry staged_version 1; a completion with no start time is dated by the stored start; a stored infinite start is refused (APPLIED_TIME_INVALID)');
  console.log('[rar8] AFTER (round 19, 18 Dec) H2, H3, in the AFTER smoke: a pending receipt whose stored work has -5 gallons is not answered by a saved result and goes to Office review (PAYLOAD_INVALID); master field, record field and record total and planned acres of -1, NaN or Infinity are refused by their checks, 0 and 7.5 save; Complete refuses (FIELD_ACRES_INVALID) a job field at NaN, a master field at NaN and a job total of -3');
  console.log('[rar8] AFTER (round 18, 18 Dec) H3, H5, in the AFTER smoke: infinite and unreadable start or end times are refused online and at staging (APPLIED_TIME_INVALID) and a real start dates the legal record; quote line, job field and job acres of -1, NaN or Infinity are refused by their checks, blank, 0 and 13.33 save');
  console.log('[rar8] AFTER (round 17, 18 Dec) H1, H2, in the AFTER smoke: "-0" acres are refused (FIELD_ACRES_INVALID) on a retry of a 0-acre completion and at staging, "0.00", ".0" and 0 replay it; negative, NaN, Infinity and non-numeric volume are refused online and negative at staging (APPLIED_VOLUME_INVALID); omitted, 0 and 12.5 gallons complete online and offline with matching job_applied_info and application_records.total_volume');
  console.log('[rar8] AFTER (round 16, 18 Dec) H3, in the AFTER smoke: the canonical completion form keeps an explicit null field_acres, so under the key of a completion saved with omitted (planned) acres an online retry and offline staging are refused (FIELD_ACRES_INVALID since round 17) and offline staging and processing do not record it as succeeded');
  console.log('[rar8] AFTER (round 15, 18 Dec) H4, in the AFTER smoke: a return closed at $0 reads "closed at $0: no credit issued", a credit-memo return "Credit issued"');
  for (const [name, pre] of [['smoke-release-apply-review-7.sql', ''], ['smoke-release-apply-review-5.sql', ''],
    ['smoke-release-apply-review-4.sql', ''], ['smoke-release-apply-review-3.sql', ''], ['smoke-release-apply-review-2.sql', ''],
    ['smoke-check-receipt-scope.sql', ''], ['smoke-payment-method-required.sql', ''], ['smoke-office-start-job-batch-path.sql', ''],
    ['smoke-offline-action-receipts.sql', ''], ['smoke-field-job-authority.sql', "SET crx.smoke_seller_draft = 'on';\n"]]) {
    assert.match(runSmoke(smokeText(name), pre), /SMOKE_PASS_ROLLBACK/, name);
  }
  console.log('[rar8] AFTER: release-apply-review-7, -5, -4, -3, -2, check-receipt-scope, payment-method-required, office-start-job-batch-path, offline-action-receipts and field-job-authority (Start, Complete) still pass');

  // ---- ROLLBACK
  const reversed = psql(`BEGIN;\n${REVERSE}\nCOMMIT;`, { allowFailure: true });
  assert.equal(reversed.status, 0, reversed.stderr);
  applied = false;
  assert.deepEqual(state(), OLD, 'the reverse restores the exact earlier bodies and drops the classifier');
  assert.equal(scalar(`SELECT has_table_privilege('service_role', 'public.offline_action_receipts', 'INSERT, UPDATE, DELETE, TRUNCATE')::text
      || (SELECT count(*) FROM pg_policy WHERE polrelid = 'public.job_applied_info'::regclass AND pg_get_expr(polwithcheck, polrelid) ~ 'is_sales_rep\\(\\)')
      || (SELECT count(*) FROM pg_constraint WHERE conname IN ('quote_items_actual_rate_finite_chk', 'job_chemicals_rate_per_acre_finite_chk'));`), 'true20',
    'round 23: the reverse gives service_role its receipt writes back, restores both rep policies and drops the rate checks');
  assert.equal(scalar(`SELECT has_table_privilege('service_role', 'public.job_applied_info', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')::text;`), 'true',
    'round 25b: the reverse gives service_role its job_applied_info writes back');
  assert.equal(scalar(`SELECT bool_and(has_table_privilege('service_role', t, 'INSERT, UPDATE, DELETE, TRUNCATE'))::text FROM unnest(ARRAY['public.allocation_sets', 'public.invoice_line_allocations', 'public.order_line_allocations', 'public.prepay_credits', 'public.prepay_applications', 'public.write_offs', 'public.application_records', 'public.application_record_fields']::regclass[]) AS t;`), 'true',
    'round 26: the reverse gives service_role its money-table writes back');
  assert.equal(scalar(`SELECT count(*) FROM supabase_migrations.schema_migrations WHERE version = '${CANDIDATE.slice(0, 14)}';`), '0',
    'the reverse removes the ledger row');
  assert.match(runSmoke(SMOKE), H1_RED);
  const reverseAuto = psql(REVERSE, { allowFailure: true });
  assert.match(`${reverseAuto.stdout}${reverseAuto.stderr}`, /RELEASE_APPLY_REVIEW_8_REVERSE_PREFLIGHT: run as one transaction/);
  const reverseAgain = psql(`BEGIN;\n${REVERSE}\nCOMMIT;`, { allowFailure: true });
  assert.notEqual(reverseAgain.status, 0);
  assert.match(reverseAgain.stderr, /RELEASE_APPLY_REVIEW_8_REVERSE_PREFLIGHT/);
  console.log('[rar8] ROLLBACK: earlier bodies (md5) and activity_insert restored, triggers and helpers dropped, write_offs INSERT back for authenticated, ledger row removed, H1 is back; the reverse refuses autocommit and a second run');
  console.log('RELEASE_APPLY_REVIEW_FIXES_8_PROOF_PASS');
} finally {
  if (applied) {
    const back = psql(`BEGIN;\n${REVERSE}\nCOMMIT;`, { allowFailure: true });
    console.error(`[rar8] a step failed after apply; reverse ${back.status === 0 ? 'ran' : `failed: ${back.stderr}`}`);
  }
  if (process.env.KEEP_CONTAINER !== '1') removeContainer();
}
