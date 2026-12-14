import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { USERS, buildContainer, claims, id, psql, removeContainer, scalar, seedUsers } from './undo-paths/harness.mjs';

const migration = '20270423150000_sales_report_distinct_total.sql';
const { admin, rep, applicator, driver } = USERS;
const farm = id(8210), landlord = id(8211), product1 = id(8212), product2 = id(8213), order = id(8214), line1 = id(8215), line2 = id(8216);
const invoice = id(8217), orderB = id(8218), lineB = id(8219);
const office = id(8220), cancelled = id(8221), deleted = id(8222), pending = id(8223);
const chain = readFileSync(new URL('./smoke-sales-report-with-total.sql', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const chainPasses = () => { const r = psql(`BEGIN;\n${chain}\nROLLBACK;`, { allowFailure: true }); assert.match(`${r.stderr}${r.stdout}`, /ERROR:\s+SMOKE_PASS_ROLLBACK\b/, `smoke chain failed:\n${r.stderr}${r.stdout}`); };
const denied = /PAGE_ACCESS_DENIED|Access denied: admin or sales_rep role required/;
const as = (who, sql) => scalar(`BEGIN; ${claims(who)} SET LOCAL ROLE authenticated; ${sql}; ROLLBACK;`);
const parity = (by) => `WITH old_rows AS MATERIALIZED (SELECT * FROM public.get_sales_summary_report(p_group_by => '${by}')),
  new_rows AS MATERIALIZED (SELECT * FROM jsonb_to_recordset(public.get_sales_report_with_total(p_group_by => '${by}')->'groups') AS r(
    group_key text,group_id uuid,total_quantity numeric,total_revenue numeric,total_cost numeric,total_profit numeric,margin_pct numeric,order_count bigint,line_count bigint))
  SELECT count(*) FROM ((SELECT * FROM old_rows EXCEPT ALL SELECT * FROM new_rows) UNION ALL (SELECT * FROM new_rows EXCEPT ALL SELECT * FROM old_rows)) d`;
try {
  buildContainer({ stopBefore: migration });
  seedUsers();
  psql(`INSERT INTO auth.users (id,email,raw_user_meta_data) VALUES ('${office}','sales-office@example.invalid','{"full_name":"Synthetic office","role":"office"}'::jsonb);`);
  psql(`BEGIN; SET LOCAL session_replication_role = replica;
    INSERT INTO public.customers (id, farm_name, is_active) VALUES ('${farm}','Synthetic farmer',true), ('${landlord}','Synthetic landlord',true);
    INSERT INTO public.products (id,product_name,sku,unit_size,product_form,inventory_unit,current_cost,tier1_price,is_active) VALUES
      ('${product1}','Synthetic product A','SYN-DISTINCT-A','GL','liquid','Gal',6,10,true), ('${product2}','Synthetic product B','SYN-DISTINCT-B','GL','liquid','Gal',2,5,true);
    INSERT INTO public.orders (id,order_number,customer_id,order_date,status,booking_draw,salesman_id) VALUES
      ('${order}','SYN-DISTINCT-1','${farm}',CURRENT_DATE,'confirmed',false,'${rep}');
    INSERT INTO public.order_items (id,order_id,product_id,product_name,price_per_unit,cost_per_unit,cost_at_time_cents,total_units_needed,total_price,profit,net_margin,quantity_delivered,quantity_remaining) VALUES
      ('${line1}','${order}','${product1}','Synthetic product A',10,6,NULL,100,1000,400,40,0,100),
      ('${line2}','${order}','${product2}','Synthetic product B',5,2,NULL,20,100,60,60,0,20);
    INSERT INTO public.order_shares (order_id,customer_id,customer_name,split_percentage,amount_cents) VALUES ('${order}','${landlord}','Synthetic landlord',40,44000);
    COMMIT;`);
  psql(`BEGIN; ${readFileSync(new URL(`../../supabase/migrations/${migration}`, import.meta.url), 'utf8').replaceAll('\r\n','\n')} COMMIT;`);
  for (const by of ['product', 'customer', 'sales_rep', 'month', 'category']) {
    for (const user of [admin, rep]) {
      const difference = as(user, `WITH old_rows AS (SELECT * FROM public.get_sales_summary_report(p_group_by => '${by}')),
        new_rows AS (SELECT * FROM jsonb_to_recordset(public.get_sales_report_with_total(p_group_by => '${by}')->'groups') AS r(
          group_key text,group_id uuid,total_quantity numeric,total_revenue numeric,total_cost numeric,total_profit numeric,margin_pct numeric,order_count bigint,line_count bigint))
        SELECT count(*) FROM ((SELECT * FROM old_rows EXCEPT ALL SELECT * FROM new_rows) UNION ALL (SELECT * FROM new_rows EXCEPT ALL SELECT * FROM old_rows)) d`);
      assert.equal(difference, '0', `${by} changed existing summary for ${user}`);
      assert.equal(as(user, `SELECT public.get_sales_report_with_total(p_group_by => '${by}')->>'order_total'`), '1');
    }
  }
  chainPasses(); // the registered live smoke chain, on the small fixture
  assert.equal(as(rep, `SELECT count(*) FROM jsonb_array_elements(public.get_sales_report_with_total()->'groups') r WHERE r->>'total_cost' IS NOT NULL OR r->>'total_profit' IS NOT NULL OR r->>'margin_pct' IS NOT NULL`), '0');
  assert.equal(as(admin, `SELECT public.get_sales_report_with_total(p_customer_ids => ARRAY['${landlord}'::uuid])->>'order_total'`), '1');
  assert.equal(as(admin, `SELECT public.get_sales_report_with_total(p_product_id => '${product2}')->>'order_total'`), '1');
  assert.equal(as(admin, `SELECT public.get_sales_report_with_total(p_start_date => CURRENT_DATE + 1)->>'order_total'`), '0');
  assert.equal(as(admin, `SELECT jsonb_array_length(public.get_sales_report_with_total(p_start_date => CURRENT_DATE + 1)->'groups')`), '0');
  assert.equal(scalar(`SELECT has_function_privilege('anon','public.get_sales_report_with_total(text,date,date,uuid,uuid[],uuid,text,integer)','execute')`), 'f');
  assert.equal(scalar(`SELECT has_function_privilege('service_role','public.get_sales_report_with_total(text,date,date,uuid,uuid[],uuid,text,integer)','execute')`), 'f');
  assert.throws(() => as(applicator, 'SELECT public.get_sales_report_with_total()'), denied);
  assert.throws(() => as(driver, 'SELECT public.get_sales_report_with_total()'), denied);
  assert.throws(() => as(office, 'SELECT public.get_sales_report_with_total()'), denied);
  psql(`BEGIN; ${claims(admin)} UPDATE public.profiles SET denied_pages = ARRAY['sales-reports'] WHERE id = '${rep}'; COMMIT;`);
  assert.throws(() => as(rep, 'SELECT public.get_sales_report_with_total()'), denied);
  psql(`BEGIN; ${claims(admin)} UPDATE public.profiles SET denied_pages = '{}', is_active = false WHERE id = '${rep}'; COMMIT;`);
  assert.throws(() => as(rep, 'SELECT public.get_sales_report_with_total()'), denied);
  psql(`BEGIN; ${claims(admin)} UPDATE public.profiles SET is_active = true WHERE id = '${rep}'; COMMIT;`);
  assert.equal(scalar(`SELECT count(*) FROM pg_proc WHERE oid IN (
    'public._sales_line_payers(uuid)'::regprocedure, 'public._order_has_bill_split(uuid)'::regprocedure,
    'public._bill_split_line_shares(uuid,bigint,bigint)'::regprocedure,
    'public._order_item_standing_discount_20270109(uuid,uuid)'::regprocedure,
    'public._invoice_line_tax_shares_20270109(uuid)'::regprocedure,
    'public.get_sales_report_with_total(text,date,date,uuid,uuid[],uuid,text,integer)'::regprocedure) AND provolatile = 's'`), '6');

  // Exercise the current standing-discount helper with an actual synthetic invoice and discount.
  psql(`BEGIN; SET LOCAL session_replication_role = replica;
    INSERT INTO public.invoices (id,invoice_number,customer_id,status,invoice_type,created_by)
      VALUES ('${invoice}','SYN-DISTINCT-INV','${landlord}','draft','chemical_sale','${admin}');
    INSERT INTO public.invoice_items (invoice_id,order_item_id,product_id,quantity,unit_price_cents,extended_cents)
      VALUES ('${invoice}','${line1}','${product1}',40,1000,40000);
    INSERT INTO public.invoice_items (invoice_id,description,charge_type,quantity,unit_price_cents,extended_cents)
      VALUES ('${invoice}','Synthetic standing discount','standing_discount',1,-4000,-4000);
    COMMIT;`);
  const oldRevenue = as(admin, 'SELECT sum(total_revenue) FROM public.get_sales_summary_report()');
  const newRevenue = as(admin, `SELECT sum((r->>'total_revenue')::numeric) FROM jsonb_array_elements(public.get_sales_report_with_total()->'groups') r`);
  assert.equal(newRevenue, oldRevenue, 'standing-discount revenue matches current report');
  assert.equal(scalar(`SELECT public._order_item_standing_discount_20270109('${line1}', '${landlord}') < 0`), 't', 'discount fixture must affect revenue');

  psql(`BEGIN; SET LOCAL session_replication_role = replica;
    UPDATE public.orders SET season = 2026 WHERE id = '${order}';
    INSERT INTO public.orders (id,order_number,customer_id,order_date,status,booking_draw,salesman_id,deleted_at) VALUES
      ('${cancelled}','SYN-CANCELLED','${farm}',CURRENT_DATE,'cancelled',false,'${rep}',NULL),
      ('${deleted}','SYN-DELETED','${farm}',CURRENT_DATE,'confirmed',false,'${rep}',now()),
      ('${pending}','SYN-PENDING','${farm}',CURRENT_DATE,'confirmed',false,'${rep}',NULL);
    INSERT INTO public.order_items (id,order_id,product_id,product_name,price_per_unit,cost_per_unit,total_units_needed,total_price,profit,net_margin,quantity_delivered,quantity_remaining,pricing_pending)
    SELECT md5('ignored-' || x.id)::uuid,x.id,'${product1}','Synthetic product A',10,6,1,10,4,40,0,1,x.id = '${pending}'::uuid
    FROM (VALUES ('${cancelled}'::uuid),('${deleted}'::uuid),('${pending}'::uuid)) x(id);
    COMMIT;`);
  assert.equal(as(admin, `SELECT public.get_sales_report_with_total()->>'order_total'`), '1', 'cancelled, deleted and unpriced lines are excluded');
  assert.equal(as(admin, `SELECT public.get_sales_report_with_total(p_season => 2026,p_sales_rep_id => '${rep}',p_end_date => CURRENT_DATE)->>'order_total'`), '1');
  assert.equal(as(admin, `SELECT public.get_sales_report_with_total(p_season => 2027)->>'order_total'`), '0');
  assert.equal(as(admin, `SELECT public.get_sales_report_with_total(p_sales_rep_id => '${admin}')->>'order_total'`), '0');
  assert.equal(as(admin, `SELECT public.get_sales_report_with_total(p_end_date => CURRENT_DATE - 1)->>'order_total'`), '0');

  // Astra #2/#35: a second order (main payer only, product A only, another month, another rep, a cost-at-time
  // and fractional line) so an ignored payer, product, rep or month filter changes the answer.
  psql(`BEGIN; SET LOCAL session_replication_role = replica;
    INSERT INTO public.orders (id,order_number,customer_id,order_date,status,booking_draw,salesman_id,season) VALUES
      ('${orderB}','SYN-DISTINCT-B','${farm}',CURRENT_DATE - 45,'confirmed',false,'${admin}',2026);
    INSERT INTO public.order_items (id,order_id,product_id,product_name,price_per_unit,cost_per_unit,cost_at_time_cents,total_units_needed,total_price,profit,net_margin,quantity_delivered,quantity_remaining)
      VALUES ('${lineB}','${orderB}','${product1}','Synthetic product A',10.01,4,333,2.5,25.03,16.70,66,0,2.5);
    COMMIT;`);
  const total = (args = '') => as(admin, `SELECT public.get_sales_report_with_total(${args})->>'order_total'`);
  assert.equal(total(), '2');
  assert.equal(total(`p_customer_ids => ARRAY['${landlord}'::uuid]`), '1', 'landlord filter');
  assert.equal(total(`p_customer_ids => ARRAY['${farm}'::uuid]`), '2', 'main-payer filter');
  assert.equal(total(`p_customer_ids => ARRAY['${farm}','${landlord}']::uuid[]`), '2', 'both payers');
  assert.equal(total(`p_customer_ids => ARRAY[]::uuid[]`), '0', 'an empty payer list matches nothing');
  assert.equal(total(`p_product_id => '${product2}'`), '1', 'product B filter');
  assert.equal(total(`p_product_id => '${product1}'`), '2', 'product A filter');
  assert.equal(total(`p_product_id => '${product2}', p_customer_ids => ARRAY['${landlord}'::uuid]`), '1');
  assert.equal(total(`p_product_id => '${product1}', p_sales_rep_id => '${admin}'`), '1', 'rep filter');
  assert.equal(total(`p_category => 'no-such-category'`), '0', 'category filter');
  assert.equal(total(`p_start_date => CURRENT_DATE - 45, p_end_date => CURRENT_DATE - 45`), '1', 'inclusive one-day range');
  assert.equal(as(admin, `SELECT sum((g->>'order_count')::int) FROM jsonb_array_elements(public.get_sales_report_with_total(p_group_by => 'month')->'groups') g`), '2', 'each order sits in one month group');
  assert.equal(as(admin, `SELECT sum((g->>'order_count')::int) FROM jsonb_array_elements(public.get_sales_report_with_total(p_group_by => 'product')->'groups') g`), '3', 'order A counts once in each product group');
  for (const by of ['product', 'customer', 'sales_rep', 'month', 'category']) for (const user of [admin, rep]) assert.equal(as(user, parity(by)), '0', `${by} two-order groups match the existing report`);
  psql(`BEGIN; SET LOCAL session_replication_role = replica; DELETE FROM public.order_items WHERE order_id = '${orderB}'; DELETE FROM public.orders WHERE id = '${orderB}'; COMMIT;`);

  // More groups than the normal API row limit and 10,000 sale lines, with split and discounted rows above.
  psql(`BEGIN; SET LOCAL session_replication_role = replica;
    INSERT INTO public.products (id,product_name,sku,unit_size,product_form,inventory_unit,current_cost,tier1_price,is_active)
    SELECT md5('total-product-' || n)::uuid, 'Synthetic scale ' || n, 'SYN-SCALE-' || n, 'GL','liquid','Gal',1,2,true FROM generate_series(1,1001) n;
    -- Astra #26: 1,000 orders of ten lines, one in fifty a Bill Split order, so the split decision runs per order.
    INSERT INTO public.orders (id,order_number,customer_id,order_date,status,booking_draw,salesman_id)
    SELECT md5('scale-order-' || k)::uuid, 'SYN-DISTINCT-SCALE-' || k, '${farm}', CURRENT_DATE, 'confirmed', false, '${rep}' FROM generate_series(1,1000) k;
    INSERT INTO public.order_shares (order_id,customer_id,customer_name,split_percentage,amount_cents)
    SELECT md5('scale-order-' || k)::uuid, '${landlord}', 'Synthetic landlord', 30, 600 FROM generate_series(50,1000,50) k;
    INSERT INTO public.order_items (id,order_id,product_id,product_name,price_per_unit,cost_per_unit,total_units_needed,total_price,profit,net_margin,quantity_delivered,quantity_remaining)
    SELECT md5('total-line-' || n)::uuid, md5('scale-order-' || ((n-1)/10+1))::uuid, md5('total-product-' || ((n-1)%1001+1))::uuid,
      'Synthetic scale ' || ((n-1)%1001+1), 2,1,1,2,1,50,0,1 FROM generate_series(1,10000) n;
    -- A non-split order with an invoiced line must use the established payer calculation.
    INSERT INTO public.invoice_items (invoice_id,order_item_id,product_id,quantity,unit_price_cents,extended_cents)
      VALUES ('${invoice}',md5('total-line-1')::uuid,md5('total-product-1')::uuid,1,200,200);
    COMMIT;`);
  assert.equal(scalar(`SELECT public._order_item_standing_discount_20270109(md5('total-line-1')::uuid, NULL) < 0`), 't', 'non-split invoice fixture must affect revenue');
  const combined = `SELECT public.get_sales_report_with_total()`;
  const summary = `SELECT count(*) FROM public.get_sales_summary_report()`;
  as(admin, combined); as(admin, summary); // warm both plans and caches
  const timings = (sql) => Array.from({ length: 3 }, () => { const start = performance.now(); as(admin, sql); return performance.now() - start; }).sort((a, b) => a - b)[1];
  const combinedMs = timings(combined), summaryMs = timings(summary);
  assert.equal(as(admin, `SELECT jsonb_array_length(public.get_sales_report_with_total()->'groups')`), '1003');
  assert.equal(as(admin, `SELECT public.get_sales_report_with_total()->>'order_total'`), '1001');
  assert.equal(as(admin, `SELECT public.get_sales_report_with_total(p_customer_ids => ARRAY['${landlord}'::uuid])->>'order_total'`), '21', 'order A and the 20 scale Bill Split orders');
  assert.equal(as(admin, `SELECT count(*) FROM (
    SELECT ord, row_number() OVER (ORDER BY (r->>'total_revenue')::numeric DESC, r->>'group_key', (r->>'group_id')::uuid NULLS LAST) AS expected
    FROM jsonb_array_elements(public.get_sales_report_with_total()->'groups') WITH ORDINALITY AS rows(r, ord)
  ) ordered WHERE ord <> expected`), '0', 'groups retain the documented ordering');
  for (const by of ['product', 'customer', 'sales_rep', 'month', 'category']) assert.equal(as(admin, `WITH old_rows AS MATERIALIZED (SELECT * FROM public.get_sales_summary_report(p_group_by => '${by}')),
    new_rows AS MATERIALIZED (SELECT * FROM jsonb_to_recordset(public.get_sales_report_with_total(p_group_by => '${by}')->'groups') AS r(
      group_key text,group_id uuid,total_quantity numeric,total_revenue numeric,total_cost numeric,total_profit numeric,margin_pct numeric,order_count bigint,line_count bigint))
    SELECT count(*) FROM ((SELECT * FROM old_rows EXCEPT ALL SELECT * FROM new_rows) UNION ALL (SELECT * FROM new_rows EXCEPT ALL SELECT * FROM old_rows)) d`), '0', `${by} scale groups match the existing report`);
  assert.ok(combinedMs <= 5000 && combinedMs <= summaryMs * 2, `combined ${combinedMs}ms; summary ${summaryMs}ms`);
  chainPasses(); // and on the split, discounted, 1,003-group data
  console.log(`10,002 lines, 1,003 groups: combined median ${Math.round(combinedMs)}ms; summary median ${Math.round(summaryMs)}ms`);
  console.log('SALES_DISTINCT_TOTAL_PROOF_PASS');
} finally { removeContainer(); }
