#!/usr/bin/env node
/**
 * Real-schema proof for 20270427160400_quote_first_send_check (KI-193, #2182): the first send of a never-sent draft
 * is checked in the database. Builds the production baseline plus every replayable migration before the candidate
 * (Docker, no network), then runs the same story before the candidate, after it, after the rollback text
 * (scripts/smoke/quote-first-send-check-reverse.sql) and after a re-apply:
 *   fixture 1  a sent quote (a tier-priced line at $10, a manual $15 line) is duplicated after the tier price moved
 *              to $12. Sending the copy unsaved is refused (no version, still a draft). Saved as the screen sends
 *              it, the tier line takes $12 and the manual $15 survives, in the sent version and the converted order.
 *              A re-send of a sent quote after another catalog change is not refused (the price lock holds); a
 *              rollover draft (priced at today's tier price) sends.
 *   Sol HIGH   (r1, r3, r4) a partly drawn Firm line is rolled over; its acres were rounded to 0.01. The save the stale-price
 *              refusal asks for keeps the copied quantity: 588.77 gal stays (was 588.80, over-held) and 588.89 gal
 *              stays (was 588.80, 0.09 gal lost). The line stays a rate line: set to 40 ac it becomes 400 gal. More Firm than the old
 *              booking has left is refused (ROLLOVER_SOURCE_CHANGED); lowered to what is left, it sends.
 *   fixture 2  a template draft with a rate but no acres is refused at send; a rate with no unit makes no draft
 *              (an existing guard), and a legacy no-unit line is refused at send; a valid one (rate, unit, acres)
 *              sends; a units line with no quantity is refused.
 *   before (the bug)   the unsaved duplicate goes out at $10, into the version and the order; the bad lines send.
 *   apply              refused in autocommit; a second apply refused.
 *   rollback           the bug is back; a second rollback refused; re-apply.
 *
 * Run: node scripts/smoke/prove-first-send-check-real-schema.mjs   (needs Docker)
 * Prints FIRST_SEND_CHECK_PROOF_PASS on success. CRX_PROVER_REUSE=1 with UNDO_PATHS_CONTAINER=<a kept container
 * built without the candidate, users seeded> skips the build (and keeps the container; the proof leaves it rolled back).
 * KI193_RED=1: skip the candidate and run the AFTER checks on the staging bodies (the red run: it must fail).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const REUSE = process.env.CRX_PROVER_REUSE === '1';
const RED = process.env.KI193_RED === '1';
process.env.UNDO_PATHS_CONTAINER ||= `crx-ki193-${process.pid}-${Date.now().toString(36)}`;
const { buildContainer, removeContainer, seedUsers, scalar, psql, claims, USERS, NAME, docker, ROOT, applyAsOneMessage } =
  await import('./undo-paths/harness.mjs');

const CANDIDATE = '20270427160400_quote_first_send_check.sql';
const CANDIDATE_PATH = path.join(ROOT, 'supabase', 'migrations', CANDIDATE);
const REVERSE = path.join(ROOT, 'scripts', 'smoke', 'quote-first-send-check-reverse.sql');
const { rep: REP, admin: ADMIN } = USERS;
const RUN = Date.now().toString(36);
const lit = (v) => `'${JSON.stringify(v).replaceAll("'", "''")}'::jsonb`;
const as = (uid) => `BEGIN; ${claims(uid)} SET LOCAL ROLE authenticated;`;

function applyText(name, text) {
  const local = path.join(tmpdir(), `k193-${RUN}-${name}`);
  writeFileSync(local, text);
  docker(['cp', local, `${NAME}:/tmp/k193-${RUN}-${name}`]);
  unlinkSync(local);
  const r = docker(['exec', '-i', NAME, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1',
    ...(name.startsWith('auto') ? [] : ['-1']), '-f', `/tmp/k193-${RUN}-${name}`], { allowFailure: true });
  return { status: r.status, output: `${r.stdout}\n${r.stderr}` };
}
const installed = () => scalar(`SELECT count(*) FROM pg_trigger WHERE tgname = 'a_quote_first_send_ready_20270427160400';`);

function rpc(uid, call) {
  const r = psql(`${as(uid)} SELECT ${call}; COMMIT;`, { allowFailure: true });
  const row = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('{')).at(-1);
  return { ok: r.status === 0, out: `${r.stdout}\n${r.stderr}`, json: r.status === 0 && row ? JSON.parse(row) : null };
}
function must(res, what) { assert.ok(res.ok, `${what} failed:\n${res.out}`); return res.json; }
const lastLine = (res) => (res.ok ? 'sent' : res.out.trim().split('\n').find((l) => l.startsWith('ERROR')) ?? res.out.trim().split('\n').at(-1));
let keyN = 0;
const key = (t) => `ki193-${RUN}-${t}-${(keyN += 1)}`;

function product(tag, tier1) {
  const id = randomUUID();
  psql(`BEGIN; ALTER TABLE public.products DISABLE TRIGGER trigger_y_require_governed_product_pricing;
    INSERT INTO public.products (id, product_name, unit_size, current_cost, tier1_price, inventory_unit, product_form)
      VALUES ('${id}', '[KI193 ${RUN}] ${tag}', 'gal', 3.00, ${tier1}, 'Gal', 'liquid');
    ALTER TABLE public.products ENABLE TRIGGER trigger_y_require_governed_product_pricing;
    INSERT INTO public.inventory (product_id, location, quantity_available, quantity_prebooked, unit_size)
      VALUES ('${id}', 'Main Warehouse', 1000, 0, 'Gal'); COMMIT;`);
  return id;
}
/** Fixture switch, as postgres: the catalog review is not what this proof is about. */
const setTier1 = (id, price) => psql(`BEGIN; ALTER TABLE public.products DISABLE TRIGGER trigger_y_require_governed_product_pricing;
  UPDATE public.products SET tier1_price = ${price} WHERE id = '${id}';
  ALTER TABLE public.products ENABLE TRIGGER trigger_y_require_governed_product_pricing; COMMIT;`);
