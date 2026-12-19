#!/usr/bin/env node
/**
 * Real-schema proof for 20270428130000_schedule_job_rep_only (#3866; Mason 2026-12-14, contract
 * docs/plans/2026-12-14-schedule-job-rep-only-CONTRACT.md). Builds the production baseline plus every replayable
 * migration before the candidate (Docker, no network), then calls create_job_from_quote_section as the signed-in
 * caller before the candidate, after it, after the rollback text (scripts/smoke/schedule-job-rep-only-reverse.sql)
 * and after a re-apply.
 *   before   another sales rep can schedule from a rep's booking (the gap).
 *   after    only an active admin or the active rep saved on the booking may schedule; a refusal writes nothing;
 *            a retry after success still answers the first job; the job equals the old body's job column by column.
 *   apply    refused in autocommit; a second apply refused. rollback: body restored, second rollback refused.
 *
 * Run: node scripts/smoke/prove-schedule-job-rep-only-real-schema.mjs   (needs Docker)
 * Prints SCHEDULE_JOB_REP_ONLY_PROOF_PASS.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.UNDO_PATHS_CONTAINER ||= `crx-sched-rep-${process.pid}-${Date.now().toString(36)}`;
const { buildContainer, removeContainer, seedUsers, scalar, psql, claims, USERS, NAME, docker, ROOT, applyAsOneMessage, id } =
  await import('./undo-paths/harness.mjs');

const CANDIDATE = '20270428130000_schedule_job_rep_only.sql';
const CANDIDATE_PATH = path.join(ROOT, 'supabase', 'migrations', CANDIDATE);
const REVERSE = path.join(ROOT, 'scripts', 'smoke', 'schedule-job-rep-only-reverse.sql');
const IMPL = 'public._create_job_from_quote_section_replay_impl_20261015(uuid,uuid,uuid,text)';
const OLD = 'b567ac08aef7db8c747af5424439d7de';
const { admin: ADMIN, rep: REP, applicator: APPLICATOR } = USERS;
const REP2 = id('c2'), GONE = id('c3'), OFFICE = id('c4'), ADMIN2 = id('c5');
const RUN = Date.now().toString(36);
const lit = (v) => `'${JSON.stringify(v).replaceAll("'", "''")}'::jsonb`;
const as = (uid) => `BEGIN; ${claims(uid)} SET LOCAL ROLE authenticated;`;
const body = () => scalar(`SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = '${IMPL}'::regprocedure;`);

function applyText(name, text) {
  const local = path.join(tmpdir(), `srep-${RUN}-${name}`);
  writeFileSync(local, text);
  docker(['cp', local, `${NAME}:/tmp/srep-${RUN}-${name}`]);
  unlinkSync(local);
  const r = docker(['exec', '-i', NAME, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1',
    ...(name.startsWith('auto') ? [] : ['-1']), '-f', `/tmp/srep-${RUN}-${name}`], { allowFailure: true });
  return { status: r.status, output: `${r.stdout}\n${r.stderr}` };
}
function rpc(uid, call) {
  const r = psql(`${as(uid)} SELECT ${call}; COMMIT;`, { allowFailure: true });
  const row = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('{')).at(-1);
  return { ok: r.status === 0, out: `${r.stdout}\n${r.stderr}`, json: r.status === 0 && row ? JSON.parse(row) : null };
}
const refusal = (res) => (res.ok ? 'OK' : (/ERROR:\s+([A-Z_]+)/.exec(res.out)?.[1] ?? res.out));
let keyN = 0;
const key = (t) => `srep-${RUN}-${t}-${(keyN += 1)}`;

let PRODUCT, CUSTOMER, FIELD;
function seed() {
  PRODUCT = randomUUID(); CUSTOMER = randomUUID(); FIELD = randomUUID();
  psql(`BEGIN; ALTER TABLE public.products DISABLE TRIGGER trigger_y_require_governed_product_pricing;
    INSERT INTO public.products (id, product_name, unit_size, current_cost, tier1_price, inventory_unit, product_form)
      VALUES ('${PRODUCT}', '[SREP ${RUN}] Herbicide', 'gal', 3.00, 12.00, 'Gal', 'liquid');
    ALTER TABLE public.products ENABLE TRIGGER trigger_y_require_governed_product_pricing;
    INSERT INTO public.customers (id, farm_name, assigned_sales_rep) VALUES ('${CUSTOMER}', '[SREP ${RUN}] Farm', '${REP}');
    INSERT INTO public.fields (id, customer_id, field_name, total_acres) VALUES ('${FIELD}', '${CUSTOMER}', '[SREP ${RUN}] North', 40);
    COMMIT;`);
  const extra = [[REP2, 'rep2', 'sales_rep'], [GONE, 'gone', 'sales_rep'], [OFFICE, 'office', 'office'], [ADMIN2, 'admin2', 'admin']]
    .filter(([u]) => scalar(`SELECT count(*) FROM auth.users WHERE id = '${u}';`) === '0');
  if (extra.length) {
    psql(`INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES ${extra.map(([u, n, r]) =>
      `('${u}', 'srep-${n}@example.invalid', '{"full_name":"[SREP] ${n}","role":"${r}"}'::jsonb)`).join(', ')};`);
  }
  psql(`SET session_replication_role = replica; UPDATE public.profiles SET is_active = false WHERE id = '${GONE}';`);
}

/** A planned draft booking made by REP, with one field section and one line; its saved rep set to `rep`. */
function booking(rep) {
  const quote = { quote_number: `SREP-${RUN}-${(keyN += 1)}`, status: 'draft', tier: 1, commission_split: { splits: [] },
    customer_id: CUSTOMER, is_planned: true, section_ids_v1: true };
  const sections = [{ section_name: 'Spray', sort_order: 0, field_id: FIELD,
    items: [{ product_id: PRODUCT, sort_order: 0, calc_mode: 'units_direct', total_units_needed: 10, unit_size: 'gal' }] }];
  const res = rpc(REP, `public.save_quote(NULL, ${lit(quote)}, ${lit(sections)}, '${REP}', '${key('save')}')`);
  assert.ok(res.ok, `booking save failed:\n${res.out}`);
  const q = res.json.quote_id;
  psql(`SET session_replication_role = replica; UPDATE public.quotes SET salesman_id = ${rep ? `'${rep}'` : 'NULL'} WHERE id = '${q}';`);
  const s = scalar(`SELECT id FROM public.quote_sections WHERE quote_id = '${q}';`);
  return { q, s };
}
const setRep = (q, rep) => psql(`SET session_replication_role = replica; UPDATE public.quotes SET salesman_id = ${rep ? `'${rep}'` : 'NULL'} WHERE id = '${q}';`);
const schedule = (uid, b, k = key('job')) => ({ res: rpc(uid, `public.create_job_from_quote_section('${b.q}', '${b.s}', '${uid}', '${k}')`), k });
/** Everything a scheduling call could write for this booking and key. */
const writes = (b, k) => scalar(`SELECT concat_ws('/',
  (SELECT count(*) FROM public.jobs WHERE quote_id = '${b.q}'),
  (SELECT count(*) FROM public.job_fields jf JOIN public.jobs j ON j.id = jf.job_id WHERE j.quote_id = '${b.q}'),
  (SELECT count(*) FROM public.job_chemicals jc JOIN public.jobs j ON j.id = jc.job_id WHERE j.quote_id = '${b.q}'),
  (SELECT count(*) FROM public.activity_feed),
  (SELECT count(*) FROM public.idempotency_keys WHERE idempotency_key = '${k}'));`);
