#!/usr/bin/env node
/**
 * Real-schema proof for 20270426170000_quote_sales_rep (Quote Page Upgrades PR 3a; Mason 2026-12-10, contract
 * docs/plans/2026-12-13-quote-sales-rep-CONTRACT.md). Builds the production baseline plus every replayable
 * migration before the candidate (Docker, no network), then checks save_quote, duplicate_quote,
 * create_quote_from_template and rollover_quote_to_season as the signed-in caller, before the candidate, after it,
 * after the rollback text (scripts/smoke/quote-sales-rep-reverse.sql) and after a re-apply.
 *   before   every new, duplicated and template quote names no rep.
 *   after    the contract's proof cases 1-13 (new-quote default, admin pick/clear, rep self only, saved rep kept,
 *            creator rep NULL -> self only, price-only path, retry, one UPDATE per save, duplicate, template,
 *            rollover keeps the rep); every refusal leaves the quote as it was.
 *   apply    refused in autocommit; a second apply refused. rollback: bodies restored, second rollback refused.
 *
 * Run: node scripts/smoke/prove-quote-sales-rep-real-schema.mjs   (needs Docker)
 * Prints QUOTE_SALES_REP_PROOF_PASS. CRX_PROVER_REUSE=1 with UNDO_PATHS_CONTAINER=<a kept container built without
 * the candidate> skips the build and leaves it rolled back. QUOTE_REP_RED=1: skip the candidate and run the AFTER
 * checks on the staging bodies (the red run: it must fail).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const REUSE = process.env.CRX_PROVER_REUSE === '1';
const RED = process.env.QUOTE_REP_RED === '1';
process.env.UNDO_PATHS_CONTAINER ||= `crx-quote-rep-${process.pid}-${Date.now().toString(36)}`;
// Reuse only a throwaway local prover container: never a walkthrough lane, staging or live database.
if (REUSE && !/^crx-(quote-rep|undo-paths)-/.test(process.env.UNDO_PATHS_CONTAINER)) {
  throw new Error('CRX_PROVER_REUSE=1 needs UNDO_PATHS_CONTAINER naming a crx-quote-rep-* or crx-undo-paths-* prover container');
}
const { buildContainer, removeContainer, seedUsers, scalar, psql, claims, USERS, NAME, docker, ROOT, applyAsOneMessage, id } =
  await import('./undo-paths/harness.mjs');

const CANDIDATE = '20270426170000_quote_sales_rep.sql';
const CANDIDATE_PATH = path.join(ROOT, 'supabase', 'migrations', CANDIDATE);
const REVERSE = path.join(ROOT, 'scripts', 'smoke', 'quote-sales-rep-reverse.sql');
const SIGS = ['public._save_quote_below_cost_impl_20260810(uuid,jsonb,jsonb,uuid,text)',
  'public._duplicate_quote_below_cost_impl_20260810(uuid,uuid,text)',
  'public._create_quote_from_template_replay_impl_20261015(uuid,uuid,uuid,text)', 'public._quote_rollover_rep_20270125()'];
const STAGING = 'b61ac9f4375651c66c2133ba34a22976/b15cd71cbbee64c327a8ebe7b1509299/88e0e35ccc4e072f22b0bb8fb93d49a7/bf7d423f408db1e048fc7a6ac8bd3a43';
const { admin: ADMIN, rep: REP } = USERS;
const REP2 = id('b2'), GONE = id('b3'), OFFICE = id('b4'), ADMIN2 = id('b5');
const RUN = Date.now().toString(36);
const lit = (v) => `'${JSON.stringify(v).replaceAll("'", "''")}'::jsonb`;
const as = (uid) => `BEGIN; ${claims(uid)} SET LOCAL ROLE authenticated;`;

function applyText(name, text) {
  const local = path.join(tmpdir(), `qrep-${RUN}-${name}`);
  writeFileSync(local, text);
  docker(['cp', local, `${NAME}:/tmp/qrep-${RUN}-${name}`]);
  unlinkSync(local);
  const r = docker(['exec', '-i', NAME, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1',
    ...(name.startsWith('auto') ? [] : ['-1']), '-f', `/tmp/qrep-${RUN}-${name}`], { allowFailure: true });
  return { status: r.status, output: `${r.stdout}\n${r.stderr}` };
}
const bodies = () => SIGS.map((s) => scalar(`SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = '${s}'::regprocedure;`)).join('/');

/** One signed-in RPC call; returns its JSON row or the error. */
function rpc(uid, call) {
  const r = psql(`${as(uid)} SELECT ${call}; COMMIT;`, { allowFailure: true });
  const row = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('{')).at(-1);
  return { ok: r.status === 0, out: `${r.stdout}\n${r.stderr}`, json: r.status === 0 && row ? JSON.parse(row) : null };
}
function must(res, what) { assert.ok(res.ok, `${what} failed:\n${res.out}`); return res.json; }
/** The refusal text, or 'NOT REFUSED'. */
const refusal = (res) => (res.ok ? 'NOT REFUSED' : (/ERROR:\s+([^\n]*)/.exec(res.out)?.[1] ?? res.out));
let keyN = 0;
const key = (t) => `qrep-${RUN}-${t}-${(keyN += 1)}`;

