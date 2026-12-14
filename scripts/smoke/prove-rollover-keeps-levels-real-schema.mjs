#!/usr/bin/env node
/**
 * Real-schema proof for 20270420160000_rollover_keeps_levels (#2788 follow-up, #2770 item 4).
 * Builds the production baseline plus every replayable migration before the candidate (Docker, no
 * network), makes bookings through the screens' RPCs (save_quote, create_quote_version,
 * rollover_quote_to_season), then checks a rollover before the candidate, after it, after the
 * rollback text (scripts/smoke/rollover-keeps-levels-reverse.sql) and after a re-apply.
 *   before (the bug)   a rolled-over Firm section comes over as Just quoting with no need date, and an
 *                      undrawn typed quantity (units_direct) comes over empty, so the new booking holds 0
 *                      once sent.
 *   after (rule 9)     each section keeps its level and its "set at switch-on" tag, and each undrawn line its
 *                      quantity (B7 "plus quantities"); its need date
 *                      moves into the target season by whole years (Feb 29 -> Feb 28), from the
 *                      booking's season, or from its earliest need date when it has none; each kept
 *                      level is logged (source 'rollover', who); a draft holds nothing (C2); once
 *                      sent, the Firm remainder holds with expiry new date + 14 days; a drawn
 *                      booking rolls over its remainder only, still Firm; the old booking keeps its
 *                      hold (rule 9: open and counted until the new one is sent, and after: closing
 *                      it is the rep's step); a replay makes nothing twice. Only an open source carries
 *                      levels and dates: a finished (accepted, fully drawn) Firm booking is renewed in full
 *                      but blank, so it holds 0 once sent (Taha, 2026-12-04).
 *   one successor      (Sol rounds 5 and 6 HIGH) a second rollover of a booking whose rolled-over booking
 *                      exists is refused (ROLLOVER_ALREADY_ROLLED, naming it), also when that successor was
 *                      accepted and fully drawn, and when it was itself rolled over and then closed; once the
 *                      successor is deleted, the booking rolls over again.
 *   apply              refused in autocommit; a second apply refused.
 *   rollback           the old body comes back (blank levels again); then the candidate re-applies.
 *
 * Run: node scripts/smoke/prove-rollover-keeps-levels-real-schema.mjs   (needs Docker)
 * Prints ROLLOVER_KEEPS_LEVELS_PROOF_PASS on success. CRX_PROVER_REUSE=1 with UNDO_PATHS_CONTAINER=<a kept
 * container built without the candidate> skips the build (and keeps the container).
 * ROLLOVER_CANDIDATE_PATH=<file>: prove another copy of the file. ROLLOVER_RED=1: skip the candidate and run the
 * AFTER checks on the staging body (the red run: it must fail).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const REUSE = process.env.CRX_PROVER_REUSE === '1';
const RED = process.env.ROLLOVER_RED === '1';
process.env.UNDO_PATHS_CONTAINER ||= `crx-rollover-${process.pid}-${Date.now().toString(36)}`;
const { buildContainer, removeContainer, seedUsers, scalar, psql, claims, USERS, NAME, docker, ROOT } =
  await import('./undo-paths/harness.mjs');

const CANDIDATE = '20270420160000_rollover_keeps_levels.sql';
const CANDIDATE_PATH = process.env.ROLLOVER_CANDIDATE_PATH || path.join(ROOT, 'supabase', 'migrations', CANDIDATE);
const REVERSE = path.join(ROOT, 'scripts', 'smoke', 'rollover-keeps-levels-reverse.sql');
const IMPL = 'public._rollover_quote_to_season_replay_impl_20261015(uuid,integer,uuid,text)';
const OLD_MD5 = 'eb9b65e556f3054d0751f3a7c08dce3f';
const { admin: ADMIN, rep: REP } = USERS;
const RUN = Date.now().toString(36);
const lit = (v) => `'${JSON.stringify(v).replaceAll("'", "''")}'::jsonb`;
const as = (uid) => `BEGIN; ${claims(uid)} SET LOCAL ROLE authenticated;`;

function applyText(name, text) {
  const local = path.join(tmpdir(), `roll-${RUN}-${name}`);
  writeFileSync(local, text);
  docker(['cp', local, `${NAME}:/tmp/roll-${RUN}-${name}`]);
  unlinkSync(local);
  const r = docker(['exec', '-i', NAME, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1',
    ...(name.startsWith('auto') ? [] : ['-1']), '-f', `/tmp/roll-${RUN}-${name}`], { allowFailure: true });
  return { status: r.status, output: `${r.stdout}\n${r.stderr}` };
}
const implMd5 = () => scalar(`SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = '${IMPL}'::regprocedure;`);

let product;
function seed() {
  product = randomUUID();
  psql(`BEGIN; ALTER TABLE public.products DISABLE TRIGGER trigger_y_require_governed_product_pricing;
    INSERT INTO public.products (id, product_name, unit_size, current_cost, tier1_price, inventory_unit, product_form)
      VALUES ('${product}', '[RO ${RUN}] Herbicide', 'gal', 3.00, 12.00, 'Gal', 'liquid');
    ALTER TABLE public.products ENABLE TRIGGER trigger_y_require_governed_product_pricing; COMMIT;`);
}

/** One signed-in RPC call; returns its JSON row or the error. */
function rpc(uid, call) {
  const r = psql(`${as(uid)} SELECT ${call}; COMMIT;`, { allowFailure: true });
  const row = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('{')).at(-1);
  return { ok: r.status === 0, out: `${r.stdout}\n${r.stderr}`, json: r.status === 0 && row ? JSON.parse(row) : null };
}
function must(res, what) { assert.ok(res.ok, `${what} failed:\n${res.out}`); return res.json; }
let keyN = 0;
const key = (t) => `roll-${RUN}-${t}-${(keyN += 1)}`;
const status = (q) => scalar(`SELECT status FROM public.quotes WHERE id = '${q}';`);
function send(q) {
  must(rpc(REP, `public.create_quote_version('${q}', '${REP}', 'presented', '${key('send')}',
    (SELECT row_version FROM public.quotes WHERE id = '${q}'))`), 'send');
  assert.equal(status(q), 'sent');
}
/** A sent booking made on the screen: sections [{name, conf, needed, qty}]. */
function book(tag, sections) {
  const farm = randomUUID();
  psql(`INSERT INTO public.customers (id, farm_name) VALUES ('${farm}', '[RO ${RUN}] ${tag} Farm');`);
  const quote = { quote_number: `QRO-${RUN}-${tag}`, status: 'draft', tier: 1, commission_split: { splits: [] },
    customer_id: farm, is_planned: false, section_ids_v1: true };
  const secs = sections.map((s, i) => ({ section_name: s.name, sort_order: i, needed_by_date: s.needed,
    ...(s.conf ? { confidence: s.conf } : {}),
    items: [{ product_id: product, sort_order: 0, calc_mode: 'units_direct', total_units_needed: s.qty, unit_size: 'gal' }] }));
  const q = must(rpc(REP, `public.save_quote(NULL, ${lit(quote)}, ${lit(secs)}, '${REP}', '${key(tag)}')`), `create ${tag}`).quote_id;
  send(q);
  return q;
}
function rollover(q, season, k = key('roll'), uid = REP) {
  return must(rpc(uid, `public.rollover_quote_to_season('${q}', ${season}, '${uid}', '${k}')`), 'rollover');
}
/** One open successor (Sol round 5 HIGH): the same remainder is never copied, and held, twice. */
function twice(tag) {
  const src = book(`${tag}-twice`, [{ name: 'A', conf: 'firm', needed: '2027-03-15', qty: 100 }]);
  const first = rollover(src, 2028);
  const again = rpc(REP, `public.rollover_quote_to_season('${src}', 2028, '${REP}', '${key('roll')}')`);
  assert.ok(!again.ok && /ROLLOVER_ALREADY_ROLLED/.test(again.out) && again.out.includes(first.quote_number),
    `a second rollover of the same open booking must be refused, naming the first:\n${again.out}`);
  assert.equal(scalar(`SELECT count(*) FROM public.quote_rollover_sources WHERE source_quote_id = '${src}';`), '1');
  const refusedAgain = (what) => {
    const r = rpc(REP, `public.rollover_quote_to_season('${src}', 2028, '${REP}', '${key('roll')}')`);
    assert.ok(!r.ok && /ROLLOVER_ALREADY_ROLLED/.test(r.out), `${what}: a second rollover must be refused:\n${r.out}`);
  };
  const setStatus = (q, s) => psql(`SET session_replication_role = replica; UPDATE public.quotes SET status = '${s}' WHERE id = '${q}';
    RESET session_replication_role;`, { user: 'supabase_admin' });
  // (Sol round 6 HIGH 1) The successor is sent, fully drawn and accepted: still refused.
  send(first.quote_id);
  psql(`INSERT INTO public.quote_product_draws (quote_id, product_id, quantity_drawn) VALUES ('${first.quote_id}', '${product}', 100);`);
  setStatus(first.quote_id, 'accepted');
  refusedAgain('an accepted, fully drawn successor');
  // (Sol round 6 HIGH 2) A -> B -> C, then B closed: A is still refused (B exists).
  const c = rollover(first.quote_id, 2029);
  setStatus(first.quote_id, 'closed_short');
  refusedAgain('a successor rolled over again and closed');
  assert.ok(c.quote_id);
  psql(`UPDATE public.quotes SET deleted_at = now() WHERE id = '${first.quote_id}';`);
  const second = rollover(src, 2028);
  assert.notEqual(second.quote_id, first.quote_id, 'once the first is deleted, the booking rolls over again');
}

