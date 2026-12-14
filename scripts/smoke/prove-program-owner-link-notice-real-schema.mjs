#!/usr/bin/env node
/**
 * Real-schema proof for 20270423234000_program_owner_link_notice.sql (Mason, 3 Dec: notify the program's owner, no approval;
 * Taha, 9 Dec "A A": owner = the program quote's creator, notify only the owner; "2819 A": a short notice if their Jobs
 * page is off).
 *
 * Builds the production baseline plus every post-baseline migration before the file in a network-disabled PostgreSQL
 * container (scripts/smoke/undo-paths/harness.mjs) and seeds the harness users. Then:
 *   Before: the #2819 smoke passes; the owner-notice smoke fails (no notice is sent today: red first).
 *   Safety: drift refused with nothing changed, under plain psql (a setting, search_path, the owner's EXECUTE, an extra
 *           overload, a missing function, a CHECK on notifications, the reserving policy already there, a missing
 *           notifications column); a stale same-named temp helper cannot decide; second apply refused.
 *   After:  a notice that cannot be written (a CHECK added after the apply) leaves the link saved and logs the failure;
 *           the body is the old one plus only the notice block; owner, SECURITY DEFINER, volatility, search_path and grants
 *           kept; the reserving insert policy is in place; both smokes pass (scripts/smoke/smoke-program-owner-link-notice.sql
 *           signs in as rep B, rep A and an admin, and a rep's own 'payer_program_link' insert is refused).
 *   Rollback: scripts/smoke/program-owner-link-notice-reverse.sql restores the old body exactly and drops the policy; the
 *           #2819 smoke still passes and the notice smoke fails again; a second rollback is refused; the forward file then re-applies under plain psql.
 *
 * Run: node scripts/smoke/prove-program-owner-link-notice-real-schema.mjs   (needs Docker; never touches live)
 * Prints PROGRAM_OWNER_NOTICE_PROOF_PASS on success. CRX_PROVER_KEEP_CONTAINER=1 keeps the container;
 * UNDO_PATHS_CONTAINER=crx-undo-paths-<x> PROGRAM_OWNER_NOTICE_REUSE=1 reuses one built up to (not including) the file.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { buildContainer, removeContainer, seedUsers, ROOT, NAME, docker, scalar, applyAsOneMessage } from './undo-paths/harness.mjs';

const CANDIDATE = '20270423234000_program_owner_link_notice.sql';
const FILE = path.join(ROOT, 'supabase', 'migrations', CANDIDATE);
const BASE = path.join(ROOT, 'supabase', 'migrations', '20270410160000_job_payer_program_links.sql');
const REVERSE = path.join(ROOT, 'scripts', 'smoke', 'program-owner-link-notice-reverse.sql');
const OLD_SMOKE = path.join(ROOT, 'scripts', 'smoke', 'smoke-job-payer-program-links.sql');
const NOTICE_SMOKE = path.join(ROOT, 'scripts', 'smoke', 'smoke-program-owner-link-notice.sql');
const SIG = 'public.set_job_payer_program_link(uuid,uuid,uuid,uuid,uuid,text)';
const lf = (f) => readFileSync(f, 'utf8').replaceAll('\r\n', '\n');
const run = (sql, flags = []) => docker(['exec', '-i', NAME, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1', ...flags, '-f', '-'], { input: sql, allowFailure: true });
// Plain psql: no ON_ERROR_STOP and no -1, so a statement that errors does not stop the ones after it.
const runPlain = (sql) => docker(['exec', '-i', NAME, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-f', '-'], { input: sql, allowFailure: true });
// Step 1 of the notice smoke when no notice is sent and nothing is logged (the link still saves).
const NO_NOTICE = /SMOKE_FAIL step 1: expected exactly 1 notice in total, found 0, link saved 1, failed notices logged 0(?!\d)/;
const PINS = [...readFileSync(FILE, 'utf8').matchAll(/IS DISTINCT FROM '([0-9a-f]{32})'/g)].map((m) => m[1]);

const smoke = (file) => {
  const r = run(lf(file), ['-1']);
  return /ERROR:\s+SMOKE_PASS_ROLLBACK\n/.test(r.stderr) && !/SMOKE_FAIL/.test(r.stderr) ? 'PASS' : `FAIL ${r.stderr.trim().split('\n').find((l) => /ERROR/.test(l)) ?? r.stderr.trim()}`;
};
const body = () => scalar(`SELECT translate(encode(convert_to(replace(prosrc, chr(13) || chr(10), chr(10)), 'UTF8'), 'base64'), chr(10), '') FROM pg_proc WHERE oid = pg_catalog.to_regprocedure('${SIG}');`);
// The reserving policy (only the function writes 'payer_program_link' notices): its name, kind, command, roles and check.
const policy = () => scalar(`SELECT COALESCE((SELECT pol.polname || '|' || pol.polpermissive::text || '|' || pol.polcmd::text || '|'
  || (SELECT string_agg(r::regrole::text, ',') FROM unnest(pol.polroles) r) || '|' || pg_get_expr(pol.polwithcheck, pol.polrelid)
  FROM pg_policy pol WHERE pol.polrelid = 'public.notifications'::regclass AND pol.polname = 'notifications_payer_program_link_workflow_only'), '<none>');`);
const POLICY = "notifications_payer_program_link_workflow_only|false|a|authenticated|(notification_type IS DISTINCT FROM 'payer_program_link'::text)";
const decode = (b64) => Buffer.from(b64.replace(/\s+/g, ''), 'base64').toString('utf8');
const meta = () => scalar(`SELECT p.prosecdef::text || '|' || p.provolatile::text || '|' || p.proowner::regrole::text || '|' || COALESCE(array_to_string(p.proconfig, ','), '') || '|'
  || COALESCE((SELECT string_agg(a.grantee::regrole::text || ':' || a.privilege_type || ':' || a.is_grantable::text, ',' ORDER BY a.grantee::regrole::text) FROM aclexplode(p.proacl) a), '') FROM pg_proc p WHERE p.oid = pg_catalog.to_regprocedure('${SIG}');`);
// The notice block as written in the file, so the body diff can be checked exactly.
const fileText = lf(FILE);
const BLOCK = fileText.slice(fileText.indexOf('\n    -- Tell the program\'s owner'), fileText.indexOf('    END IF;\n  END IF;\n\n  v_result :=') + '    END IF;\n'.length);
const baseText = lf(BASE);
const BASE_BODY = baseText.slice(baseText.indexOf('AS $function$', baseText.indexOf('CREATE FUNCTION public.set_job_payer_program_link(')) + 'AS $function$'.length,
  baseText.indexOf('$function$;', baseText.indexOf('CREATE FUNCTION public.set_job_payer_program_link(')));

const reuse = process.env.PROGRAM_OWNER_NOTICE_REUSE === '1';
if (reuse && !/^crx-undo-paths-/.test(process.env.UNDO_PATHS_CONTAINER || '')) {
  throw new Error('PROGRAM_OWNER_NOTICE_REUSE needs UNDO_PATHS_CONTAINER naming a throwaway proof container (crx-undo-paths-*)');
}

async function main() {
  if (!reuse) { buildContainer({ stopBefore: CANDIDATE }); seedUsers(); }
  const bodyBefore = decode(body()); const metaBefore = meta();
  assert.equal(bodyBefore, BASE_BODY, 'the live-shaped body before the file is 20270410160000\'s');
  assert.ok(BLOCK.startsWith('\n    -- Tell') && BLOCK.endsWith('    END IF;\n'), 'found the notice block in the file');

  assert.equal(smoke(OLD_SMOKE), 'PASS', 'before: the #2819 smoke passes');
  const red = smoke(NOTICE_SMOKE);
  assert.match(red, NO_NOTICE, `before: the notice smoke must fail at step 1 with no notice and the link saved: ${red}`);
  console.log(`[before] #2819 smoke PASS; notice smoke red as expected: ${red.slice(0, 120)}`);

  // Any drift is refused with nothing changed, even under plain psql.
  for (const [what, drift, undo] of [
    ['a setting', `ALTER FUNCTION ${SIG} SET work_mem = '64kB';`, `ALTER FUNCTION ${SIG} RESET work_mem;`],
    ['search_path', `ALTER FUNCTION ${SIG} SET search_path = pg_catalog, public, pg_temp;`, `ALTER FUNCTION ${SIG} SET search_path = public, pg_temp;`],
    ['the owner EXECUTE', `REVOKE EXECUTE ON FUNCTION ${SIG} FROM postgres;`, `GRANT EXECUTE ON FUNCTION ${SIG} TO postgres;`],
    ['an extra overload', 'CREATE FUNCTION public.set_job_payer_program_link(p_job_id uuid) RETURNS jsonb LANGUAGE sql AS $f$ SELECT \'{}\'::jsonb $f$;', 'DROP FUNCTION public.set_job_payer_program_link(uuid);'],
    ['a missing function', `ALTER FUNCTION ${SIG} RENAME TO set_job_payer_program_link_gone;`, 'ALTER FUNCTION public.set_job_payer_program_link_gone(uuid,uuid,uuid,uuid,uuid,text) RENAME TO set_job_payer_program_link;'],
    ['a CHECK on notifications', "ALTER TABLE public.notifications ADD CONSTRAINT notice_type_list CHECK (notification_type <> 'payer_program_link') NOT VALID;", 'ALTER TABLE public.notifications DROP CONSTRAINT notice_type_list;'],
    ['the reserving policy already there', "CREATE POLICY notifications_payer_program_link_workflow_only ON public.notifications AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK (true);", 'DROP POLICY notifications_payer_program_link_workflow_only ON public.notifications;'],
    ['a notifications column', 'ALTER TABLE public.notifications RENAME COLUMN related_entity_id TO related_entity_id_x;', 'ALTER TABLE public.notifications RENAME COLUMN related_entity_id_x TO related_entity_id;'],
  ]) {
    assert.equal(run(drift).status, 0, `drift setup: ${what}`);
    try {
      const drifted = [body(), meta()];
      const refused = runPlain(lf(FILE));
      assert.match(refused.stderr, /PROGRAM_OWNER_NOTICE_PREFLIGHT: /, `drift in ${what} names the preflight:\n${refused.stderr}`);
      // Compared before the undo, so a refused apply that "repaired" the drift would be caught.
      assert.deepEqual([body(), meta()], drifted, `a refused apply (${what}) changes nothing`);
    } finally {
      assert.equal(run(undo).status, 0, `drift undo: ${what}`);
    }
    assert.equal(meta(), metaBefore, `undo restored ${what}`);
  }
  // The fingerprint lives inside the DO statement: a same-named temp helper left in the session (one that answers with the
  // old pin) has no say.
  assert.equal(run(`ALTER FUNCTION ${SIG} SET work_mem = '64kB';`).status, 0);
  try {
    const stale = runPlain(`CREATE FUNCTION pg_temp.program_owner_notice_fingerprint(other text) RETURNS text LANGUAGE sql AS $s$ SELECT '${PINS[0]}'::text $s$;\n${lf(FILE)}`);
    assert.match(stale.stderr, /PROGRAM_OWNER_NOTICE_PREFLIGHT: /, `a stale helper must not decide:\n${stale.stderr}`);
    assert.deepEqual(stale.stderr.split('\n').filter((l) => /ERROR/.test(l)).length, 1, `the stale helper itself was created (only the refusal errors):\n${stale.stderr}`);
    assert.equal(decode(body()), bodyBefore, 'a stale helper cannot make a drifted apply go through');
  } finally {
    assert.equal(run(`ALTER FUNCTION ${SIG} RESET work_mem;`).status, 0);
  }
  console.log('[safety] drift x8 and a stale helper refused, nothing changed');

  const applied = applyAsOneMessage(FILE, { allowFailure: true });
  assert.equal(applied.status, 0, `the file must apply:\n${applied.stderr}`);
  const second = applyAsOneMessage(FILE, { allowFailure: true });
  assert.notEqual(second.status, 0, 'a second apply must refuse');
  assert.match(second.stderr, /PROGRAM_OWNER_NOTICE_PREFLIGHT: /, 'second apply names the preflight');
  const bodyAfter = decode(body());
  assert.notEqual(bodyAfter, bodyBefore, 'the body changed');
  assert.equal(bodyAfter.replace(BLOCK, ''), bodyBefore, 'the new body is the old one plus only the notice block');
  assert.equal(meta(), metaBefore, 'owner, SECURITY DEFINER, volatility, search_path and grants are kept');
  assert.equal(policy(), POLICY, 'the reserving policy is in place');
  console.log(`[after] applied; second apply refused; body = old + notice block; meta kept: ${metaBefore}`);

  assert.equal(smoke(OLD_SMOKE), 'PASS', 'after: the #2819 smoke still passes');
  assert.equal(smoke(NOTICE_SMOKE), 'PASS', 'after: the owner-notice smoke passes');
  console.log('[after] #2819 smoke PASS; notice smoke PASS');
  // A notice that cannot be written (here a CHECK added after the apply) must not undo the link: the link saves, no notice,
  // and the failure is logged in failed_notifications (rolled back with the smoke).
  assert.equal(run("ALTER TABLE public.notifications ADD CONSTRAINT notice_type_list CHECK (notification_type <> 'payer_program_link') NOT VALID;").status, 0);
  try {
    assert.match(smoke(NOTICE_SMOKE), /SMOKE_FAIL step 1: expected exactly 1 notice in total, found 0, link saved 1, failed notices logged 1(?!\d)/, 'a failed notice keeps the link and is logged');
  } finally {
    assert.equal(run('ALTER TABLE public.notifications DROP CONSTRAINT notice_type_list;').status, 0);
  }
  console.log('[after] a notice that cannot be written: link saved, failure logged, no error to the caller');

  const reversed = applyAsOneMessage(REVERSE, { allowFailure: true });
  assert.equal(reversed.status, 0, `the rollback must apply:\n${reversed.stderr}`);
  assert.equal(decode(body()), bodyBefore, 'the rollback restores the 20270410160000 body');
  assert.equal(meta(), metaBefore, 'the rollback keeps owner, grants and settings');
  assert.equal(policy(), '<none>', 'the rollback drops the reserving policy');
  assert.equal(smoke(OLD_SMOKE), 'PASS', 'rolled back: the #2819 smoke passes');
  assert.match(smoke(NOTICE_SMOKE), NO_NOTICE, 'rolled back: no notice again');
  const again = applyAsOneMessage(REVERSE, { allowFailure: true });
  assert.notEqual(again.status, 0, 'a second rollback must refuse');
  assert.match(again.stderr, /PROGRAM_OWNER_NOTICE_REVERSE_PREFLIGHT: /, 'second rollback names its preflight');
  console.log('[rollback] body restored; #2819 smoke PASS; notice smoke red again; second rollback refused');

  // The forward file also applies, atomically, under plain autocommit psql (no -1, no ON_ERROR_STOP).
  // ...and with every identifier quoted in the session (the fingerprint renders names; the file turns that off for itself).
  const plain = runPlain(`SET quote_all_identifiers = on;\n${lf(FILE)}`);
  assert.doesNotMatch(plain.stderr, /ERROR/, `plain psql apply:\n${plain.stderr}`);
  assert.equal(decode(body()), bodyAfter, 'plain psql applies exactly the same body');
  assert.equal(policy(), POLICY, 'plain psql re-creates the reserving policy');
  assert.equal(smoke(NOTICE_SMOKE), 'PASS', 're-applied: the owner-notice smoke passes');
  console.log('PROGRAM_OWNER_NOTICE_PROOF_PASS');
}

try { await main(); } finally { if (process.env.CRX_PROVER_KEEP_CONTAINER !== '1' && !reuse) removeContainer(); }