let PRODUCT;
function seed() {
  PRODUCT = randomUUID();
  psql(`BEGIN; ALTER TABLE public.products DISABLE TRIGGER trigger_y_require_governed_product_pricing;
    INSERT INTO public.products (id, product_name, unit_size, current_cost, tier1_price, inventory_unit, product_form)
      VALUES ('${PRODUCT}', '[QREP ${RUN}] Herbicide', 'gal', 3.00, 12.00, 'Gal', 'liquid');
    ALTER TABLE public.products ENABLE TRIGGER trigger_y_require_governed_product_pricing; COMMIT;`);
  const extra = [[REP2, 'rep2', 'sales_rep'], [GONE, 'gone', 'sales_rep'], [OFFICE, 'office', 'office'], [ADMIN2, 'admin2', 'admin']]
    .filter(([u]) => scalar(`SELECT count(*) FROM auth.users WHERE id = '${u}';`) === '0');
  if (extra.length) {
    psql(`INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES ${extra.map(([u, n, r]) =>
      `('${u}', 'qrep-${n}@example.invalid', '{"full_name":"[QREP] ${n}","role":"${r}"}'::jsonb)`).join(', ')};`);
  }
  psql(`SET session_replication_role = replica; UPDATE public.profiles SET is_active = false WHERE id = '${GONE}';`);
  assert.equal(scalar(`SELECT string_agg(role || ':' || is_active, ',' ORDER BY email) FROM public.profiles
    WHERE id IN ('${REP2}', '${GONE}', '${OFFICE}', '${ADMIN2}');`).split(',').sort().join(','),
  'admin:true,office:true,sales_rep:false,sales_rep:true');
}
/** A customer assigned to `rep` (or nobody). */
function farm(tag, rep = null) {
  const f = randomUUID();
  psql(`INSERT INTO public.customers (id, farm_name, assigned_sales_rep) VALUES ('${f}', '[QREP ${RUN}] ${tag} Farm', ${rep ? `'${rep}'` : 'NULL'});`);
  return f;
}
const sections = () => [{ section_name: 'S1', sort_order: 0,
  items: [{ product_id: PRODUCT, sort_order: 0, calc_mode: 'units_direct', total_units_needed: 10, unit_size: 'gal' }] }];
