#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { USERS, buildContainer, claims, id, psql, removeContainer, scalar, seedUsers } from './undo-paths/harness.mjs';

const migration = '20270419160000_keep_field_marker_create_receipts.sql';
const { admin, rep, applicator } = USERS;
const farm = id(3410);
const field = id(3411);
const otherField = id(3412);
const cascadePin = id(3413);
const deletedPin = id(3414);
const applicatorPin = id(3415);
const job = id(3416);
const jobField = id(3417);
const baselineField = id(3418);
const baselinePin = id(3419);
const newPin = id(3420);
const markers = [[admin, cascadePin], [rep, deletedPin], [applicator, applicatorPin]];
const assignApplicator = `INSERT INTO public.job_fields (id, job_id, field_id) VALUES ('${jobField}', '${job}', '${field}')`;

function asAccount(actor, sql, end = 'ROLLBACK') {
  return `BEGIN; ${claims(actor)} SET LOCAL ROLE authenticated; ${sql}; ${end};`;
}

function place(pin, fieldId) {
  return `INSERT INTO public.field_obstacles (id, field_id, kind, point_geojson)
    VALUES ('${pin}', '${fieldId}', 'washout', '{"type":"Point","coordinates":[-89,40]}')`;
}

function saveState(actor, pin, fieldId = field) {
  return scalar(asAccount(actor, `SELECT public.get_field_marker_create_result('${fieldId}', '${pin}')->>'state'`));
}

function deleteField(fieldId) {
  return `DELETE FROM public.fields WHERE id = '${fieldId}' RETURNING id`;
}

function assertReserved(pin, fieldId) {
  const result = psql(asAccount(admin, place(pin, fieldId)), { allowFailure: true });
  assert.notEqual(result.status, 0, 'an existing receipt must reserve the ID');
  assert.match(result.stderr, /ERROR:.*field_obstacles_pkey/);
}

const receiptRows = `SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.id), '[]'::jsonb)
  FROM public.field_marker_create_receipts r WHERE r.field_id = '${field}'`;

