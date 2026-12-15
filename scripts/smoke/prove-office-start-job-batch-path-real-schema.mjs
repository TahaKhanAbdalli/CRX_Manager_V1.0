#!/usr/bin/env node
/**
 * Real-schema proof for 20270429100100_office_start_job_batch_path.sql (release v0.5.0 apply review H1).
 *
 * Builds the checked-in production baseline plus every post-baseline migration BEFORE the candidate in a
 * network-disabled PostgreSQL container (scripts/smoke/undo-paths/harness.mjs), then:
 *   1. RED: smoke-office-start-job-batch-path.sql fails because Office starts a batch job;
 *   2. AUTOCOMMIT: the file run statement by statement stops at its preflight and changes nothing;
 *   3. the candidate applies as one message (one transaction); the GREEN smoke passes (Office starts an
 *      at-completion job, is refused on a batch job, admin and the job's own rep still start batch jobs), and so
 *      does smoke-field-job-authority.sql (every other Start/Complete rule unchanged);
 *   4. RE-APPLY: refused "already applied";
 *   5. REVERSE: scripts/smoke/office-start-job-batch-path-reverse.sql restores the earlier body (RED again).
 *
 * Run: node scripts/smoke/prove-office-start-job-batch-path-real-schema.mjs   (needs Docker; never touches live)
 * Reuse a container built up to (not including) the candidate: UNDO_PATHS_CONTAINER=<name> OFFICE_START_PROOF_REUSE=1
 * (step 5 leaves it at that state again). Prints OFFICE_START_BATCH_PROOF_PASS on success.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { buildContainer, removeContainer, psql, scalar, applyAsOneMessage, ROOT } from './undo-paths/harness.mjs';

const CANDIDATE = '20270429100100_office_start_job_batch_path.sql';
const OLD = '65d420b776fd6d34a18d25c27e8ee553';
const NEW = 'c6c8f8bdfa6df84d2b37d1c660e382e8';
const reuse = process.env.OFFICE_START_PROOF_REUSE === '1';
const file = path.join(ROOT, 'supabase', 'migrations', CANDIDATE);
const smoke = (name) => readFileSync(path.join(ROOT, 'scripts', 'smoke', name), 'utf8');
const body = () => scalar("SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = 'public._start_job_replay_impl_20261015(uuid,uuid,text)'::regprocedure;");
const run = (sql, pre = '') => { const r = psql(pre + sql, { allowFailure: true }); return `${r.stdout}${r.stderr}`; };
const passes = (out) => /ERROR:\s+SMOKE_PASS_ROLLBACK\s*$/m.test(out);

try {
  if (!reuse) buildContainer({ stopBefore: CANDIDATE });
  assert.equal(body(), OLD, 'database is not at the pre-candidate Start body');

  const red = run(smoke('smoke-office-start-job-batch-path.sql'));
  assert.match(red, /SMOKE_FAIL: office batch started/, `RED expected:\n${red}`);
  console.log('RED (before):  SMOKE_FAIL: office batch started');

  const auto = run(readFileSync(file, 'utf8'));
  assert.match(auto, /OFFICE_START_BATCH_PREFLIGHT: run as one transaction/, auto);
  assert.equal(body(), OLD, 'autocommit run changed the body');
  console.log('AUTOCOMMIT:    refused by preflight, body unchanged');

  applyAsOneMessage(file);
  assert.equal(body(), NEW);
  const green = run(smoke('smoke-office-start-job-batch-path.sql'));
  assert.ok(passes(green), `GREEN failed:\n${green}`);
  console.log('GREEN (after): smoke-office-start-job-batch-path.sql SMOKE_PASS_ROLLBACK');
  const authority = run(smoke('smoke-field-job-authority.sql'), "SET crx.smoke_seller_draft = 'on';\n");
  assert.ok(passes(authority), `field job authority smoke failed:\n${authority}`);
  console.log('GREEN (after): smoke-field-job-authority.sql SMOKE_PASS_ROLLBACK');

  const again = applyAsOneMessage(file, { allowFailure: true });
  assert.notEqual(again.status, 0);
  assert.match(`${again.stderr}`, /OFFICE_START_BATCH_PREFLIGHT: already applied/, again.stderr);
  console.log('RE-APPLY:      refused, already applied');

  const reverse = psql(`BEGIN;\n${smoke('office-start-job-batch-path-reverse.sql')}\nCOMMIT;`, { allowFailure: true });
  assert.equal(reverse.status, 0, reverse.stderr);
  assert.equal(body(), OLD);
  assert.match(run(smoke('smoke-office-start-job-batch-path.sql')), /SMOKE_FAIL: office batch started/);
  psql(`DELETE FROM supabase_migrations.schema_migrations WHERE version = '${CANDIDATE.slice(0, 14)}';`);
  console.log('REVERSE:       earlier body restored, RED again');
  console.log('OFFICE_START_BATCH_PROOF_PASS');
} finally {
  if (!reuse) removeContainer();
}
