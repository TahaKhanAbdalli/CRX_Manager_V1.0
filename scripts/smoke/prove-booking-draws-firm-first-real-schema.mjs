// #3503, #3546, #3577 | Real PostgreSQL, synthetic data only. Run with node scripts/smoke/prove-booking-draws-firm-first-real-schema.mjs
// Check both sides of the change and the reverse in a disposable Docker database.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.UNDO_PATHS_CONTAINER = `crx-dff-${process.pid}-${Date.now().toString(36)}`;
const { buildContainer, removeContainer, seedUsers, scalar, psql, claims, USERS, NAME, docker, ROOT, applyAsOneMessage } =
  await import('./undo-paths/harness.mjs');

// Hotfix 2026-12-16: on this branch the change ships inside the quoting release, so the proof runs that one file.
const CANDIDATE = '20270427160300_quoting_release.sql';
const CANDIDATE_PATH = path.join(ROOT, 'supabase', 'migrations', CANDIDATE);
const REVERSE = path.join(ROOT, 'scripts', 'smoke', 'quoting-release-reverse.sql');
const SIG = 'public._booking_line_remaining(uuid)';
const OLD_MD5 = 'ca21a846e2d802d78b69251b700ddc61';
const NEW_MD5 = '1e79a6f8ca90199ca4b675fc98636c71';
const { admin: ADMIN, rep: REP } = USERS;
const RUN = Date.now().toString(36);
const lit = (v) => `'${JSON.stringify(v).replaceAll("'", "''")}'::jsonb`;
const as = (uid) => `BEGIN; ${claims(uid)} SET LOCAL ROLE authenticated;`;

function stage(name, text) {
  const local = path.join(tmpdir(), `dff-${RUN}-${name}`);
  writeFileSync(local, text);
  docker(['cp', local, `${NAME}:/tmp/dff-${RUN}-${name}`]);
  unlinkSync(local);
  return `/tmp/dff-${RUN}-${name}`;
}
function applyText(name, text, { single = true } = {}) {
  const r = docker(['exec', '-i', NAME, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1',
    ...(single ? ['-1'] : []), '-f', stage(name, text)], { allowFailure: true });
  return { status: r.status, output: `${r.stdout}\n${r.stderr}` };
}
const md5Now = () => scalar(`SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = '${SIG}'::regprocedure;`);

let product;
let product2;
const dry = randomUUID();
function seed() {
  product = randomUUID();
  product2 = randomUUID();
  psql(`BEGIN; ALTER TABLE public.products DISABLE TRIGGER trigger_y_require_governed_product_pricing;
    INSERT INTO public.products (id, product_name, unit_size, current_cost, tier1_price, inventory_unit, product_form) VALUES
      ('${product}', '[DFF ${RUN}] Herbicide', 'gal', 3.00, 12.00, 'Gal', 'liquid'),
      ('${dry}', '[DFF ${RUN}] Dry', 'Lb', 3.00, 12.00, 'Lb', 'dry'),
      ('${product2}', '[DFF ${RUN}] Fungicide', 'gal', 4.00, 15.00, 'Gal', 'liquid');
    ALTER TABLE public.products ENABLE TRIGGER trigger_y_require_governed_product_pricing; COMMIT;`);
}

/** One signed-in RPC call; returns its JSON row or the error. */
function rpc(uid, call) {
  const r = psql(`${as(uid)} SELECT ${call}; COMMIT;`, { allowFailure: true });
  const out = `${r.stdout}\n${r.stderr}`;
  const row = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('{')).at(-1);
  return { ok: r.status === 0, out, json: r.status === 0 && row ? JSON.parse(row) : null };
}
function must(res, what) { assert.ok(res.ok, `${what} failed:\n${res.out}`); return res.json; }

/** The booking as the screen would send it back (section and line ids kept). */
function current(q) {
  return JSON.parse(scalar(`SELECT jsonb_build_object(
      'quote', jsonb_build_object('quote_number', quote_number, 'status', status, 'tier', tier,
        'commission_split', commission_split, 'customer_id', customer_id, 'is_planned', is_planned,
        'valid_days', valid_days, 'row_version_expected', row_version, 'section_ids_v1', true),
      'sections', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', s.id, 'section_name', s.section_name,
          'sort_order', s.sort_order, 'needed_by_date', s.needed_by_date, 'confidence', s.confidence,
          'items', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', i.id, 'product_id', i.product_id,
              'sort_order', i.sort_order, 'calc_mode', i.calc_mode, 'total_units_needed', i.total_units_needed,
              'unit_size', i.unit_size) ORDER BY i.sort_order, i.id) FROM public.quote_items i WHERE i.section_id = s.id), '[]'::jsonb))
          ORDER BY s.sort_order, s.id) FROM public.quote_sections s WHERE s.quote_id = q.id), '[]'::jsonb))
    FROM public.quotes q WHERE q.id = '${q}';`));
}
let keyN = 0;
const key = (t) => `dff-${RUN}-${t}-${(keyN += 1)}`;
const status = (q) => scalar(`SELECT status FROM public.quotes WHERE id = '${q}';`);
const items = (qtys, prod = product) => qtys.map((qty, i) => ({ product_id: prod, sort_order: i, calc_mode: 'units_direct',
  total_units_needed: qty, unit_size: 'gal' }));
const sec = (s, i) => ({ section_name: s.name, sort_order: i, needed_by_date: s.needed ?? '2027-06-01',
  ...(s.conf ? { confidence: s.conf } : {}), items: s.items ?? items([s.qty]) });

/** A sent booking made on the screen: sections [{name, conf, needed, qty | items}]. */
function book(tag, sections) {
  const farm = randomUUID();
  psql(`INSERT INTO public.customers (id, farm_name) VALUES ('${farm}', '[DFF ${RUN}] ${tag} Farm');`);
  const quote = { quote_number: `QDFF-${RUN}-${tag}`, status: 'draft', tier: 1, commission_split: { splits: [] },
    customer_id: farm, is_planned: false, section_ids_v1: true };
  const q = must(rpc(REP, `public.save_quote(NULL, ${lit(quote)}, ${lit(sections.map(sec))}, '${REP}', '${key(tag)}')`), `create ${tag}`).quote_id;
  must(rpc(REP, `public.create_quote_version('${q}', '${REP}', 'presented', '${key('send')}',
    (SELECT row_version FROM public.quotes WHERE id = '${q}'))`), `send ${tag}`);
  assert.equal(status(q), 'sent');
  return q;
}
/** Revise the booking, adding sections. */
function reviseAdd(q, add) {
  const b = current(q);
  b.quote.status = 'revised';
  b.sections.push(...add.map((s, i) => sec(s, b.sections.length + i)));
  return rpc(REP, `public.save_quote('${q}', ${lit(b.quote)}, ${lit(b.sections)}, '${REP}', '${key('revise')}')`);
}
const drawDown = (q, qty) => must(rpc(REP, `public.draw_down_quote('${q}', '[{"product_id": "${product}", "quantity": ${qty}}]'::jsonb,
  '${REP}', '${key('draw')}', NULL, (SELECT row_version FROM public.quotes WHERE id = '${q}'))`), `draw ${qty}`);