/** name=level|need date|tag|qty for each section, in order. */
const sections = (q) => scalar(`SELECT string_agg(s.section_name || '=' || COALESCE(s.confidence, '') || '|'
    || COALESCE(s.needed_by_date::text, '') || '|' || s.confidence_set_at_switch_on || '|'
    || COALESCE((SELECT trim_scale(SUM(i.total_units_needed))::text FROM public.quote_items i WHERE i.section_id = s.id), '0'),
    ',' ORDER BY s.sort_order) FROM public.quote_sections s WHERE s.quote_id = '${q}';`);
const holds = (q) => scalar(`SELECT COALESCE(string_agg(trim_scale(quantity)::text || '@' || expires_at::text, ',' ORDER BY expires_at), '')
  FROM public.inventory_holds WHERE is_active AND hold_type = 'crop_program' AND source_id = '${q}';`);
const logRows = (q) => scalar(`SELECT COALESCE(string_agg(section_name || ':' || COALESCE(from_level, '-') || '>' || COALESCE(to_level, '-')
    || ':' || source || ':' || COALESCE(changed_by::text, 'system'), ',' ORDER BY id), '')
  FROM public.quote_section_confidence_changes WHERE quote_id = '${q}';`);

/** The same rollover story, read back as facts. */
function story(tag) {
  // Firm (tagged at switch-on), Maybe, and a blank leap-day section; no season on the booking (the screen sets none).
  const src = book(`${tag}-src`, [{ name: 'A', conf: 'firm', needed: '2027-03-15', qty: 100 },
    { name: 'B', conf: 'maybe', needed: '2027-05-01', qty: 50 }, { name: 'C', needed: '2028-02-29', qty: 30 }]);
  psql(`UPDATE public.quote_sections SET confidence_set_at_switch_on = true WHERE quote_id = '${src}' AND section_name = 'A';`);
  const k = key('roll');
  const r = rollover(src, 2028, k);
  const again = rollover(src, 2028, k);
  const n = r.quote_id;
  const facts = { replay: again.quote_id === n, srcHolds: holds(src), sections: sections(n), log: logRows(n), draftHolds: holds(n) };
  send(n);
  Object.assign(facts, { sentHolds: holds(n), srcHoldsAfterSend: holds(src) });
  // A rolled-over booking has a season: the next rollover moves by it (2028 -> 2030 is two years).
  const n2 = rollover(n, 2030).quote_id;
  facts.second = sections(n2);
  // A drawn booking rolls over only its remainder, still Firm.
  const drawn = book(`${tag}-drawn`, [{ name: 'A', conf: 'firm', needed: '2027-04-01', qty: 100 }]);
  psql(`INSERT INTO public.quote_product_draws (quote_id, product_id, quantity_drawn) VALUES ('${drawn}', '${product}', 60);`);
  const n3 = rollover(drawn, 2028).quote_id;
  send(n3);
  Object.assign(facts, { drawnSections: sections(n3), drawnHolds: holds(n3) });
  // A finished booking (accepted, fully drawn) is renewed in full (2026-06-10 open-only draw rule) but blank.
  const done = book(`${tag}-done`, [{ name: 'A', conf: 'firm', needed: '2027-04-01', qty: 100 }]);
  psql(`INSERT INTO public.quote_product_draws (quote_id, product_id, quantity_drawn) VALUES ('${done}', '${product}', 100);`);
  psql(`SET session_replication_role = replica; UPDATE public.quotes SET status = 'accepted' WHERE id = '${done}';
    RESET session_replication_role;`, { user: 'supabase_admin' });
  const n4 = rollover(done, 2028).quote_id;
  send(n4);
  Object.assign(facts, { doneSections: sections(n4), doneHolds: holds(n4), doneLog: logRows(n4) });
  return facts;
}

