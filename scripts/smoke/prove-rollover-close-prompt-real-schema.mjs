#!/usr/bin/env node
/**
 * Real-schema proof for 20270420170000_rollover_close_prompt (B7 close prompt; Taha 2026-12-06).
 * Builds the production baseline plus every replayable migration before the candidate (so 20270420160000,
 * roll over keeps levels, is in), makes bookings through the screens' RPCs, then checks:
 *   before            the four gaps accepted until B7 are real: a stale copied Firm level sends; draws come off a
 *                     Maybe line first so the Firm remainder is too large; an undated Firm section sends; a sent
 *                     successor deleted lets the booking roll over again.
 *   close             close_rolled_over_source closes the old booking's rest (holds released) once the new one is
 *                     sent; a retry replays; it needs a key; refused before Send, for a booking that was not
 *                     rolled over, for a driver, and while the old booking has an open order or an active job.
 *   state             get_rollover_close_state: none before Send, ready, blocked (naming the order and job), the
 *                     old booking's "replaced" line, none once closed.
 *   send check        ROLLOVER_FIRM_NEEDS_DATE; ROLLOVER_SOURCE_CHANGED per product (also for a Firm section
 *                     re-created under a new id, and editing another product does not clear it); a changed
 *                     quantity or level sends.
 *   draw order        draws come off Firm lines first, also when what is left exceeds the Firm lines and the
 *                     draws come from an order and from jobs in mixed statuses.
 *   one successor     a sent successor deleted, a draft successor rolled over again and deleted, and a fulfilled
 *                     successor deleted all stay refused; a never-sent draft deleted can be redone.
 *   apply / rollback  refused in autocommit; a second apply refused; the rollback drops the close and restores
 *                     20270420160000's body but keeps the Send check (a stale booking rolled over before it is
 *                     still refused); a second rollback refused; the candidate re-applies.
 *
 * Run: node scripts/smoke/prove-rollover-close-prompt-real-schema.mjs   (needs Docker)
 * Prints ROLLOVER_CLOSE_PROMPT_PROOF_PASS. CRX_PROVER_REUSE=1 with UNDO_PATHS_CONTAINER=<kept container built
 * without the candidate> skips the build and keeps the container.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const REUSE = process.env.CRX_PROVER_REUSE === '1';
process.env.UNDO_PATHS_CONTAINER ||= `crx-rollclose-${process.pid}-${Date.now().toString(36)}`;
const { buildContainer, removeContainer, seedUsers, scalar, psql, claims, USERS, NAME, docker, ROOT } =
  await import('./undo-paths/harness.mjs');

const CANDIDATE = '20270420170000_rollover_close_prompt.sql';
const CANDIDATE_PATH = path.join(ROOT, 'supabase', 'migrations', CANDIDATE);
const REVERSE = path.join(ROOT, 'scripts', 'smoke', 'rollover-close-prompt-reverse.sql');
const IMPL = 'public._rollover_quote_to_season_replay_impl_20261015(uuid,integer,uuid,text)';
const M1_MD5 = '4c5a52c759756d300b4f1ee3fdfcea90';
const { admin: ADMIN, rep: REP, driver: DRIVER } = USERS;
const RUN = Date.now().toString(36);
const lit = (v) => `'${JSON.stringify(v).replaceAll("'", "''")}'::jsonb`;
const as = (uid) => `BEGIN; ${claims(uid)} SET LOCAL ROLE authenticated;`;

function applyText(name, text) {
  const local = path.join(tmpdir(), `rclose-${RUN}-${name}`);
  writeFileSync(local, text);
  docker(['cp', local, `${NAME}:/tmp/rclose-${RUN}-${name}`]);
  unlinkSync(local);
  const r = docker(['exec', '-i', NAME, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1',
    ...(name.startsWith('auto') ? [] : ['-1']), '-f', `/tmp/rclose-${RUN}-${name}`], { allowFailure: true });
  return { status: r.status, output: `${r.stdout}\n${r.stderr}` };
}
const implMd5 = () => scalar(`SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = '${IMPL}'::regprocedure;`);

const P = {};
function seedProducts() {
  for (const tag of ['atz', 'ams']) {
    P[tag] = randomUUID();
    psql(`BEGIN; ALTER TABLE public.products DISABLE TRIGGER trigger_y_require_governed_product_pricing;
      INSERT INTO public.products (id, product_name, unit_size, current_cost, tier1_price, inventory_unit, product_form)
        VALUES ('${P[tag]}', '[RC ${RUN}] ${tag}', 'gal', 3.00, 12.00, 'Gal', 'liquid');
      ALTER TABLE public.products ENABLE TRIGGER trigger_y_require_governed_product_pricing; COMMIT;`);
  }
}

function rpc(uid, call) {
  const r = psql(`${as(uid)} SELECT ${call}; COMMIT;`, { allowFailure: true });
  const row = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('{')).at(-1);
  return { ok: r.status === 0, out: `${r.stdout}\n${r.stderr}`, json: r.status === 0 && row ? JSON.parse(row) : null };
}
function sqlAs(uid, q) {
  const r = psql(`${as(uid)} ${q} COMMIT;`, { allowFailure: true });
  return { ok: r.status === 0, out: `${r.stdout}\n${r.stderr}` };
}
function must(res, what) { assert.ok(res.ok, `${what} failed:\n${res.out}`); return res.json; }
function refused(res, re, what) { assert.ok(!res.ok && re.test(res.out), `${what} must be refused with ${re}:\n${res.out}`); }
let keyN = 0;
const key = (t) => `rclose-${RUN}-${t}-${(keyN += 1)}`;
const status = (q) => scalar(`SELECT status FROM public.quotes WHERE id = '${q}';`);
const trySend = (q) => rpc(REP, `public.create_quote_version('${q}', '${REP}', 'presented', '${key('send')}',
    (SELECT row_version FROM public.quotes WHERE id = '${q}'))`);
function send(q) { must(trySend(q), 'send'); assert.equal(status(q), 'sent'); }
const asAdmin = (sql) => psql(`SET session_replication_role = replica; ${sql} RESET session_replication_role;`, { user: 'supabase_admin' });
const setStatus = (q, s) => asAdmin(`UPDATE public.quotes SET status = '${s}' WHERE id = '${q}';`);
const draw = (q, prod, n) => psql(`INSERT INTO public.quote_product_draws (quote_id, product_id, quantity_drawn)
    VALUES ('${q}', '${P[prod]}', ${n}) ON CONFLICT (quote_id, product_id) DO UPDATE SET quantity_drawn = quote_product_draws.quantity_drawn + ${n};`);

/** A booking made on the screen: sections [{name, conf, needed, items: [[prod, qty], ...]}]; sent unless draft. */
function book(tag, sections, { draft = false } = {}) {
  const farm = randomUUID();
  psql(`INSERT INTO public.customers (id, farm_name) VALUES ('${farm}', '[RC ${RUN}] ${tag} Farm');`);
  const quote = { quote_number: `QRC-${RUN}-${tag}`, status: 'draft', tier: 1, commission_split: { splits: [] },
    customer_id: farm, is_planned: true, section_ids_v1: true };
  const secs = sections.map((s, i) => ({ section_name: s.name, sort_order: i, needed_by_date: s.needed ?? null,
    ...(s.conf ? { confidence: s.conf } : {}),
    items: s.items.map(([prod, qty], j) => ({ product_id: P[prod], sort_order: j, calc_mode: 'units_direct', total_units_needed: qty, unit_size: 'gal' })) }));
  const q = must(rpc(REP, `public.save_quote(NULL, ${lit(quote)}, ${lit(secs)}, '${REP}', '${key(tag)}')`), `create ${tag}`).quote_id;
  if (!draft) send(q);
  return q;
}
const firm = (qty, prod = 'atz', needed = '2027-03-15') => ({ name: 'F', conf: 'firm', needed, items: [[prod, qty]] });
const tryRoll = (q, season = 2028, k = key('roll')) => rpc(REP, `public.rollover_quote_to_season('${q}', ${season}, '${REP}', '${k}')`);
const roll = (q, season = 2028) => must(tryRoll(q, season), 'rollover');
const holds = (q) => scalar(`SELECT COALESCE(string_agg(trim_scale(quantity)::text, ',' ORDER BY quantity), '')
  FROM public.inventory_holds WHERE is_active AND hold_type = 'crop_program' AND source_id = '${q}';`);