/** The order ledger only (what every draw path writes); its trigger re-syncs the holds. */
const ledgerDraw = (q, qty) => psql(`INSERT INTO public.quote_product_draws (quote_id, product_id, quantity_drawn)
  VALUES ('${q}', '${product}', ${qty});`);

/** Active booking hold total for one product. */
const held = (q, prod = product) => scalar(`SELECT COALESCE(trim_scale(SUM(quantity)), 0) FROM public.inventory_holds
  WHERE is_active AND hold_type = 'crop_program' AND source_id = '${q}' AND product_id = '${prod}';`);
/** Each active booking hold: qty@expiry, in a stable order. */
const holdRows = (q) => scalar(`SELECT COALESCE(string_agg(p.product_name || ':' || trim_scale(h.quantity) || '@' || h.expires_at::date,
    ',' ORDER BY p.product_name, h.expires_at, h.quantity), '')
  FROM public.inventory_holds h JOIN public.products p ON p.id = h.product_id
  WHERE h.is_active AND h.hold_type = 'crop_program' AND h.source_id = '${q}';`);
/** What each line still owes, section:line=remaining, in document order (product 1 only). */
const remaining = (q) => scalar(`SELECT string_agg(qs.section_name || ':' || qi.sort_order || '=' || trim_scale(r.remaining), ','
    ORDER BY qs.sort_order, qi.sort_order)
  FROM public._booking_line_remaining('${q}') r JOIN public.quote_sections qs ON qs.id = r.section_id
  JOIN public.quote_items qi ON qi.id = r.item_id WHERE r.product_id = '${product}';`);
const jobDraws = () => scalar(`SELECT count(*) || ':' || md5(COALESCE(string_agg(row_to_json(d)::text, ',' ORDER BY d.id), ''))
  FROM public.job_product_draws d;`);

/** The next touch of a booking (what its save, draw or status triggers run). */
const touch = (...qs) => psql(qs.map((q) => `SELECT public._sync_planned_holds('${q}', NULL);`).join('\n'));
const allHolds = () => scalar(`SELECT count(*) || ':' || md5(COALESCE(string_agg(row_to_json(h)::text, ',' ORDER BY h.id), ''))
  FROM public.inventory_holds h WHERE h.hold_type = 'crop_program';`);
const H = (qty, date = '2027-06-15') => `[DFF ${RUN}] Herbicide:${qty}@${date}`;
const bookingOrders = (q) => `SELECT id FROM public.orders WHERE quote_id = '${q}' AND booking_draw`;

function planned(tag, eligible, blank, priceUnit = null, prod = product) {
  const unit = prod === dry ? 'Lb' : 'gal';
  const q = randomUUID(), farm = randomUUID(), a = randomUUID(), b = randomUUID();
  psql(`BEGIN; ${claims(ADMIN)}
    INSERT INTO public.customers (id, farm_name) VALUES ('${farm}', '[DFF ${RUN}] ${tag}');
    INSERT INTO public.quotes (id,quote_number,customer_id,created_by,salesman_id,status,is_planned,commission_split,expires_at)
      VALUES ('${q}', 'QJ-${RUN}-${tag}', '${farm}', '${REP}', '${REP}', 'draft', true, '{"splits":[]}', CURRENT_DATE+60);
    INSERT INTO public.quote_sections (id,quote_id,section_name,sort_order,confidence,needed_by_date) VALUES
      ('${a}','${q}','J',0,NULL,'2027-06-01'),('${b}','${q}','F',1,'firm','2027-06-01');
    INSERT INTO public.quote_items (quote_id,section_id,product_id,sort_order,price_per_unit,price_override,current_cost,total_units_needed,unit_size,calc_mode)
      VALUES ${blank ? `('${q}','${a}','${prod}',0,10.00,10.00,3.00,${blank},'${unit}','units_direct')` : ''}
      ${eligible ? `${blank ? ',' : ''} ('${q}','${b}','${prod}',0,12.00,NULL,3.00,${eligible},'${unit}','units_direct')` : ''};
    ${priceUnit ? `UPDATE public.quote_items SET price_unit='${priceUnit}' WHERE section_id='${a}';` : ''}
    COMMIT;`);
  must(rpc(REP, `public.create_quote_version('${q}', '${REP}', 'presented', '${key('send')}', (SELECT row_version FROM public.quotes WHERE id='${q}'))`), 'send planned');
  return { q, a, b };
}
function schedule({q}, section) {
  must(rpc(ADMIN, `public.create_job_from_quote_section('${q}', '${section}', '${ADMIN}', '${key('job')}')`), 'schedule');
  return scalar(`SELECT id FROM public.jobs WHERE quote_id='${q}' AND quote_section_id='${section}';`);
}
const jobState = (id) => scalar(`SELECT COALESCE((SELECT trim_scale(SUM(quantity_drawn)) FROM public.job_product_draws WHERE job_id='${id}'),0)
  || ':' || COALESCE((SELECT trim_scale(SUM(quantity)) FROM public.inventory_holds WHERE source_id='${id}' AND is_active AND hold_type='job'),0);`);
const orderPrice = q => scalar(`SELECT string_agg(s.section_name || '=' || trim_scale(oi.price_per_unit), ',' ORDER BY s.sort_order)
  FROM public.order_items oi JOIN public.quote_items qi ON qi.id=oi.quote_item_id JOIN public.quote_sections s ON s.id=qi.section_id
  WHERE oi.order_id IN (${bookingOrders(q)});`);