try {
  if (!REUSE) { buildContainer({ stopBefore: CANDIDATE }); seedUsers(); }
  assert.equal(implMd5(), OLD_MD5, 'the rollover body must start as the pinned staging body');
  seed();

  // ---- BEFORE: the bug (#2788 follow-up, #2770 item 4).
  const before = story('before');
  assert.equal(before.sections, 'A=||false|0,B=||false|0,C=||false|0', 'BEFORE levels, need dates and typed quantities are dropped');
  assert.equal(before.sentHolds, '', 'BEFORE a rolled-over Firm booking holds nothing once sent');
  assert.equal(before.log, '');
  assert.equal(before.doneSections, 'A=||false|0', 'BEFORE a finished booking renews blank with its typed quantity dropped');
  assert.equal(before.srcHolds, '100@2027-03-29', 'BEFORE the old booking keeps its hold');
  console.log('[rollover] BEFORE: Firm/Maybe come over as Just quoting with no need date and no typed quantity; once sent the new booking holds 0');

  // ---- The candidate.
  const text = readFileSync(CANDIDATE_PATH, 'utf8');
  let newMd5;
  if (!RED) {
    const auto = applyText('auto.sql', text);
    assert.notEqual(auto.status, 0, 'autocommit must be refused');
    assert.match(auto.output, /apply this file as one transaction/);
    assert.equal(implMd5(), OLD_MD5);
    const ok = applyText('cand.sql', text);
    assert.equal(ok.status, 0, ok.output);
    newMd5 = implMd5();
    assert.notEqual(newMd5, OLD_MD5);
    const again = applyText('again.sql', text);
    assert.notEqual(again.status, 0);
    assert.match(again.output, /ROLLOVER_KEEPS_LEVELS_PREFLIGHT/);
    console.log(`[rollover] candidate: refused in autocommit; applied (body ${newMd5}); a second apply refused`);
  }

  // ---- AFTER: rule 9.
  const after = story('after');
  assert.ok(after.replay, 'a replay returns the same booking');
  assert.equal(after.sections, 'A=firm|2028-03-15|true|100,B=maybe|2028-05-01|false|50,C=|2029-02-28|false|30',
    'each section keeps its level and tag; need dates move one season (Feb 29 -> Feb 28)');
  assert.equal(after.log, `A:->firm:rollover:${REP},B:->maybe:rollover:${REP}`, 'each kept level is logged once, by who rolled over');
  assert.equal(after.draftHolds, '', 'a draft holds nothing (C2)');
  assert.equal(after.sentHolds, '100@2028-03-29', 'once sent, the Firm section holds, expiring 14 days after its new need date');
  assert.equal(after.srcHolds, '100@2027-03-29', 'the old booking keeps its hold until the new one is sent (rule 9)');
  assert.equal(after.srcHoldsAfterSend, '100@2027-03-29', 'and after: closing it is the rep\'s step (B7, not built)');
  assert.equal(after.second, 'A=firm|2030-03-15|true|100,B=maybe|2030-05-01|false|50,C=|2031-02-28|false|30',
    'a booking with a season moves by it');
  assert.equal(after.drawnSections, 'A=firm|2028-04-01|false|40', 'a drawn booking rolls over its remainder, still Firm');
  assert.equal(after.drawnHolds, '40@2028-04-15');
  assert.equal(after.doneSections, 'A=||false|100', 'a finished Firm booking renews in full, blank, with no need date');
  assert.equal(after.doneHolds, '', 'so once sent it holds nothing (no double hold)');
  assert.equal(after.doneLog, '', 'and logs no level');
  twice('after');
  console.log('[rollover] AFTER: levels, tag and need dates (moved to the target season) carried; logged; a sent Firm rollover holds; a finished booking renews in full but blank (holds 0); replay safe');

  // ---- Rollback, then re-apply.
  const back = applyText('reverse.sql', readFileSync(REVERSE, 'utf8'));
  assert.equal(back.status, 0, back.output);
  assert.equal(implMd5(), OLD_MD5, 'the rollback restores the staging body');
  const rolledBack = story('rollback');
  assert.equal(rolledBack.sections, 'A=||false|0,B=||false|0,C=||false|0', 'after the rollback a rollover drops levels, dates and typed quantities again');
  const backAgain = applyText('reverse-again.sql', readFileSync(REVERSE, 'utf8'));
  assert.notEqual(backAgain.status, 0, 'a second rollback is refused');
  assert.match(backAgain.output, /ROLLOVER_KEEPS_LEVELS_REVERSE/);
  const reapply = applyText('reapply.sql', text);
  assert.equal(reapply.status, 0, reapply.output);
  assert.equal(implMd5(), newMd5);
  twice('reapply');
  assert.equal(story('reapply').sections, 'A=firm|2028-03-15|true|100,B=maybe|2028-05-01|false|50,C=|2029-02-28|false|30');
  console.log('[rollover] rollback restores the old body (a second one refused); the candidate re-applies');

  console.log('ROLLOVER_KEEPS_LEVELS_PROOF_PASS');
} finally {
  if (!REUSE) removeContainer();
}