/** name=level|qty per section of a booking, in order. */
const sections = (q) => scalar(`SELECT string_agg(s.section_name || '=' || COALESCE(s.confidence, '') || '|'
    || COALESCE((SELECT trim_scale(SUM(i.total_units_needed))::text FROM public.quote_items i WHERE i.section_id = s.id), '0'),
    ',' ORDER BY s.sort_order) FROM public.quote_sections s WHERE s.quote_id = '${q}';`);
const setFirmQty = (q, prod, qty) => psql(`UPDATE public.quote_items i SET total_units_needed = ${qty}
  FROM public.quote_sections s WHERE s.id = i.section_id AND s.quote_id = '${q}' AND s.confidence = 'firm' AND i.product_id = '${P[prod]}';`);
const state = (uid, q) => must(rpc(uid, `public.get_rollover_close_state('${q}')`), 'state');
const close = (uid, q, k) => rpc(uid, `public.close_rolled_over_source('${q}', '${uid}', ${k === null ? 'NULL' : `'${k}'`})`);
function openOrder(src) {
  const n = `ORC-${RUN}-${(keyN += 1)}`;
  asAdmin(`INSERT INTO public.orders (order_number, customer_id, quote_id, status)
    SELECT '${n}', customer_id, id, 'confirmed' FROM public.quotes WHERE id = '${src}';`);
  return n;
}
function activeJob(src) {
  const n = `JRC-${RUN}-${(keyN += 1)}`;
  asAdmin(`INSERT INTO public.jobs (job_number, customer_id, job_date, quote_id, status)
    SELECT '${n}', customer_id, DATE '2027-03-14', id, 'scheduled' FROM public.quotes WHERE id = '${src}';`);
  return n;
}

/** A job draw on the booking, on a job in the given status (every status counts as drawn, #2788). */
function jobDraw(q, prod, n, jobStatus) {
  const job = randomUUID();
  asAdmin(`INSERT INTO public.jobs (id, job_number, customer_id, job_date, quote_id, status)
      SELECT '${job}', 'JRC-${RUN}-${(keyN += 1)}', customer_id, DATE '2027-03-10', id, '${jobStatus}' FROM public.quotes WHERE id = '${q}';
    INSERT INTO public.job_product_draws (job_id, quote_id, product_id, quantity_drawn) VALUES ('${job}', '${q}', '${P[prod]}', ${n});`);
}

