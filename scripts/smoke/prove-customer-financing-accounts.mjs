import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  NAME, USERS, applyAsOneMessage, asUser, attempt, buildContainer, claims, docker, psql, removeContainer, scalar, seedUsers,
  signIn,
} from './undo-paths/harness.mjs';

const MIGRATION = '20270424070000_customer_financing_accounts.sql';
const TABLE = 'public.customer_financing_accounts';
const CUSTOMER = randomUUID(); // USERS.rep's customer
const OTHER_CUSTOMER = randomUUID(); // OTHER_REP's customer
const BLANK_CUSTOMER = randomUUID(); // nobody's customer
const FRESH_CUSTOMER = randomUUID(); // names the denied and inactive reps
const OFFICE = randomUUID();
const OTHER_REP = randomUUID();
const DENIED_REP = randomUUID();
const INACTIVE_REP = randomUUID();
const RECIPIENT = randomUUID();
const customerFilter = `WHERE customer_id = '${CUSTOMER}'`;
const countRecords = `n := (SELECT count(*) FROM ${TABLE} ${customerFilter}); v := n::text;`;
const countAll = `n := (SELECT count(*) FROM ${TABLE}); v := n::text;`;
const split = (...reps) => `jsonb_build_object('splits', jsonb_build_array(${reps.map((rep) =>
  `jsonb_build_object('recipient_user_id', '${rep}', 'percentage', ${100 / reps.length})`).join(', ')}))`;
const insertFor = (customer, value) => `INSERT INTO ${TABLE} (customer_id, cfa_account_number) VALUES ('${customer}', '${value}');`;
const updateFor = (customer) => `UPDATE ${TABLE} SET dll_account_number = 'DENIED' WHERE customer_id = '${customer}';
  GET DIAGNOSTICS n = ROW_COUNT; v := n::text;`;
const feed = (customer) => scalar(`SELECT COALESCE(string_agg(performed_by::text, ',' ORDER BY created_at, performed_by), '')
  FROM public.activity_feed WHERE customer_id = '${customer}' AND description = 'Financing account details updated';`);
// Catch the error inside the probe to read its detail, which attempt() does not return.
const failureOf = (stmt) => `BEGIN ${asUser(stmt)} v := 'NOT REFUSED'; EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS t = MESSAGE_TEXT, t2 = PG_EXCEPTION_DETAIL; v := concat_ws('|', SQLSTATE, t, COALESCE(t2, '')); END;`;