/** The job made from this booking, every copied column (ids, numbers and timestamps left out). */
const jobShape = (b) => scalar(`SELECT jsonb_build_object(
  'job', (SELECT jsonb_build_object('status', status, 'job_date', job_date, 'season', season, 'notes', notes,
     'total_acres', total_acres, 'total_cost_cents', total_cost_cents, 'total_price_cents', total_price_cents,
     'created_by', created_by, 'customer_id', customer_id, 'commission_split', commission_split)
     FROM public.jobs WHERE quote_id = '${b.q}'),
  'fields', (SELECT jsonb_agg(jsonb_build_object('field_id', field_id, 'acres', acres_to_treat, 'sort', sort_order))
     FROM public.job_fields jf JOIN public.jobs j ON j.id = jf.job_id WHERE j.quote_id = '${b.q}'),
  'chemicals', (SELECT jsonb_agg(to_jsonb(jc) - 'id' - 'job_id' - 'created_at' - 'updated_at' - 'saved_at' ORDER BY jc.sort_order)
     FROM public.job_chemicals jc JOIN public.jobs j ON j.id = jc.job_id WHERE j.quote_id = '${b.q}'),
  'feed', (SELECT jsonb_agg(event_type) FROM public.activity_feed a JOIN public.jobs j ON a.related_entity_id = j.id WHERE j.quote_id = '${b.q}'))::text;`);

/** The contract's cases; returns what was observed. */
function story() {
  const o = {};
  const own = booking(REP);
  o.repOwn = refusal(schedule(REP, own).res);
  o.ownShape = jobShape(own);
  const other = booking(REP);
  const k = key('other');
  const before = writes(other, k);
  o.otherRep = refusal(schedule(REP2, other, k).res);
  o.otherWrites = `${before} -> ${writes(other, k)}`;
  o.otherWritesSame = before === writes(other, k);
  o.admin = refusal(schedule(ADMIN, booking(REP)).res);
  const moved = booking(REP2);
  o.movedOldRep = refusal(schedule(REP, moved).res);
  o.movedNewRep = refusal(schedule(REP2, moved).res);
  const cleared = booking(null);
  o.clearedCreator = refusal(schedule(REP, cleared).res);
  o.clearedAdmin = refusal(schedule(ADMIN2, cleared).res);
  o.adminNamed = refusal(schedule(REP, booking(ADMIN2)).res);
  const gone = booking(GONE);
  o.goneRep = refusal(schedule(GONE, gone).res);
  o.goneOther = refusal(schedule(REP, gone).res);
  o.goneAdmin = refusal(schedule(ADMIN, gone).res);
  const retried = booking(REP);
  const first = schedule(REP, retried);
  setRep(retried.q, REP2);
  const again = rpc(REP, `public.create_job_from_quote_section('${retried.q}', '${retried.s}', '${REP}', '${first.k}')`);
  o.retry = `${first.res.ok}|${again.ok}|${first.res.json?.job_id === again.json?.job_id}`;
  o.office = refusal(schedule(OFFICE, booking(REP)).res);
  o.applicator = refusal(schedule(APPLICATOR, booking(REP)).res);
  return o;
}