function stock() {
  psql(`INSERT INTO public.inventory(product_id,location,quantity_available,quantity_prebooked,unit_size)
        VALUES ('${product}', 'Main Warehouse', 1000, 0, 'Gal');`);
}
function deliver(q,order,qty,tag) {
  const d = randomUUID();
  psql(`BEGIN; ${claims(ADMIN)}
    INSERT INTO public.deliveries (id,delivery_number,order_id,customer_id,scheduled_date,status,created_by,assigned_driver)
      SELECT '${d}','DFF-${tag}-${RUN}','${order}',customer_id,CURRENT_DATE,'scheduled','${ADMIN}','${USERS.driver}' FROM public.quotes WHERE id='${q}';
    INSERT INTO public.delivery_items (delivery_id,order_item_id,product_id,quantity,quantity_delivered,unit_size)
      SELECT '${d}',id,product_id,${qty},0,'Gal' FROM public.order_items WHERE order_id='${order}';
    COMMIT;`);
  must(rpc(ADMIN,`public.confirm_delivery('${d}', '${ADMIN}', '${key('start')}')`),'start delivery');
  must(rpc(ADMIN,`public.complete_delivery(p_delivery_id => '${d}', p_signed_by => 'No proof — recorded by office', p_performed_by => '${ADMIN}',
    p_quantities => NULL, p_idempotency_key => '${key('done')}', p_evidence => 'no_proof', p_evidence_ref => 'DFF synthetic delivery test')`),'deliver');
  return d;
}
function cancelRest(tag) {
  const q = book(tag, [{name:'M',conf:'maybe',qty:10},{name:'F',conf:'firm',qty:10}]);
  drawDown(q, 10);
  const order = scalar(bookingOrders(q));
  drawDown(q, 4);
  const d = deliver(q,order,2,tag);
  const invoice = scalar(`SELECT id FROM public.invoices WHERE delivery_id='${d}' AND deleted_at IS NULL AND status='draft';`);
  assert.ok(invoice);
  must(rpc(ADMIN,`public.post_invoice('${invoice}', '${scalar(`SELECT public._invoice_post_version('${invoice}');`)}', '${key('post')}')`),'post');
  const cancel = `public.cancel_order('${order}', NULL, '${key('cancel')}')`;
  must(rpc(ADMIN,cancel),'cancel remaining');
  const snapshot = () => [remaining(q),held(q),scalar(`SELECT trim_scale(quantity_drawn) FROM public.quote_product_draws WHERE quote_id='${q}' AND product_id='${product}';`)];
  const after = snapshot();
  must(rpc(ADMIN,cancel),'replay cancel remaining');
  assert.deepEqual(snapshot(),after);
  assert.equal(after[2],'6');
  touch(q);
  assert.deepEqual(snapshot(),after, 'the final hold and a fresh recomputation agree');
  return after;
}
function jobBill(tag) {
  const j = planned(tag,10,15);
  const id = schedule(j,j.a);
  const field = randomUUID();
  psql(`BEGIN; ${claims(ADMIN)}
    INSERT INTO public.fields (id,customer_id,field_name,total_acres,is_active)
      SELECT '${field}',customer_id,'DFF',15,true FROM public.jobs WHERE id='${id}';
    INSERT INTO public.field_billing_defaults(field_id,customer_id,split_pct,is_primary)
      SELECT '${field}',customer_id,100,true FROM public.jobs WHERE id='${id}';
    INSERT INTO public.job_fields(job_id,field_id,acres_to_treat,sort_order) VALUES ('${id}','${field}',15,1);
    UPDATE public.jobs SET total_acres=15, status='in_progress',stock_path='at_completion' WHERE id='${id}';
    COMMIT;`);
  const inShed = () => scalar(`SELECT trim_scale(quantity_available) FROM public.inventory WHERE product_id='${product}' AND location='Main Warehouse';`);
  const before = inShed();
  const active = jobState(id);
  assert.deepEqual([held(j.q), remaining(j.q)], ['0', 'J:0=10,F:0=0']);
  must(rpc(ADMIN, `public.complete_job('${id}', '{}'::jsonb, '${ADMIN}', '${key('complete')}')`),'complete job');
  const done = jobState(id);
  assert.equal(inShed(), scalar(`SELECT trim_scale('${before}'::numeric - 15)`));
  must(rpc(ADMIN, `public.transfer_job_to_invoice('${id}', '${ADMIN}', '${key('transfer')}')`),'bill job');
  assert.equal(jobState(id),done);
  assert.deepEqual([held(j.q), remaining(j.q)], ['0', 'J:0=10,F:0=0']);
  return [active,done,scalar(`SELECT trim_scale(SUM(x.quantity)) || ':' || SUM(x.extended_cents)
      FROM public.invoices i JOIN public.invoice_items x ON i.id=x.invoice_id WHERE i.job_id='${id}' AND NOT x.is_application_fee;`)];
}

function jobEdit(id, qty, note, unit = 'gal', refused = false) {
  const saved = scalar(`SELECT field_id FROM public.job_fields WHERE job_id='${id}' LIMIT 1;`);
  const field = saved || randomUUID();
  if (!saved) psql(`INSERT INTO public.fields(id,customer_id,field_name,total_acres,is_active) SELECT '${field}',customer_id,'Plot ${field}',50,true FROM public.jobs WHERE id='${id}';`);
  const payload = scalar(`SELECT jsonb_build_object('customer_id', j.customer_id,'status',j.status,'total_acres', ${qty},
    'quote_id',j.quote_id,'quote_section_id',j.quote_section_id,'job_date',j.job_date,'notes','${note}','field_shares','[]'::jsonb,
    'expected_version',public._job_edit_version(j.id)) FROM public.jobs j WHERE j.id='${id}';`);
  const chems = scalar(`SELECT jsonb_agg(to_jsonb(jc)||jsonb_build_object('quantity',${qty}, 'unit','${unit}','rate_unit','${unit}/ac','rate_per_acre',1)) FROM public.job_chemicals jc WHERE jc.job_id='${id}'`);
  const call = `public.save_job('${id}','${payload}'::jsonb, '[{"field_id":"${field}","acres_to_treat":${qty}}]'::jsonb,'${chems}'::jsonb,'${ADMIN}','${key('edit')}')`;
  if (refused) {
    const r = rpc(ADMIN, call);
    assert.ok(!r.ok && r.out.includes('JOB_UNIT_UNCONVERTIBLE'), `unconvertible job edit must be refused:\n${r.out}`);
    return;
  }
  must(rpc(ADMIN,call),'save job');
  must(rpc(ADMIN,call),'replay job');
}
function downgrade(q) {
  const data = current(q);
  data.quote.status = 'revised';
  for (const s of data.sections) {
   s.confidence = null;
   for (const item of s.items) {
     item.price_per_unit = s.section_name === 'J' ? 10 : 12;
     item.current_cost = 3;
   }
  }
  must(rpc(REP,`public.save_quote('${q}',${lit(data.quote)},${lit(data.sections)},'${REP}','${key('downgrade')}')`),'downgrade');
}

const changeQty = (job,qty) => psql(`BEGIN; ${claims(ADMIN)} UPDATE public.job_chemicals SET quantity=${qty} WHERE job_id='${job}'; COMMIT;`);

