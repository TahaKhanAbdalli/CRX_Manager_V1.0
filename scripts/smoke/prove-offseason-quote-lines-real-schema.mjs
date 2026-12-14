#!/usr/bin/env node
/**
 * Real-schema proof for 20270424000000_offseason_quote_lines (Mason 2026-12-08: skip a turned-off product's line,
 * name what was left out). Builds the production baseline plus every replayable migration before the candidate
 * (Docker, no network), makes a template and sent bookings, turns products off, then checks
 * create_quote_from_template and rollover_quote_to_season before the candidate, after it, after the rollback text
 * (scripts/smoke/offseason-quote-lines-reverse.sql) and after a re-apply.
 *   before (the bug)   a template or rollover that lists a turned-off product is refused as a whole (PRODUCT_INACTIVE).
 *   after              the turned-off product's lines are left out, every other line is copied, and the answer names
 *                      each left-out product once (left_out_products; a rollover adds what was left, e.g.
 *                      "(20 Gal left)"); a replay answers the same (a finished booking); on an open booking a turned-off
 *                      product with anything left refuses the rollover, naming quantity and level (Taha 2026-12-11,
 *                      option 2), and uses up no rollover; a
 *                      template or rollover with only
 *                      turned-off products left is still refused, naming them, and uses up no rollover; the guard
 *                      still refuses a turned-off product on a saved quote.
 *   apply              refused in autocommit; a second apply refused.
 *   rollback           both staging bodies come back (refused as a whole again); a second rollback refused; re-apply.
 *
 * Run: node scripts/smoke/prove-offseason-quote-lines-real-schema.mjs   (needs Docker)
 * Prints OFFSEASON_QUOTE_LINES_PROOF_PASS on success. CRX_PROVER_REUSE=1 with UNDO_PATHS_CONTAINER=<a kept container
 * built without the candidate> skips the build (and keeps the container; the proof leaves it rolled back).
 * OFFSEASON_RED=1: skip the candidate and run the AFTER checks on the staging bodies (the red run: it must fail).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const REUSE = process.env.CRX_PROVER_REUSE === '1';
const RED = process.env.OFFSEASON_RED === '1';
process.env.UNDO_PATHS_CONTAINER ||= `crx-offseason-${process.pid}-${Date.now().toString(36)}`;
const { buildContainer, removeContainer, seedUsers, scalar, psql, claims, USERS, NAME, docker, ROOT, applyAsOneMessage } =
  await import('./undo-paths/harness.mjs');

const CANDIDATE = '20270424000000_offseason_quote_lines.sql';
const CANDIDATE_PATH = path.join(ROOT, 'supabase', 'migrations', CANDIDATE);
const REVERSE = path.join(ROOT, 'scripts', 'smoke', 'offseason-quote-lines-reverse.sql');
const TMPL = 'public._create_quote_from_template_replay_impl_20261015(uuid,uuid,uuid,text)';
const ROLL = 'public._rollover_quote_to_season_replay_impl_20261015(uuid,integer,uuid,text)';
const { rep: REP } = USERS;
const RUN = Date.now().toString(36);
const lit = (v) => `'${JSON.stringify(v).replaceAll("'", "''")}'::jsonb`;
const as = (uid) => `BEGIN; ${claims(uid)} SET LOCAL ROLE authenticated;`;

function applyText(name, text) {
  const local = path.join(tmpdir(), `off-${RUN}-${name}`);
  writeFileSync(local, text);
  docker(['cp', local, `${NAME}:/tmp/off-${RUN}-${name}`]);
  unlinkSync(local);
  const r = docker(['exec', '-i', NAME, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1',
    ...(name.startsWith('auto') ? [] : ['-1']), '-f', `/tmp/off-${RUN}-${name}`], { allowFailure: true });
  return { status: r.status, output: `${r.stdout}\n${r.stderr}` };
}
const md5 = (sig) => scalar(`SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = '${sig}'::regprocedure;`);
const bodies = () => `${md5(TMPL)}/${md5(ROLL)}`;

/** One signed-in RPC call; returns its JSON row or the error. */
function rpc(uid, call) {
  const r = psql(`${as(uid)} SELECT ${call}; COMMIT;`, { allowFailure: true });
  const row = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('{')).at(-1);
  return { ok: r.status === 0, out: `${r.stdout}\n${r.stderr}`, json: r.status === 0 && row ? JSON.parse(row) : null };
}
function must(res, what) { assert.ok(res.ok, `${what} failed:\n${res.out}`); return res.json; }
let keyN = 0;
const key = (t) => `off-${RUN}-${t}-${(keyN += 1)}`;