/** A new quote saved as `uid`; `rep` undefined = no key. Returns the RPC result. */
function create(uid, customer, rep, k = key('new')) {
  const quote = { quote_number: `QREP-${RUN}-${keyN}`, status: 'draft', tier: 1, commission_split: { splits: [] },
    customer_id: customer, is_planned: false, section_ids_v1: true, ...(rep === undefined ? {} : { salesman_id: rep }) };
  return { res: rpc(uid, `public.save_quote(NULL, ${lit(quote)}, ${lit(sections())}, '${uid}', '${k}')`), quote, k };
}
const repOf = (q) => scalar(`SELECT COALESCE(salesman_id::text, 'NULL') FROM public.quotes WHERE id = '${q}';`);
const rowVersion = (q) => scalar(`SELECT row_version FROM public.quotes WHERE id = '${q}';`);
const quoteCount = () => scalar(`SELECT count(*) FROM public.quotes WHERE quote_number LIKE 'QREP-${RUN}-%';`);
/** The quote as the screen would send it back (section and line ids kept). */
function current(q) {
  return JSON.parse(scalar(`SELECT jsonb_build_object(
      'quote', jsonb_build_object('quote_number', quote_number, 'status', status, 'tier', tier,
        'commission_split', commission_split, 'customer_id', customer_id, 'is_planned', is_planned,
        'valid_days', valid_days, 'row_version_expected', row_version, 'section_ids_v1', true),
      'sections', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', s.id, 'section_name', s.section_name,
          'sort_order', s.sort_order, 'items', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', i.id,
              'product_id', i.product_id, 'sort_order', i.sort_order, 'calc_mode', i.calc_mode,
              'total_units_needed', i.total_units_needed, 'unit_size', i.unit_size) ORDER BY i.sort_order, i.id)
            FROM public.quote_items i WHERE i.section_id = s.id), '[]'::jsonb)) ORDER BY s.sort_order, s.id)
        FROM public.quote_sections s WHERE s.quote_id = q.id), '[]'::jsonb))
    FROM public.quotes q WHERE q.id = '${q}';`));
}
/** Save quote `q` as `uid`; `rep` undefined = no key. */
function resave(uid, q, rep, k = key('save')) {
  const b = current(q);
  if (rep !== undefined) b.quote.salesman_id = rep;
  return rpc(uid, `public.save_quote('${q}', ${lit(b.quote)}, ${lit(b.sections)}, '${uid}', '${k}')`);
}
function send(uid, q) {
  must(rpc(uid, `public.create_quote_version('${q}', '${uid}', 'presented', '${key('send')}',
    (SELECT row_version FROM public.quotes WHERE id = '${q}'))`), 'send');
}
/** Sets a rep directly, as postgres with triggers off (fixture only). */
const setRep = (q, rep) => psql(`SET session_replication_role = replica; UPDATE public.quotes SET salesman_id = ${rep ? `'${rep}'` : 'NULL'} WHERE id = '${q}';`);
const N = (v) => v ?? 'NULL';