function jobChecks() {
  const only = planned('only', 0, 100);
  const id = schedule(only, only.a);
  changeQty(id, 40);
  assert.deepEqual([jobState(id), held(only.q), remaining(only.q)], ['40:40', '0', 'J:0=60']);
  const extra = rpc(REP, `public.draw_down_quote('${only.q}', '[{"product_id":"${product}","quantity":61}]'::jsonb,
    '${REP}', '${key('extra')}', NULL, (SELECT row_version FROM public.quotes WHERE id='${only.q}'))`);
  assert.equal(extra.ok, false);
  assert.match(extra.out, /BOOKING_OVERDRAWN/);
  drawDown(only.q, 60);
  assert.equal(remaining(only.q), 'J:0=0');
  assert.equal(jobState(id), '40:40');
  const cancel = `public.edit_jobs(ARRAY['${id}']::uuid[], NULL, 'cancel', '${ADMIN}', '${key('cancel')}')`;
  must(rpc(ADMIN, cancel), 'cancel job');
  must(rpc(ADMIN, cancel), 'repeat cancellation');
  assert.deepEqual([jobState(id), held(only.q), remaining(only.q)], ['0:0', '0', 'J:0=40']);
  console.log('PASS price-only pickup limit, job hold, cancellation and replay');

  const first = planned('first', 10, 10);
  drawDown(first.q, 4);
  const late = schedule(first, first.a);
  assert.deepEqual([jobState(late), held(first.q), remaining(first.q)], ['10:10', '0', 'J:0=6,F:0=0']);
  const prior = planned('prior', 10, 10);
  const job = schedule(prior, prior.b);
  drawDown(prior.q, 10);
  jobEdit(job, 10, 'same amount');
  assert.deepEqual([jobState(job), held(prior.q), remaining(prior.q)], ['10:10', '0', 'J:0=0,F:0=0']);

  const two = planned('two', 20, 12);
  const north = schedule(two, two.a);
  const south = schedule(two, two.b);
  const state = () => [jobState(north), jobState(south), held(two.q), remaining(two.q)];
  changeQty(south, 8);
  assert.deepEqual(state(), ['12:12', '8:8', '0', 'J:0=12,F:0=0']);
  changeQty(north, 15);
  assert.deepEqual(state(), ['15:15', '8:8', '0', 'J:0=9,F:0=0']);
  changeQty(south, 5);
  assert.deepEqual(state(), ['15:15', '5:5', '0', 'J:0=12,F:0=0']);
  console.log('PASS both order sequences and 20/23/20 shared job gallons');

  const down = planned('down', 20, 0);
  const active = schedule(down, down.b);
  jobEdit(active, 8, 'eight');
  assert.equal(held(down.q), '12');
  downgrade(down.q);
  jobEdit(active, 8, 'keep eight');
  assert.deepEqual([jobState(active), held(down.q), remaining(down.q)], ['8:8', '0', 'F:0=12']);
  jobEdit(active, 9, 'one more');
  assert.deepEqual([jobState(active), held(down.q), remaining(down.q)], ['9:9', '0', 'F:0=11']);
  const small = planned('small', 1, 1);
  const oz = schedule(small, small.a);
  psql(`BEGIN; ${claims(ADMIN)} UPDATE public.job_chemicals SET quantity=1, unit='fl oz' WHERE job_id='${oz}'; COMMIT;`);
  assert.deepEqual([jobState(oz), held(small.q)], ['0.01:0.01', '0.99']);
  psql(`BEGIN; ${claims(ADMIN)} UPDATE public.job_chemicals SET customer_supplied=true WHERE job_id='${oz}'; COMMIT;`);
  assert.deepEqual([jobState(oz), held(small.q)], ['0:0', '1']);
  assert.deepEqual(jobBill('invoice'), ['15:15', '15:0', '15:15000']);
  console.log('PASS downgrade, replayed job save, completion and invoice for $150');
}

function schedulingChecks() {
  const mixed = planned('mixed', 10, 12, 'qt');
  const good = planned('cross', 10, 12, 'Gallon');
  const rep = randomUUID();
  psql(`INSERT INTO auth.users(id,email,raw_user_meta_data)
    VALUES ('${rep}', '${rep}@example.invalid', '{"full_name":"[DFF] Other Rep","role":"sales_rep"}');`);
  // #3866 (Mason 2026-12-14): only an admin or the booking's saved rep schedules, Job Schedule page or not.
  psql(`BEGIN; ${claims(ADMIN)} UPDATE public.profiles SET denied_pages = '{jobs}' WHERE id = '${rep}'; COMMIT;`);
  const scheduleAsRep = (j, token) => rpc(rep,
    `public.create_job_from_quote_section('${j.q}', '${j.a}', '${rep}', '${token}')`);
  const bad = key('unit'), ok = key('access');
  const initial = [current(mixed.q), holdRows(mixed.q), holdRows(good.q), jobDraws()];
  assert.match(scheduleAsRep(good,ok).out, /QUOTE_NOT_YOUR_BOOKING/);
  psql(`UPDATE public.quotes SET salesman_id = '${rep}' WHERE id IN ('${mixed.q}', '${good.q}');`);
  const afterRep = [current(mixed.q), holdRows(mixed.q), holdRows(good.q), jobDraws()];
  assert.match(scheduleAsRep(mixed,bad).out, /JOB_QUOTE_UNIT_MISMATCH/);
  assert.deepEqual([current(mixed.q), holdRows(mixed.q), holdRows(good.q), jobDraws()], afterRep);
  assert.deepEqual([holdRows(mixed.q), holdRows(good.q), jobDraws()], initial.slice(1));
  assert.equal(scalar(`SELECT count(*) FROM public.idempotency_keys WHERE idempotency_key IN ('${bad}','${ok}');`), '0');
  assert.equal(scalar(`SELECT count(*) FROM public.jobs WHERE quote_id IN ('${mixed.q}','${good.q}');`), '0');
  const answer = must(scheduleAsRep(good,ok), 'the booking rep without the Job Schedule page');
  assert.deepEqual(must(scheduleAsRep(good,ok),'replay'), answer);
  assert.equal(jobState(answer.job_id), '12:12');
  assert.equal(scalar(`SELECT count(*) FROM public.jobs WHERE quote_id='${good.q}';`), '1');
  console.log('PASS another rep refused, booking rep schedules without the Job Schedule page and replays, mixed units refused without changing booking, holds or receipts');
}

function editedUnits() {
  const pass = planned('weight', 100, 100, 'Lb', dry);
  const id = schedule(pass, pass.a);
  const state = () => [jobState(id), held(pass.q, dry)];
  assert.deepEqual(state(), ['100:100', '0']);
  jobEdit(id, 40, 'unconvertible', 'g', true);
  assert.deepEqual(state(), ['100:100', '0'], 'a grams edit of a booking job is refused and changes nothing');
  jobEdit(id, 40, 'pounds', 'Lb');
  assert.deepEqual(state(), ['40:40', '60'], 'compatible job edit counts once');
  console.log('PASS save_job refuses an unconvertible unit on a booking job; a compatible edit counts once');
}