function verify() {
  const profiles = [[OFFICE, 'office'], [OTHER_REP, 'sales_rep'], [DENIED_REP, 'sales_rep'], [INACTIVE_REP, 'sales_rep'],
    [RECIPIENT, 'entity_recipient']];
  const fixtures = profiles.map(([actor, role]) =>
    `('${actor}', '${actor}@example.invalid', '${JSON.stringify({ full_name: 'Invented ' + role + ' ' + actor.slice(0, 8), role })}')`);
  psql(`INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES ${fixtures.join(',')};`);
  psql(`BEGIN;
    ${claims(USERS.admin)}
    UPDATE public.profiles SET denied_pages = ARRAY['customers'] WHERE id IN ('${DENIED_REP}', '${OFFICE}');
    UPDATE public.profiles SET is_active = false WHERE id = '${INACTIVE_REP}';
    COMMIT;
    BEGIN;
    -- Test setup only: replica mode skips the customer governance triggers so the splits go in as written.
    SET LOCAL session_replication_role = replica;
    INSERT INTO public.customers (id, farm_name, default_commission_split) VALUES
      ('${CUSTOMER}', 'Invented Financing Farm', ${split(USERS.rep, DENIED_REP)}),
      ('${OTHER_CUSTOMER}', 'Other Invented Financing Farm', ${split(OTHER_REP)}),
      ('${BLANK_CUSTOMER}', 'Blank Invented Financing Farm', NULL),
      ('${FRESH_CUSTOMER}', 'Fresh Invented Financing Farm', ${split(DENIED_REP, INACTIVE_REP)});
    COMMIT;`);
  assert.equal(attempt(USERS.admin, asUser(countRecords)), 'ok|0');

  // Office (Customers page denied) still reads and writes every customer: billing staff.
  const insert = `INSERT INTO ${TABLE}
    (customer_id, cfa_account_number, john_deere_financial_account_number, dll_account_number)
    VALUES ('${CUSTOMER}', '001-CFA', '00 JD-123', '004DLL');`;
  assert.equal(attempt(OFFICE, asUser(insert), { commit: true }), 'ok|<null>');
  assert.match(attempt(USERS.admin, asUser(insert)), /^23505\|/);
  const read = `v := (SELECT concat_ws('|', cfa_account_number, john_deere_financial_account_number,
    dll_account_number, row_version) FROM ${TABLE} ${customerFilter});`;
  assert.equal(attempt(USERS.rep, asUser(read)), 'ok|001-CFA|00 JD-123|004DLL|1');

  // A rep reaches only customers whose commission split names them (Mason, 13 Dec).
  assert.match(attempt(USERS.rep, asUser(insertFor(OTHER_CUSTOMER, 'NOT-OWN'))), /^42501\|/);
  assert.equal(attempt(OTHER_REP, asUser(insertFor(OTHER_CUSTOMER, '77-OWN')), { commit: true }), 'ok|<null>');
  assert.equal(attempt(USERS.rep, asUser(countAll)), 'ok|1');
  assert.equal(attempt(OTHER_REP, asUser(countAll)), 'ok|1');
  assert.equal(attempt(OTHER_REP, asUser(countRecords)), 'ok|0');
  assert.equal(attempt(OTHER_REP, asUser(updateFor(CUSTOMER))), 'ok|0');
  assert.equal(attempt(USERS.rep, asUser(updateFor(OTHER_CUSTOMER))), 'ok|0');
  assert.equal(attempt(OFFICE, asUser(countAll)), 'ok|2');
  assert.equal(attempt(USERS.admin, asUser(countAll)), 'ok|2');

  const save = `UPDATE ${TABLE} SET cfa_account_number = '000-NEW', dll_account_number = NULL
    ${customerFilter} AND row_version = 1;`;
  const stale = `UPDATE ${TABLE} SET cfa_account_number = 'OLD EDIT'
    ${customerFilter} AND row_version = 1; GET DIAGNOSTICS n = ROW_COUNT; v := n::text;`;
  assert.equal(attempt(USERS.rep, asUser(save) + signIn(USERS.admin) + asUser(stale), { commit: true }), 'ok|0');
  assert.equal(attempt(USERS.admin, asUser(read)), 'ok|000-NEW|00 JD-123|2');

  assert.equal(feed(CUSTOMER), OFFICE + ',' + USERS.rep);
  assert.equal(feed(OTHER_CUSTOMER), OTHER_REP);
  // An all-blank first save and an update that changes nothing add no activity entry.
  assert.equal(attempt(USERS.admin, asUser(`INSERT INTO ${TABLE} (customer_id) VALUES ('${BLANK_CUSTOMER}');`), { commit: true }), 'ok|<null>');
  assert.equal(attempt(USERS.admin, asUser(`UPDATE ${TABLE} SET cfa_account_number = cfa_account_number ${customerFilter};`), { commit: true }), 'ok|<null>');
  assert.equal(feed(BLANK_CUSTOMER), '');
  assert.equal(feed(CUSTOMER), OFFICE + ',' + USERS.rep);

  for (const actor of [DENIED_REP, INACTIVE_REP, RECIPIENT, USERS.driver, USERS.applicator]) {
    assert.equal(attempt(actor, asUser(countAll)), 'ok|0');
    assert.match(attempt(actor, asUser(insertFor(FRESH_CUSTOMER, 'DENIED-FIXTURE'))), /^42501\|/);
    assert.equal(attempt(actor, asUser(updateFor(CUSTOMER))), 'ok|0');
  }

  // A refused value fails with fixed text: no account number in the message or detail (they reach the API and the log).
  const invalids = ["chr(160) || 'FIXTURE'", "'A' || chr(10) || 'B'", "repeat('a',129)", "'12' || chr(8203) || '34'",
    "chr(8288) || '99'", "'5' || chr(65279) || '6'"];
  for (const invalid of invalids) {
    const result = attempt(USERS.rep, failureOf(`UPDATE ${TABLE} SET cfa_account_number = ${invalid} ${customerFilter};`));
    assert.equal(result, 'ok|23514|FINANCING_ACCOUNT_NUMBER_INVALID|', invalid);
  }
  assert.equal(attempt(USERS.admin, failureOf(`INSERT INTO ${TABLE} (customer_id, dll_account_number)
    VALUES ('${FRESH_CUSTOMER}', '7' || chr(8205) || '7');`)), 'ok|23514|FINANCING_ACCOUNT_NUMBER_INVALID|');
  // The column checks stay a backstop for the same rules when the trigger is bypassed.
  assert.match(psql(`BEGIN; ALTER TABLE ${TABLE} DISABLE TRIGGER customer_financing_accounts_validate;
    UPDATE ${TABLE} SET cfa_account_number = '12' || chr(8203) || '34' ${customerFilter}; ROLLBACK;`,
    { allowFailure: true }).stderr, /violates check constraint "customer_financing_accounts_cfa_account_number_check"/);

  // Direct table privileges only. SECURITY DEFINER tooling and the owner role still read the table: a known limit
  // tracked in the follow-up issue named in the contract.
  for (const role of ['anon', 'service_role', 'metabase_ro']) {
    assert.equal(scalar(`SELECT has_any_column_privilege('${role}', '${TABLE}',
      'SELECT,INSERT,UPDATE,REFERENCES');`), 'f');
  }
  console.log('KNOWN LIMIT: service_role can run execute_sql_readonly =',
    scalar(`SELECT COALESCE(has_function_privilege('service_role', to_regprocedure('public.execute_sql_readonly(text)'), 'EXECUTE')::text, 'absent');`));
  assert.equal(scalar(`SELECT string_agg(privilege_type, ',' ORDER BY privilege_type)
    FROM information_schema.role_table_grants WHERE table_schema = 'public'
      AND table_name = 'customer_financing_accounts' AND grantee = 'authenticated';`), 'SELECT');
  for (const column of ['customer_id', 'created_at', 'updated_at', 'row_version']) {
    assert.equal(scalar(`SELECT has_column_privilege('authenticated', '${TABLE}', '${column}', 'UPDATE');`), 'f');
  }
  for (const column of ['created_at', 'updated_at', 'row_version']) {
    assert.equal(scalar(`SELECT has_column_privilege('authenticated', '${TABLE}', '${column}', 'INSERT');`), 'f');
  }
  assert.equal(attempt(USERS.admin, asUser(`UPDATE public.customers SET is_active = false WHERE id = '${CUSTOMER}';
    ${countRecords}`)), 'ok|1');
  assert.equal(scalar(`SELECT (to_jsonb(c) ->> 'cfa_account_number') IS NULL
    FROM public.customers c WHERE id = '${CUSTOMER}';`), 't');
}