/** Every case on the current bodies; returns observed values (asserted by the caller). */
function story() {
  const o = {};
  // The order-credit reader, run on the record a path produced.
  const orderRep = (q) => scalar(`SELECT COALESCE(public._quote_rep_20270125(q.id, q.customer_id)::text, 'NULL') FROM public.quotes q WHERE q.id = '${q}';`);
  const fRep = farm('rep', REP), fAdmin = farm('admin', ADMIN2), fGone = farm('gone', GONE), fOffice = farm('office', OFFICE), fNone = farm('none');
  // 1. Admin, no key: the customer's assigned rep when an active sales rep or admin, else nobody.
  const qDefault = [fRep, fAdmin, fGone, fOffice, fNone].map((f) => must(create(ADMIN, f).res, 'admin create').quote_id);
  o.adminDefault = qDefault.map(repOf).join(',');
  o.adminDefaultOrder = qDefault.slice(0, 2).map(orderRep).join(',');
  // 2. Admin names a rep, an admin, nobody; an inactive or office person is refused and no quote is made.
  o.adminPick = [REP2, ADMIN2, null].map((r) => repOf(must(create(ADMIN, fRep, r).res, 'admin pick').quote_id)).join(',');
  const before = quoteCount();
  o.adminBad = [GONE, OFFICE].map((r) => refusal(create(ADMIN, fRep, r).res)).join(' | ');
  o.adminBadMade = String(Number(quoteCount()) - Number(before));
  o.badKey = [12, 'not-a-uuid'].map((r) => refusal(create(ADMIN, fRep, r).res)).join(' | ');
  // 3. A rep's new quote names the rep (no key, null or self); another name is refused.
  o.repNew = [undefined, null, REP].map((r) => repOf(must(create(REP, fAdmin, r).res, 'rep create').quote_id)).join(',');
  const beforeRep = quoteCount();
  o.repOther = refusal(create(REP, fRep, REP2).res);
  o.repOtherMade = String(Number(quoteCount()) - Number(beforeRep));
  // 4-5. Saved quote: no key or the same rep keeps it (even an inactive one); an admin changes or clears it.
  const qa = must(create(ADMIN, fRep).res, 'admin quote').quote_id;
  setRep(qa, GONE);
  let rv = Number(rowVersion(qa));
  must(resave(ADMIN, qa), 'no key'); o.keep = repOf(qa);
  must(resave(ADMIN, qa, GONE), 'same inactive rep'); o.keepSame = repOf(qa);
  o.oneUpdate = String(Number(rowVersion(qa)) - rv); // two saves
  rv = rowVersion(qa);
  o.adminToGone = refusal(resave(ADMIN, qa, OFFICE));
  o.adminToGoneUnchanged = `${repOf(qa)}|${rowVersion(qa) === rv}`;
  const rvChange = Number(rowVersion(qa));
  o.changeAnswer = must(resave(ADMIN, qa, REP2), 'admin change').salesman_id ?? 'absent'; o.adminChange = repOf(qa);
  o.adminChangeOrder = orderRep(qa);
  o.oneUpdateOnChange = String(Number(rowVersion(qa)) - rvChange);
  must(resave(ADMIN, qa, null), 'admin clear'); o.adminClear = repOf(qa);
  o.log = scalar(`SELECT CASE WHEN to_regclass('public.quote_rep_changes') IS NULL THEN 'NO LOG' END;`) || scalar(`SELECT
    string_agg('from ' || COALESCE(f.full_name, 'nobody') || ' to ' || COALESCE(t.full_name, 'nobody') || ' by ' || b.full_name, ' / ' ORDER BY c.id)
    FROM public.quote_rep_changes c LEFT JOIN public.profiles f ON f.id = c.from_rep LEFT JOIN public.profiles t ON t.id = c.to_rep
    JOIN public.profiles b ON b.id = c.changed_by WHERE c.quote_id = '${qa}';`);
  // Who can read the log: an admin and a rep yes, Office no (Office cannot read quotes). Nothing goes to activity_feed.
  const logRows = (uid) => (psql(`${as(uid)} SELECT 'N=' || count(*) FROM public.quote_rep_changes WHERE quote_id = '${qa}'; ROLLBACK;`,
    { allowFailure: true }).stdout.match(/N=(\d+)/) ?? [, 'ERR'])[1];
  o.logReaders = o.log === 'NO LOG' ? 'NO LOG' : [ADMIN, REP, OFFICE].map(logRows).join(',');
  o.feedRep = scalar(`SELECT count(*) FROM public.activity_feed WHERE related_entity_id = '${qa}' AND description LIKE '%sales rep%';`);
  // 6. The creator rep: nobody -> self only; self -> nobody and another -> self are refused.
  const qr = must(create(REP, fNone).res, 'rep quote').quote_id;
  setRep(qr, null);
  must(resave(REP, qr, REP), 'rep self'); o.repSelf = repOf(qr);
  o.repClear = refusal(resave(REP, qr, null));
  setRep(qr, REP2);
  o.repTakeOver = refusal(resave(REP, qr, REP));
  must(resave(REP, qr, REP2), 'rep keeps another rep'); o.repKeepsOther = repOf(qr);
  must(resave(REP, qr), 'rep, no key, another rep named'); o.repNoKeyOther = repOf(qr);
  // 7. Price-only path: REP2 saves REP's sent quote; the same rep saves, a change is refused.
  const qs = must(create(REP, fNone).res, 'rep quote to send').quote_id;
  send(REP, qs);
  o.priceOnlySame = resave(REP2, qs, REP).ok;
  o.priceOnlyChange = refusal(resave(REP2, qs, REP2));
  o.priceOnlyRep = repOf(qs);
  // 8. Retry: same key + payload answers the first save; same key, another rep conflicts.
  const first = create(ADMIN, fRep, REP2);
  const q8 = must(first.res, 'retry first').quote_id;
  const again = rpc(ADMIN, `public.save_quote(NULL, ${lit(first.quote)}, ${lit(sections())}, '${ADMIN}', '${first.k}')`);
  o.retry = `${must(again, 'retry').quote_id === q8}|${repOf(q8)}|${again.json.salesman_id}`;
  o.retryConflict = refusal(rpc(ADMIN, `public.save_quote(NULL, ${lit({ ...first.quote, salesman_id: ADMIN2 })}, ${lit(sections())}, '${ADMIN}', '${first.k}')`));
  // 10. Duplicate and template follow the new-quote rule (not the source's rep).
  const src = must(create(ADMIN, fAdmin, REP2).res, 'duplicate source').quote_id;
  o.dupAdmin = repOf(must(rpc(ADMIN, `public.duplicate_quote('${src}', '${ADMIN}', '${key('dup')}')`), 'admin duplicate').quote_id);
  const qDupRep = must(rpc(REP, `public.duplicate_quote('${src}', '${REP}', '${key('dup')}')`), 'rep duplicate').quote_id;
  o.dupRep = repOf(qDupRep); o.dupRepOrder = orderRep(qDupRep);
  const tmpl = randomUUID();
  psql(`INSERT INTO public.quote_templates (id, template_name, sections) VALUES ('${tmpl}', '[QREP ${RUN}] T',
    ${lit([{ section_name: 'S1', sort_order: 0, items: [{ product_id: PRODUCT, sort_order: 0, calc_mode: 'units_direct' }] }])});`);
  const qTmpl = [fRep, fGone].map((f) => must(rpc(ADMIN, `public.create_quote_from_template('${tmpl}', '${f}', '${ADMIN}', '${key('tmpl')}')`), 'admin template').quote_id);
  o.tmplAdmin = qTmpl.map(repOf).join(','); o.tmplAdminOrder = orderRep(qTmpl[0]);
  o.tmplRep = repOf(must(rpc(REP, `public.create_quote_from_template('${tmpl}', '${fAdmin}', '${REP}', '${key('tmpl')}')`), 'rep template').quote_id);
  // 11. Rollover keeps the source's rep.
  const qroll = must(create(ADMIN, fNone, REP2).res, 'rollover source').quote_id;
  send(ADMIN, qroll);
  psql(`SET session_replication_role = replica; UPDATE public.quotes SET status = 'accepted' WHERE id = '${qroll}';`);
  const rolled = must(rpc(ADMIN, `public.rollover_quote_to_season('${qroll}', 2028, '${ADMIN}', '${key('roll')}')`), 'rollover');
  o.rollover = repOf(rolled.new_quote_id ?? rolled.quote_id);
  // 11b. Rollover is unchanged (Mason 2026-12-13): an admin named on a rep's source is replaced by the source's order
  //      rep (its rep creator), so the new season's orders still credit that rep.
  const qroll2 = must(create(REP, fNone).res, 'rollover source 2').quote_id;
  send(REP, qroll2);
  setRep(qroll2, ADMIN2);
  psql(`SET session_replication_role = replica; UPDATE public.quotes SET status = 'accepted' WHERE id = '${qroll2}';`);
  const rolled2 = must(rpc(ADMIN, `public.rollover_quote_to_season('${qroll2}', 2028, '${ADMIN}', '${key('roll')}')`), 'rollover 2');
  o.rolloverAdmin = repOf(rolled2.new_quote_id ?? rolled2.quote_id);
  const qRolled2 = rolled2.new_quote_id ?? rolled2.quote_id;
  o.rolledOrderRep = orderRep(qRolled2);
  // 11c. A rep who rolled over a booking naming nobody cannot then claim it (a blank rollover stays blank).
  psql(`SET session_replication_role = replica; UPDATE public.quotes SET salesman_id = NULL, created_by = '${REP}' WHERE id = '${qRolled2}';`);
  o.rolledClaim = refusal(resave(REP, qRolled2, REP)); o.rolledClaimRep = repOf(qRolled2);
  // 11d. Nor straight to the table, as a signed-in rep or admin (no screen writes the rep column directly).
  const direct = (uid) => { const r = psql(`${as(uid)} UPDATE public.quotes SET salesman_id = '${uid}' WHERE id = '${qRolled2}'; COMMIT;`, { allowFailure: true });
    return /permission denied/.test(`${r.stderr}${r.stdout}`) ? 'denied' : 'WROTE'; };
  o.directWrite = [REP, ADMIN].map(direct).join(','); o.directWriteRep = repOf(qRolled2);
  // 12. An order's rep from its quote is unchanged (#3509 decides admins on orders): a quote naming an active admin
  //     gives its rep creator; naming an active rep gives that rep; naming nobody, the rep creator.
  const q12 = must(create(REP, fNone).res, 'order-rep quote').quote_id;
  const reps12 = [ADMIN2, REP2, null].map((r) => { setRep(q12, r); return orderRep(q12); });
  o.orderRep = reps12.join(',');
  return o;
}