const P = {};
let applied = false;
let OLD;
function product(tag) {
  const id = randomUUID();
  psql(`BEGIN; ALTER TABLE public.products DISABLE TRIGGER trigger_y_require_governed_product_pricing;
    INSERT INTO public.products (id, product_name, unit_size, current_cost, tier1_price, inventory_unit, product_form)
      VALUES ('${id}', '[OFF ${RUN}] ${tag}', 'gal', 3.00, 12.00, 'Gal', 'liquid');
    ALTER TABLE public.products ENABLE TRIGGER trigger_y_require_governed_product_pricing; COMMIT;`);
  return id;
}
const name = (tag) => `[OFF ${RUN}] ${tag}`;
/** Fixture switch, as postgres with triggers off: the turn-off review is not what this proof is about. */
const setActive = (id, on) => psql(`SET session_replication_role = replica; UPDATE public.products SET is_active = ${on} WHERE id = '${id}';`);
function farm(tag) {
  const id = randomUUID();
  psql(`INSERT INTO public.customers (id, farm_name) VALUES ('${id}', '[OFF ${RUN}] ${tag} Farm');`);
  return id;
}
function template(tag, sections) {
  const id = randomUUID();
  const secs = sections.map((items, i) => ({ section_name: `S${i + 1}`, sort_order: i,
    items: items.map((p, j) => ({ product_id: p, sort_order: j, calc_mode: 'units_direct' })) }));
  psql(`INSERT INTO public.quote_templates (id, template_name, sections) VALUES ('${id}', '[OFF ${RUN}] ${tag}', ${lit(secs)});`);
  return id;
}
/** A sent booking made on the screen; sections are product lists, Firm unless levels says otherwise. */
function book(tag, sections, levels = []) {
  const quote = { quote_number: `QOFF-${RUN}-${tag}`, status: 'draft', tier: 1, commission_split: { splits: [] },
    customer_id: farm(tag), is_planned: false, section_ids_v1: true };
  const secs = sections.map((items, i) => ({ section_name: `S${i + 1}`, sort_order: i, needed_by_date: '2027-03-15', confidence: levels[i] === 'none' ? null : (levels[i] ?? 'firm'),
    items: items.map((p, j) => ({ product_id: p, sort_order: j, calc_mode: 'units_direct', total_units_needed: 10 * (j + 1), unit_size: 'gal' })) }));
  const q = must(rpc(REP, `public.save_quote(NULL, ${lit(quote)}, ${lit(secs)}, '${REP}', '${key(tag)}')`), `create ${tag}`).quote_id;
  must(rpc(REP, `public.create_quote_version('${q}', '${REP}', 'presented', '${key('send')}',
    (SELECT row_version FROM public.quotes WHERE id = '${q}'))`), 'send');
  return q;
}
const lines = (q) => scalar(`SELECT string_agg(s.section_name || ':' || p.product_name || ':' || COALESCE(qi.total_units_needed, 0)::float8, ',' ORDER BY s.sort_order, qi.sort_order)
  FROM public.quote_items qi JOIN public.quote_sections s ON s.id = qi.section_id JOIN public.products p ON p.id = qi.product_id WHERE qi.quote_id = '${q}';`);