function farm(tag) {
  const id = randomUUID();
  psql(`INSERT INTO public.customers (id, farm_name, assigned_tier) VALUES ('${id}', '[KI193 ${RUN}] ${tag} Farm', 1);`);
  return id;
}
const rowVersion = (q) => scalar(`SELECT row_version FROM public.quotes WHERE id = '${q}';`);
const send = (q) => rpc(REP, `public.create_quote_version('${q}', '${REP}', 'emailed', '${key('send')}', ${rowVersion(q)})`);
/** quote_is_rollover_draft as the rep (D1); 'none' before the candidate is installed. */
function rolloverFlag(q) {
  if (installed() !== '1') return 'none';
  const r = psql(`${as(REP)} SELECT public.quote_is_rollover_draft('${q}'); COMMIT;`, { allowFailure: true });
  return r.status === 0 ? r.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l === 't' || l === 'f').at(-1) : `error ${r.stderr}`;
}
const versions = (q) => scalar(`SELECT count(*) FROM public.quote_versions WHERE quote_id = '${q}';`);
const status = (q) => scalar(`SELECT status FROM public.quotes WHERE id = '${q}';`);
const prices = {
  lines: (q) => JSON.parse(scalar(`SELECT jsonb_object_agg(product_id, trim_scale(price_per_unit)) FROM public.quote_items WHERE quote_id = '${q}';`)),
  version: (q) => JSON.parse(scalar(`SELECT jsonb_object_agg(i->>'product_id', trim_scale((i->>'price_per_unit')::numeric))
    FROM public.quote_versions v, jsonb_array_elements(v.snapshot_data->'sections') s, jsonb_array_elements(s->'items') i
    WHERE v.quote_id = '${q}' AND v.version_number = (SELECT max(version_number) FROM public.quote_versions WHERE quote_id = '${q}');`) || 'null'),
  order: (q) => JSON.parse(scalar(`SELECT jsonb_object_agg(oi.product_id, trim_scale(oi.price_per_unit)) FROM public.order_items oi
    JOIN public.orders o ON o.id = oi.order_id WHERE o.quote_id = '${q}' AND o.deleted_at IS NULL;`) || 'null'),
};
const newQuote = (tag, customer, items) => must(rpc(REP, `public.save_quote(NULL, ${lit({ quote_number: `QK193-${RUN}-${tag}`,
  status: 'draft', tier: 1, commission_split: { splits: [] }, customer_id: customer, is_planned: false })},
  ${lit([{ section_name: 'S1', sort_order: 0, items }])}, '${REP}', '${key(tag)}')`), `${tag} save`).quote_id;

/** Save the quote as the screen sends it back: every line as stored, with `edit(line)` applied. */
function save(q, edit = (l) => l) {
  const cur = JSON.parse(scalar(`SELECT jsonb_build_object(
      'quote', jsonb_build_object('quote_number', quote_number, 'status', status, 'tier', tier,
        'commission_split', commission_split, 'customer_id', customer_id, 'is_planned', is_planned,
        'valid_days', valid_days, 'row_version_expected', row_version, 'section_ids_v1', true),
      'sections', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', s.id, 'section_name', s.section_name, 'sort_order', s.sort_order,
          'confidence', s.confidence, 'needed_by_date', s.needed_by_date,
          'items', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', i.id, 'product_id', i.product_id, 'sort_order', i.sort_order,
              'calc_mode', i.calc_mode, 'price_per_unit', i.price_per_unit, 'price_override', i.price_override,
              'actual_rate', i.actual_rate, 'rate_unit', i.rate_unit, 'acres', i.acres,
              'total_units_needed', i.total_units_needed, 'unit_size', i.unit_size) ORDER BY i.sort_order, i.id)
            FROM public.quote_items i WHERE i.section_id = s.id), '[]'::jsonb))
          ORDER BY s.sort_order, s.id) FROM public.quote_sections s WHERE s.quote_id = q.id), '[]'::jsonb))
    FROM public.quotes q WHERE q.id = '${q}';`));
  const sections = cur.sections.map((s) => ({ ...s, items: s.items.map(edit) }));
  return rpc(REP, `public.save_quote('${q}', ${lit(cur.quote)}, ${lit(sections)}, '${REP}', '${key('save')}')`);
}