let applied = false;
try {
  if (!REUSE) { buildContainer({ stopBefore: CANDIDATE }); seedUsers(); }
  assert.equal(bodies(), STAGING, 'the database must start on the staging bodies');
  seed();

  // ---- BEFORE: nothing names a rep.
  const b = story();
  assert.equal(b.adminDefault, 'NULL,NULL,NULL,NULL,NULL', 'BEFORE an admin\'s new quote names nobody');
  assert.equal(b.repNew, 'NULL,NULL,NULL', 'BEFORE the payload key is ignored');
  assert.equal(`${b.dupAdmin},${b.tmplAdmin}`, 'NULL,NULL,NULL', 'BEFORE duplicates and template quotes name nobody');
  assert.equal(b.rolloverAdmin, REP, 'BEFORE a rollover replaces an admin named on the source with its rep creator');
  assert.equal(b.rolledOrderRep, REP, 'BEFORE orders from that rolled-over quote credit the rep');
  assert.equal(b.orderRep, `${REP},${REP2},${REP}`, 'BEFORE a quote naming an admin gives its orders the rep creator');
  console.log('[quote-rep] BEFORE: new, duplicated and template quotes name no rep; the payload key is ignored');

  // ---- The candidate.
  const text = readFileSync(CANDIDATE_PATH, 'utf8');
  if (!RED) {
    const auto = applyText('auto.sql', text);
    assert.notEqual(auto.status, 0, 'autocommit must be refused');
    assert.match(auto.output, /apply this file as one transaction/);
    assert.equal(bodies(), STAGING);
    applied = true;
    const ok = applyAsOneMessage(CANDIDATE_PATH, { allowFailure: true });
    assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
    assert.ok(bodies().split('/').every((m, i) => (i < 3) === (m !== STAGING.split('/')[i])), 'the three quote bodies change; the rollover trigger does not');
    const again = applyText('again.sql', text);
    assert.notEqual(again.status, 0);
    assert.match(again.output, /QUOTE_SALES_REP_PREFLIGHT/);
    console.log(`[quote-rep] candidate: refused in autocommit; applied (bodies ${bodies()}); a second apply refused`);
  }
  const NEW = bodies();

  // ---- AFTER: the contract's cases.
  const check = (o) => {
    assert.equal(o.adminDefault, `${REP},${ADMIN2},NULL,NULL,NULL`, '1: admin default = assigned rep if an active rep or admin');
    assert.equal(o.adminPick, `${REP2},${ADMIN2},NULL`, '2: admin names a rep, an admin, or nobody');
    assert.match(o.adminBad, /^QUOTE_REP_NOT_ELIGIBLE.* \| QUOTE_REP_NOT_ELIGIBLE/, '2: inactive and office refused');
    assert.equal(o.adminBadMade, '0', '2: a refused new quote is not made');
    assert.match(o.badKey, /^QUOTE_REP_INVALID.* \| QUOTE_REP_INVALID/, 'a malformed key is refused');
    assert.equal(o.repNew, `${REP},${REP},${REP}`, '3: a rep\'s new quote names the rep');
    assert.match(o.repOther, /^QUOTE_REP_NOT_ALLOWED/, '3: a rep cannot name another rep');
    assert.equal(o.repOtherMade, '0', '3: and no quote is made');
    assert.equal(`${o.keep},${o.keepSame}`, `${GONE},${GONE}`, '4: no key or the same rep keeps it, even an inactive one');
    assert.equal(o.oneUpdate, '2', '9: each save moves row_version once');
    assert.match(o.adminToGone, /^QUOTE_REP_NOT_ELIGIBLE/, '5: admin cannot name an office person');
    assert.equal(o.adminToGoneUnchanged, `${GONE}|true`, '5: a refused save changes nothing');
    assert.equal(`${o.adminChange},${o.adminClear}`, `${REP2},NULL`, '5: admin changes and clears');
    assert.equal(o.changeAnswer, REP2, 'the save answers the rep it stored');
    assert.equal(o.oneUpdateOnChange, '1', '9: a save that changes the rep moves row_version once');
    assert.equal(o.log, 'from [QREP] gone to [QREP] rep2 by [UNDO] Admin / from [QREP] rep2 to nobody by [UNDO] Admin',
      'each change of rep is logged once with the old and new rep and who (Mason 2026-12-13); unchanged saves log nothing');
    assert.equal(o.logReaders, '2,2,0', 'admins and reps read the rep log; Office does not (it cannot read quotes)');
    assert.equal(o.feedRep, '0', 'the rep change is not written to activity_feed, which Office reads');
    assert.equal(o.repSelf, REP, '6: creator rep NULL -> self');
    assert.match(o.repClear, /^QUOTE_REP_NOT_ALLOWED/, '6: rep cannot clear their name');
    assert.match(o.repTakeOver, /^QUOTE_REP_NOT_ALLOWED/, '6: rep cannot take over another rep\'s name');
    assert.equal(o.repKeepsOther, REP2, '6: the creator rep still saves with another rep named');
    assert.equal(o.repNoKeyOther, REP2, '6: and with no key');
    assert.equal(o.priceOnlySame, true, '7: another rep saves a sent quote with the same rep');
    assert.match(o.priceOnlyChange, /^QUOTE_REP_NOT_ALLOWED/, '7: and cannot change it');
    assert.equal(o.priceOnlyRep, REP, '7: rep unchanged');
    assert.equal(o.retry, `true|${REP2}|${REP2}`, '8: retry answers the first save');
    assert.match(o.retryConflict, /IDEMPOTENCY_PAYLOAD_CONFLICT/, '8: same key, another rep conflicts');
    assert.equal(`${o.dupAdmin},${o.dupRep}`, `${ADMIN2},${REP}`, '10: duplicate follows the new-quote rule');
    assert.equal(`${o.tmplAdmin},${o.tmplRep}`, `${REP},NULL,${REP}`, '10: template follows the new-quote rule');
    assert.equal(o.rollover, REP2, '11: rollover keeps the source rep');
    assert.equal(o.rolloverAdmin, REP, '11: rollover unchanged: an admin named on the source is replaced by its rep creator (#3509)');
    assert.equal(o.rolledOrderRep, REP, '13: orders from a rolled-over quote still credit the rep');
    assert.match(o.rolledClaim, /^QUOTE_REP_NOT_ALLOWED/, '6: the rep who rolled a blank booking over cannot claim it');
    assert.equal(o.rolledClaimRep, 'NULL', '6: and it stays blank');
    assert.equal(o.directWrite, 'denied,denied', '6: no signed-in rep or admin writes the rep column directly');
    assert.equal(o.directWriteRep, 'NULL', '6: so the blank rollover is still blank');
    // 13. Order credit on the records each path produced (the real reader, run on that quote).
    assert.equal(o.adminDefaultOrder, `${REP},NULL`, '13: admin default to a rep credits that rep; to an admin, nobody (#3509)');
    assert.equal(o.adminChangeOrder, REP2, '13: an admin change of rep moves later order credit to the new rep');
    assert.equal(o.dupRepOrder, REP, '13: a rep duplicate credits the rep');
    assert.equal(o.tmplAdminOrder, REP, '13: an admin template quote credits the customer rep');
    assert.equal(o.orderRep, `${REP},${REP2},${REP}`, '12: order rep unchanged: a quote naming an admin gives its rep creator (#3509); a rep, that rep; nobody, its rep creator');
  };
  const a = story();
  console.log('[quote-rep] AFTER observed:', JSON.stringify(a));
  check(a);
  console.log('[quote-rep] AFTER: cases 1-13 hold');

  // ---- Rollback, then re-apply.
  const back = applyText('reverse.sql', readFileSync(REVERSE, 'utf8'));
  assert.equal(back.status, 0, back.output);
  assert.equal(bodies(), STAGING, 'the rollback restores the four staging bodies');
  assert.equal(story().adminDefault, 'NULL,NULL,NULL,NULL,NULL', 'after the rollback nothing names a rep again');
  const backAgain = applyText('reverse-again.sql', readFileSync(REVERSE, 'utf8'));
  assert.notEqual(backAgain.status, 0, 'a second rollback is refused');
  assert.match(backAgain.output, /QUOTE_SALES_REP_REVERSE/);
  const reapply = applyText('reapply.sql', text);
  assert.equal(reapply.status, 0, reapply.output);
  assert.equal(bodies(), NEW);
  check(story());
  console.log('[quote-rep] rollback restores the bodies (a second one refused); the candidate re-applies and passes again');
  console.log('QUOTE_SALES_REP_PROOF_PASS');
} finally {
  let restored = true;
  if (REUSE && applied && bodies() !== STAGING) {
    const undo = applyText('reverse-cleanup.sql', readFileSync(REVERSE, 'utf8'));
    restored = undo.status === 0;
    if (!restored) { process.exitCode = 1; console.error(`[quote-rep] cleanup could not restore the staging bodies (migration record kept):\n${undo.output}`); }
  }
  if (REUSE && applied && restored) psql(`DELETE FROM supabase_migrations.schema_migrations WHERE version = '${CANDIDATE.slice(0, 14)}';`);
  if (!REUSE) removeContainer();
}