/** A finished booking (accepted), as postgres with triggers off: renewed in full by a rollover, no levels carried. */
const finish = (q) => { psql(`SET session_replication_role = replica; UPDATE public.quotes SET status = 'accepted' WHERE id = '${q}';`); return q; };
const positions = (q) => scalar(`SELECT string_agg(s.section_name || '@' || s.sort_order || ':' || qi.sort_order, ',' ORDER BY s.sort_order, qi.sort_order)
  FROM public.quote_items qi JOIN public.quote_sections s ON s.id = qi.section_id WHERE qi.quote_id = '${q}';`);
const sections = (q) => scalar(`SELECT count(*) FROM public.quote_sections WHERE quote_id = '${q}';`);
const fromTemplate = (t, f, k = key('tmpl')) => rpc(REP, `public.create_quote_from_template('${t}', '${f}', '${REP}', '${k}')`);
const rollover = (q, k = key('roll')) => rpc(REP, `public.rollover_quote_to_season('${q}', 2028, '${REP}', '${k}')`);
const successors = (q) => scalar(`SELECT count(*) FROM public.quote_rollover_sources WHERE source_quote_id = '${q}';`);

/** The whole story on the current bodies. */
function story(phase) {
  const out = {};
  // Template: S1 = A, B (off), A, B again; S2 = C (off), D (off, same name as B). Only A's lines come over; each
  // turned-off product is named once, so B's name appears twice (B and D; attack run LOW 1).
  const t = template(`${phase}-mixed`, [[P.a, P.b, P.a, P.b], [P.c, P.d]]);
  const f = farm(`${phase}-t`);
  const k = key('tmpl');
  const made = fromTemplate(t, f, k);
  out.tmplOk = made.ok;
  out.tmplErr = made.ok ? '' : made.out;
  if (made.ok) {
    out.tmplLeftOut = JSON.stringify(made.json.left_out_products);
    out.tmplLines = lines(made.json.quote_id);
    out.tmplSections = sections(made.json.quote_id);
    const replay = must(fromTemplate(t, f, k), 'template replay');
    out.tmplReplay = replay.quote_id === made.json.quote_id && JSON.stringify(replay.left_out_products) === out.tmplLeftOut;
  }
  // Positions are renumbered without gaps where lines or sections were left out, so a line added later never ties
  // with a kept one (Sol on cd8bf22cf, HIGH 1: a tie can change which line a partial draw takes first).
  const gapped = fromTemplate(template(`${phase}-gaps`, [[P.c], [P.b, P.a, P.c, P.a]]), farm(`${phase}-t3`));
  out.gaps = gapped.ok ? positions(gapped.json.quote_id) : gapped.out;
  const allOff = fromTemplate(template(`${phase}-alloff`, [[P.b], [P.c]]), farm(`${phase}-t2`));
  out.tmplAllOff = allOff.ok ? 'created' : allOff.out;

  // Rollover: a sent booking with A and B on Maybe; B is turned off afterwards. Only a non-Firm line (or one with no
  // On an open booking a turned-off product with anything left refuses the rollover, naming quantity and level (Taha
  // 2026-12-11, option 2); only a finished booking (renewed in full, no levels) leaves it out with the note.
  setActive(P.b, true);
  const src = finish(book(`${phase}-src`, [[P.a, P.b]], ['maybe']));
  const only = finish(book(`${phase}-only`, [[P.b]], ['maybe']));
  const split = finish(book(`${phase}-split`, [[P.b], [P.a]], ['maybe', 'firm']));
  const firm = book(`${phase}-firm`, [[P.a, P.b]]);
  const maybe = book(`${phase}-maybe`, [[P.a, P.b], [P.b]], ['maybe', 'none']);
  // Sol on 59297d23f: a job's draw comes off its own section first, as stock holds count it (MED 2: 20 Firm + 10
  // Maybe, a job draws 15 from the Firm section, so 5 Firm and 10 Maybe are left); a line with no quantity yet
  // counts as left (MED 5); the refusal comes before any line is copied, so a below-cost line can't hide it (MED 8).
  const jobbed = book(`${phase}-jobbed`, [[P.a, P.b], [P.b]], ['firm', 'maybe']);
  const job = randomUUID();
  psql(`SET session_replication_role = replica;
    INSERT INTO public.jobs (id, job_number, customer_id, job_date, quote_id, quote_section_id, status)
      SELECT '${job}', 'JOFF-${RUN}-${phase}', q.customer_id, DATE '2027-03-10', q.id, s.id, 'scheduled'
        FROM public.quotes q JOIN public.quote_sections s ON s.quote_id = q.id AND s.section_name = 'S1' WHERE q.id = '${jobbed}';
    INSERT INTO public.job_product_draws (job_id, quote_id, product_id, quantity_drawn) VALUES ('${job}', '${jobbed}', '${P.b}', 15);`);
  const unset = book(`${phase}-unset`, [[P.a, P.b]]);
  psql(`SET session_replication_role = replica; UPDATE public.quote_items SET total_units_needed = NULL WHERE quote_id = '${unset}' AND product_id = '${P.b}';`);
  const cost = book(`${phase}-cost`, [[P.a, P.b]]);
  // B: 20 Firm + 10 Maybe, 20 drawn. Holds take draws from Maybe first, so 10 Firm is still committed (Sol on
  // 150eca408, HIGH 1); the rollover must refuse, not leave B out as a Maybe line.
  const mixed = book(`${phase}-mixed`, [[P.a, P.b], [P.b]], ['firm', 'maybe']);
  const drawn = book(`${phase}-drawn`, [[P.a, P.b]]);
  const part = book(`${phase}-part`, [[P.a, P.b]]);
  psql(`INSERT INTO public.quote_product_draws (quote_id, product_id, quantity_drawn) VALUES ('${part}', '${P.b}', 15);`);
  psql(`INSERT INTO public.quote_product_draws (quote_id, product_id, quantity_drawn) VALUES ('${mixed}', '${P.b}', 20);`);
  psql(`INSERT INTO public.quote_product_draws (quote_id, product_id, quantity_drawn) VALUES ('${drawn}', '${P.b}', 20);`);
  setActive(P.b, false);
  const rk = key('roll');
  const rolled = rollover(src, rk);
  out.rollOk = rolled.ok;
  out.rollErr = rolled.ok ? '' : rolled.out;
  if (rolled.ok) {
    out.rollLeftOut = JSON.stringify(rolled.json.left_out_products);
    out.rollLines = lines(rolled.json.quote_id);
    out.rollFirm = scalar(`SELECT copied_firm::text FROM public.quote_rollover_sources WHERE quote_id = '${rolled.json.quote_id}';`);
    const again = must(rollover(src, rk), 'rollover replay');
    out.rollReplay = again.quote_id === rolled.json.quote_id && JSON.stringify(again.left_out_products) === out.rollLeftOut;
  }
  // A section whose only product is turned off is not kept, nor its level log (Sol r1 MED 3).
  const splitRolled = rollover(split);
  out.split = splitRolled.ok
    ? `${sections(splitRolled.json.quote_id)} ${scalar(`SELECT count(*) FROM public.quote_section_confidence_changes WHERE quote_id = '${splitRolled.json.quote_id}';`)} ${lines(splitRolled.json.quote_id)} ${positions(splitRolled.json.quote_id)}`
    : splitRolled.out;
  // On an open booking a turned-off product with anything left refuses the rollover, naming quantity and level, and
  // uses up no rollover; a part-drawn one gives the remainder (20 booked, 15 drawn). Nothing is added back by hand,
  // so the first-Send check is never skipped and no line lands in the wrong level (Sol on 5dff4260d, 25a01fc9d).
  const firmRolled = rollover(firm);
  out.firm = firmRolled.ok ? 'created' : firmRolled.out;
  out.firmSuccessors = successors(firm);
  const maybeRolled = rollover(maybe);
  out.maybe = maybeRolled.ok ? `created ${JSON.stringify(maybeRolled.json.left_out_products)}` : maybeRolled.out;
  out.maybeSuccessors = successors(maybe);
  const jobbedRolled = rollover(jobbed);
  out.jobbed = jobbedRolled.ok ? 'created' : jobbedRolled.out;
  const unsetRolled = rollover(unset);
  out.unset = unsetRolled.ok ? `created ${JSON.stringify(unsetRolled.json.left_out_products)}` : unsetRolled.out;
  out.unsetSuccessors = successors(unset);
  psql(`SET session_replication_role = replica; UPDATE public.products SET current_cost = 20.00 WHERE id = '${P.a}';`);
  const costRolled = rollover(cost);
  psql(`SET session_replication_role = replica; UPDATE public.products SET current_cost = 3.00 WHERE id = '${P.a}';`);
  out.cost = costRolled.ok ? 'created' : costRolled.out;
  const mixedRolled = rollover(mixed);
  out.mixed = mixedRolled.ok ? `created ${JSON.stringify(mixedRolled.json.left_out_products)}` : mixedRolled.out;
  const partRolled = rollover(part);
  out.part = partRolled.ok ? 'created' : partRolled.out;
  // A turned-off line with nothing left (fully drawn) is not named: there is nothing to add back (Sol r1 HIGH 2).
  const drawnRolled = rollover(drawn);
  out.drawn = drawnRolled.ok ? `${JSON.stringify(drawnRolled.json.left_out_products)} ${lines(drawnRolled.json.quote_id)}` : drawnRolled.out;
  // Nothing but a turned-off product: refused, and the booking's one rollover is not used up.
  const none = rollover(only);
  out.rollAllOff = none.ok ? 'created' : none.out;
  out.onlySuccessors = successors(only);
  setActive(P.b, true);
  const later = rollover(only);
  out.onlyLater = later.ok ? `${JSON.stringify(later.json.left_out_products)} ${lines(later.json.quote_id)}` : later.out;
  setActive(P.b, false);

  // The guard itself is unchanged: a saved quote with a turned-off product is refused.
  const saved = rpc(REP, `public.save_quote(NULL, ${lit({ quote_number: `QOFF-${RUN}-${phase}-save`, status: 'draft', tier: 1,
    commission_split: { splits: [] }, customer_id: f, is_planned: false, section_ids_v1: true })}, ${lit([{ section_name: 'S1', sort_order: 0,
    items: [{ product_id: P.b, sort_order: 0, calc_mode: 'units_direct', total_units_needed: 5, unit_size: 'gal' }] }])}, '${REP}', '${key('save')}')`);
  out.saveRefused = !saved.ok && /PRODUCT_INACTIVE/.test(saved.out);
  return out;
}