// A legacy grams line (saved before the refusal existed) on a completed job: its stock already
// left the shed, so its draw counts against the booking (Purchasing agrees).
function completedEditedUnits() {
  const pass = planned('weightDone', 100, 100, 'Lb', dry);
  const id = schedule(pass, pass.a);
  psql('ALTER TABLE public.job_chemicals DISABLE TRIGGER job_chemicals_unit_convertible;');
  jobEdit(id, 40, 'legacy grams', 'g');
  psql('ALTER TABLE public.job_chemicals ENABLE TRIGGER job_chemicals_unit_convertible;');
  assert.equal(held(pass.q, dry), '100', 'an active legacy grams job never releases Firm pounds');
  psql(`BEGIN; ${claims(ADMIN)}
    INSERT INTO public.inventory(product_id,location,quantity_available,quantity_prebooked,unit_size)
      VALUES ('${dry}', 'Main Warehouse', 1000, 0, 'Lb');
    INSERT INTO public.field_billing_defaults(field_id,customer_id,split_pct,is_primary)
      SELECT f.field_id,j.customer_id,100,true FROM public.job_fields f JOIN public.jobs j ON j.id=f.job_id WHERE j.id='${id}';
    UPDATE public.jobs SET status='in_progress',stock_path='at_completion' WHERE id='${id}';
    COMMIT;`);
  must(rpc(ADMIN, `public.complete_job('${id}', '{}'::jsonb, '${ADMIN}', '${key('complete')}')`), 'complete grams job');
  touch(pass.q);
  assert.equal(held(pass.q, dry), '60', 'a completed draw is never reserved a second time');
  console.log('PASS a completed legacy grams job counts its draw once');
}

function legacyUnits() {
  const q = book('legacy',[{name:'Good',conf:'firm',qty:10},{name:'Old',conf:'firm',qty:10},{name:'J',qty:10}]);
  psql(`BEGIN; ${claims(ADMIN)}
    UPDATE public.quote_items SET unit_size='qt' WHERE quote_id='${q}'
      AND section_id=(SELECT id FROM public.quote_sections WHERE quote_id='${q}' AND section_name='Old'); COMMIT;`);
  ledgerDraw(q,4);
  assert.equal(remaining(q),'Good:0=6,Old:0=10,J:0=10');
  console.log('PASS incompatible historical line cannot absorb a gallon draw');
}

function spill() {
  // The 7 earmarked gallons belong to Maybe. The 2 extra come off Firm, not the new blank.
  const q = book('spill',[{name:'M',conf:'maybe',qty:7},{name:'F',conf:'firm',qty:5},{name:'J',qty:10}]);
  const id = randomUUID();
  psql(`INSERT INTO public.jobs (id,job_number,customer_id,job_date,quote_id,quote_section_id)
    SELECT '${id}', 'JD-S-${RUN}', customer_id, DATE '2027-05-01', id,
           (SELECT id FROM public.quote_sections WHERE quote_id='${q}' AND section_name='M')
      FROM public.quotes WHERE id='${q}';
    INSERT INTO public.job_product_draws(job_id,quote_id,product_id,quantity_drawn) VALUES ('${id}','${q}','${product}',9);`);
  touch(q);
  assert.deepEqual([remaining(q),held(q)],['M:0=0,F:0=3,J:0=10','3']);
  assert.equal(scalar(`SELECT trim_scale(quantity_drawn) FROM public.job_product_draws WHERE job_id='${id}'`),'9');
  console.log('PASS shared job excess, active Firm 3 and job ledger still 9');
}

function allocationChecks() {
  const price = planned('price',10,10);
  drawDown(price.q,4);
  assert.deepEqual([orderPrice(price.q),held(price.q),remaining(price.q)],['J=10','6','J:0=10,F:0=6']);
  const o = scalar(bookingOrders(price.q));
  deliver(price.q,o,4,'void');
  const voidSql = `public.void_order('${o}', '${ADMIN}', 'DFF correction', '${key('void')}')`;
  must(rpc(ADMIN,voidSql),'void');
  assert.equal(held(price.q),'10');
  const mixed = book('maybe',[{name:'M',conf:'maybe',qty:10},{name:'F',conf:'firm',qty:10}]);
  drawDown(mixed,4);
  assert.deepEqual([remaining(mixed),held(mixed)],['M:0=10,F:0=6','6']);
  assert.deepEqual(cancelRest('rem'),['M:0=10,F:0=4','4','6']);
  const copy = book('copy',[{name:'F',conf:'firm',qty:10}]);
  drawDown(copy,4);
  const before = holdRows(copy);
  must(reviseAdd(copy,[{name:'J',qty:10}]), 'add price-only');
  assert.equal(held(copy),'6');
  assert.equal(holdRows(copy),before);
  console.log('PASS orders, prices, void, Cancel Remaining with replay, copy and expiry');

}