/** The four gaps, read back as facts (true = the gap is closed). */
function gaps(tag) {
  const out = {};
  // Stale level: copied Firm 100, then the old booking draws 30 more.
  const s1 = book(`${tag}-stale`, [firm(100)]);
  const n1 = roll(s1).quote_id;
  draw(s1, 'atz', 30);
  out.stale = !trySend(n1).ok;
  // Draw order: Maybe first, Firm second, 100 drawn against the Firm commitment.
  const s2 = book(`${tag}-order`, [{ name: 'M', conf: 'maybe', needed: '2027-05-01', items: [['atz', 100]] }, { ...firm(100), name: 'F' }]);
  draw(s2, 'atz', 100);
  const n2 = roll(s2).quote_id;
  out.order = sections(n2) === 'M=maybe|100,F=firm|0';
  out.orderSections = sections(n2);
  // Draw order, mixed: Firm lines (40 + 30) smaller than what is left (310 - 100), drawn by an order and by jobs
  // in three statuses. Firm first: both Firm lines are used up and only the last 30 comes off Maybe.
  const m = book(`${tag}-mixed`, [{ name: 'M', conf: 'maybe', needed: '2027-05-01', items: [['atz', 200]] },
    { ...firm(40), name: 'F1' }, { ...firm(30), name: 'F2' }]);
  draw(m, 'atz', 45);
  jobDraw(m, 'atz', 25, 'completed');
  jobDraw(m, 'atz', 20, 'in_progress');
  jobDraw(m, 'atz', 10, 'cancelled');
  const nm = roll(m).quote_id;
  out.mixedSections = sections(nm);
  out.mixed = out.mixedSections === 'M=maybe|170,F1=firm|0,F2=firm|0';
  out.mixedCopied = scalar(`SELECT COALESCE(to_jsonb(r)->>'copied_firm', 'null') FROM public.quote_rollover_sources r WHERE r.quote_id = '${nm}';`);
  out.mixedSends = trySend(nm).ok;
  // Undated Firm.
  const s3 = book(`${tag}-undated`, [firm(40, 'atz', null)]);
  const n3 = roll(s3).quote_id;
  out.undated = !trySend(n3).ok;
  // Sent successor deleted.
  const s4 = book(`${tag}-deleted`, [firm(10)]);
  const n4 = roll(s4).quote_id;
  send(n4);
  psql(`UPDATE public.quotes SET deleted_at = now() WHERE id = '${n4}';`);
  out.deleted = !tryRoll(s4).ok;
  return out;
}

/** Taha 2026-12-08: an unedited rolled-over booking keeps its money. A sent booking with a drawn Firm line
 * (remainder copy), an undrawn Maybe line and a rate-per-acre line, rolled over; returns each new line's
 * total|profit|margin|$-per-acre|oz-per-acre (largest first) and the new booking's total|cost|profit|margin. */
function money(tag) {
  const farm = randomUUID();
  psql(`INSERT INTO public.customers (id, farm_name) VALUES ('${farm}', '[RC ${RUN}] ${tag} Farm');`);
  const quote = { quote_number: `QRC-${RUN}-${tag}`, status: 'draft', tier: 1, commission_split: { splits: [] },
    customer_id: farm, is_planned: true, section_ids_v1: true };
  const secs = [
    { section_name: 'F', sort_order: 0, needed_by_date: '2027-03-15', confidence: 'firm',
      items: [{ product_id: P.atz, sort_order: 0, calc_mode: 'units_direct', total_units_needed: 150, unit_size: 'gal' }] },
    { section_name: 'M', sort_order: 1, needed_by_date: '2027-05-01', confidence: 'maybe',
      items: [{ product_id: P.ams, sort_order: 0, calc_mode: 'units_direct', total_units_needed: 80, unit_size: 'gal' },
        { product_id: P.ams, sort_order: 1, calc_mode: 'rate_acres', actual_rate: 32, rate_unit: 'oz', acres: 40, unit_size: 'gal' }] },
  ];
  const s = must(rpc(REP, `public.save_quote(NULL, ${lit(quote)}, ${lit(secs)}, '${REP}', '${key(tag)}')`), `create ${tag}`).quote_id;
  send(s);
  draw(s, 'atz', 50);
  const n = roll(s).quote_id;
  return { n, ...moneyOf(n) };
}
/** A booking's stored money as text, not rounded for display, so a fractional cent shows (Sol B7 r5 LOW 35). */
function moneyOf(n) {
  const two = (c) => `COALESCE(${c}::text, 'null')`;
  return {
    lines: scalar(`SELECT string_agg(${two('total_price')} || '/' || ${two('profit')} || '/' || ${two('net_margin')} || '/'
        || ${two('price_per_acre')} || '/' || ${two('oz_per_acre')}, ',' ORDER BY total_price DESC, id)
      FROM public.quote_items WHERE quote_id = '${n}';`),
    quote: scalar(`SELECT ${two('total_price')} || '|' || ${two('total_cost')} || '|' || ${two('total_profit')} || '|' || ${two('total_margin_pct')}
      FROM public.quotes WHERE id = '${n}';`),
  };
}
const MONEY_LINES = '1200.00/900.00/75.00/0/0,960.00/720.00/75.00/0/0,120.00/90.00/75.00/3.00/32.00';
const MONEY_QUOTE = '2280.00|570.00|1710.00|75.00';
const MONEY_ZERO = '0|0|0|0';