/** The whole story on the current bodies; returns what happened. */
function story(phase) {
  const out = {};
  // Fixture 1: a duplicate after the tier price moved.
  const T = product(`${phase} tier line`, 10);
  const M = product(`${phase} manual line`, 10);
  const src = newQuote(`${phase}-src`, farm(`${phase}-dup`), [
    { product_id: T, sort_order: 0, calc_mode: 'units_direct', total_units_needed: 10, unit_size: 'gal', price_per_unit: 10 },
    { product_id: M, sort_order: 1, calc_mode: 'units_direct', total_units_needed: 10, unit_size: 'gal', price_per_unit: 15, price_override: 15 },
  ]);
  must(send(src), 'source send');
  setTier1(T, 12);
  const dup = must(rpc(REP, `public.duplicate_quote('${src}', '${REP}', '${key('dup')}')`), 'duplicate').quote_id;
  assert.deepEqual(prices.lines(dup), { [T]: 10, [M]: 15 }, 'the duplicate copies the old prices (the bug\'s premise)');
  const unsaved = send(dup);
  out.unsaved = lastLine(unsaved);
  out.unsavedState = `${versions(dup)} ${status(dup)}`;
  if (versions(dup) === '0') {
    must(save(dup), 'duplicate save');
    assert.deepEqual(prices.lines(dup), { [T]: 12, [M]: 15 }, 'the save reprices the tier line and keeps the manual price');
    must(send(dup), 'duplicate send after save');
  }
  // Compare by key, not by JSON text: the key order follows the random product ids.
  const todayPlusManual = (p) => (Object.keys(p).length === 2 && p[T] === 12 && p[M] === 15 ? 'today+manual' : JSON.stringify(p));
  out.version = todayPlusManual(prices.version(dup));
  must(rpc(ADMIN, `public.convert_quote_to_order('${dup}', '${ADMIN}', '${key('convert')}', ${rowVersion(dup)})`), 'convert');
  out.order = todayPlusManual(prices.order(dup));

  // A rollover draft is priced at today's tier price, so its first send passes (B7's own Send check is separate).
  const rolled = must(rpc(REP, `public.rollover_quote_to_season('${src}', 2028, '${REP}', '${key('roll')}')`), 'rollover').quote_id;
  const rolledFlag = rolloverFlag(rolled);
  out.rollover = `${lastLine(send(rolled))} | ${versions(rolled)}`;
  out.rolledAfterSend = rolloverFlag(rolled);

  // Sol HIGH (KI-193): 1,000 gal Firm at 10 gal/ac, 411.23 drawn, rolled over (588.77 gal on 58.88 ac), 50 more drawn
  // (538.77 left), catalog price moved. The stale-price refusal asks for a save; the save works the line out again
  // from the rounded acres (588.80 gal). The retry must not reserve more than the old booking has left (B7).
  const G = product(`${phase} rollover rate line`, 10);
  const booking = must(rpc(REP, `public.save_quote(NULL, ${lit({ quote_number: `QK193-${RUN}-${phase}-b7`, status: 'draft', tier: 1,
    commission_split: { splits: [] }, customer_id: farm(`${phase}-b7`), is_planned: true, section_ids_v1: true })},
    ${lit([{ section_name: 'F', sort_order: 0, confidence: 'firm', needed_by_date: '2027-03-15',
      items: [{ product_id: G, sort_order: 0, calc_mode: 'rate_acres', actual_rate: 10, rate_unit: 'Gal', acres: 100, unit_size: 'gal' }] }])},
    '${REP}', '${key('b7')}')`), 'b7 booking').quote_id;
  must(send(booking), 'b7 booking send');
  const drawB7 = (n) => psql(`INSERT INTO public.quote_product_draws (quote_id, product_id, quantity_drawn) VALUES ('${booking}', '${G}', ${n})
    ON CONFLICT (quote_id, product_id) DO UPDATE SET quantity_drawn = quote_product_draws.quantity_drawn + ${n};`);
  drawB7(411.23);
  const r7 = must(rpc(REP, `public.rollover_quote_to_season('${booking}', 2028, '${REP}', '${key('roll')}')`), 'b7 rollover').quote_id;
  const firmLine = () => scalar(`SELECT trim_scale(total_units_needed) || ' gal on ' || trim_scale(acres) || ' ac' FROM public.quote_items WHERE quote_id = '${r7}';`);
  out.b7Copied = firmLine();
  drawB7(50);
  setTier1(G, 11);
  out.b7First = lastLine(send(r7));
  must(save(r7), 'b7 save');
  out.b7Saved = firmLine();
  out.b7Retry = `${lastLine(send(r7))} | ${versions(r7)}`;
  if (versions(r7) === '0') {
    // Lowered to what is left, it sends.
    must(save(r7, (l) => ({ ...l, calc_mode: 'units_direct', total_units_needed: 538.77 })), 'b7 lower');
    out.b7Lowered = `${lastLine(send(r7))} | ${versions(r7)}`;
  }

  // Sol HIGH, hotfix rounds 1 and 3: the old booking is untouched since the rollover, so the copy equals what is left.
  // The save the stale-price refusal asks for used to work the copy out again from acres kept to 0.01: up (588.77 ->
  // 588.80, over-held) or down (588.89 -> 588.80, the grower loses 0.09 gal). Acres kept to six decimals give it back exactly.
  const rolledLine = (tag, rate, acres, drawn, unit = 'Gal') => {
    const P = product(`${phase} rollover ${tag}`, 10);
    const source = must(rpc(REP, `public.save_quote(NULL, ${lit({ quote_number: `QK193-${RUN}-${phase}-${tag}`, status: 'draft', tier: 1,
      commission_split: { splits: [] }, customer_id: farm(`${phase}-${tag}`), is_planned: true, section_ids_v1: true })},
      ${lit([{ section_name: 'F', sort_order: 0, confidence: 'firm', needed_by_date: '2027-03-15',
        items: [{ product_id: P, sort_order: 0, calc_mode: 'rate_acres', actual_rate: rate, rate_unit: unit, acres, unit_size: 'gal' }] }])},
      '${REP}', '${key(tag)}')`), `${tag} booking`).quote_id;
    must(send(source), `${tag} booking send`);
    psql(`INSERT INTO public.quote_product_draws (quote_id, product_id, quantity_drawn) VALUES ('${source}', '${P}', ${drawn});`);
    const next = must(rpc(REP, `public.rollover_quote_to_season('${source}', 2028, '${REP}', '${key(`roll-${tag}`)}')`), `${tag} rollover`).quote_id;
    const line = () => scalar(`SELECT calc_mode || ' ' || trim_scale(total_units_needed) || ' gal on ' || trim_scale(acres) || ' ac' FROM public.quote_items WHERE quote_id = '${next}';`);
    const copied = line();
    setTier1(P, 11);
    const first = lastLine(send(next));
    must(save(next), `${tag} save`);
    return { next, copied, first, saved: line() };
  };
  const up = rolledLine('b7up', 10, 100, 411.23);
  // A rep can still not raise it past what is left before the first send.
  let raised = 'not run';
  if (up.saved.startsWith('rate_acres 588.77 ')) {
    must(save(up.next, (l) => ({ ...l, acres: 58.88 })), 'b7up raise');
    raised = `${lastLine(send(up.next))} | ${versions(up.next)}`;
    must(save(up.next, (l) => ({ ...l, acres: 58.877 })), 'b7up back');
  }
  // Sol r4: the copy stays a rate line, so new acres work out a new quantity (40 ac at 10 gal/ac = 400 gal, $11).
  const edited = rolledLine('b7edit', 10, 100, 411.23);
  must(save(edited.next, (l) => ({ ...l, acres: 40 })), 'b7edit acres');
  out.rollEdited = scalar(`SELECT calc_mode || ' ' || trim_scale(total_units_needed) || ' gal $' || trim_scale(total_price) FROM public.quote_items WHERE quote_id = '${edited.next}';`);
  // Acres that never divide evenly (576.55 gal at 7 gal/ac) still give back the quantity that is left.
  const sevenths = rolledLine('b7sevenths', 7, 100, 123.45);
  out.rollSevenths = `${sevenths.copied} -> ${sevenths.saved}`;
  // Apply review 2026-12-17: a small draw off a line whose quantity was itself rounded (68.74 ac at 1.378746 is 94.775,
  // booked as 94.78). Acres scaled from the old ones carried that rounding over and the save lost 0.01 gal. Also in oz.
  const pair = (l) => `${l.copied} -> ${l.saved}`;
  out.rollSmallDraw = pair(rolledLine('b7small', 1.378746, 68.74, 0.01));
  out.rollHalfCent = pair(rolledLine('b7half', 3, 166.675, 0.05));
  out.rollOunces = pair(rolledLine('b7oz', 7, 100, 0.05, 'oz'));
  // More units an acre than six decimals of an acre can hold, and a pickup in pints (0.125 gal): quote quantities are kept
  // to 0.01, so 588.875 gal left copies 588.87, never 588.88, which the send would refuse as more than is left.
  out.rollDense = pair(rolledLine('b7dense', 32000, 1, 30999));
  const pint = rolledLine('b7pint', 10, 100, 411.125);
  out.rollPint = `${pair(pint)} -> ${lastLine(send(pint.next))} | ${versions(pint.next)}`;
  const down = rolledLine('b7down', 20, 50, 411.11);
  const exact = rolledLine('b7exact', 10, 100, 500);
  out.rollUp = `${up.copied} -> ${up.saved} -> ${lastLine(send(up.next))} | ${versions(up.next)}`;
  out.rollRaised = raised;
  out.rollDown = `${down.copied} -> ${down.saved} -> ${lastLine(send(down.next))} | ${versions(down.next)}`;
  out.rollExact = `${exact.copied} -> ${exact.saved} -> ${lastLine(send(exact.next))} | ${versions(exact.next)}`;
  out.rollStale = up.first;

  // A sent quote keeps its prices: a re-send after a catalog change is not this check's business.
  const q2 = newQuote(`${phase}-resend`, farm(`${phase}-resend`),
    [{ product_id: T, sort_order: 0, calc_mode: 'units_direct', total_units_needed: 5, unit_size: 'gal', price_per_unit: 12 }]);
  must(send(q2), 'q2 first send');
  setTier1(T, 13);
  out.resend = lastLine(send(q2));

  // A line whose section has a live job keeps its stored price on a draft (save_quote, Mason 2026-11-18): it still sends.
  const J = product(`${phase} job line`, 10);
  const jobFarm = farm(`${phase}-job`);
  const jq = newQuote(`${phase}-job`, jobFarm,
    [{ product_id: J, sort_order: 0, calc_mode: 'units_direct', total_units_needed: 4, unit_size: 'gal', price_per_unit: 10 }]);
  psql(`INSERT INTO public.jobs (job_number, customer_id, job_date, quote_id, quote_section_id)
    SELECT 'J-K193-${RUN}-${phase}', '${jobFarm}', (now() AT TIME ZONE 'America/Chicago')::date + 7, '${jq}', id
      FROM public.quote_sections WHERE quote_id = '${jq}';`);
  setTier1(J, 12);
  must(save(jq), 'job draft save');
  out.jobLine = `${JSON.stringify(Object.values(prices.lines(jq)))} ${lastLine(send(jq))} | ${versions(jq)}`;

  // Fixture 2: template drafts.
  const R = product(`${phase} rate line`, 10);
  const template = (tag, unit) => {
    const id = randomUUID();
    psql(`INSERT INTO public.quote_templates (id, template_name, sections) VALUES ('${id}', '[KI193 ${RUN}] ${phase} ${tag}', ${lit([{ section_name: 'S1',
      sort_order: 0, items: [{ product_id: R, sort_order: 0, calc_mode: 'rate_acres', actual_rate: 2, rate_unit: unit }] }])});`);
    return rpc(REP, `public.create_quote_from_template('${id}', '${farm(`${phase}-${tag}`)}', '${REP}', '${key('tmpl')}')`);
  };
  const noAcres = must(template('no-acres', 'oz'), 'template no-acres').quote_id;
  out.noAcres = `${lastLine(send(noAcres))} | ${versions(noAcres)}`;
  out.flags = `${rolledFlag} ${rolloverFlag(noAcres)}`;
  // A rate with no unit is refused when the draft is made (20270121110000's QUOTE_RATE_UNIT_UNKNOWN on every line write).
  out.noUnitDraft = lastLine(template('no-unit', null));
  // A legacy line from before that guard is refused at first send.
  const legacy = must(template('legacy', 'oz'), 'template legacy').quote_id;
  must(save(legacy, (l) => ({ ...l, acres: 40 })), 'legacy save');
  psql(`SET session_replication_role = replica; UPDATE public.quote_items SET rate_unit = NULL WHERE quote_id = '${legacy}';`);
  out.noUnit = `${lastLine(send(legacy))} | ${versions(legacy)}`;
  const unknown = must(template('unknown-unit', 'oz'), 'template unknown-unit').quote_id;
  must(save(unknown, (l) => ({ ...l, acres: 40 })), 'unknown-unit save');
  psql(`SET session_replication_role = replica; UPDATE public.quote_items SET rate_unit = 'not-a-unit' WHERE quote_id = '${unknown}';`);
  out.unknownUnit = `${lastLine(send(unknown))} | ${versions(unknown)}`;
  // A units line with no quantity (legacy rows; Save refuses it too).
  const units = newQuote(`${phase}-units`, farm(`${phase}-units`),
    [{ product_id: R, sort_order: 0, calc_mode: 'units_direct', total_units_needed: 3, unit_size: 'gal', price_per_unit: 10 }]);
  psql(`SET session_replication_role = replica; UPDATE public.quote_items SET total_units_needed = 0 WHERE quote_id = '${units}';`);
  out.noQty = `${lastLine(send(units))} | ${versions(units)}`;
  out.flags += ` ${rolloverFlag(units)} ${out.rolledAfterSend}`;
  // Apply review 2026-12-17: a $0 line whose catalog price was cleared after the save is a missing price, not a free line
  // (Save refuses it too); a product priced at $0 still goes out free.
  const oneLine = (tag, price, more = {}) => {
    const Z = product(`${phase} ${tag}`, price);
    const q = newQuote(`${phase}-${tag}`, farm(`${phase}-${tag}`),
      [{ product_id: Z, sort_order: 0, calc_mode: 'units_direct', total_units_needed: 3, unit_size: 'gal', price_per_unit: price, ...more }]);
    return { Z, q };
  };
  const sent = ({ q }) => `${lastLine(send(q))} | ${versions(q)}`;
  // Priced at $10, then at $0 in the catalog and on the line (a $0 save needs an admin's below-cost approval).
  const free = (tag) => {
    const line = oneLine(tag, 10);
    setTier1(line.Z, 0);
    psql(`SET session_replication_role = replica; UPDATE public.quote_items SET price_per_unit = 0, total_price = 0 WHERE quote_id = '${line.q}';`);
    return line;
  };
  out.freeLine = sent(free('free'));
  const cleared = free('cleared');
  setTier1(cleared.Z, 'NULL');
  out.clearedPrice = sent(cleared);
  // Legacy rows Save would correct: a typed price that is not the one that would go out, and a rate line with no quantity.
  const typed = oneLine('typed', 10, { price_per_unit: 15, price_override: 15 });
  psql(`SET session_replication_role = replica; UPDATE public.quote_items SET price_per_unit = 9 WHERE quote_id = '${typed.q}';`);
  out.typedPrice = sent(typed);
  const empty = must(template('empty', 'oz'), 'template empty').quote_id;
  must(save(empty, (l) => ({ ...l, acres: 40 })), 'empty save');
  psql(`SET session_replication_role = replica; UPDATE public.quote_items SET total_units_needed = 0 WHERE quote_id = '${empty}';`);
  out.emptyRate = sent({ q: empty });
  const valid = must(template('valid', 'oz'), 'template valid').quote_id;
  must(save(valid, (l) => ({ ...l, acres: 40 })), 'valid save');
  out.valid = `${lastLine(send(valid))} | ${versions(valid)}`;
  return out;
}