function verifyBackups() {
  assert.equal(attempt(USERS.admin, `
    r := public.run_weekly_db_backup()::jsonb;
    v := concat_ws('|', r->>'succeeded',
      EXISTS (
        SELECT 1 FROM public.backup_snapshots
        WHERE table_name = 'customers' AND taken_at = (r->>'taken_at')::timestamptz
          AND data @> jsonb_build_array(jsonb_build_object('id', '${CUSTOMER}'))
      ),
      EXISTS (
        SELECT 1 FROM public.backup_snapshots
        WHERE taken_at = (r->>'taken_at')::timestamptz
          AND (table_name = 'customer_financing_accounts' OR data::text LIKE '%000-NEW%')
      ));
  `), 'ok|true|t|f', 'weekly in-app backup keeps customers and excludes financing account numbers');

  const backup = docker([
    'exec', NAME, 'pg_dump', '-U', 'postgres', '-d', 'postgres', '--no-owner',
    '--no-privileges', '--data-only', '--table=' + TABLE,
  ]).stdout;
  assert.match(backup, /COPY public\.customer_financing_accounts /);
  assert.match(backup, /000-NEW/);
}

try {
  if (process.env.UNDO_PATHS_REUSE !== '1') {
    buildContainer({ stopBefore: MIGRATION });
    seedUsers();
  }
  if (scalar(`SELECT to_regclass('${TABLE}') IS NULL;`) === 't') {
    applyAsOneMessage('supabase/migrations/' + MIGRATION);
  }
  verify();
  verifyBackups();
  console.log('CUSTOMER_FINANCING_ACCOUNTS_PROOF_PASS');
} finally {
  removeContainer();
}