try {
  if (!REUSE) { buildContainer({ stopBefore: CANDIDATE }); seedUsers(); }
  assert.equal(implMd5(), M1_MD5, 'the rollover body must start as 20270420160000\'s');
  seedProducts();

  // ---- BEFORE: the four gaps accepted until B7 are real.
  const before = gaps('before');
  assert.deepEqual([before.stale, before.order, before.undated, before.deleted], [false, false, false, false],
    `BEFORE every gap must be open: ${JSON.stringify(before)}`);
  assert.equal(before.orderSections, 'M=maybe|0,F=firm|100', 'BEFORE draws come off the Maybe line first');
  assert.equal(before.mixedSections, 'M=maybe|100,F1=firm|40,F2=firm|30', 'BEFORE mixed draws come off Maybe first');
  assert.equal(before.mixed, false);
  const moneyBefore = money('money-before');
  assert.equal(moneyBefore.quote, MONEY_ZERO, `BEFORE an unedited rolled-over booking totals $0: ${JSON.stringify(moneyBefore)}`);
  const moneySent = money('money-sent-before');
  send(moneySent.n);
  console.log('[close] BEFORE: a stale level sends, the Firm remainder is too large, an undated Firm sends, a deleted sent successor rolls again');

  // Luna r7 HIGH: made before B7, a draft with a rep-set sent_at and a booking really sent.
  const sForge = book('forged', [firm(100)]);
  const nForge = roll(sForge).quote_id;
  assert.ok(sqlAs(REP, `UPDATE public.quotes SET sent_at = now() WHERE id = '${nForge}';`).ok, 'a rep sets sent_at on a draft');
  const sPre = book('presend', [firm(100)]);
  const nPre = roll(sPre).quote_id;
  send(nPre);
  // Sol r2 HIGH 1: siblings the old body allowed. L1: B sent, deleted, C made. L2: B never sent, deleted, C made.
  // L3: B never sent, deleted, C made; B is brought back later by an operator.
  const L = {};
  for (const tag of ['l1', 'l2', 'l3']) {
    L[tag] = { a: book(`legacy-${tag}`, [firm(50)]) };
    L[tag].b = roll(L[tag].a).quote_id;
    if (tag === 'l1') send(L[tag].b);
    psql(`UPDATE public.quotes SET deleted_at = now() WHERE id = '${L[tag].b}';`);
    L[tag].c = roll(L[tag].a).quote_id;
  }
  // Sol r2 MED 6: a sent booking later cancelled, and a never-sent rollover closed by application.
  const sCan = book('cancelled', [firm(20)]);
  const nCan = roll(sCan).quote_id;
  send(nCan);
  setStatus(nCan, 'cancelled');
  const sCba = book('cba', [firm(20)]);
  const nCba = roll(sCba).quote_id;
  setStatus(nCba, 'closed_by_application');
  // Sol r2 HIGH 3: a draft whose source was closed short before B7.
  const sShut = book('shut', [firm(100)]);
  const nShut = roll(sShut).quote_id;
  setStatus(sShut, 'closed_short');

  // ---- The candidate.
  const text = readFileSync(CANDIDATE_PATH, 'utf8');
  const auto = applyText('auto.sql', text);
  assert.notEqual(auto.status, 0, 'autocommit must be refused');
  assert.match(auto.output, /apply this file as one transaction/);
  const ok = applyText('cand.sql', text);
  assert.equal(ok.status, 0, ok.output);
  const newMd5 = implMd5();
  assert.notEqual(newMd5, M1_MD5);
  const again = applyText('again.sql', text);
  assert.notEqual(again.status, 0);
  assert.match(again.output, /ROLLOVER_CLOSE_PROMPT_PREFLIGHT/);
  assert.equal(scalar(`SELECT (send_checked_at IS NULL)::text || '|' || (copied_firm IS NOT NULL)::text
    FROM public.quote_rollover_sources WHERE quote_id = '${nForge}';`), 'true|true', 'a forged sent_at is not a Send; its copy is backfilled');
  assert.equal(scalar(`SELECT send_checked_at IS NOT NULL FROM public.quote_rollover_sources WHERE quote_id = '${nPre}';`), 't',
    'a booking sent before B7 counts as checked');
  draw(sForge, 'atz', 30);
  refused(trySend(nForge), /ROLLOVER_SOURCE_CHANGED/, 'a draft with a forged sent_at, made before B7');
  refused(trySend(L.l1.c), /ROLLOVER_ALREADY_ROLLED: last season's booking was already rolled over to [^ ]+, which was sent or drawn on before it was deleted/,
    'a sibling of a sent, deleted successor (made before B7)');
  send(L.l2.c);
  psql(`UPDATE public.quotes SET deleted_at = NULL WHERE id = '${L.l3.b}';`);
  refused(trySend(L.l3.c), /ROLLOVER_ALREADY_ROLLED: last season's booking was also rolled over to/, 'two live siblings (made before B7)');
  const marks = (q) => scalar(`SELECT (send_checked_at IS NOT NULL)::text FROM public.quote_rollover_sources WHERE quote_id = '${q}';`);
  assert.equal(marks(nCan) + '|' + marks(nCba), 'true|false', 'Send history, not status: sent-then-cancelled counts, closed by application unsent does not');
  assert.equal(scalar(`SELECT (copied_firm IS NOT NULL)::text FROM public.quote_rollover_sources WHERE quote_id = '${nShut}';`), 'true',
    'a draft of a closed source is backfilled too');
  refused(trySend(nShut), /ROLLOVER_SOURCE_CHANGED: Check [^:]+: last season's booking now has 0 /, 'a draft whose source closed before B7');
  // Sol B7 r5 HIGH 5: the $0.00 draft made before B7 gets its money; the booking sent at $0.00 keeps what it froze.
  assert.deepEqual(moneyOf(moneyBefore.n), { lines: MONEY_LINES, quote: MONEY_QUOTE }, 'a $0.00 draft made before B7 is fixed');
  assert.equal(moneyOf(moneySent.n).quote, MONEY_ZERO, 'a booking sent before B7 is not changed');
  console.log(`[close] candidate: refused in autocommit; applied (body ${newMd5}); a second apply refused; the backfill trusts status, not sent_at`);

  // ---- AFTER: the four gaps are closed.
  const after = gaps('after');
  assert.deepEqual([after.stale, after.order, after.undated, after.deleted], [true, true, true, true],
    `AFTER every gap must be closed: ${JSON.stringify(after)}`);
  assert.equal(after.mixedSections, 'M=maybe|170,F1=firm|0,F2=firm|0',
    'AFTER draws by an order and by completed, in-progress and cancelled jobs come off both Firm lines first');
  // A used-up Firm line is not copied, so the snapshot is empty: carried, with no Firm to compare at Send.
  assert.deepEqual(JSON.parse(after.mixedCopied), {}, 'the snapshot records the Firm it copied: none');
  assert.equal(after.mixedSends, true, 'a used-up Firm copy sends (nothing stale to refuse)');
  console.log('[close] draw order: order + job draws in mixed statuses use up the Firm lines first; the rest comes off Maybe');

  // ---- Close the rest.
  const src = book('ready', [firm(150), { name: 'M', conf: 'maybe', needed: '2027-05-01', items: [['ams', 80]] }]);
  draw(src, 'atz', 50);
  assert.equal(holds(src), '100', 'the old booking holds its Firm remainder');
  const nb = roll(src).quote_id;
  assert.equal(state(REP, nb).state, 'none', 'nothing to prompt before the new booking is sent');
  refused(close(REP, nb, key('close')), /ROLLOVER_CLOSE_NOT_SENT/, 'a close before Send');
  send(nb);
  const ready = state(REP, nb);
  assert.equal(ready.state, 'ready');
  assert.equal(ready.source.id, src);
  assert.ok(ready.open_since, 'open since the Send');
  const atz = ready.lines.find((l) => l.product_id === P.atz);
  assert.deepEqual([atz.booked, atz.drawn, atz.held, atz.unit], [150, 50, 100, 'Gal']);
  assert.deepEqual(state(ADMIN, src), { role: 'source', state: 'replaced',
    successor: { id: nb, quote_number: scalar(`SELECT quote_number FROM public.quotes WHERE id = '${nb}';`) } });
  assert.equal(holds(src) + '|' + holds(nb), '100|100', 'both hold until the rest is closed');
  refused(close(REP, nb, null), /IDEMPOTENCY_KEY_REQUIRED/, 'a close with no key');
  refused(close(DRIVER, nb, key('close')), /INSUFFICIENT_ROLE/, 'a driver');
  refused(rpc(DRIVER, `public.get_rollover_close_state('${nb}')`), /INSUFFICIENT_ROLE/, 'a driver reading the state');
  refused(close(REP, src, key('close')), /ROLLOVER_CLOSE_NOT_ROLLED/, 'a close from a booking that was not rolled over');
  const k = key('close');
  const done = must(close(REP, nb, k), 'close the rest');
  assert.equal(done.status, 'closed_short');
  assert.equal(status(src), 'closed_short');
  assert.equal(holds(src), '', 'the old booking\'s hold is released');
  assert.equal(holds(nb), '100', 'the new booking keeps its own hold');
  const replay = must(close(REP, nb, k), 'replay');
  assert.equal(replay.status, 'closed_short', 'a retry with the same key replays');
  assert.equal(scalar(`SELECT count(*) FROM public.activity_feed WHERE event_type = 'quote_closed_short' AND related_entity_id = '${src}';`), '1',
    'one close, one activity row');
  assert.equal(state(REP, nb).state, 'none', 'nothing to prompt once closed');
  // Luna r3 LOW 4: a booking rolled over in turn (A -> B -> C) still says what replaced it once C is sent.
  const nc = roll(nb, 2029).quote_id;
  send(nc);
  assert.deepEqual(state(REP, nb), { role: 'source', state: 'replaced',
    successor: { id: nc, quote_number: scalar(`SELECT quote_number FROM public.quotes WHERE id = '${nc}';`) } });
  console.log('[close] close: refused before Send, keyless, for a driver and from a booking not rolled over; releases the old hold once; a retry replays; a chain shows its own replacement');

  // ---- Blocked by open work.
  const busy = book('busy', [firm(100)]);
  const nBusy = roll(busy).quote_id;
  send(nBusy);
  const ord = openOrder(busy);
  const job = activeJob(busy);
  const blocked = state(REP, nBusy);
  assert.equal(blocked.state, 'blocked');
  assert.deepEqual(blocked.blockers.map((b) => `${b.kind}:${b.number}:${b.status}`), [`job:${job}:scheduled`, `order:${ord}:confirmed`]);
  const r1 = close(REP, nBusy, key('close'));
  refused(r1, /ROLLOVER_SOURCE_HAS_OPEN_WORK/, 'a close with an open order and job');
  assert.ok(r1.out.includes(ord) && r1.out.includes(job), 'the refusal names each blocker');
  asAdmin(`UPDATE public.jobs SET status = 'cancelled' WHERE job_number = '${job}';`);
  refused(close(REP, nBusy, key('close')), /ROLLOVER_SOURCE_HAS_OPEN_WORK/, 'a close with an open order only (Close short alone would allow it)');
  asAdmin(`UPDATE public.orders SET status = 'fulfilled' WHERE order_number = '${ord}';`);
  must(close(REP, nBusy, key('close')), 'close once the work is done');
  assert.equal(status(busy), 'closed_short');
  console.log('[close] blocked: an open order or an active job stops the close, each named; done work lets it through');

  // ---- Send check details.
  const s5 = book('recreate', [firm(100)]);
  const n5 = roll(s5).quote_id;
  draw(s5, 'atz', 30);
  psql(`BEGIN; DELETE FROM public.quote_items WHERE quote_id = '${n5}'; DELETE FROM public.quote_sections WHERE quote_id = '${n5}';
    WITH s AS (INSERT INTO public.quote_sections (quote_id, section_name, sort_order, needed_by_date, confidence)
               VALUES ('${n5}', 'F2', 0, '2028-03-15', 'firm') RETURNING id)
    INSERT INTO public.quote_items (quote_id, section_id, product_id, sort_order, calc_mode, total_units_needed, price_per_unit, current_cost)
      SELECT '${n5}', s.id, '${P.atz}', 0, 'units_direct', 100, 12.00, 3.00 FROM s; COMMIT;`);
  const r5 = trySend(n5);
  refused(r5, /ROLLOVER_SOURCE_CHANGED/, 'a Firm section re-created under a new id with the copied quantity');
  assert.match(r5.out, /now has 70 Gal Firm left \(drawn on or changed since you rolled it over\), but this booking still holds the 100 it copied/);
  setFirmQty(n5, 'atz', 70);
  send(n5);

  const s6 = book('two', [{ name: 'F', conf: 'firm', needed: '2027-03-15', items: [['atz', 100], ['ams', 50]] }]);
  const n6 = roll(s6).quote_id;
  draw(s6, 'atz', 30);
  setFirmQty(n6, 'ams', 60);
  refused(trySend(n6), /ROLLOVER_SOURCE_CHANGED: Check \[RC [^\]]+\] atz/, 'editing another product does not clear the stale one');
  psql(`UPDATE public.quote_sections SET confidence = 'maybe' WHERE quote_id = '${n6}';`);
  send(n6);

  // The old booking's Firm section moved to Maybe after the rollover: no Firm left there, so the unchanged copy is
  // stale (Luna r1 HIGH: the remainder no longer lists the product at all).
  const s6b = book('moved', [firm(100)]);
  const n6b = roll(s6b).quote_id;
  psql(`UPDATE public.quote_sections SET confidence = 'maybe' WHERE quote_id = '${s6b}';`);
  const r6b = trySend(n6b);
  refused(r6b, /ROLLOVER_SOURCE_CHANGED/, 'a copy whose source Firm section became Maybe');
  assert.match(r6b.out, /now has 0 Gal Firm left \(drawn on or changed since you rolled it over\), but this booking still holds the 100 it copied/);
  setFirmQty(n6b, 'atz', 0);
  send(n6b);

  // Attack run HIGH 1: only the first Send is checked. A new booking drawn on in full (accepted) that goes back to
  // sent (order cancelled, status reverted) is not refused, even when the old booking was drawn on since.
  const sRe = book('reopen', [firm(100)]);
  const nRe = roll(sRe).quote_id;
  send(nRe);
  setStatus(nRe, 'accepted');
  draw(sRe, 'atz', 30);
  must(rpc(ADMIN, `public.revert_quote_status('${nRe}', 'prover reopen', '${ADMIN}', '${key('revert')}')`), 'accepted back to sent');
  assert.equal(status(nRe), 'sent');
  // The prompt stays on a new booking drawn on in full, and the old booking still says what replaced it.
  setStatus(nRe, 'accepted');
  assert.equal(state(REP, nRe).state, 'ready', 'an accepted new booking still offers the close');
  assert.equal(state(REP, sRe).state, 'replaced');
  // Attack run LOW 1: the prompt goes only to readers who may close the old booking (its rep or an admin).
  const REP2 = randomUUID();
  psql(`INSERT INTO auth.users (id, email, raw_user_meta_data)
    VALUES ('${REP2}', 'rclose-rep2-${RUN}@example.invalid', '{"full_name":"[RC] Rep 2","role":"sales_rep"}'::jsonb);`);
  asAdmin(`UPDATE public.profiles SET is_active = true, role = 'sales_rep' WHERE id = '${REP2}';`);
  assert.equal(state(REP2, nRe).state, 'none', 'another rep is not offered a close they cannot make');
  assert.equal(state(ADMIN, nRe).state, 'ready');
  // Luna r2 MED 1: the old booking's "replaced" line too, and the close refuses another rep before naming open work.
  assert.equal(state(REP2, sRe).state, 'none', 'another rep is not told the old booking waits on their close');
  const ordRe = openOrder(sRe);
  const r2 = close(REP2, nRe, key('rep2'));
  refused(r2, /BOOKING_NOT_YOURS: booking [^ ]+ is another rep's/, 'another rep closing the old booking');
  assert.ok(!r2.out.includes(ordRe), 'the refusal does not name the open order');
  asAdmin(`UPDATE public.orders SET status = 'cancelled' WHERE order_number = '${ordRe}';`);
  // Attack run MED: a deleted draft brought back through the API cannot make a second live successor send.
  // Taha 8 Dec (after Sol r2): a booking rolls over once; deleting the new booking never reopens it.
  const sUd = book('undelete', [firm(40)]);
  const nUd = roll(sUd).quote_id;
  psql(`UPDATE public.quotes SET deleted_at = now() WHERE id = '${nUd}';`);
  refused(tryRoll(sUd), /ROLLOVER_ALREADY_ROLLED: This booking was already rolled over to [^ ]+ \(since deleted\)\. A booking can be rolled over only once/, 'a re-roll after a never-sent draft was deleted');
  // Luna r4 HIGH: a signed-in rep can't bring a deleted rolled-over booking back; operators still can.
  refused(sqlAs(REP, `UPDATE public.quotes SET deleted_at = NULL WHERE id = '${nUd}';`), /ROLLOVER_RESTORE_REFUSED/, 'a rep restoring a deleted successor');
  assert.notEqual(scalar(`SELECT deleted_at IS NULL FROM public.quotes WHERE id = '${nUd}';`), 't');
  psql(`UPDATE public.quotes SET deleted_at = NULL WHERE id = '${nUd}';`);
  send(nUd);
  const sCh = book('restore-chain', [firm(40)]);
  const bCh = roll(sCh).quote_id;
  const cCh = roll(bCh, 2029).quote_id;
  psql(`UPDATE public.quotes SET deleted_at = now() WHERE id = '${cCh}';`);
  refused(sqlAs(REP, `UPDATE public.quotes SET deleted_at = NULL WHERE id = '${cCh}';`), /ROLLOVER_RESTORE_REFUSED/, 'a rep restoring a deleted grandchild');
  console.log('[close] attack fixes: a later return to sent is not re-checked; accepted keeps the prompt; only the owner rep or an admin is offered it or may close it; a booking rolls over once; a rep cannot restore a deleted rolled-over booking');

  const s7 = book('dated', [firm(40, 'atz', null)]);
  const n7 = roll(s7).quote_id;
  refused(trySend(n7), /ROLLOVER_FIRM_NEEDS_DATE: F has no need date/, 'an undated Firm section');
  psql(`UPDATE public.quote_sections SET needed_by_date = '2028-03-15' WHERE quote_id = '${n7}';`);
  send(n7);
  console.log('[close] send check: per product across sections (re-created id), another product does not clear it, a changed quantity or level sends; Firm needs a date');

  // ---- One successor, ever.
  const a = book('chain', [firm(20)]);
  const b = roll(a).quote_id;
  const c = roll(b, 2029).quote_id;
  psql(`UPDATE public.quotes SET deleted_at = now() WHERE id = '${b}';`);
  refused(tryRoll(a), /ROLLOVER_ALREADY_ROLLED/, 'A -> B (draft) -> C, B deleted');
  psql(`UPDATE public.quotes SET deleted_at = now() WHERE id = '${c}';`);
  refused(tryRoll(a), /ROLLOVER_ALREADY_ROLLED/, 'A -> B -> C, both never sent and deleted: still once only');

  const f = book('fulfilled', [firm(20)]);
  const g = roll(f).quote_id;
  send(g);
  draw(g, 'atz', 20);
  setStatus(g, 'accepted');
  psql(`UPDATE public.quotes SET deleted_at = now() WHERE id = '${g}';`);
  refused(tryRoll(f), /ROLLOVER_ALREADY_ROLLED/, 'a fulfilled successor deleted');
  console.log('[close] once ever: any successor, deleted or not, keeps a re-roll refused');

  // ---- Sol round 1 fixes.
  // H1: a booking rolled over from an unsent rollover can't send first; a deleted unsent parent names the redo.
  const h1a = book('h1-a', [firm(60)]);
  const h1b = roll(h1a).quote_id;
  const h1c = roll(h1b, 2029).quote_id;
  refused(trySend(h1c), /ROLLOVER_SOURCE_NOT_SENT: [^ ]+ \(the booking this was rolled over from\) hasn't been sent yet/, 'C sent before B');
  send(h1b);
  send(h1c);
  const h1d = book('h1-d', [firm(60)]);
  const h1e = roll(h1d).quote_id;
  const h1f = roll(h1e, 2029).quote_id;
  psql(`UPDATE public.quotes SET deleted_at = now() WHERE id = '${h1e}';`);
  refused(trySend(h1f), /ROLLOVER_SOURCE_NOT_SENT: [^ ]+ \(the booking this was rolled over from\) was deleted before it was sent, so this booking can't be sent/, 'C after B was deleted unsent');
  // Mason's review MED 2 (d60578174): a parent that was cancelled unsent holds nothing and can't be sent, so its own
  // rollover (copied blank) sends; a parent still in draft keeps the refusal.
  const m2a = book('m2-a', [firm(40)]);
  const m2b = roll(m2a).quote_id;
  const cancel = sqlAs(REP, `UPDATE public.quotes SET status = 'cancelled' WHERE id = '${m2b}';`);
  assert.ok(cancel.ok, `the rep cancels the unsent rollover:\n${cancel.out}`);
  const m2c = roll(m2b, 2029).quote_id;
  send(m2c);
  // H2: a deleted draft that was drawn on (booking or job draw) still counts as the one successor.
  for (const how of ['booking', 'job']) {
    const h2a = book(`h2-${how}`, [firm(50)]);
    const h2b = roll(h2a).quote_id;
    if (how === 'booking') draw(h2b, 'atz', 5); else jobDraw(h2b, 'atz', 5, 'completed');
    psql(`UPDATE public.quotes SET deleted_at = now() WHERE id = '${h2b}';`);
    refused(tryRoll(h2a), /ROLLOVER_ALREADY_ROLLED/, `a drawn-on (${how}) deleted draft`);
  }
  // H4: a sent_at a rep sets on the draft does not skip the first-Send check.
  const h4a = book('h4', [firm(100)]);
  const h4b = roll(h4a).quote_id;
  const pre = sqlAs(REP, `UPDATE public.quotes SET sent_at = now() WHERE id = '${h4b}';`);
  assert.ok(pre.ok, `the rep may set sent_at (column grant):\n${pre.out}`);
  draw(h4a, 'atz', 30);
  refused(trySend(h4b), /ROLLOVER_SOURCE_CHANGED/, 'a preset sent_at on the draft');
  assert.equal(scalar(`SELECT send_checked_at IS NULL FROM public.quote_rollover_sources WHERE quote_id = '${h4b}';`), 't',
    'a refused Send marks nothing');
  // Sol r2 HIGH 2: a rep-set sent_at on an unsent rollover closed by application offers no close and allows none.
  const h2s = book('h2s', [firm(30)]);
  const h2n = roll(h2s).quote_id;
  assert.ok(sqlAs(REP, `UPDATE public.quotes SET sent_at = now() WHERE id = '${h2n}';`).ok);
  setStatus(h2n, 'closed_by_application');
  assert.equal(state(REP, h2n).state, 'none', 'no close offered without a real Send');
  assert.equal(state(REP, h2s).state, 'none', 'the old booking is not shown as replaced');
  refused(close(REP, h2n, key('close')), /ROLLOVER_CLOSE_NOT_SENT/, 'no close without a real Send');
  // Sol r2 HIGH 3: the old booking closed short (or deleted) before Send has no Firm left.
  for (const how of ['closed', 'deleted']) {
    const h3s = book(`h3-${how}`, [firm(100)]);
    const h3n = roll(h3s).quote_id;
    if (how === 'closed') setStatus(h3s, 'closed_short'); else psql(`UPDATE public.quotes SET deleted_at = now() WHERE id = '${h3s}';`);
    refused(trySend(h3n), /ROLLOVER_SOURCE_CHANGED: Check [^:]+: last season's booking now has 0 /, `an untouched copy after the old booking was ${how}`);
  }
  // M15: no season, no rollover.
  refused(tryRoll(h4a, 'NULL'), /ROLLOVER_SEASON_REQUIRED/, 'a rollover with no season');
  // M12: the middle of A -> B -> C (A still open) offers the close and says what replaced it.
  const m12a = book('m12', [firm(40)]);
  const m12b = roll(m12a).quote_id;
  send(m12b);
  const m12c = roll(m12b, 2029).quote_id;
  send(m12c);
  const mid = state(REP, m12b);
  assert.equal(mid.state, 'ready', JSON.stringify(mid));
  assert.equal(mid.source.id, m12a);
  assert.deepEqual(mid.replaced_by, { id: m12c, quote_number: scalar(`SELECT quote_number FROM public.quotes WHERE id = '${m12c}';`) });
  // M11: once closed, a retry replays and another key answers already_closed, even after the new booking is deleted.
  const m11a = book('m11', [firm(40)]);
  const m11b = roll(m11a).quote_id;
  send(m11b);
  const k11 = key('close');
  must(close(REP, m11b, k11), 'close');
  psql(`UPDATE public.quotes SET deleted_at = now() WHERE id = '${m11b}';`);
  assert.equal(must(close(REP, m11b, k11), 'replay after the delete').status, 'closed_short');
  assert.equal(must(close(REP, m11b, key('close')), 'new key after the delete').already_closed, true);
  psql(`UPDATE public.quotes SET deleted_at = now() WHERE id = '${m11a}';`);
  assert.equal(must(close(REP, m11b, k11), 'replay after the old booking is deleted too (Sol r2 MED 8)').status, 'closed_short');
  console.log('[close] Sol fixes: a rollover of an unsent rollover waits for (or names) its parent; a drawn-on deleted draft blocks a re-roll; a preset sent_at is still checked; no season refused; the middle booking says what replaced it; a closed source replays after its successor or itself is deleted; a rep-set sent_at offers and allows no close; a closed or deleted source has no Firm left');

  // Taha 2026-12-08: an unedited rolled-over booking previews, emails and freezes its real money, as save_quote stores it.
  const m = money('money-after');
  assert.equal(m.lines, MONEY_LINES, 'AFTER each copied line stores its money from the copied quantity');
  assert.equal(m.quote, MONEY_QUOTE, 'AFTER the new booking stores its totals');
  send(m.n);
  assert.equal(scalar(`SELECT to_char((snapshot_data->'quote'->>'total_price')::numeric, 'FM999990.00') FROM public.quote_versions
    WHERE quote_id = '${m.n}' ORDER BY version_number DESC LIMIT 1;`), '2280.00', 'sent with no save, the frozen version has the real total');
  console.log('[close] an unedited rolled-over booking stores its line and booking totals; a send with no save freezes them');

  // ---- Rollback keeps the Send check; then re-apply.
  const s8 = book('preback', [firm(100)]);
  const n8 = roll(s8).quote_id;
  draw(s8, 'atz', 10);
  const back = applyText('reverse.sql', readFileSync(REVERSE, 'utf8'));
  assert.equal(back.status, 0, back.output);
  assert.equal(implMd5(), M1_MD5, 'the rollback restores 20270420160000\'s body');
  assert.equal(scalar(`SELECT to_regprocedure('public.close_rolled_over_source(uuid,uuid,text)') IS NULL;`), 't');
  refused(trySend(n8), /ROLLOVER_SOURCE_CHANGED/, 'after the rollback, a stale booking rolled over before it');
  const s9 = book('postback', [firm(30, 'atz', null)]);
  const n9 = roll(s9).quote_id;
  refused(trySend(n9), /ROLLOVER_FIRM_NEEDS_DATE/, 'after the rollback, an undated Firm section');
  const backAgain = applyText('reverse-again.sql', readFileSync(REVERSE, 'utf8'));
  assert.notEqual(backAgain.status, 0, 'a second rollback is refused');
  // H3: a draft rolled over while the close was rolled back records no copy; the re-apply backfills it.
  const s10 = book('backfill', [firm(100)]);
  const n10 = roll(s10).quote_id;
  const mBack = money('money-back');
  assert.equal(mBack.quote, MONEY_ZERO, 'a draft rolled over while B7 was rolled back stores $0.00');
  assert.equal(scalar(`SELECT copied_firm IS NULL FROM public.quote_rollover_sources WHERE quote_id = '${n10}';`), 't');
  // M13: a same-name overload stops the apply.
  psql(`CREATE FUNCTION public.close_rolled_over_source(text) RETURNS int LANGUAGE sql AS 'SELECT 1';`);
  const overload = applyText('overload.sql', text);
  assert.notEqual(overload.status, 0, 'an overload of close_rolled_over_source refuses the apply');
  psql(`DROP FUNCTION public.close_rolled_over_source(text);`);
  const reapply = applyText('reapply.sql', text);
  assert.equal(reapply.status, 0, reapply.output);
  assert.equal(implMd5(), newMd5);
  refused(trySend(n8), /ROLLOVER_SOURCE_CHANGED/, 'after the re-apply, the same booking');
  assert.equal(scalar(`SELECT copied_firm IS NOT NULL FROM public.quote_rollover_sources WHERE quote_id = '${n10}';`), 't', 'backfilled');
  assert.equal(moneyOf(mBack.n).quote, MONEY_QUOTE, 'the re-apply stores the money of a draft made while rolled back');
  draw(s10, 'atz', 30);
  refused(trySend(n10), /ROLLOVER_SOURCE_CHANGED/, 'a backfilled draft is checked');
  const re = gaps('reapply');
  assert.deepEqual([re.stale, re.order, re.undated, re.deleted], [true, true, true, true], JSON.stringify(re));
  console.log('[close] rollback drops the close, restores the body, keeps the Send check; a second one refused; an overload stops the apply; the candidate re-applies and backfills the copy');

  console.log('ROLLOVER_CLOSE_PROMPT_PROOF_PASS');
} finally {
  if (!REUSE) removeContainer();
}