try {
  buildContainer({ stopBefore: migration });
  seedUsers();
  psql(`BEGIN; ${claims(admin)}
    INSERT INTO public.customers (id, farm_name) VALUES ('${farm}', 'Marker retention proof');
    INSERT INTO public.fields (id, customer_id, field_name)
      VALUES ('${field}', '${farm}', 'Removed field'), ('${otherField}', '${farm}', 'Remaining field'),
             ('${baselineField}', '${farm}', 'Pre-migration field');
    INSERT INTO public.jobs (id, job_number, customer_id, job_date, status, applicator_id)
      VALUES ('${job}', 'MARKER-RETENTION-QA', '${farm}', CURRENT_DATE, 'scheduled', '${applicator}');
    ${assignApplicator};
    COMMIT;`);

  // Before the candidate, deleting a field loses the receipt and frees the marker ID.
  const baselineReceipt = `SELECT count(*) FROM public.field_marker_create_receipts WHERE id = '${baselinePin}'`;
  psql(asAccount(admin, place(baselinePin, baselineField), 'COMMIT'));
  assert.equal(scalar(baselineReceipt), '1');
  assert.equal(scalar(asAccount(admin, deleteField(baselineField), 'COMMIT')), baselineField);
  assert.equal(scalar(baselineReceipt), '0', 'the old cascade deletes the receipt');
  assert.equal(scalar(asAccount(admin, `${place(baselinePin, otherField)} RETURNING id`, 'COMMIT')), baselinePin);

  // Keep pre-existing receipts across the upgrade as well as across the later field delete.
  for (const [owner, pin] of markers) {
    psql(asAccount(owner, place(pin, field), 'COMMIT'));
  }

  const originalReceipts = JSON.parse(scalar(receiptRows));
  assert.deepEqual(originalReceipts.map(({ created_by, id }) => [created_by, id]), markers);
  psql('BEGIN;\n' + readFileSync(new URL('../../supabase/migrations/' + migration, import.meta.url), 'utf8') + '\nCOMMIT;');
  for (const [owner, pin] of markers) {
    assert.equal(saveState(owner, pin), 'saved');
    assert.deepEqual(JSON.parse(scalar(asAccount(owner, receiptRows))).map(({ id }) => id), [pin]);
  }

  // A marker first saved after the upgrade still gets a durable receipt.
  psql(asAccount(admin, place(newPin, otherField), 'COMMIT'));
  const newReceipt = `SELECT count(*) FROM public.field_marker_create_receipts WHERE id = '${newPin}' AND field_id = '${otherField}' AND created_by = '${admin}'`;
  assert.equal(scalar(newReceipt), '1');
  assert.equal(saveState(admin, newPin, otherField), 'saved');
  assert.equal(scalar(asAccount(admin, `DELETE FROM public.field_obstacles WHERE id = '${newPin}' RETURNING id`, 'COMMIT')), newPin);
  assert.equal(scalar(newReceipt), '1', 'post-upgrade receipt survives marker deletion');
  assert.equal(saveState(admin, newPin, otherField), 'removed');
  assertReserved(newPin, otherField);

  const deletePin = `DELETE FROM public.field_obstacles WHERE id = '${deletedPin}' RETURNING id`;
  assert.equal(scalar(asAccount(rep, deletePin, 'COMMIT')), deletedPin);
  assert.equal(scalar(`SELECT count(*) FROM public.field_obstacles WHERE id = '${deletedPin}'`), '0');
  assert.equal(saveState(rep, deletedPin), 'removed');
  assert.deepEqual(JSON.parse(scalar(receiptRows)), originalReceipts, 'pin delete must preserve its receipt');

  // Unlink the job before deleting the field because job_fields still references it.
  assert.equal(scalar(`BEGIN; ${claims(admin)}
    DELETE FROM public.job_fields WHERE id = '${jobField}';
    SET LOCAL ROLE authenticated;
    ${deleteField(field)};
    COMMIT;`), field);
  assert.equal(scalar(`SELECT count(*) FROM public.field_obstacles WHERE field_id = '${field}'`), '0');
  assert.deepEqual(JSON.parse(scalar(receiptRows)), originalReceipts, 'field delete must preserve all receipts and IDs');

  for (const [owner, pin] of markers) {
    assert.equal(saveState(owner, pin), 'unavailable');
    assert.equal(scalar(asAccount(owner, receiptRows)), '[]');
    assertReserved(pin, otherField);
  }

  // Restoring the field UUID and assignment lets owners see their removed state, with no pin to restore.
  psql(`BEGIN; ${claims(admin)}
    INSERT INTO public.fields (id, customer_id, field_name) VALUES ('${field}', '${farm}', 'Re-created field');
    ${assignApplicator};
    COMMIT;`);
  for (const [owner, pin] of markers) {
    assertReserved(pin, field);
    assert.deepEqual(JSON.parse(scalar(asAccount(owner, receiptRows))).map(({ id }) => id), [pin]);
    for (const [actor] of markers) {
      assert.equal(saveState(actor, pin), actor === owner ? 'removed' : 'missing');
    }
  }

  assert.equal(scalar(asAccount(admin, deleteField(otherField), 'COMMIT')), otherField);
  assert.equal(scalar(newReceipt), '1', 'post-upgrade receipt survives field deletion');
  assert.equal(saveState(admin, newPin, otherField), 'unavailable');
  assertReserved(newPin, field);

} finally {
  removeContainer();
}

// The companion proof replays the full schema so it also checks newer field access rules.
execFileSync(process.execPath, [fileURLToPath(new URL('./prove-former-applicator-marker-visibility-real-schema.mjs', import.meta.url))], { stdio: 'inherit' });
console.log('FIELD_MARKER_RETENTION_PROOF_PASS');