try {
  if (!REUSE) { buildContainer({ stopBefore: CANDIDATE }); seedUsers(); }
  OLD = bodies();
  assert.equal(OLD, 'b2265a519558bcff8e5d276999b3c31e/211e0475c5d11cad15596f8b4cc2ee90', 'the database must start on the staging bodies');
  P.a = product('Atrazine'); P.b = product('Seasonal B'); P.c = product('Seasonal C'); P.d = product('Seasonal D');
  setActive(P.b, false); setActive(P.c, false); setActive(P.d, false);
  // Names are unique among active products only: a turned-off product may share another turned-off one's name.
  psql(`SET session_replication_role = replica; UPDATE public.products SET product_name = '${name('Seasonal B')}' WHERE id = '${P.d}';`);

  // ---- BEFORE: the whole template or rollover is refused.
  const before = story('before');
  assert.equal(before.tmplOk, false, 'BEFORE a template with a turned-off product is refused');
  assert.match(before.tmplErr, /PRODUCT_INACTIVE/);
  assert.equal(before.rollOk, false, 'BEFORE a rollover with a turned-off product is refused');
  assert.match(before.rollErr, /PRODUCT_INACTIVE/);
  assert.ok(before.saveRefused);
  console.log('[offseason] BEFORE: a template or rollover listing a turned-off product is refused as a whole (PRODUCT_INACTIVE)');

  // ---- The candidate.
  const text = readFileSync(CANDIDATE_PATH, 'utf8');
  let NEW;
  applied = !RED;
  if (!RED) {
    const auto = applyText('auto.sql', text);
    assert.notEqual(auto.status, 0, 'autocommit must be refused');
    assert.match(auto.output, /apply this file as one transaction/);
    assert.equal(bodies(), OLD);
    const ok = applyAsOneMessage(CANDIDATE_PATH, { allowFailure: true });
    assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
    NEW = bodies();
    assert.ok(NEW.split('/').every((m, i) => m !== OLD.split('/')[i]), 'both bodies change');
    const again = applyText('again.sql', text);
    assert.notEqual(again.status, 0);
    assert.match(again.output, /OFFSEASON_QUOTE_LINES_PREFLIGHT/);
    console.log(`[offseason] candidate: refused in autocommit; applied (bodies ${NEW}); a second apply refused`);
  }

  // ---- AFTER: skip the line, name what was left out (Mason 2026-12-08).
  const after = story('after');
  assert.equal(after.tmplOk, true, `a template with turned-off products is created:\n${after.tmplErr}`);
  assert.equal(after.tmplLeftOut, JSON.stringify([name('Seasonal B'), name('Seasonal C'), name('Seasonal B')]),
    'each left-out product named once, in order, also when two share a name');
  assert.equal(after.tmplLines, `S1:${name('Atrazine')}:0,S1:${name('Atrazine')}:0`, 'every other line is copied');
  assert.equal(after.tmplSections, '1', 'a section whose products are all turned off is not kept (S2); S1 is');
  assert.ok(after.tmplReplay, 'a template replay answers the same quote and note');
  assert.match(after.tmplAllOff, /QUOTE_ALL_PRODUCTS_TURNED_OFF: every product in template .*Seasonal B, .*Seasonal C\)/,
    'a template of only turned-off products is still refused, naming them');
  assert.equal(after.rollOk, true, `a rollover with a turned-off product is created:\n${after.rollErr}`);
  assert.equal(after.rollLeftOut, JSON.stringify([`${name('Seasonal B')} (20 Gal left)`]));
  assert.match(after.firm, /ROLLOVER_PRODUCT_TURNED_OFF: turn \[OFF [^\]]+\] Seasonal B back on first: 20 Gal Firm left/,
    'a turned-off product with Firm left refuses the rollover, naming it and what is left');
  assert.equal(after.firmSuccessors, '0', 'that refusal uses up no rollover');
  assert.match(after.mixed, /turn \[OFF [^\]]+\] Seasonal B back on first: 10 Gal Firm left/,
    'Firm left is counted as holds count it (draws come off Maybe first)');
  assert.match(after.part, /turn \[OFF [^\]]+\] Seasonal B back on first: 5 Gal Firm left/, 'a part-drawn one gives the Firm remainder');
  assert.equal(after.rollLines, `S1:${name('Atrazine')}:10`, 'the other line and its quantity come over');
  assert.equal(after.rollFirm, '', 'a finished booking carries nothing to check on Send');
  assert.match(after.maybe, /ROLLOVER_PRODUCT_TURNED_OFF: turn \[OFF [^\]]+\] Seasonal B back on first: 20 Gal Maybe and 10 Gal Just quoting left/,
    'an open booking refuses for a turned-off product with anything left, naming quantity and level');
  assert.equal(after.maybeSuccessors, '0', 'that refusal uses up no rollover');
  assert.match(after.jobbed, /turn \[OFF [^\]]+\] Seasonal B back on first: 5 Gal Firm and 10 Gal Maybe left/,
    'a job draw comes off its own section first, as stock holds count it');
  assert.match(after.unset, /ROLLOVER_PRODUCT_TURNED_OFF: turn \[OFF [^\]]+\] Seasonal B back on first: a line with no quantity yet/,
    'a turned-off line with no quantity yet refuses the rollover on an open booking');
  assert.equal(after.unsetSuccessors, '0', 'and uses up no rollover');
  assert.match(after.cost, /ROLLOVER_PRODUCT_TURNED_OFF: turn \[OFF [^\]]+\] Seasonal B back on first: 20 Gal Firm left/,
    'the turned-off refusal comes before any line is copied');
  assert.ok(after.rollReplay, 'a rollover replay answers the same booking and note');
  assert.equal(after.split, `1 0 S2:${name('Atrazine')}:10 S2@0:0`, 'the turned-off section is not kept; the kept one moves up');
  assert.equal(after.gaps, 'S2@0:0,S2@0:1', 'kept sections and lines are numbered without gaps');
  assert.equal(after.drawn, `[] S1:${name('Atrazine')}:10`, 'a fully drawn turned-off line is not named');
  assert.match(after.rollAllOff, /QUOTE_ALL_PRODUCTS_TURNED_OFF: every product left on QOFF-.* is turned off \(.*Seasonal B \(10 Gal left\)\)/,
    'a booking with only turned-off products left is still refused, naming them');
  assert.equal(after.onlySuccessors, '0', 'the refusal uses up no rollover');
  assert.equal(after.onlyLater, `[] S1:${name('Seasonal B')}:10`, 'once the product is back on, the booking rolls over in full');
  assert.ok(after.saveRefused, 'the guard still refuses a turned-off product on a saved quote');
  console.log('[offseason] AFTER: turned-off lines left out and named once; the rest copied; replay safe; all-off still refused (no rollover used); guard unchanged');

  // ---- Rollback, then re-apply.
  const back = applyText('reverse.sql', readFileSync(REVERSE, 'utf8'));
  assert.equal(back.status, 0, back.output);
  assert.equal(bodies(), OLD, 'the rollback restores both staging bodies');
  const rolledBack = story('rollback');
  assert.equal(rolledBack.tmplOk, false);
  assert.equal(rolledBack.rollOk, false);
  const backAgain = applyText('reverse-again.sql', readFileSync(REVERSE, 'utf8'));
  assert.notEqual(backAgain.status, 0, 'a second rollback is refused');
  assert.match(backAgain.output, /OFFSEASON_QUOTE_LINES_REVERSE/);
  const reapply = applyText('reapply.sql', text);
  assert.equal(reapply.status, 0, reapply.output);
  assert.equal(bodies(), NEW);
  const reapplied = story('reapply');
  assert.equal(reapplied.tmplLeftOut, JSON.stringify([name('Seasonal B'), name('Seasonal C'), name('Seasonal B')]));
  assert.equal(reapplied.rollLeftOut, JSON.stringify([`${name('Seasonal B')} (20 Gal left)`]), `the rollover works after the re-apply:\n${reapplied.rollErr}`);
  console.log('[offseason] rollback restores both bodies (a second one refused); the candidate re-applies');
  if (REUSE) {
    assert.equal(applyText('reverse-final.sql', readFileSync(REVERSE, 'utf8')).status, 0);
    psql(`DELETE FROM supabase_migrations.schema_migrations WHERE version = '${CANDIDATE.slice(0, 14)}';`);
    applied = false;
  }

  console.log('OFFSEASON_QUOTE_LINES_PROOF_PASS');
} finally {
  // A reused container goes back to the staging bodies even when a check failed (Sol r1 LOW 14).
  if (REUSE && applied) {
    const undo = applyText('reverse-cleanup.sql', readFileSync(REVERSE, 'utf8'));
    // Drop the ledger row only once the staging bodies are back (Sol r2 MED 9).
    if (undo.status === 0 || bodies() === OLD) {
      psql(`DELETE FROM supabase_migrations.schema_migrations WHERE version = '${CANDIDATE.slice(0, 14)}';`);
    } else console.error(`[offseason] cleanup could not restore the staging bodies:\n${undo.output}`);
  }
  if (!REUSE) removeContainer();
}
