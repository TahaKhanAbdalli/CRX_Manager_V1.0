#!/usr/bin/env node
/**
 * Disposable real-schema proof for 20270423140000_season_acres_credit_payer (#3150 audit, Taha 2026-12-09):
 * the season acres report credits whoever pays for each field on the job, as Create Invoice bills it, not
 * the job's customer. Builds the schema from the checked-in baseline plus every earlier migration (no remote
 * database), seeds fixtures, runs every case BEFORE the candidate (the payer cases must fail there, the
 * regression cases pass), applies the candidate as one message, and runs every case again (all must pass).
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  applyAsOneMessage, asUser, attempt, buildContainer, id, psql, removeContainer, ROOT, scalar, seedUsers, USERS,
} from './undo-paths/harness.mjs';

const CANDIDATE = '20270423140000_season_acres_credit_payer.sql';
const u = (n) => id(n);
const X = {
  growerA: u('c1'), growerB: u('c2'), growerC: u('c3'), growerD: u('c4'), growerE: u('c5'),
  fieldOwnB: u('d1'), fieldShared: u('d2'), fieldNoSplit: u('d3'), fieldOdd: u('d4'),
  job: u('e1'), jobSaved: u('e2'), jobOdd: u('e3'), rec: u('f1'), recSaved: u('f2'), recOdd: u('f3'),
};

function seedFixtures() {
  // Triggers off: the save paths' own provers cover their writers; this proof only reads.
  psql(`BEGIN; SET LOCAL session_replication_role = replica;
  INSERT INTO public.customers (id, farm_name) VALUES
    ('${X.growerA}', '[SAP] Grower A'), ('${X.growerB}', '[SAP] Grower B'), ('${X.growerC}', '[SAP] Grower C'),
    ('${X.growerD}', '[SAP] Grower D'), ('${X.growerE}', '[SAP] Grower E');
  INSERT INTO public.fields (id, customer_id, field_name) VALUES
    ('${X.fieldOwnB}', '${X.growerB}', '[SAP] B field'), ('${X.fieldShared}', '${X.growerB}', '[SAP] Shared field'),
    ('${X.fieldNoSplit}', '${X.growerA}', '[SAP] No split field'), ('${X.fieldOdd}', '${X.growerD}', '[SAP] Odd split field');
  INSERT INTO public.field_billing_defaults (field_id, customer_id, split_pct, is_primary) VALUES
    ('${X.fieldOwnB}', '${X.growerB}', 100, true),
    ('${X.fieldShared}', '${X.growerB}', 50, true), ('${X.fieldShared}', '${X.growerC}', 50, false),
    -- Create Invoice accepts a split totalling 99.99-100.01% and splits by that total.
    ('${X.fieldOdd}', '${X.growerD}', 50, true), ('${X.fieldOdd}', '${X.growerE}', 49.99, false);
  -- Job A: grower A's job carrying grower B's field, a B/C shared field and a field with no split.
  INSERT INTO public.jobs (id, job_number, customer_id, job_date, season, status) VALUES
    ('${X.job}', 'SAP-1', '${X.growerA}', '2027-04-12', 2027, 'in_progress'),
    ('${X.jobSaved}', 'SAP-2', '${X.growerA}', '2027-04-13', 2027, 'in_progress'),
    ('${X.jobOdd}', 'SAP-3', '${X.growerA}', '2027-04-14', 2027, 'in_progress');
  INSERT INTO public.job_fields (job_id, field_id, acres_to_treat) VALUES
    ('${X.job}', '${X.fieldOwnB}', 100), ('${X.job}', '${X.fieldShared}', 50), ('${X.job}', '${X.fieldNoSplit}', 10),
    ('${X.jobSaved}', '${X.fieldOwnB}', 30), ('${X.jobOdd}', '${X.fieldOdd}', 100);
  -- The split saved on the job wins over Field Setup's (what the invoice bills).
  INSERT INTO public.job_field_shares (job_id, field_id, customer_id, split_pct, is_primary) VALUES
    ('${X.jobSaved}', '${X.fieldOwnB}', '${X.growerC}', 100, true);
  INSERT INTO public.job_applied_records (id, job_id, application_date) VALUES
    ('${X.rec}', '${X.job}', '2027-04-12'), ('${X.recSaved}', '${X.jobSaved}', '2027-04-13'),
    ('${X.recOdd}', '${X.jobOdd}', '2027-04-14');
  INSERT INTO public.job_applied_record_fields (application_record_id, field_id, applied_acres) VALUES
    ('${X.rec}', '${X.fieldOwnB}', 80), ('${X.rec}', '${X.fieldShared}', 40.50), ('${X.rec}', '${X.fieldNoSplit}', 10),
    ('${X.recSaved}', '${X.fieldOwnB}', 30), ('${X.recOdd}', '${X.fieldOdd}', 100);
  COMMIT;`);
}

const expect = (cond, msg) => `IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION 'CASE_FAILED: %', ${msg}; END IF;`;
const report = asUser('r := public.get_field_season_acres_report(2027);');
const rowsOf = (job) => `SELECT string_agg((e->>'field_name') || '|' || (e->>'grower_name') || '|' || (e->>'acres'), ','
    ORDER BY e->>'field_name', e->>'grower_name') INTO v FROM jsonb_array_elements(r->'rows') e WHERE e->>'job_id' = '${job}';`;
const growerTotals = `SELECT string_agg((e->>'grower_name') || '=' || (e->>'acres'), ',' ORDER BY e->>'grower_name') INTO v
    FROM jsonb_array_elements(r->'totals_by_grower') e;`;

const CASES = [
  { name: 'P1 a field billed to grower B on grower A\'s job is credited to B; a shared field splits by its billing split', body: `
    ${report}
    ${rowsOf(X.job)}
    ${expect("v = '[SAP] B field|[SAP] Grower B|80,[SAP] No split field|[SAP] Grower A|10,[SAP] Shared field|[SAP] Grower B|20.25,[SAP] Shared field|[SAP] Grower C|20.25'", 'v')}` },
  { name: 'P2 the split saved on the job wins over Field Setup, as on the invoice', body: `
    ${report}
    ${rowsOf(X.jobSaved)}
    ${expect("v = '[SAP] B field|[SAP] Grower C|30'", 'v')}` },
  { name: 'P3 grower totals follow the payers and still add up to every acre sprayed', body: `
    ${report}
    ${growerTotals}
    ${expect("v = '[SAP] Grower A=10,[SAP] Grower B=100.25,[SAP] Grower C=50.25,[SAP] Grower D=50.005001,[SAP] Grower E=49.994999'", 'v')}` },
  { name: 'P4 a split totalling 99.99% shares out every sprayed acre, as the invoice does', body: `
    ${report}
    ${rowsOf(X.jobOdd)}
    ${expect("v = '[SAP] Odd split field|[SAP] Grower D|50.005001,[SAP] Odd split field|[SAP] Grower E|49.994999'", 'v')}` },
  { name: 'R1 the service total stays every acre sprayed (260.50 acres)', regression: true, body: `
    ${report}
    SELECT string_agg(e->>'acres', ',') INTO v FROM jsonb_array_elements(r->'totals_by_service') e;
    ${expect("v::numeric = 260.50", 'v')}` },
  { name: 'R2 still office only: an applicator is refused', regression: true, uid: USERS.applicator, body: `
    BEGIN ${report} t := 'NOT REFUSED'; EXCEPTION WHEN OTHERS THEN t := SQLERRM; END;
    ${expect("t = 'INSUFFICIENT_ROLE'", 't')}` },
];

function runCases(phase) {
  return CASES.map((c) => {
    const out = attempt(c.uid ?? USERS.rep, c.body);
    const passed = out.startsWith('ok|');
    console.log(`[${phase}] ${passed ? 'PASS' : 'FAIL'} ${c.name}${passed ? '' : `  -> ${out}`}`);
    return { name: c.name, passed, out };
  });
}

try {
  buildContainer({ stopBefore: CANDIDATE });
  seedUsers();
  assert.equal(scalar(`SELECT count(*) FROM supabase_migrations.schema_migrations WHERE name = '${path.basename(CANDIDATE, '.sql')}';`), '0',
    'the candidate must not be applied yet');
  seedFixtures();
  const before = runCases('before');
  applyAsOneMessage(path.join(ROOT, 'supabase', 'migrations', CANDIDATE));
  const after = runCases('after');
  for (const c of CASES) {
    const b = before.find((x) => x.name === c.name);
    const a = after.find((x) => x.name === c.name);
    assert.ok(a.passed, `${c.name} must pass after the migration: ${a.out}`);
    if (c.regression) assert.ok(b.passed, `${c.name} must pass before the migration too: ${b.out}`);
    else assert.ok(!b.passed, `${c.name} must fail before the migration (fail-before): ${b.out}`);
  }
  console.log(`SEASON_ACRES_CREDIT_PAYER_PROOF_PASS (${CASES.length} cases, fail-before for ${CASES.filter((c) => !c.regression).length})`);
} finally {
  removeContainer();
}
