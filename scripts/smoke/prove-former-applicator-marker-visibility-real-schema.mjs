// Invented data in a network-isolated database: a former assignee's own spray record keeps the field,
// but not the job's markers or marker-save receipts, visible after the job no longer grants access.
// Run: node scripts/smoke/prove-former-applicator-marker-visibility-real-schema.mjs
import assert from 'node:assert/strict';
import { USERS, buildContainer, claims, id, psql, removeContainer, scalar, seedUsers } from './undo-paths/harness.mjs';

const { admin, rep, applicator } = USERS;
const farm = id(3610), field = id(3611), job = id(3612), jobField = id(3613), pin = id(3614), record = id(3615), otherApplicator = id(3616);
const as = (who, sql, end = 'ROLLBACK') => `BEGIN; ${claims(who)} SET LOCAL ROLE authenticated; ${sql}; ${end};`;
const state = (who) => scalar(as(who, `SELECT public.get_field_marker_create_result('${field}', '${pin}')->>'state'`));
const read = (who) => JSON.parse(scalar(as(who, `SELECT public.get_field_marker_read('${field}')::text`)));
const count = (who, table) => scalar(as(who, `SELECT count(*) FROM public.${table} WHERE ${table === 'fields' ? 'id' : 'field_id'} = '${field}'`));

try {
  buildContainer();
  seedUsers();
  psql(`INSERT INTO auth.users (id,email,raw_user_meta_data) VALUES ('${otherApplicator}','other-applicator@example.invalid','{"full_name":"Synthetic Applicator","role":"applicator"}'::jsonb)`);
  psql(`BEGIN; ${claims(admin)}
    INSERT INTO public.customers (id,farm_name) VALUES ('${farm}','Synthetic marker proof');
    INSERT INTO public.fields (id,customer_id,field_name) VALUES ('${field}','${farm}','Synthetic field');
    INSERT INTO public.jobs (id,job_number,customer_id,job_date,status,applicator_id) VALUES ('${job}','FORMER-MARKER-QA','${farm}',CURRENT_DATE,'scheduled','${applicator}');
    INSERT INTO public.job_fields (id,job_id,field_id) VALUES ('${jobField}','${job}','${field}'); COMMIT;`);
  psql(as(applicator, `INSERT INTO public.field_obstacles (id,field_id,kind,point_geojson) VALUES ('${pin}','${field}','washout','{"type":"Point","coordinates":[-89,40]}')`, 'COMMIT'));
  assert.equal(state(applicator), 'saved');
  assert.equal(read(applicator).count, 1);
  assert.equal(count(applicator, 'field_obstacles'), '1');
  assert.equal(count(applicator, 'field_marker_create_receipts'), '1');
  assert.equal(state(rep), 'missing');
  // Synthetic records skip link triggers and foreign-key checks; all referenced IDs above are fixtures.
  psql(`BEGIN; SET LOCAL session_replication_role = replica;
    INSERT INTO public.application_records (id,record_number,source_type,source_id,customer_id,applicator_id,field_id,application_date)
    VALUES ('${record}','FORMER-MARKER-RECORD','job','${job}','${farm}','${applicator}','${field}',CURRENT_DATE);
    INSERT INTO public.application_record_fields (application_record_id,field_id,acres) VALUES ('${record}','${field}',10);
    COMMIT;`);
  psql(`BEGIN; ${claims(admin)} UPDATE public.jobs SET applicator_id='${otherApplicator}' WHERE id='${job}'; COMMIT;`);
  assert.equal(count(applicator, 'fields'), '1', 'own record keeps field readable');
  assert.equal(scalar(`SELECT count(*) FROM public.field_obstacles WHERE id='${pin}'`), '1', 'marker remains stored');
  assert.equal(count(applicator, 'field_obstacles'), '0', 'former assignee cannot list marker');
  assert.equal(count(applicator, 'field_marker_create_receipts'), '0', 'former assignee cannot read receipt');
  assert.equal(state(applicator), 'unavailable');
  assert.deepEqual(read(applicator), { available: false }, 'the app marker-list RPC also refuses access');
  psql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE public.application_records SET field_id=NULL WHERE id='${record}'; COMMIT;`);
  assert.equal(count(applicator, 'fields'), '1', 'record-field link independently keeps field readable');
  assert.equal(state(applicator), 'unavailable');
  psql(`BEGIN; SET LOCAL session_replication_role = replica;
    DELETE FROM public.application_record_fields WHERE application_record_id='${record}' AND field_id='${field}';
    UPDATE public.application_records SET field_id='${field}' WHERE id='${record}'; COMMIT;`);
  assert.equal(count(applicator, 'fields'), '1', 'record direct link independently keeps field readable');
  assert.equal(state(applicator), 'unavailable');
  psql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE public.application_records SET field_id=NULL WHERE id='${record}'; COMMIT;`);
  assert.equal(count(applicator, 'fields'), '0', 'without either record link the field is hidden');
  assert.equal(state(applicator), 'unavailable');
  psql(`BEGIN; ${claims(admin)} UPDATE public.jobs SET applicator_id='${applicator}' WHERE id='${job}'; COMMIT;`);
  assert.equal(state(applicator), 'saved', 'reassignment restores visibility');
  assert.equal(read(applicator).count, 1);
  psql(`BEGIN; ${claims(admin)} UPDATE public.profiles SET is_active=false WHERE id='${applicator}'; COMMIT;`);
  assert.equal(count(applicator, 'fields'), '0');
  assert.equal(state(applicator), 'unavailable');
  console.log('FORMER_APPLICATOR_MARKER_VISIBILITY_PROOF_PASS');
} finally { removeContainer(); }
