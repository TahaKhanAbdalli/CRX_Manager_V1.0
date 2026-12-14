import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { buildContainer, removeContainer, seedUsers, USERS, ROOT, NAME, docker, psql, scalar, id, asUser, attempt, claims } from './undo-paths/harness.mjs';
const file = '20270416140000_offline_job_completion_lost_reply.sql';
const candidate = readFileSync(path.join(ROOT, 'supabase/migrations', file), 'utf8').replaceAll('\r\n', '\n');
const reverse = readFileSync(path.join(ROOT, 'scripts/smoke/offline-job-completion-lost-reply-reverse.sql'), 'utf8').replaceAll('\r\n', '\n');
const sig = 'public.stage_offline_action(uuid,text,uuid,integer,timestamp with time zone,jsonb,text,timestamp with time zone)';
const md5 = `SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid=to_regprocedure('${sig}');`;
const base = 'c7fa56e9569fb03b41f7610160ea8815';
const changed = '6459f1fc5389f2685fa1a675f6026248';
const run = (sql, extra=[]) => docker(['exec','-i',NAME,'psql','-U','postgres','-d','postgres','-X','-q','-v','ON_ERROR_STOP=1',...extra], {input:sql,allowFailure:true});
const customer = id('d1'), field = id('d2'), product = id('d3');
const job = (n) => id((0xe0+n).toString(16));
const action = (n) => id((0x500+n).toString(16));
const key = (n) => `lost-reply-${n}`;
const callComplete = (j,k,payload="'{}'::jsonb") => `r := public.complete_job('${j}', ${payload}, '${USERS.applicator}', '${k}');`;
// What FieldView.handleComplete sends: form text, blanks as null, typed acres. Stage canonicalizes it, so the raw
// fingerprint (not the stored canonical payload) is what must match complete_job's receipt.
const FIELD_JSON = () => ({wind_speed:'5',wind_direction:'NW',temperature:'72.5',humidity:null,actual_gallons_applied:'20',notes:null,field_acres:[{field_id:field,acres_applied:10}]});
const FIELD_PAYLOAD = () => `'${JSON.stringify(FIELD_JSON())}'::jsonb`;
const callStage = (j,k,a,snapshot,payload="'{}'::jsonb") => `r := public.stage_offline_action('${a}', 'complete_job', '${j}', 1, '2026-12-03 12:00:00+00'::timestamptz, ${payload}, '${k}', ${snapshot});`;
const snap = (j) => `'${scalar(`SELECT updated_at FROM public.jobs WHERE id='${j}';`)}'::timestamptz`;
function seed() {
 seedUsers();
 psql(`BEGIN; SET LOCAL session_replication_role = replica;
 INSERT INTO public.customers(id,farm_name,is_active) VALUES ('${customer}','[proof] farm',true);
 INSERT INTO public.fields(id,customer_id,field_name,total_acres,is_active) VALUES ('${field}','${customer}','proof field',10,true);
 INSERT INTO public.products(id,product_name,product_form,unit_size,inventory_unit,rate_unit,is_active) VALUES ('${product}','proof product','liquid','Gal','Gal','Gal',true);
 INSERT INTO public.inventory(product_id,location,quantity_available,quantity_prebooked,quantity_on_order) VALUES ('${product}','Main Warehouse',100,0,0);
 COMMIT;
 INSERT INTO public.jobs(id,job_number,customer_id,job_date,status,applicator_id,total_acres,created_by,stock_path)
 SELECT ('7c7a0000-0000-4000-8000-' || lpad(to_hex(224+i),12,'0'))::uuid, 'LOST-'||i, '${customer}', current_date,'in_progress','${USERS.applicator}',10,'${USERS.admin}','at_completion' FROM generate_series(0,12) i;
 INSERT INTO public.job_fields(job_id,field_id,acres_to_treat) SELECT id,'${field}',10 FROM public.jobs WHERE job_number LIKE 'LOST-%';
 INSERT INTO public.job_chemicals(job_id,product_id,quantity,unit,rate_per_acre,rate_unit,customer_supplied,cost_per_unit_cents,price_per_unit_cents,sort_order,warehouse)
 SELECT id,'${product}',1,'Gal',0.1,'Gal',false,100,200,0,'Main Warehouse' FROM public.jobs WHERE job_number LIKE 'LOST-%';`);
 assert.equal(scalar(`SELECT count(*) FROM public.job_location_dispatches WHERE job_id='${job(0)}' AND applicator_id='${USERS.applicator}';`),'1');
}
// Stage and process one offline delivery completion; return its observable outcome.
const deliveryOutcome=(o,l,d,di,n)=>{
 const order=id(o), line=id(l), delivery=id(d), deliveryItem=id(di);
 psql(`BEGIN; SET LOCAL session_replication_role=replica;
 INSERT INTO public.orders(id,order_number,customer_id,status,booking_draw) VALUES ('${order}','LOST-ORDER-${n}','${customer}','confirmed',false);
 INSERT INTO public.order_items(id,order_id,product_id,product_name,price_per_unit,cost_per_unit,total_units_needed,total_price,profit,net_margin,quantity_delivered,quantity_remaining)
 VALUES ('${line}','${order}','${product}','proof product',10,6,1,10,4,40,0,1);
 INSERT INTO public.deliveries(id,delivery_number,order_id,customer_id,assigned_driver,scheduled_date,status,created_by)
 VALUES ('${delivery}','LOST-DELIVERY-${n}','${order}','${customer}','${USERS.driver}',current_date,'in_progress','${USERS.admin}');
 INSERT INTO public.delivery_items(id,delivery_id,order_item_id,product_id,quantity,quantity_delivered,unit_size)
 VALUES ('${deliveryItem}','${delivery}','${line}','${product}',1,0,'Gal'); COMMIT;`);
 const snapshot=scalar(`SELECT updated_at FROM public.deliveries WHERE id='${delivery}';`);
 const call=`r:=public.stage_offline_action('${action(n)}','complete_delivery','${delivery}',1,'2026-12-03 12:00+00',jsonb_build_object('signed_by','Proof Receiver','quantities',jsonb_build_object('${deliveryItem}',1),'issue_type','none'),'${key(n)}','${snapshot}'::timestamptz);`;
 const staged=attempt(USERS.driver,`${asUser(call)} v:=r::text;`,{commit:true});
 const processed=attempt(USERS.driver,`${asUser(`r:=public.process_offline_action('${action(n)}','${key(n)}');`)} v:=r::text;`,{commit:true});
 const row=JSON.parse(scalar(`SELECT to_jsonb(r)::text FROM public.offline_action_receipts r WHERE client_action_id='${action(n)}';`));
 const status=(t)=>t.startsWith('ok|')?JSON.parse(t.slice(3)).status:t;
 return {staged:status(staged), processed:status(processed), status:row.status, code:row.failure_code, summary:row.failure_summary,
   attempts:row.attempt_count, delivery:scalar(`SELECT status FROM public.deliveries WHERE id='${delivery}';`)};
};
let deliveryBefore;
try {
 buildContainer({stopBefore:file,cpuLimit:0.5}); seed();
 assert.equal(scalar(md5),base);
 const readState = (j) => scalar(`SELECT jsonb_build_object('status',(SELECT status FROM public.jobs WHERE id='${j}'),
   'applications',(SELECT count(*) FROM public.application_records WHERE source_type='job' AND source_id='${j}'),
   'stock',(SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id) FROM public.inventory i WHERE product_id='${product}'),
   'loads',(SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM public.field_loads l JOIN public.field_load_jobs lj ON lj.load_id=l.id WHERE lj.job_id='${j}'),
   'load_links',(SELECT jsonb_agg(to_jsonb(lj) ORDER BY lj.load_id) FROM public.field_load_jobs lj WHERE lj.job_id='${j}'))::text;`);
 const oldSnapshot=snap(job(0));
 const onlineResult=attempt(USERS.applicator, `${asUser(callComplete(job(0),key(0),FIELD_PAYLOAD()))} v:=r::text;`,{commit:true});
 assert.match(onlineResult,/^ok\|.*"success"\s*:\s*true/);
 // Business state right after the online commit: every later stage/process call must leave it unchanged.
 const stateOnline=readState(job(0));
 const before=attempt(USERS.applicator, `${asUser(callStage(job(0),key(0),action(0),oldSnapshot,FIELD_PAYLOAD()))} v:=r::text;`);
 assert.match(before,/"status"\s*:\s*"needs_review"/); assert.match(before,/TARGET_STATE_CONFLICT/); console.log('BEFORE review observed:',before);
 deliveryBefore=deliveryOutcome('d4','d5','d6','d7',11); console.log('delivery outcome on the base body:',JSON.stringify(deliveryBefore));
 let res=run(candidate); assert.notEqual(res.status,0); assert.match(res.stderr,/OFFLINE_JOB_LOST_REPLY_NOT_IN_TRANSACTION/);
 res=run(`BEGIN;\n${candidate}\n${reverse}\n${md5}\nROLLBACK;`,['-A','-t']); assert.equal(res.status,0,res.stderr); assert.equal(res.stdout.trim().split(/\r?\n/).at(-1),base);
 res=run(reverse); assert.notEqual(res.status,0); assert.match(res.stderr,/OFFLINE_JOB_LOST_REPLY_REVERSE_NOT_IN_TRANSACTION/);
 res=run(`BEGIN;\n${reverse}\nROLLBACK;`); assert.notEqual(res.status,0); assert.match(res.stderr,/OFFLINE_JOB_LOST_REPLY_REVERSE_PREFLIGHT/);
 res=run(candidate,['-1']); assert.equal(res.status,0,res.stderr); assert.equal(scalar(md5),changed);
 res=run(candidate,['-1']); assert.notEqual(res.status,0); assert.match(res.stderr,/OFFLINE_JOB_LOST_REPLY_PREFLIGHT/);
 const after=attempt(USERS.applicator, `${asUser(callStage(job(0),key(0),action(0),oldSnapshot,FIELD_PAYLOAD()))} v:=r::text;`,{commit:true});
 assert.match(after,/"status"\s*:\s*"succeeded"/); console.log('AFTER success observed:',after);
 assert.equal(scalar(`SELECT count(*) FROM public.application_records WHERE source_type='job' AND source_id='${job(0)}';`),'1');
 assert.equal(scalar(`SELECT status FROM public.jobs WHERE id='${job(0)}';`),'completed');
 const parse = (s) => { assert.ok(s.startsWith('ok|'), s); return JSON.parse(s.slice(3)); };
 const stage = (actor,j,k,a,snapshot,payload) => parse(attempt(actor, `${asUser(callStage(j,k,a,snapshot,payload))} v:=r::text;`, {commit:true}));
 const complete = (n) => {
   const snapshot = snap(job(n));
   const reply = parse(attempt(USERS.applicator, `${asUser(callComplete(job(n),key(n)))} v:=r::text;`, {commit:true}));
   assert.equal(reply.success,true);
   assert.equal(scalar(`SELECT status FROM public.jobs WHERE id='${job(n)}';`),'completed');
   assert.equal(scalar(`SELECT count(*) FROM public.application_records WHERE source_type='job' AND source_id='${job(n)}';`),'1');
   return {snapshot,reply};
 };
 const receipt = (a) => JSON.parse(scalar(`SELECT to_jsonb(r)::text FROM public.offline_action_receipts r WHERE client_action_id='${a}';`));
 const assertReceipt = (a,owner,status,code) => {
   const row=receipt(a); assert.equal(row.actor_id,owner); assert.equal(row.status,status); assert.equal(row.failure_code,code);
   assert.equal(scalar(`SELECT count(*) FROM public.offline_action_receipts WHERE client_action_id='${a}';`),'1'); return row;
 };
 const acknowledged=receipt(action(0));
 // The stored payload is canonical (numbers, no nulls), so it differs from the raw payload the receipt was matched on.
 assert.notDeepEqual(acknowledged.request_payload,FIELD_JSON()); assert.equal(acknowledged.request_payload.wind_speed,5);
 assert.deepEqual(acknowledged.result,JSON.parse(onlineResult.slice(3)));
 assert.equal(acknowledged.attempt_count,0); assert.equal(acknowledged.last_attempt_at,null);
 assert.deepEqual(acknowledged.result,JSON.parse(scalar(`SELECT result::text FROM public.idempotency_keys WHERE idempotency_key='${key(0)}';`)));
 const state0=stateOnline; assert.equal(readState(job(0)),state0);
 const replay=stage(USERS.applicator,job(0),key(0),action(0),oldSnapshot,FIELD_PAYLOAD());
 assert.deepEqual(replay,JSON.parse(after.slice(3)));
 const processed=parse(attempt(USERS.applicator,`${asUser(`r:=public.process_offline_action('${action(0)}','${key(0)}');`)} v:=r::text;`,{commit:true}));
 assert.equal(processed.status,'succeeded'); assert.equal(readState(job(0)),state0);
 const noSnapshot=complete(1); psql(`BEGIN; SET LOCAL session_replication_role=replica; UPDATE public.jobs SET completed_at=now()-interval '8 days' WHERE id='${job(1)}'; COMMIT;`);
 assert.equal(attempt(USERS.applicator,`${asUser(`v:=public._is_job_applicator('${job(1)}')::text;`)}`),'ok|false');
 const ns=stage(USERS.applicator,job(1),key(1),action(1),'NULL');
 assert.equal(ns.status,'succeeded'); assert.deepEqual(ns.result,noSnapshot.reply); assert.equal(assertReceipt(action(1),USERS.applicator,'succeeded',null).attempt_count,0);
 const mismatch=complete(2); const beforeMismatch=readState(job(2));
 stage(USERS.applicator,job(2),key(2),action(2),mismatch.snapshot,"'{\"notes\":\"different\"}'::jsonb");
 assertReceipt(action(2),USERS.applicator,'needs_review','TARGET_STATE_CONFLICT'); assert.equal(readState(job(2)),beforeMismatch);
 const other=complete(3); const beforeOther=readState(job(3));
 stage(USERS.rep,job(3),key(3),action(3),other.snapshot);
 assertReceipt(action(3),USERS.rep,'needs_review','TARGET_STATE_CONFLICT'); assert.equal(readState(job(3)),beforeOther);
 const wrongJob=complete(4); const otherJobSnapshot=snap(job(5)); const beforeWrong=readState(job(5));
 stage(USERS.applicator,job(5),key(4),action(4),otherJobSnapshot);
 assertReceipt(action(4),USERS.applicator,'received',null); assert.equal(readState(job(5)),beforeWrong);
 const expired=complete(6); psql(`UPDATE public.idempotency_keys SET expires_at=now()-interval '1 second' WHERE idempotency_key='${key(6)}';`);
 const beforeExpired=readState(job(6)); stage(USERS.applicator,job(6),key(6),action(6),expired.snapshot);
 assertReceipt(action(6),USERS.applicator,'needs_review','TARGET_STATE_CONFLICT'); assert.equal(readState(job(6)),beforeExpired);
 const otherOperationSnapshot=snap(job(12));
 const otherOperationResult=attempt(USERS.applicator, `${asUser(callComplete(job(12),key(13)))} v:=r::text;`, {commit:true});
 assert.equal(parse(otherOperationResult).success,true);
 psql(`UPDATE public.idempotency_keys SET operation='different_operation' WHERE idempotency_key='${key(13)}';`);
 assert.equal(scalar(`SELECT operation FROM public.idempotency_keys WHERE idempotency_key='${key(13)}';`),'different_operation');
 const beforeOtherOperation=readState(job(12));
 stage(USERS.applicator,job(12),key(13),action(13),otherOperationSnapshot);
 assertReceipt(action(13),USERS.applicator,'needs_review','TARGET_STATE_CONFLICT'); assert.equal(readState(job(12)),beforeOtherOperation);
 const editSnapshot=snap(job(7)); psql(`UPDATE public.jobs SET updated_at=clock_timestamp()+interval '1 second' WHERE id='${job(7)}';`);
 const editState=readState(job(7)); stage(USERS.applicator,job(7),key(7),action(7),editSnapshot);
 assertReceipt(action(7),USERS.applicator,'needs_review','TARGET_STATE_CONFLICT'); assert.equal(readState(job(7)),editState);
 const insertDenied=attempt(USERS.applicator,`${asUser(`INSERT INTO public.idempotency_keys(idempotency_key,operation,result) VALUES ('proof-forgery','complete_job','{}'::jsonb);`)} v:='inserted';`);
 assert.doesNotMatch(insertDenied,/^ok\|inserted/);
 const beforeKey=scalar(`SELECT result::text FROM public.idempotency_keys WHERE idempotency_key='${key(0)}';`);
 const updateDenied=attempt(USERS.applicator,`${asUser(`UPDATE public.idempotency_keys SET result='{}'::jsonb WHERE idempotency_key='${key(0)}'; GET DIAGNOSTICS n = ROW_COUNT;`)} v:=n::text;`,{commit:true});
 assert.ok(!updateDenied.startsWith('ok|') || updateDenied==='ok|0',updateDenied);
 assert.equal(scalar(`SELECT result::text FROM public.idempotency_keys WHERE idempotency_key='${key(0)}';`),beforeKey);
 console.log('PASS actor, payload, job, expiry, review, replay, RLS and state checks');
 // A fresh offline job stages as received and process performs exactly one real completion.
 assert.equal(scalar(`SELECT count(*) FROM public.job_location_dispatches WHERE job_id='${job(8)}' AND applicator_id='${USERS.applicator}';`),'1');
 const normal=stage(USERS.applicator,job(8),key(8),action(8),snap(job(8)));
 assert.equal(normal.status,'received');
 const normalDone=parse(attempt(USERS.applicator,`${asUser(`r:=public.process_offline_action('${action(8)}','${key(8)}');`)} v:=r::text;`,{commit:true}));
 assert.equal(normalDone.status,'succeeded'); assert.equal(assertReceipt(action(8),USERS.applicator,'succeeded',null).attempt_count,1);
 assert.equal(scalar(`SELECT count(*) FROM public.application_records WHERE source_type='job' AND source_id='${job(8)}';`),'1');
 // A real writer holds the intent lock until its transaction ends. The stage call must wait.
 async function race(n,commit) {
   const before=snap(job(n)); const app=`lostreply${n}`;
   const child=spawn('docker',['exec','-i','-e',`PGAPPNAME=${app}`,NAME,'psql','-U','postgres','-d','postgres','-X','-q','-v','ON_ERROR_STOP=1'],{stdio:['pipe','pipe','pipe']});
   let err='', out=''; child.stderr.on('data', b => {err+=b;}); child.stdout.on('data', b => {out+=b;});
   const done=new Promise((resolve,reject)=>{child.on('error',reject); child.on('close',resolve);});
   child.stdin.end(`BEGIN; ${claims(USERS.applicator)} SET LOCAL ROLE authenticated; SELECT public.complete_job('${job(n)}','{}'::jsonb,'${USERS.applicator}','${key(n)}'); RESET ROLE; SELECT pg_sleep(8); SELECT 'ENDS_AT|'||clock_timestamp(); ${commit?'COMMIT':'ROLLBACK'};`);
   let waiting=false;
   for(let i=0;i<60;i++) { await new Promise(r=>setTimeout(r,100));
     if(scalar(`SELECT count(*) FROM pg_stat_activity WHERE application_name='${app}' AND wait_event='PgSleep';`)==='1') {waiting=true;break;}
   }
   assert.ok(waiting,`writer did not reach sleep: ${err}`);
   const start=Date.now(); const result=stage(USERS.applicator,job(n),key(n),action(n),before); const elapsed=Date.now()-start;
   assert.ok(elapsed>2000,`stage failed to wait for writer: ${elapsed} ms`);
   assert.equal(await done,0,err); assert.equal(result.status,commit?'succeeded':'received');
   // The stage transaction began (created_at = its now()) before the writer ended, so it could only see the outcome by waiting on the key lock.
   const endsAt=(out.match(/ENDS_AT\|(.+)/)||[])[1]; assert.ok(endsAt,`writer end time missing: ${out}`);
   assert.equal(scalar(`SELECT (created_at < '${endsAt.trim()}'::timestamptz)::text FROM public.offline_action_receipts WHERE client_action_id='${action(n)}';`),'true');
   assert.equal(scalar(`SELECT count(*) FROM public.application_records WHERE source_type='job' AND source_id='${job(n)}';`),commit?'1':'0');
   assert.equal(assertReceipt(action(n),USERS.applicator,commit?'succeeded':'received',null).attempt_count,0);
 }
 await race(9,true); await race(10,false);
 // A replay of an existing receipt must not wait on the key lock (it could deadlock with process_offline_action).
 {
   const app='lostreplyhold'; const before=JSON.stringify(receipt(action(0)));
   const child=spawn('docker',['exec','-i','-e',`PGAPPNAME=${app}`,NAME,'psql','-U','postgres','-d','postgres','-X','-q','-v','ON_ERROR_STOP=1'],{stdio:['pipe','pipe','pipe']});
   let err=''; child.stderr.on('data', b => {err+=b;});
   const done=new Promise((resolve,reject)=>{child.on('error',reject); child.on('close',resolve);});
   child.stdin.end(`BEGIN; SELECT pg_advisory_xact_lock(hashtextextended('crx:idempotency:${key(0)}',0)); SELECT pg_sleep(8); ROLLBACK;`);
   let holding=false;
   for(let i=0;i<60;i++) { await new Promise(r=>setTimeout(r,100));
     if(scalar(`SELECT count(*) FROM pg_stat_activity WHERE application_name='${app}' AND wait_event='PgSleep';`)==='1') {holding=true;break;}
   }
   assert.ok(holding,`lock holder did not reach sleep: ${err}`);
   const start=Date.now(); const again=stage(USERS.applicator,job(0),key(0),action(0),oldSnapshot,FIELD_PAYLOAD()); const elapsed=Date.now()-start;
   assert.ok(scalar(`SELECT count(*) FROM pg_stat_activity WHERE application_name='${app}' AND wait_event='PgSleep';`)==='1','holder ended before the replay returned');
   assert.equal(again.status,'succeeded'); assert.equal(JSON.stringify(receipt(action(0))),before);
   assert.equal(await done,0,err); console.log(`replay returned in ${elapsed} ms while the key lock was held`);
 }
 // complete_delivery takes the unchanged branch: its outcome after the candidate must equal its outcome before.
 const deliveryAfter=deliveryOutcome('d8','d9','da','db',12); console.log('delivery outcome on the new body:',JSON.stringify(deliveryAfter));
 assert.deepEqual(deliveryAfter,deliveryBefore);
 // The established full chain also covers complete_delivery and normal offline completion.
 const smoke=run(readFileSync(path.join(ROOT,'scripts/smoke/smoke-offline-action-receipts.sql'),'utf8'));
 assert.notEqual(smoke.status,0); assert.match(smoke.stderr,/SMOKE_PASS_ROLLBACK/);
 console.log('PASS normal offline job, delivery chain and concurrent commit/rollback');
 console.log('OFFLINE_JOB_LOST_REPLY_PROOF_PASS');
} finally { removeContainer(); }