try {
  buildContainer({ stopBefore: CANDIDATE });
  seedUsers();
  assert.equal(md5Now(), OLD_MD5, 'the database must start with the 20270407100000 body (the live md5 pin)');
  seed();
  stock();

  // ---- BEFORE: today's order (Maybe and blank lines before Firm, no line attribution).
  const P1 = book('p1', [{ name: 'F', conf: 'firm', qty: 20 }]);
  drawDown(P1, 5);
  assert.equal(held(P1), '15', 'P1 before the rep adds a line');
  must(reviseAdd(P1, [{ name: 'J', qty: 20 }]), 'P1 revise + add Just quoting');
  assert.equal(held(P1), '20', 'P1 today: the added Just quoting line absorbs the 5, so the Firm hold goes back to 20');

  const P2 = book('p2', [{ name: 'F', conf: 'firm', qty: 100 }, { name: 'M', conf: 'maybe', qty: 30 }, { name: 'J', qty: 20 }]);
  ledgerDraw(P2, 110);
  const P3 = book('p3', [{ name: 'F', conf: 'firm', qty: 5 }, { name: 'M', conf: 'maybe', qty: 10 }, { name: 'J', qty: 10 }]);
  ledgerDraw(P3, 10);

  // P4: a job on the Maybe section (lines 3 + 4) drew 9; the Firm section has 5 of it and 10 of a second product.
  const P4 = book('p4', [{ name: 'M', conf: 'maybe', items: items([3, 4]) },
    { name: 'F', conf: 'firm', items: [...items([5]), { ...items([10], product2)[0], sort_order: 1 }] }]);
  const job = randomUUID();
  psql(`INSERT INTO public.jobs (id, job_number, customer_id, job_date, quote_id, quote_section_id)
      SELECT '${job}', 'JDFF-${RUN}', customer_id, DATE '2027-05-01', id,
             (SELECT s.id FROM public.quote_sections s WHERE s.quote_id = q.id AND s.section_name = 'M')
        FROM public.quotes q WHERE q.id = '${P4}';
    INSERT INTO public.job_product_draws (job_id, quote_id, product_id, quantity_drawn) VALUES ('${job}', '${P4}', '${product}', 9);
    SELECT public._sync_planned_holds('${P4}', NULL);`);

  const P5 = book('p5', [{ name: 'A', conf: 'firm', qty: 6 }, { name: 'B', conf: 'firm', qty: 10 }]);
  ledgerDraw(P5, 8);
  const P6none = book('p6-none', [{ name: 'F', conf: 'firm', qty: 40 }, { name: 'M', conf: 'maybe', qty: 10 }, { name: 'J', qty: 10 }]);
  const P6firm = book('p6-firm', [{ name: 'A', conf: 'firm', needed: '2027-05-01', qty: 30 }, { name: 'B', conf: 'firm', qty: 20 }]);
  ledgerDraw(P6firm, 25);
  // P7: the switch-on proof's draw-order fixture (an early blank line, a later Firm one, an order took 100).
  const P7 = book('p7', [{ name: 'A', needed: '2027-05-01', qty: 100 }, { name: 'B', conf: 'firm', qty: 100 }]);
  ledgerDraw(P7, 100);

  // P8: Maybe first, Firm second; draw_down_quote bills document order, so the 15 names the Maybe line.
  const twoLines = [{ name: 'M', conf: 'maybe', qty: 20 }, { name: 'F', conf: 'firm', qty: 20 }];
  const P8 = book('p8', twoLines);
  drawDown(P8, 15);
  assert.equal(scalar(`SELECT string_agg(qs.section_name || '=' || trim_scale(oi.total_units_needed), ',') FROM public.order_items oi
    JOIN public.quote_items qi ON qi.id = oi.quote_item_id JOIN public.quote_sections qs ON qs.id = qi.section_id
    WHERE oi.order_id IN (${bookingOrders(P8)});`), 'M=15', 'draw_down_quote names the Maybe line');
  // P8n: the same order with its stamp cleared, as pre-cutover rows carry it (seeded).
  const P8n = book('p8-null', twoLines);
  drawDown(P8n, 15);
  psql(`UPDATE public.order_items SET quote_item_id = NULL WHERE order_id IN (${bookingOrders(P8n)});`);
  // P9: a stamp larger than its line (seeded): the Maybe 10 line's order line and the ledger raised to 25.
  const P9 = book('p9', [{ name: 'M', conf: 'maybe', qty: 10 }, { name: 'F', conf: 'firm', qty: 30 }, { name: 'J', qty: 10 }]);
  drawDown(P9, 10);
  psql(`UPDATE public.order_items SET total_units_needed = 25, quantity_remaining = 25 WHERE order_id IN (${bookingOrders(P9)});
    UPDATE public.quote_product_draws SET quantity_drawn = 25 WHERE quote_id = '${P9}';`);
  // P10v: a voided Partial Order, then 10 drawn naming no line. void_order needs a fulfilled (delivered) order,
  // so the void is seeded as void_order writes it: status voided, its full quantity off the ledger.
  const P10v = book('p10-void', twoLines);
  drawDown(P10v, 15);
  const voidOrder = scalar(`${bookingOrders(P10v)};`);
  // (the status guard allows voided only from fulfilled, so the seed skips triggers for this one row)
  psql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE public.orders SET status = 'voided' WHERE id = '${voidOrder}'; COMMIT;
    UPDATE public.quote_product_draws SET quantity_drawn = quantity_drawn - 15 WHERE quote_id = '${P10v}';`);
  assert.equal(scalar(`SELECT status FROM public.orders WHERE id = '${voidOrder}';`), 'voided');
  psql(`UPDATE public.quote_product_draws SET quantity_drawn = 10 WHERE quote_id = '${P10v}';`);
  // P10x: the same through cancel_order (nothing delivered, so it bills nothing), then 10 drawn naming no line.
  const P10x = book('p10-cancel', twoLines);
  drawDown(P10x, 15);
  const cancelOrder = scalar(`${bookingOrders(P10x)};`);
  must(rpc(ADMIN, `public.cancel_order('${cancelOrder}', '${ADMIN}', '${key('cancel')}')`), 'cancel the Partial Order');
  assert.equal(scalar(`SELECT status || ':' || (SELECT trim_scale(quantity_drawn) FROM public.quote_product_draws WHERE quote_id = '${P10x}')
    FROM public.orders WHERE id = '${cancelOrder}';`), 'cancelled:0');
  psql(`UPDATE public.quote_product_draws SET quantity_drawn = 10 WHERE quote_id = '${P10x}';`);
  // P10c: a stamp of 15 against an order ledger of 5 (seeded desync): only the ledger counts.
  const P10c = book('p10-cap', twoLines);
  drawDown(P10c, 15);
  psql(`UPDATE public.quote_product_draws SET quantity_drawn = 5 WHERE quote_id = '${P10c}';`);

  // The job uses its own price but the same product allowance as the Firm pass.
  const priorJob = planned('before', 10, 15);
  const existing = schedule(priorJob, priorJob.a);
  assert.equal(jobState(existing), '15:15');
  const F = { P11: priorJob.q, P1, P2, P3, P4, P5, P6none, P6firm, P7, P8, P8n, P9, P10v, P10x, P10c };
  const snap = () => Object.fromEntries(Object.entries(F).map(([k, q]) => [k, [remaining(q), holdRows(q)]]));
  const before = snap();
  console.log("[dff] BEFORE (today's order):");
  for (const [k, [r, h]] of Object.entries(before)) console.log(`[dff]   ${k}: lines ${r} | holds ${h.replaceAll(`[DFF ${RUN}] `, '') || '(none)'}`);
  const expectBefore = {
    P11: ['J:0=0,F:0=10', H(10)],
    P1: ['F:0=20,J:0=15', H(20)], P2: ['F:0=40,M:0=0,J:0=0', H(40)], P3: ['F:0=5,M:0=10,J:0=0', H(5)],
    P4: ['M:0=0,M:1=0,F:0=3', `[DFF ${RUN}] Fungicide:10@2027-06-15,${H(3)}`], P5: ['A:0=6,B:0=2', `${H(2)},${H(6)}`],
    P6none: ['F:0=40,M:0=10,J:0=10', H(40)], P6firm: ['A:0=25,B:0=0', H(25, '2027-05-15')],
    P7: ['A:0=0,B:0=100', H(100)], P8: ['M:0=5,F:0=20', H(20)], P8n: ['M:0=5,F:0=20', H(20)],
    P9: ['M:0=0,F:0=25,J:0=0', H(25)], P10v: ['M:0=10,F:0=20', H(20)], P10x: ['M:0=10,F:0=20', H(20)], P10c: ['M:0=15,F:0=20', H(20)],
  };
  assert.deepEqual(before, expectBefore, 'BEFORE');
  const jobsBefore = jobDraws();
  const holdsBefore = allHolds();
  const p4JobRow = scalar(`SELECT row_to_json(d)::text FROM public.job_product_draws d WHERE job_id = '${job}';`);

  // ---- The candidate's gates.
  const text = readFileSync(CANDIDATE_PATH, 'utf8');
  const auto = applyText('auto.sql', text, { single: false });
  assert.notEqual(auto.status, 0);
  assert.match(auto.output, /run as one transaction/);
  assert.equal(md5Now(), OLD_MD5);
  // A sent quote with a line that has a rate or acres stops the apply, hand-typed or figured from the rate: the
  // section's $/acre would print differently. A draft with both kinds passes, and its open tabs must reload.
  for (const mode of ['units_direct', 'rate_acres']) {
    for (const column of ['actual_rate', 'acres']) {
      const setLine = (value, calcMode) => psql(`BEGIN; SET LOCAL session_replication_role = replica;
        UPDATE public.quote_items SET ${column} = ${value}, calc_mode = '${calcMode}' WHERE quote_id = '${P1}'; COMMIT;`);
      setLine('1', mode);
      const sentLine = applyAsOneMessage(CANDIDATE_PATH, { allowFailure: true });
      assert.notEqual(sentLine.status, 0, `${mode} ${column}`);
      assert.match(`${sentLine.stdout}${sentLine.stderr}`, /QUOTING_RELEASE_SENT_QUOTE.*-P1/i);
      assert.equal(md5Now(), OLD_MD5);
      setLine('NULL', 'units_direct');
    }
  }
  // Mason's own sent quote passes exactly as he left it; sent again, at another time, in another state or under another number it does not.
  const own = randomUUID();
  const SENT_AT = '2026-12-16 20:33:42.100102+00';
  const addVersion = `INSERT INTO public.quote_versions (quote_id, version_number, sent_by, sent_at, snapshot_data)
    SELECT '${own}', 1 + count(*), '${ADMIN}', '${SENT_AT}', '{}'::jsonb FROM public.quote_versions WHERE quote_id = '${own}';`;
  const asReplica = (sql) => psql(`BEGIN; SET LOCAL session_replication_role = replica; ${sql} COMMIT;`);
  asReplica(`INSERT INTO public.quotes (id, quote_number, customer_id, created_by, status, tier, commission_split, sent_at)
      SELECT '${own}', 'Q-2026-0007', customer_id, created_by, 'revised', 1, '{"splits":[]}'::jsonb, '${SENT_AT}' FROM public.quotes WHERE id = '${P1}';
    INSERT INTO public.quote_sections (id, quote_id, section_name, sort_order) VALUES ('${own}', '${own}', 'S', 0);
    INSERT INTO public.quote_items (quote_id, section_id, product_id, sort_order, calc_mode, total_units_needed, unit_size, price_per_unit,
      current_cost, total_price, actual_rate, rate_unit, acres, price_per_acre)
      VALUES ('${own}', '${own}', '${product}', 0, 'rate_acres', 0.02, 'Gal', 12, 3, 0.24, 3, 'fl oz', 1, 0.24); ${addVersion}`);
  const setOwn = (set) => asReplica(`UPDATE public.quotes SET ${set} WHERE id = '${own}';`);
  for (const [what, change, undo, number = 'Q-2026-0007'] of [
    ['a second version', () => asReplica(addVersion), () => asReplica(`DELETE FROM public.quote_versions WHERE quote_id = '${own}' AND version_number = 2;`)],
    ['no version', () => asReplica(`DELETE FROM public.quote_versions WHERE quote_id = '${own}';`), () => asReplica(addVersion)],
    ['another send time', () => setOwn(`sent_at = '2026-12-16 20:33:42.100103+00'`), () => setOwn(`sent_at = '${SENT_AT}'`)],
    ['no send time', () => setOwn('sent_at = NULL'), () => setOwn(`sent_at = '${SENT_AT}'`)],
    ['sent', () => setOwn(`status = 'sent'`), () => setOwn(`status = 'revised'`)],
    ['another number', () => setOwn(`quote_number = 'Q-2026-0008'`), () => setOwn(`quote_number = 'Q-2026-0007'`), 'Q-2026-0008'],
  ]) {
    change();
    const refused = applyAsOneMessage(CANDIDATE_PATH, { allowFailure: true });
    assert.notEqual(refused.status, 0, what);
    assert.match(`${refused.stdout}${refused.stderr}`, new RegExp(`QUOTING_RELEASE_SENT_QUOTE.*: ${number}\\b`), what);
    assert.equal(md5Now(), OLD_MD5);
    undo();
  }
  const draft = randomUUID();
  psql(`BEGIN; ${claims(ADMIN)} SET LOCAL session_replication_role = replica;
    INSERT INTO public.quotes (id, quote_number, customer_id, created_by, status, tier, commission_split)
      SELECT '${draft}', 'QDFF-${RUN}-draft', customer_id, created_by, 'draft', 1, '{"splits":[]}'::jsonb FROM public.quotes WHERE id = '${P1}';
    INSERT INTO public.quote_sections (id, quote_id, section_name, sort_order) VALUES ('${draft}', '${draft}', 'D', 0);
    INSERT INTO public.quote_items (quote_id, section_id, product_id, sort_order, calc_mode, total_units_needed, unit_size, price_per_unit,
      current_cost, total_price, actual_rate, rate_unit, acres, price_per_acre) VALUES
      ('${draft}', '${draft}', '${product}', 0, 'units_direct', 50, 'Gal', 12, 3, 600, 1, 'Gal', 40, 99),
      ('${draft}', '${draft}', '${product2}', 1, 'rate_acres', 40, 'Gal', 15, 4, 600, 1, 'Gal', 40, 15); COMMIT;`);
  const draftState = () => scalar(`SELECT q.row_version || '|' || string_agg(trim_scale(i.total_units_needed) || ':' || trim_scale(i.total_price) || ':' || trim_scale(i.price_per_acre), ',' ORDER BY i.sort_order)
    FROM public.quotes q JOIN public.quote_items i ON i.quote_id = q.id WHERE q.id = '${draft}' GROUP BY q.row_version;`);
  const [versionBefore, linesBefore] = draftState().split('|');
  assert.equal(linesBefore, '50:600:99,40:600:15');
  const applied = applyAsOneMessage(CANDIDATE_PATH, { allowFailure: true });
  assert.equal(applied.status, 0, `${applied.stdout}\n${applied.stderr}`);
  assert.equal(md5Now(), NEW_MD5);
  // Only the hand-typed line's $/acre moves; the draft's row version moves once, so an open tab cannot send the old figure.
  assert.equal(draftState(), `${Number(versionBefore) + 1}|50:600:12,40:600:15`);
  console.log('[dff] candidate: refused for a sent quote (hand-typed and rate lines); a draft passes, refigured, with its row version moved');
  console.log('[dff] candidate: Q-2026-0007 passes as Mason left it; refused with a second or no version, another or no send time, sent, or another number');
  const again = applyAsOneMessage(CANDIDATE_PATH, { allowFailure: true });
  assert.notEqual(again.status, 0);
  assert.match(`${again.stdout}${again.stderr}`, /QUOTING_RELEASE_PREFLIGHT/);
  assert.equal(scalar(`SELECT prosecdef || ':' || provolatile::text || ':' || array_to_string(proconfig, ';') FROM pg_proc WHERE oid = '${SIG}'::regprocedure;`),
    'false:s:search_path=public, pg_temp');
  assert.equal(scalar(`SELECT has_function_privilege('authenticated', '${SIG}', 'EXECUTE') || ':' || has_function_privilege('anon', '${SIG}', 'EXECUTE')
    || ':' || has_function_privilege('service_role', '${SIG}', 'EXECUTE');`), 'false:false:true');
  // No re-sync at apply: every hold row (ids, creators, amounts) and every job draw is byte-identical.
  assert.equal(allHolds(), holdsBefore, 'the apply touches no hold');
  assert.equal(jobDraws(), jobsBefore, 'the apply touches no job draw');
  console.log(`[dff] candidate: refused in autocommit; applied as one message touching no hold (${holdsBefore}) or job draw; a second apply refused`);

  // ---- AFTER, once each booking is next touched.
  touch(...Object.values(F));
  const after = snap();
  const expectAfter = {
    ...expectBefore,
    P11: ['J:0=10,F:0=0', ''],
    P1: ['F:0=15,J:0=20', H(15)], P2: ['F:0=0,M:0=20,J:0=20', ''], P3: ['F:0=0,M:0=5,J:0=10', ''],
    P7: ['A:0=100,B:0=0', ''], P8: ['M:0=20,F:0=5', H(5)], P8n: ['M:0=20,F:0=5', H(5)],
    P9: ['M:0=10,F:0=5,J:0=10', H(5)], P10c: ['M:0=20,F:0=15', H(15)],
    P10v: ['M:0=20,F:0=10', H(10)], P10x: ['M:0=20,F:0=10', H(10)],
  };
  assert.deepEqual(after, expectAfter, 'AFTER');
  for (const [k, [r, h]] of Object.entries(after)) {
    console.log(`[dff]   ${k}: lines ${r} | holds ${h.replaceAll(`[DFF ${RUN}] `, '') || '(none)'}${JSON.stringify(before[k]) === JSON.stringify(after[k]) ? ' (unchanged)' : ''}`);
  }
  // P1 via RPCs on the new body.
  const P1b = book('p1b', [{ name: 'F', conf: 'firm', qty: 20 }]);
  drawDown(P1b, 5);
  must(reviseAdd(P1b, [{ name: 'J', qty: 20 }]), 'P1b revise + add Just quoting');
  assert.deepEqual([remaining(P1b), held(P1b)], ['F:0=15,J:0=20', '15'], 'P1 via RPCs');
  // P8 via RPCs on the new body: the Maybe price stamp does not protect Firm.
  const P8b = book('p8b', twoLines);
  drawDown(P8b, 15);
  assert.deepEqual([remaining(P8b), held(P8b)], ['M:0=20,F:0=5', '5'], 'P8 via RPCs');
  // P4, P5, P6.
  assert.equal(held(P4, product2), '10');
  assert.equal(scalar(`SELECT row_to_json(d)::text FROM public.job_product_draws d WHERE job_id = '${job}';`), p4JobRow);
  touch(P5);
  assert.equal(holdRows(P5), before.P5[1], 'P5 deterministic on another re-sync');
  assert.equal(jobDraws(), jobsBefore, 'job_product_draws byte-identical');
  console.log(`[dff] AFTER via RPCs: P1 Firm hold ${held(P1b)} (was 20); P8 Firm hold ${held(P8b)} (Maybe line named); job draws ${jobDraws()} identical`);

  assert.equal(jobState(existing), '15:15');
  const buy = uid => rpc(uid, 'public.get_purchasing_plan(6)');
  assert.equal(buy(USERS.driver).ok, false, 'driver cannot read Purchasing');
  must(buy(ADMIN), 'admin reads Purchasing');
  const smoke = applyText('purchasing.sql', readFileSync(path.join(ROOT, 'scripts', 'smoke', 'smoke-just-quoting-demand.sql'), 'utf8'));
  assert.notEqual(smoke.status, 0);
  assert.match(smoke.output, /SMOKE_PASS_ROLLBACK: price-only passes excluded/);
  const finite = applyText('finite-rate.sql', readFileSync(path.join(ROOT, 'scripts', 'smoke', 'smoke-quote-per-acre-finite-rate.sql'), 'utf8'));
  assert.notEqual(finite.status, 0);
  assert.match(finite.output, /SMOKE_PASS_ROLLBACK/);
  allocationChecks();
  jobChecks();

  schedulingChecks();
  editedUnits();
  completedEditedUnits();
  legacyUnits();
  const maybeOnly = book('maybeOnly', [{name:'M',conf:'maybe',qty:10},{name:'J',qty:10}]);
  ledgerDraw(maybeOnly,4);
  for (const report of ['booking-draws-review.sql', 'just-quoting-review.sql']) {
    const result = applyText(report, readFileSync(path.join(ROOT, 'scripts', 'smoke', report), 'utf8'), {single:false});
    assert.equal(result.status, 0, result.output);
    if (report === 'booking-draws-review.sql') {
      assert.ok(result.output.includes(`QJ-${RUN}-mixed`), 'flag the refused pass even without a draw');
    } else {
      assert.ok(result.output.includes(`QDFF-${RUN}-maybeOnly`), 'report drawn Maybe and Just quoting without Firm');
      assert.match(result.output, /-legacy .*\| t +\|/, 'flag the mismatched line in the drawn quantity report');
    }
  }
  spill();
  const beforeReverse = jobDraws();

  // ---- ROLLBACK.
  const reversed = applyText('reverse.sql', readFileSync(REVERSE, 'utf8'));
  assert.equal(reversed.status, 0, reversed.output);
  assert.equal(md5Now(), OLD_MD5);
  touch(...Object.values(F));
  assert.deepEqual(snap(), before, 'ROLLBACK: the old order once touched');
  assert.equal(jobDraws(), beforeReverse, 'ROLLBACK job_product_draws byte-identical');
  const reverseAgain = applyText('reverse-again.sql', readFileSync(REVERSE, 'utf8'));
  assert.notEqual(reverseAgain.status, 0);
  assert.match(reverseAgain.output, /QUOTING_RELEASE_REVERSE: .*_booking_line_remaining/);
  console.log("[dff] ROLLBACK: old body back (md5 ca21a846), holds back to today's order on the next touch; a second rollback refused");
  console.log('BOOKING_DRAWS_FIRM_FIRST_PROOF_PASS');
} finally {
  removeContainer();
}