let applied = false;
try {
  buildContainer({ stopBefore: CANDIDATE }); seedUsers();
  assert.equal(body(), OLD, 'the database must start on the current scheduling body');
  seed();

  // ---- BEFORE: another rep can schedule from a rep's booking.
  const b = story();
  console.log('[sched-rep] BEFORE observed:', JSON.stringify(b));
  assert.equal(b.repOwn, 'OK');
  assert.equal(b.otherRep, 'OK', 'BEFORE another sales rep can schedule from a rep\'s booking (the gap)');
  assert.equal(b.movedOldRep, 'OK', 'BEFORE a rep can schedule a booking that names another rep');
  const oldShape = JSON.parse(b.ownShape);

  // ---- The candidate.
  const text = readFileSync(CANDIDATE_PATH, 'utf8');
  const auto = applyText('auto.sql', text);
  assert.notEqual(auto.status, 0, 'autocommit must be refused');
  assert.match(auto.output, /apply this file as one transaction/);
  assert.equal(body(), OLD);
  applied = true;
  const ok = applyAsOneMessage(CANDIDATE_PATH, { allowFailure: true });
  assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
  const NEW = body();
  assert.notEqual(NEW, OLD);
  const twice = applyText('again.sql', text);
  assert.notEqual(twice.status, 0);
  assert.match(twice.output, /SCHEDULE_JOB_REP_ONLY_PREFLIGHT/);
  console.log(`[sched-rep] candidate: refused in autocommit; applied (body ${NEW}); a second apply refused`);

  // ---- AFTER: the contract's cases.
  const check = (o) => {
    assert.equal(o.repOwn, 'OK', '1: the booking\'s rep schedules');
    assert.equal(o.otherRep, 'QUOTE_NOT_YOUR_BOOKING', '2: another sales rep is refused');
    assert.equal(o.otherWritesSame, true, `2: a refusal writes nothing (jobs/fields/chemicals/feed/receipt ${o.otherWrites})`);
    assert.equal(o.admin, 'OK', '3: an admin schedules any rep\'s booking');
    assert.equal(`${o.movedOldRep},${o.movedNewRep}`, 'QUOTE_NOT_YOUR_BOOKING,OK', '4: reassigned: old rep refused, new rep allowed');
    assert.equal(`${o.clearedCreator},${o.clearedAdmin}`, 'QUOTE_NOT_YOUR_BOOKING,OK', '4/5: no rep saved: the creator rep is refused, admins allowed');
    assert.equal(o.adminNamed, 'QUOTE_NOT_YOUR_BOOKING', '4: an admin named as rep: a sales rep is refused');
    assert.equal(`${o.goneRep},${o.goneOther},${o.goneAdmin}`, 'INSUFFICIENT_ROLE,QUOTE_NOT_YOUR_BOOKING,OK', '6: inactive rep named: only admins');
    assert.equal(o.retry, 'true|true|true', '7: a retry after success answers the first job even after the rep changed');
    assert.equal(`${o.office},${o.applicator}`, 'INSUFFICIENT_ROLE,INSUFFICIENT_ROLE', '8: office and applicator refused as before');
    assert.deepEqual(JSON.parse(o.ownShape), oldShape, '9: the job equals the old body\'s job column by column');
  };
  const a = story();
  console.log('[sched-rep] AFTER observed:', JSON.stringify(a));
  check(a);
  console.log('[sched-rep] AFTER: cases 1-9 hold');

  // ---- Rollback, then re-apply.
  const back = applyText('reverse.sql', readFileSync(REVERSE, 'utf8'));
  assert.equal(back.status, 0, back.output);
  assert.equal(body(), OLD, 'the rollback restores the previous body');
  assert.equal(story().otherRep, 'OK', 'after the rollback another rep can schedule again');
  const backAgain = applyText('reverse-again.sql', readFileSync(REVERSE, 'utf8'));
  assert.notEqual(backAgain.status, 0, 'a second rollback is refused');
  assert.match(backAgain.output, /SCHEDULE_JOB_REP_ONLY_PREFLIGHT/);
  const reapply = applyText('reapply.sql', text);
  assert.equal(reapply.status, 0, reapply.output);
  assert.equal(body(), NEW);
  check(story());
  console.log('[sched-rep] rollback restores the body (a second one refused); the candidate re-applies and passes again');
  console.log('SCHEDULE_JOB_REP_ONLY_PROOF_PASS');
} finally {
  removeContainer();
}