const NOT_READY = /^ERROR:\s+QUOTE_FIRST_SEND_NOT_READY: /;
function assertFixed(after) {
  assert.match(after.unsaved, /QUOTE_FIRST_SEND_NOT_READY: ".*tier line" in "S1" is at \$10\.00, not today's tier 1 price of \$12\.00\. Save the quote/,
    'an unsaved duplicate at an old tier price is refused, naming the line and both prices');
  assert.equal(after.unsavedState, '0 draft', 'no sent version; still a draft');
  assert.equal(after.version, 'today+manual', 'the sent version has today\'s $12 and the kept manual $15');
  assert.equal(after.order, 'today+manual', 'the converted order has $12 and $15');
  assert.equal(after.resend, 'sent', 'a re-send of a sent quote is not checked again');
  assert.equal(after.jobLine, '[10] sent | 1', 'a live job\'s line keeps its stored $10 through the save and sends (Luna r2)');
  assert.equal(after.rollover, 'sent | 1', 'a rollover draft (today\'s prices) sends');
  assert.match(after.noAcres, /QUOTE_FIRST_SEND_NOT_READY: ".*rate line" in "S1" has a rate but no acres\. Nothing was sent\. \| 0$/);
  assert.match(after.noUnitDraft, /QUOTE_RATE_UNIT_UNKNOWN/, 'a template rate with no unit makes no draft');
  assert.match(after.noUnit, /QUOTE_FIRST_SEND_NOT_READY: .* has a rate but no rate unit\. Nothing was sent\. \| 0$/);
  assert.match(after.unknownUnit, /QUOTE_FIRST_SEND_NOT_READY: .* has an unknown rate unit; pick a unit from the list\. Nothing was sent\. \| 0$/);
  assert.match(after.noQty, /QUOTE_FIRST_SEND_NOT_READY: .* has no units needed set\. Nothing was sent\. \| 0$/);
  assert.equal(after.valid, 'sent | 1', 'a valid template draft sends');
  assert.equal(after.freeLine, 'sent | 1', 'a product priced at $0 goes out free');
  assert.match(after.clearedPrice, /QUOTE_FIRST_SEND_NOT_READY: ".*cleared" in "S1" has no price for this quote's tier\. .* \| 0$/);
  assert.match(after.typedPrice, /QUOTE_FIRST_SEND_NOT_READY: ".*typed" in "S1" is at \$9\.00, not the \$15\.00 typed on the line\. .* \| 0$/);
  assert.match(after.emptyRate, /QUOTE_FIRST_SEND_NOT_READY: .* has no quantity\. .* \| 0$/);
  assert.equal(after.flags, 't f f f', 'quote_is_rollover_draft: a rollover draft yes; a template draft, a plain draft and a sent rollover no (D1)');
  assert.match(after.b7First, /QUOTE_FIRST_SEND_NOT_READY: .* is at \$10\.00, not today's tier 1 price of \$11\.00\. Save the quote/,
    'Sol HIGH: the unsaved rolled-over draft is refused for its old price');
  assert.equal(after.b7Copied, '588.77 gal on 58.877 ac', 'the rollover copies 588.77 gal on exact acres');
  assert.equal(after.b7Saved, '588.77 gal on 58.877 ac', 'Sol HIGH: the save keeps the copied quantity');
  assert.match(after.b7Retry, /ROLLOVER_SOURCE_CHANGED: Check .*: last season's booking now has 538\.77 Gal Firm left, but this booking holds 588\.77 \(it copied 588\.77\)\. Lower its Firm quantity to 538\.77 or less \(on a rate line, lower the acres\), then send\. To book more, revise it after it is sent\. \| 0$/,
    'Sol HIGH: more than the 538.77 left is refused');
  assert.equal(after.b7Lowered, 'sent | 1', 'lowered to what is left, it sends');
  assert.match(after.rollStale, /QUOTE_FIRST_SEND_NOT_READY: .* is at \$10\.00, not today's tier 1 price of \$11\.00/);
  assert.equal(after.rollUp, 'rate_acres 588.77 gal on 58.877 ac -> rate_acres 588.77 gal on 58.877 ac -> sent | 1', 'Sol r1: never rounded up');
  assert.equal(after.rollDown, 'rate_acres 588.89 gal on 29.4445 ac -> rate_acres 588.89 gal on 29.4445 ac -> sent | 1', 'Sol r3: never rounded down');
  assert.equal(after.rollExact, 'rate_acres 500 gal on 50 ac -> rate_acres 500 gal on 50 ac -> sent | 1', 'acres that divide exactly keep the rate');
  assert.equal(after.rollEdited, 'rate_acres 400 gal $4400', 'Sol r4: new acres work out a new quantity and charge');
  assert.equal(after.rollSevenths, 'rate_acres 576.55 gal on 82.364286 ac -> rate_acres 576.55 gal on 82.364286 ac');
  assert.equal(after.rollSmallDraw, 'rate_acres 94.77 gal on 68.736373 ac -> rate_acres 94.77 gal on 68.736373 ac', 'a 0.01 gal draw: the save keeps what is left');
  assert.equal(after.rollHalfCent, 'rate_acres 499.98 gal on 166.66 ac -> rate_acres 499.98 gal on 166.66 ac');
  assert.equal(after.rollOunces, 'rate_acres 5.42 gal on 99.108571 ac -> rate_acres 5.42 gal on 99.108571 ac', 'an ounce rate on a gallon product');
  assert.equal(after.rollDense, 'rate_acres 1001 gal on 0.03128125 ac -> rate_acres 1001 gal on 0.03128125 ac');
  assert.equal(after.rollPint, 'rate_acres 588.87 gal on 58.887 ac -> rate_acres 588.87 gal on 58.887 ac -> sent | 1');
  assert.match(after.rollRaised, /ROLLOVER_SOURCE_CHANGED: Check .*: last season's booking now has 588\.77 Gal Firm left, but this booking holds 588\.8 .* \| 0$/,
    'a rep cannot raise it past what is left');
  for (const k of ['unsaved', 'noAcres', 'noUnit', 'unknownUnit', 'noQty']) assert.match(after[k], NOT_READY);
}
function assertBug(before) {
  assert.equal(before.unsaved, 'sent', 'the bug: an unsaved duplicate is frozen at its old price');
  assert.notEqual(before.version, 'today+manual', 'the bug: the sent version keeps the old $10');
  assert.notEqual(before.order, 'today+manual', 'the bug: the converted order keeps the old $10');
  assert.equal(before.noAcres, 'sent | 1', 'the bug: a rate with no acres is frozen');
  assert.deepEqual([before.freeLine, before.clearedPrice, before.typedPrice, before.emptyRate], Array(4).fill('sent | 1'),
    'the bug: a missing price, another price than the typed one and an empty rate line are frozen');
  assert.equal(before.noUnit, 'sent | 1');
  assert.equal(before.unknownUnit, 'sent | 1');
  assert.equal(before.noQty, 'sent | 1');
  assert.equal(before.valid, 'sent | 1');
  assert.equal(before.rollover, 'sent | 1');
  assert.equal(before.jobLine, '[10] sent | 1');
  assert.equal(before.flags, 'none none none none');
  assert.match(before.b7First, /ROLLOVER_SOURCE_CHANGED/, 'staging B7 refuses the untouched copy');
  assert.equal(before.b7Copied, '588.77 gal on 58.88 ac');
  assert.equal(before.b7Saved, '588.8 gal on 58.88 ac');
  assert.equal(before.b7Retry, 'sent | 1', 'the bug (Sol HIGH): once saved as 588.80 gal it sends past the 538.77 left');
  assert.equal(before.rollUp, 'rate_acres 588.77 gal on 58.88 ac -> rate_acres 588.8 gal on 58.88 ac -> sent | 2', 'the bug (Sol r1): over-held by 0.03 gal');
  assert.equal(before.rollDown, 'rate_acres 588.89 gal on 29.44 ac -> rate_acres 588.8 gal on 29.44 ac -> sent | 2', 'the bug (Sol r3): 0.09 gal lost');
  assert.equal(before.rollExact, 'rate_acres 500 gal on 50 ac -> rate_acres 500 gal on 50 ac -> sent | 2');
}

let applied = false;
let built = false;
try {
  if (!REUSE) { built = true; buildContainer({ stopBefore: CANDIDATE }); seedUsers(); }
  assert.equal(installed(), '0', 'the container must not have the candidate yet');

  if (RED) {
    assertFixed(story('red'));
    throw new Error('KI193_RED: the AFTER checks passed on the staging bodies; the red run must fail');
  }

  // ---- BEFORE: the bug on the staging bodies.
  assertBug(story('before'));
  console.log('[ki193] BEFORE: an unsaved duplicate goes out at its old price (version and order); bad lines are frozen');

  // ---- Candidate: refused in autocommit, applied as one message, a second apply refused.
  const text = readFileSync(CANDIDATE_PATH, 'utf8');
  const auto = applyText('auto.sql', text);
  assert.notEqual(auto.status, 0);
  assert.match(auto.output, /QUOTE_FIRST_SEND_CHECK_PREFLIGHT: apply this file as one transaction/);
  assert.equal(installed(), '0');
  const ok = applyAsOneMessage(CANDIDATE_PATH, { allowFailure: true });
  assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
  applied = true;
  assert.equal(installed(), '1');
  const again = applyText('again.sql', text);
  assert.notEqual(again.status, 0);
  assert.match(again.output, /QUOTE_FIRST_SEND_CHECK_PREFLIGHT: already applied/);
  console.log('[ki193] candidate: refused in autocommit; applied; a second apply refused');

  // ---- AFTER.
  assertFixed(story('after'));
  console.log('[ki193] AFTER: unsaved duplicate refused (no version); saved, $12 tier and $15 manual reach the version and the order; re-send of a sent quote unchecked; a live job keeps its stored price and sends; no-acres, no-unit and no-quantity lines refused; a valid template sends');

  // ---- Rollback, then re-apply.
  const back = applyText('reverse.sql', readFileSync(REVERSE, 'utf8'));
  assert.equal(back.status, 0, back.output);
  assert.equal(installed(), '0');
  assertBug(story('rollback'));
  const backAgain = applyText('reverse-again.sql', readFileSync(REVERSE, 'utf8'));
  assert.notEqual(backAgain.status, 0, 'a second rollback is refused');
  assert.match(backAgain.output, /QUOTE_FIRST_SEND_CHECK_REVERSE/);
  const reapply = applyText('reapply.sql', text);
  assert.equal(reapply.status, 0, reapply.output);
  assertFixed(story('reapply'));
  console.log('[ki193] rollback brings the bug back (a second one refused); the candidate re-applies and holds');
  if (REUSE) {
    assert.equal(applyText('reverse-final.sql', readFileSync(REVERSE, 'utf8')).status, 0);
    psql(`DELETE FROM supabase_migrations.schema_migrations WHERE version = '${CANDIDATE.slice(0, 14)}';`);
    applied = false;
  }
  console.log('FIRST_SEND_CHECK_PROOF_PASS');
} finally {
  // A reused container goes back to the staging bodies even when a check failed.
  if (REUSE && applied && installed() !== '0') {
    const undo = applyText('reverse-cleanup.sql', readFileSync(REVERSE, 'utf8'));
    if (undo.status === 0) psql(`DELETE FROM supabase_migrations.schema_migrations WHERE version = '${CANDIDATE.slice(0, 14)}';`);
    else console.error(`[ki193] cleanup could not drop the check:\n${undo.output}`);
  } else if (REUSE && applied) psql(`DELETE FROM supabase_migrations.schema_migrations WHERE version = '${CANDIDATE.slice(0, 14)}';`);
  if (built && !REUSE) removeContainer();
}
