#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdirSync, copyFileSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { assertRequestedContracts, buildSweepQuery, functionContractSql, subtractAllowlist, hasStatementBreak, stripLeadingComments } from './allowlist-match.mjs';
import { classifySql } from '../../.claude/hooks/live-testdata-lib.mjs';
import { tempDir } from '../lib/test-temp-dir.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const allowlist = JSON.parse(readFileSync(new URL('./allowlist.json', import.meta.url), 'utf8'));
const actorEntries = allowlist.entries.filter((entry) => entry.predicate.startsWith('actor-forgery'));
const scratch = tempDir('crx-actor-allowlist-');
let assertions = 0;
function equal(actual, expected, message) { assert.deepEqual(actual, expected, message); assertions += 1; }
function check(condition, message) { assert.ok(condition, message); assertions += 1; }

try {
  const splitSignature = 'split_product_stock(p_source_product_id uuid, p_target_product_id uuid, p_containers integer, p_lot_number text, p_reason text, p_expected jsonb, p_idempotency_key text)';
  const splitEntries = allowlist.entries.filter((entry) => entry.predicate === 'ungated-secdef-mutators' && entry.violation_key === splitSignature);
  equal(splitEntries.length, 1, 'stock split has exactly one reviewed exception');
  const split = splitEntries[0];
  const splitKeys = ['auth.uid()', 'public._product_stock_split_actor()', 'public.is_admin()', 'public.is_office()', `public.${split.violation_key}`].sort();
  equal(Object.keys(split.reviewed_contracts ?? {}).sort(), splitKeys, 'stock split pins every authorization dependency');
  const splitRow = { violation_key: split.violation_key };
  const splitCatalog = Object.entries(split.reviewed_contracts).map(([function_key, contract_md5]) => ({ function_key, contract_md5 }));
  equal(subtractAllowlist(split.predicate, [splitRow], [split], splitCatalog), [], 'reviewed stock split contracts clear the flag');
  for (const pin of splitCatalog) {
    equal(subtractAllowlist(split.predicate, [splitRow], [split], splitCatalog.filter((item) => item.function_key !== pin.function_key)), [splitRow], `missing ${pin.function_key} fails closed`);
    equal(subtractAllowlist(split.predicate, [splitRow], [split], splitCatalog.map((item) => item.function_key === pin.function_key ? { ...item, contract_md5: 'f'.repeat(32) } : item)), [splitRow], `changed ${pin.function_key} fails closed`);
  }
  // 20 after 20261019200000 retired the complete_job exemption: its batch-3a wrapper no longer trips actor-forgery.
  // 21 after the 2026-10-19 reviewed apply_prepay_to_invoice keyless-branch exception (batch-1 wrapper).
  // 22 after the 2026-10-19 start_and_complete_delivery p_signed_by exception (20261019220000).
  // 23 after the 2026-10-20 reviewed get_gross_sales_report p_group_by exception (cost/margin wrapper, 20261019010000).
  // 22 after 20261019235000 (batch 3b): the cancel_delivery wrapper is no longer flagged by actor-forgery-fin-audit,
  //    so that exception was removed; its actor-forgery exception was re-reviewed and re-pinned to the wrapper + body.
  // 21 after the 2026-10-20 review: +2 save_job / save_field_app_invoice (cost/margin step-2 wrappers, 20261019230000),
  //    -3 create_application_record_from_blend_ticket / create_direct_order / create_rush_order, whose replay-binding
  //    wrappers refuse a forged actor up front and are no longer flagged, so their stale exceptions were removed.
  // 22 after 2026-10-28 (KNOWN_ISSUES KI-85): convert_quote_to_order keeps its current-live entry and gains a second,
  //    separately pinned entry for the candidate body of 20261027080400 (controlled rollout/rollback pair).
  // 23 after 2026-11-05 (20261107130000, PR #1486): apply_product_setup's insert wrapper passes p_performed_by to
  //    _apply_product_setup_update, which refuses a forged actor first.
  // 29 after 2026-11-06 (20261114200000, KI-10 batch 4d, PR #1528): +6 batch 4d wrappers whose nested pre-lookup block
  //    re-binds a shadowed v_actor := auth.uid() before ACTOR_MISMATCH (batch_approve/reject_blend_tickets,
  //    dismiss_watchdog_flag, save_blend_ticket_fields, save_field, save_field_crop_history).
  // 42 after 2026-11-06 (20261123110000, KI-10 batch 4e, PR #1558): +13 batch 4e wrappers (ten re-bind a shadowed
  //    v_actor before ACTOR_MISMATCH, two bulk-prepay wrappers raise PREPAY_BULK_APPLY_DISABLED first, and the keyless
  //    update_field_app_applied_info path forwards to its unchanged body, which refuses a forged actor first).
  // 44 after 2026-11-11 (20270104120000, Brand PR B-1a, PR #1808): complete_delivery and start_and_complete_delivery
  //    became pass-through wrappers over their renamed reviewed bodies, so p_performed_by is flagged beside p_signed_by.
  // 45 after 2026-11-19 (20270201100000, KI-119): get_sales_summary_report gains a candidate entry beside its live one
  //    (page access guard added first; prune the live one after the apply).
  // 48 after 2026-11-24: +2 for the two blend invoice predicates and +1 for the live PO variant.
  // 49 after 2026-11-24 (field FP-1): save_field gains a candidate entry beside its live one
  //    (its impl body is replaced; prune the live one after the apply).
  // 51 after 2026-12-02 (v0.2.2 re-keys): complete_delivery and start_and_complete_delivery's four entries move to the
  //    v0.2.2 signatures (p_record_completion_notice, 20270315140000) and create_direct_order_with_credit_notice gains one.
  // 52 after 2026-12-03 (20270416020000, #2836): create_direct_order_with_credit_notice gains a candidate entry for its
  //    p_salesman_id signature beside its live one (prune the live one after the apply).
  // 52 after 2026-12-10 (#3324): retire the obsolete sales wrapper exception. Keep all four #3097 field entries.
  // 53 after 2026-12-11 (#3324): individually review the new field-load filing wrapper.
  equal(actorEntries.length, 53, '53 reviewed actor contract sets');
  for (const name of ['complete_delivery', 'start_and_complete_delivery']) {
    const migrated = actorEntries.filter((entry) => entry.violation_key.startsWith(`${name}(`));
    equal(migrated.map((entry) => entry.suspect_param).sort(), ['p_performed_by', 'p_signed_by'], `${name} keeps one entry per flagged parameter`);
    check(migrated.every((entry) => entry.violation_key.endsWith('p_lines_seen jsonb, p_record_completion_notice boolean)')
      && Object.hasOwn(entry.reviewed_contracts, `public.${entry.violation_key}`)), `${name} entries are on the v0.2.2 signature and pin it`);
  }
  check(!allowlist.entries.some((entry) => entry.predicate === 'audit-log-completeness' &&
    entry.violation_key === 'financial_audit_log:actor-contract'), 'audit actor configuration drift must stay unallowlisted');
  const blendEntries = actorEntries.filter((entry) => entry.violation_key.startsWith('create_invoice_from_blend_ticket('));
  equal(blendEntries.map((entry) => entry.predicate).sort(), ['actor-forgery', 'actor-forgery-fin-audit'], 'blend invoice is independently reviewed for both predicates');
  for (const entry of blendEntries) {
    const row = { violation_key: entry.violation_key, suspect_param: 'p_created_by' };
    const catalog = Object.entries(entry.reviewed_contracts).map(([function_key, contract_md5]) => ({ function_key, contract_md5 }));
    const withoutAuditTrigger = catalog.filter((item) => item.function_key !== 'public._fill_audit_actor()');
    const changedAuditTrigger = catalog.map((item) => item.function_key === 'public._fill_audit_actor()'
      ? { ...item, contract_md5: '0'.repeat(32) } : item);
    equal(subtractAllowlist(entry.predicate, [row], [entry], catalog), [], 'reviewed blend invoice contracts clear their flag');
    equal(subtractAllowlist(entry.predicate, [row], [entry], withoutAuditTrigger), [row], 'a missing audit trigger function leaves the blend invoice flag visible');
    equal(subtractAllowlist(entry.predicate, [row], [entry], changedAuditTrigger), [row], 'a changed audit trigger function leaves the blend invoice flag visible');
  }
  const poEntries = actorEntries.filter((entry) => entry.violation_key.startsWith('save_purchase_order('));
  equal(poEntries.length, 2, 'purchase order has separately reviewed production and candidate wrappers');
  const poRow = { violation_key: poEntries[0].violation_key, suspect_param: 'p_performed_by' };
  const poWrapperKey = `public.${poRow.violation_key}`;
  check(poEntries[0].reviewed_contracts[poWrapperKey] !== poEntries[1].reviewed_contracts[poWrapperKey],
    'purchase-order entries use different wrapper contracts');
  for (const entry of poEntries) {
    const catalog = Object.entries(entry.reviewed_contracts).map(([function_key, contract_md5]) => ({ function_key, contract_md5 }));
    equal(subtractAllowlist('actor-forgery', [poRow], poEntries, catalog), [], 'each reviewed purchase-order variant clears its own flag');
  }
  const convertEntries = actorEntries.filter((entry) => entry.violation_key.startsWith('convert_quote_to_order('));
  equal(convertEntries.length, 2, 'convert_quote_to_order has exactly one current-live and one candidate contract set');
  const convertImplKey = Object.keys(convertEntries[0].reviewed_contracts).find((key) => key.startsWith('public._convert_quote_to_order_below_cost_impl_20260810('));
  const [liveConvertPin, candidateConvertPin] = convertEntries.map((entry) => entry.reviewed_contracts[convertImplKey]);
  check(liveConvertPin !== candidateConvertPin, 'the live and candidate convert delegate pins differ');
  equal(convertEntries.map((entry) => Object.keys(entry.reviewed_contracts).sort()), [Object.keys(convertEntries[0].reviewed_contracts).sort(), Object.keys(convertEntries[0].reviewed_contracts).sort()], 'both convert contract sets pin the same dependencies');
  for (const entry of convertEntries) {
    for (const key of Object.keys(entry.reviewed_contracts).filter((k) => k !== convertImplKey)) {
      equal(entry.reviewed_contracts[key], convertEntries[0].reviewed_contracts[key], `both convert entries pin the same ${key} contract`);
    }
  }
  // Exactly one of the two contract sets clears the row for a given live catalog, and neither clears a mixed one.
  {
    const row = { violation_key: convertEntries[0].violation_key, suspect_param: convertEntries[0].suspect_param };
    const catalogFor = (entry) => Object.entries(entry.reviewed_contracts).map(([function_key, contract_md5]) => ({ function_key, contract_md5 }));
    equal(subtractAllowlist('actor-forgery', [row], convertEntries, catalogFor(convertEntries[0])), [], 'the current-live body clears under its own entry');
    equal(subtractAllowlist('actor-forgery', [row], convertEntries, catalogFor(convertEntries[1])), [], 'the candidate body clears under its own entry');
    equal(subtractAllowlist('actor-forgery', [row], convertEntries, catalogFor(convertEntries[0]).map((item) => item.function_key === convertImplKey ? { ...item, contract_md5: '0'.repeat(32) } : item)).length, 1, 'a third (unreviewed) delegate body stays visible');
    equal(subtractAllowlist('actor-forgery', [row], convertEntries, catalogFor(convertEntries[1]).map((item) => item.function_key === 'auth.uid()' ? { ...item, contract_md5: '0'.repeat(32) } : item)).length, 1, 'the candidate delegate with a changed identity source stays visible');
  }
  for (const retired of ['create_direct_order(', 'create_rush_order(']) {
    check(!actorEntries.some((entry) => entry.violation_key.startsWith(retired)), `remove the retired ${retired}) exemption`);
  }
  for (const added of [
    'save_job(p_job_id uuid, p_job_payload jsonb, p_fields jsonb, p_chemicals jsonb, p_performed_by uuid, p_idempotency_key text)',
    'save_field_app_invoice(p_invoice_id uuid, p_invoice jsonb, p_locations jsonb, p_chemicals jsonb, p_performed_by uuid, p_application_service_id uuid, p_idempotency_key text)',
  ]) {
    const entry = actorEntries.find((candidate) => candidate.predicate === 'actor-forgery' && candidate.violation_key === added);
    check(entry?.suspect_param === 'p_performed_by', `${added}: reviewed cost/margin step-2 exception present on p_performed_by`);
  }
  // Each justification relies on these exact pins (wrapper, private body, inner writer, identity and role
  // helpers); dropping one would let a change on the unpinned path keep clearing the row. Since KI-10 batch 4a
  // (20261102180000) the step-2 wrapper is renamed _save_field_app_invoice_replay_impl_20261015 behind a new wrapper.
  const fieldArgs = '(p_invoice_id uuid, p_invoice jsonb, p_locations jsonb, p_chemicals jsonb, p_performed_by uuid, p_application_service_id uuid, p_idempotency_key text)';
  const jobArgs = '(p_job_id uuid, p_job_payload jsonb, p_fields jsonb, p_chemicals jsonb, p_performed_by uuid, p_idempotency_key text)';
  for (const [prefix, pins] of [
    ['save_field_app_invoice(', [`public.save_field_app_invoice${fieldArgs}`, `public._save_field_app_invoice_replay_impl_20261015${fieldArgs}`,
      `public._save_field_app_invoice_cost_step2_impl${fieldArgs}`,
      `public._save_field_app_invoice_impl_20260714${fieldArgs}`, 'auth.uid()', 'public.is_admin()', 'public.is_sales_rep()']],
    ['create_application_record_from_blend_ticket(', [
      'auth.uid()',
      'public._bind_replay_receipt_20261015(p_key text, p_operation text, p_fingerprint text)',
      'public._create_app_record_from_bt_replay_impl_20261015(p_blend_ticket_id uuid, p_performed_by uuid, p_idempotency_key text)',
      'public._replay_fingerprint_20261015(p_request jsonb)',
      'public.check_idempotency(p_key text, p_operation text)',
      'public.check_idempotency_intent(p_key text, p_operation text, p_actor uuid, p_fingerprint text)',
      'public.create_application_record_from_blend_ticket(p_blend_ticket_id uuid, p_performed_by uuid, p_idempotency_key text)',
      'public.is_admin()',
      'public.is_sales_rep()',
      'public.save_idempotency(p_key text, p_operation text, p_result jsonb)',
    ]],
    ['save_job(', [`public.save_job${jobArgs}`, `public._save_job_cost_step2_impl${jobArgs}`,
      `public._save_job_cost_step2_batch_impl${jobArgs}`, 'auth.uid()', 'public.is_admin()',
      'public._field_batch_stock_path()',
      'public._cost_step2_job_chemicals(p_job_id uuid, p_chemicals jsonb, p_stock_path text)',
      'public.check_idempotency_intent(p_key text, p_operation text, p_actor uuid, p_fingerprint text)']],
  ]) {
    const entry = actorEntries.find((candidate) => candidate.violation_key.startsWith(prefix));
    equal(Object.keys(entry.reviewed_contracts).sort(), [...pins].sort(), `${prefix}) pins exactly the contracts its justification relies on`);
  }
  check(!actorEntries.some((entry) => entry.predicate === 'actor-forgery-fin-audit' && entry.violation_key.startsWith('cancel_delivery(')), 'remove the retired fin-audit cancel_delivery exemption');
  check(!actorEntries.some((entry) => entry.violation_key.startsWith('complete_job(')), 'remove the retired complete_job exemption');
  check(!actorEntries.some((entry) => entry.violation_key.startsWith('transfer_job_to_invoice(')), 'remove unused identity-only exemption');
  const cancelPurchaseOrder = actorEntries.find((entry) => entry.violation_key.startsWith('cancel_purchase_order('));
  for (const helper of ['public.is_admin()', 'public.is_sales_rep()']) {
    check(Object.hasOwn(cancelPurchaseOrder.reviewed_contracts, helper), `cancel_purchase_order must pin its ${helper} role gate`);
  }
  for (const entry of actorEntries) {
    const row = { violation_key: entry.violation_key, suspect_param: entry.suspect_param };
    check(typeof entry.suspect_param === 'string' && entry.suspect_param.length > 0, `${entry.violation_key}: exact parameter required`);
    check(entry.reviewed_contracts && Object.hasOwn(entry.reviewed_contracts, `public.${entry.violation_key}`), 'public definition pin required');
    check(Object.hasOwn(entry.reviewed_contracts, 'auth.uid()'), 'identity-source definition pin required');
    const catalog = Object.entries(entry.reviewed_contracts).map(([function_key, contract_md5]) => ({ function_key, contract_md5 }));
    equal(subtractAllowlist(entry.predicate, [row], [entry], catalog), [], 'reviewed row/contract matches');
    equal(subtractAllowlist(entry.predicate, [{ ...row, suspect_param: 'p_unreviewed_actor' }], [entry], catalog).length, 1, 'different parameter remains visible');
    equal(subtractAllowlist(entry.predicate, [row], [entry]).length, 1, 'missing live metadata fails closed');
    equal(subtractAllowlist(entry.predicate, [row], [{ ...entry, reviewed_contracts: {} }], catalog).length, 1, 'empty reviewed metadata fails closed');
    equal(subtractAllowlist(entry.predicate, [row], [{ ...entry, reviewed_contracts: null }], catalog).length, 1, 'null reviewed metadata fails closed');
    equal(subtractAllowlist(entry.predicate, [row], [{ ...entry, reviewed_contracts: [] }], catalog).length, 1, 'malformed reviewed metadata fails closed');
    equal(subtractAllowlist(entry.predicate, [row], [{ predicate: entry.predicate, violation_key: entry.violation_key }], catalog).length, 1, 'actor entry cannot fall back to identity-only matching');
    equal(subtractAllowlist(entry.predicate, [row], [entry], [...catalog, catalog[0]]).length, 1, 'duplicate catalog identity fails closed');
    for (const pin of catalog) {
      check(/^[a-f0-9]{32}$/.test(pin.contract_md5), 'every reviewed contract is a database-side digest');
      equal(subtractAllowlist(entry.predicate, [row], [entry], catalog.filter((item) => item.function_key !== pin.function_key)).length, 1, 'each missing dependency fails closed');
      const changed = catalog.map((item) => item.function_key === pin.function_key ? { ...item, contract_md5: '0'.repeat(32) } : item);
      equal(subtractAllowlist(entry.predicate, [row], [entry], changed).length, 1, 'each changed public/helper contract fails closed');
    }
  }

  const delivery = actorEntries.find((entry) => entry.violation_key.startsWith('complete_delivery('));
  const deliveryCatalog = Object.entries(delivery.reviewed_contracts).map(([function_key, contract_md5]) => ({ function_key, contract_md5 }));
  const signed = { violation_key: delivery.violation_key, suspect_param: 'p_signed_by' };
  const forged = { violation_key: delivery.violation_key, suspect_param: 'p_performed_by' };
  equal(subtractAllowlist(delivery.predicate, [signed, forged], [delivery], deliveryCatalog), [forged], 'PR652 P1: signature-name exception must not clear actual actor parameter');

  const legacy = { predicate: 'fin-prepay-balance', violation_key: 'opaque-existing-baseline' };
  const roleEntry = {
    predicate: 'auth-bound-role-ungated', violation_key: delivery.violation_key,
    reviewed_contracts: delivery.reviewed_contracts,
  };
  const roleRow = { violation_key: roleEntry.violation_key };
  equal(subtractAllowlist(roleEntry.predicate, [roleRow], [roleEntry], deliveryCatalog), [],
    'a reviewed role-wrapper exception requires exact function and dependency contracts');
  equal(subtractAllowlist(roleEntry.predicate, [roleRow], [roleEntry]).length, 1,
    'a role-wrapper exception without live contracts fails closed');
  for (const pin of deliveryCatalog) {
    equal(subtractAllowlist(roleEntry.predicate, [roleRow], [roleEntry],
      deliveryCatalog.filter((item) => item.function_key !== pin.function_key)).length, 1,
    'a missing role-wrapper dependency fails closed');
    equal(subtractAllowlist(roleEntry.predicate, [roleRow], [roleEntry],
      deliveryCatalog.map((item) => item.function_key === pin.function_key ? { ...item, contract_md5: '0'.repeat(32) } : item)).length, 1,
    'a changed role-wrapper dependency fails closed');
  }
  equal(subtractAllowlist('actor-forgery', [signed], [{ ...roleEntry, predicate: 'actor-forgery' }], deliveryCatalog).length, 1,
    'contract-only role entries cannot waive actor parameter binding');
  const futureActor = { predicate: 'actor-forgery-inventory', violation_key: delivery.violation_key };
  equal(subtractAllowlist(futureActor.predicate, [signed], [futureActor], deliveryCatalog), [signed],
    'an actor-shaped detector row cannot fall back to identity-only matching under a new predicate name');
  equal(subtractAllowlist(legacy.predicate, [{ violation_key: legacy.violation_key }, { violation_key: 'new' }], [legacy]), [{ violation_key: 'new' }], 'unrelated non-actor baselines unchanged');
  // Callers filter the allowlist by predicate, but the binding must hold inside the matcher: a
  // caller that passes the WHOLE allowlist cannot let one predicate's reviewed exception clear
  // another predicate's row that happens to share the violation_key (CodeRabbit on #774).
  equal(subtractAllowlist('some-other-predicate', [{ violation_key: legacy.violation_key }], [legacy]),
    [{ violation_key: legacy.violation_key }], 'an unbound baseline cannot suppress a row adjudicated under a different predicate');
  equal(subtractAllowlist(delivery.predicate, [signed], [{ ...delivery, predicate: 'actor-forgery-fin-audit' }], deliveryCatalog),
    [signed], 'a fully reviewed actor exception is still bound to its own predicate');
  assert.throws(() => subtractAllowlist('actor-forgery', [{}], []), /violation_key/); assertions += 1;
  assert.throws(() => subtractAllowlist('', [{ violation_key: 'x' }], []), /predicate/); assertions += 1;
  assert.throws(() => subtractAllowlist(undefined, [{ violation_key: 'x' }], []), /predicate/); assertions += 1;
  const query = functionContractSql(["public.untrusted('); DELETE FROM profiles; --)"]);
  check(query.includes("'public.untrusted(''); DELETE FROM profiles; --)'"), 'catalog identities are escaped SQL data, not executable SQL');
  check(query.includes('pg_get_functiondef') && query.includes('has_function_privilege') && query.includes('pg_get_userbyid') && query.includes('aclexplode'), 'definition, owner, direct and effective ACL all participate');
  const wrapped = buildSweepQuery({ name: 'actor-forgery', sql: 'SELECT 1 AS violation_key;' }, [delivery]);
  check(wrapped.includes("'function_contracts'") && wrapped.includes("'rows'") && wrapped.startsWith('SELECT json_build_object('), 'one statement contains detector and required catalog metadata');

  // buildSweepQuery inlines the predicate into FROM (...), which only holds for a SINGLE SELECT.
  // Anything that still terminates a statement must be refused HERE, not pasted in to fail as a
  // syntax error against the live database. The scan has to ignore comments and quoted spans: 27 of
  // the 29 shipped predicates contain a semicolon inside explanatory `--` prose, so a bare
  // includes(';') would reject almost all of them. (CodeRabbit on PR #789.)
  check(hasStatementBreak('SELECT 1; SELECT 2') === true, 'a second statement is a statement break');
  check(hasStatementBreak('SELECT 1 AS a') === false, 'a lone SELECT is not');
  check(hasStatementBreak('-- policy on quote_versions; and more\nSELECT 1') === false,
    'a semicolon inside a line comment is prose, not a statement break');
  check(hasStatementBreak('/* a; b */ SELECT 1') === false, 'a semicolon inside a block comment is prose');
  check(hasStatementBreak("SELECT 'a; b' AS lit") === false, 'a semicolon inside a literal is data');
  check(hasStatementBreak('SELECT $q$a; b$q$ AS lit') === false, 'a semicolon inside a dollar-quote is data');
  check(hasStatementBreak('SELECT $q1$a; b$q1$ AS lit') === false, 'a dollar-quote tag may hold digits after its first character');
  check(hasStatementBreak('SELECT $$a; b$$ AS lit') === false, 'an empty dollar-quote tag still quotes');
  check(hasStatementBreak('SELECT $1; SELECT 2') === true, 'a positional parameter is not a dollar-quote tag');
  check(hasStatementBreak("SELECT E'a\\'; b' AS lit") === false, "an escaped quote inside E'...' does not close the literal");
  check(hasStatementBreak("SELECT e'a\\\\'; SELECT 2") === true, "an escaped backslash lets E'...' close, exposing the next statement");
  check(hasStatementBreak("SELECT 'a\\'; SELECT 2") === true, 'a plain literal does not honour backslash escapes');
  check(hasStatementBreak("SELECT some_e'a\\'; SELECT 2") === true, "an identifier ending in e is not an E-string prefix");

  // One requested-keys check shared by --adjudicate and the linked psql path. (CodeRabbit on #842.)
  const pinned = [{ reviewed_contracts: { 'public.f(uuid)': 'a'.repeat(32), 'auth.uid()': 'b'.repeat(32) } }];
  const refuses = (contracts) => {
    try { assertRequestedContracts('p', pinned, contracts); return false; } catch (e) { return e instanceof TypeError; }
  };
  check(!refuses([{ function_key: 'public.f(uuid)' }, { function_key: 'auth.uid()' }]), 'every requested key once is accepted');
  check(!refuses([{ function_key: 'auth.uid()' }]), 'a missing requested key stays legal (it fails closed later)');
  check(refuses([{ function_key: 'public.other()' }]), 'an unrequested key is refused');
  check(refuses([{ function_key: 'auth.uid()' }, { function_key: 'auth.uid()' }]), 'a repeated key is refused');
  check(refuses([{ function_key: 42 }]), 'a non-string key is refused');
  check(hasStatementBreak('SELECT "od;d" AS x') === false, 'a semicolon inside a quoted identifier is a name');
  assert.throws(
    () => buildSweepQuery({ name: 'actor-forgery', sql: 'CREATE OR REPLACE FUNCTION pg_temp.f() RETURNS int LANGUAGE sql AS $$SELECT 1$$; SELECT 1 AS violation_key;' }, [delivery]),
    /not a single SELECT/,
  ); assertions += 1;
  assert.throws(
    // The trailing-strip regex cannot reach a `;` followed by a comment, so this would be inlined.
    () => buildSweepQuery({ name: 'actor-forgery', sql: 'SELECT 1 AS violation_key;\n-- trailing note\n' }, [delivery]),
    /not a single SELECT/,
  ); assertions += 1;
  // A single statement is not enough: it must be a SELECT. VALUES (1) has no statement break yet
  // yields rows with no violation_key. (CodeRabbit on PR #790.)
  assert.throws(
    () => buildSweepQuery({ name: 'actor-forgery', sql: 'VALUES (1)' }, [delivery]),
    /must be a SELECT/,
  ); assertions += 1;
  assert.throws(
    () => buildSweepQuery({ name: 'actor-forgery', sql: 'TABLE pg_proc' }, [delivery]),
    /must be a SELECT/,
  ); assertions += 1;
  assert.doesNotThrow(
    () => buildSweepQuery({ name: 'actor-forgery', sql: '-- leading note\n/* and a block */\nWITH x AS (SELECT 1 AS violation_key) SELECT * FROM x' }, [delivery]),
    'a WITH prelude behind comments is accepted',
  ); assertions += 1;
  check(stripLeadingComments('-- a\n/* b */ SELECT 1').startsWith('SELECT'), 'leading comments are skipped when reading the first keyword');

  // The RUNNER must report a refused predicate as an invalid-input error (exit 2), not crash with an
  // uncaught TypeError. Run from a COPY of this directory so the repo's predicates/ stays untouched —
  // a stray file there would break the fingerprint and sweep gates. (CodeRabbit on PR #791.)
  {
    // Same relative layout as the repo: allowlist-match.mjs imports the sweep envelope from the
    // live-data guard two directories up.
    const fakeDir = path.join(scratch, 'scripts', 'db-invariant-sweeps');
    const fakePredicates = path.join(fakeDir, 'predicates');
    const fakeHooks = path.join(scratch, '.claude', 'hooks');
    mkdirSync(fakePredicates, { recursive: true });
    mkdirSync(fakeHooks, { recursive: true });
    for (const f of ['run-sweeps.mjs', 'allowlist-match.mjs', 'allowlist.json']) {
      copyFileSync(path.join(root, 'scripts/db-invariant-sweeps', f), path.join(fakeDir, f));
    }
    copyFileSync(path.join(root, '.claude/hooks/live-testdata-lib.mjs'), path.join(fakeHooks, 'live-testdata-lib.mjs'));
    writeFileSync(path.join(fakePredicates, 'bad-shape.sql'), 'VALUES (1)\n');
    const bad = spawnSync(
      process.execPath,
      [path.join(fakeDir, 'run-sweeps.mjs'), '--only', 'bad-shape'],
      // No connection secret is read, printed or needed: the refusal happens before any psql call.
      { cwd: root, env: { ...process.env, SUPABASE_DB_URL: '', DB_SWEEPS_REQUIRE_LIVE: '' }, encoding: 'utf8' },
    );
    check(bad.status === 2, `a refused predicate exits 2, got ${bad.status}`);
    check(/Invalid predicate bad-shape/.test(`${bad.stderr}${bad.stdout}`), 'the refusal names the predicate');
    check(!/TypeError/.test(`${bad.stderr}`), 'the refusal is a reported error, not an uncaught throw');
  }

  // Every predicate actually shipped must still build, or this guard is too strict to live with.
  {
    const predicateDir = path.join(root, 'scripts/db-invariant-sweeps/predicates');
    const shipped = readdirSync(predicateDir).filter((f) => f.endsWith('.sql')).sort();
    check(shipped.length >= 29, 'the predicate directory was found');
    for (const file of shipped) {
      const sql = readFileSync(path.join(predicateDir, file), 'utf8');
      assert.doesNotThrow(
        () => buildSweepQuery({ name: file.replace(/\.sql$/, ''), sql }, []),
        `shipped predicate ${file} must still wrap`,
      );
      assertions += 1;
    }
  }

  const capture = path.join(scratch, 'captured.json');
  // Force captured/print modes without reading, printing, or using any connection secret.
  const env = { ...process.env, SUPABASE_DB_URL: '', DB_SWEEPS_REQUIRE_LIVE: '' };
  const runner = path.join(root, 'scripts/db-invariant-sweeps/run-sweeps.mjs');
  const run = (extra = []) => spawnSync(process.execPath, [runner, '--adjudicate', capture, '--only', 'actor-forgery', ...extra], { cwd: root, env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  const packet = { predicate: 'actor-forgery', rows: [signed], function_contracts: deliveryCatalog };
  writeFileSync(capture, JSON.stringify([packet]));
  let result = run();
  equal(result.status, 0, result.stderr);
  equal(JSON.parse(result.stdout).execution, 'captured-results-only', 'capture adjudication is not linked-live certification');
  // The real allowlist now reviews complete_delivery's p_performed_by too (B-1a wrapper, 2026-11-11), so the CLI
  // fixtures use a parameter that has no reviewed entry: the matcher must still bind each exception to its parameter.
  const unreviewed = { violation_key: delivery.violation_key, suspect_param: 'p_issue_notes' };
  writeFileSync(capture, JSON.stringify([{ ...packet, rows: [signed, unreviewed] }]));
  result = run();
  equal(result.status, 1, 'real actor-param row fails the actual CLI');
  equal(JSON.parse(result.stdout).summary[0].violations, [unreviewed], 'CLI uses same parameter-bound matcher');
  const largeRows = Array.from({ length: 5000 }, (_, index) => ({ ...unreviewed, fixture_index: index }));
  writeFileSync(capture, JSON.stringify([{ ...packet, rows: largeRows }]));
  result = run();
  equal(result.status, 1, 'large unallowlisted capture retains failure exit code');
  equal(JSON.parse(result.stdout).summary[0].violations, largeRows, 'piped adjudication flushes the complete JSON without falling through into live/print mode');
  writeFileSync(capture, JSON.stringify([{ ...packet, function_contracts: [] }]));
  equal(run().status, 1, 'missing live contracts fail actual CLI');
  // An OMITTED key is a packet from the wrong or an older query, not an empty catalog. With no rows
  // it would otherwise adjudicate PASS on metadata that was never read (CodeRabbit on #774).
  const withoutContracts = { predicate: packet.predicate, rows: packet.rows };
  writeFileSync(capture, JSON.stringify([withoutContracts]));
  equal(run().status, 2, 'a packet omitting function_contracts is an error, never a pass');
  writeFileSync(capture, JSON.stringify([{ ...withoutContracts, rows: [] }]));
  equal(run().status, 2, 'and still an error when it carries no rows at all');
  // The capture must match THIS allowlist's wrapped query: an unrequested or repeated contract key
  // is a different, stale, or hand-edited capture (CodeRabbit on #829).
  writeFileSync(capture, JSON.stringify([{ ...packet, function_contracts: [...deliveryCatalog, { function_key: 'public.unrequested_fn()', contract_md5: 'a'.repeat(32) }] }]));
  equal(run().status, 2, 'an unrequested contract key is an invalid capture');
  writeFileSync(capture, JSON.stringify([{ ...packet, function_contracts: [...deliveryCatalog, deliveryCatalog[0]] }]));
  equal(run().status, 2, 'a repeated contract key is an invalid capture');
  writeFileSync(capture, JSON.stringify([{ ...packet, function_contracts: deliveryCatalog.slice(1) }]));
  equal(run().status, 1, 'a missing contract key is legal input and fails closed as a violation');
  writeFileSync(capture, JSON.stringify([{ ...packet, rows: [{}] }]));
  equal(run().status, 2, 'invalid row contract is an error, never green');
  writeFileSync(capture, JSON.stringify([]));
  equal(run().status, 2, 'missing selected predicate is not an empty successful sweep');
  writeFileSync(capture, JSON.stringify([packet, packet]));
  equal(run().status, 2, 'duplicate packet is not success');
  writeFileSync(capture, JSON.stringify([{ ...packet, predicate: 'unknown' }]));
  equal(run().status, 2, 'unknown predicate is an error');
  writeFileSync(capture, JSON.stringify([packet]));
  equal(run(['--strict']).status, 2, 'captured JSON cannot satisfy strict linked-live execution');
  const printed = spawnSync(process.execPath, [runner, '--only', 'actor-forgery'], { cwd: root, env, encoding: 'utf8' });
  equal(printed.status, 0, printed.stderr);
  check(printed.stdout.includes('--adjudicate') && printed.stdout.includes('key-only comparison is NOT sufficient') && printed.stdout.includes("'function_contracts'"), 'MCP instructions preserve the exact matcher/metadata contract');
  // Every block the full print-mode run emits must be sendable EXACTLY as printed: the guard allows
  // a wrapped query only when it ends at `AS sweep_result;`, so nothing (e.g. the exception-key notes)
  // may follow the query inside its block (Codex connector on #881). A block runs from its banner's
  // closing `└───` line to the next banner or the closing note; predicates may contain blank lines.
  const full = spawnSync(process.execPath, [runner], { cwd: root, env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  equal(full.status, 0, full.stderr);
  const blocks = full.stdout.replace(/\r\n?/g, '\n').split(/^└─+\n/m).slice(1)
    .map((rest) => rest.split(/\n┌─ PREDICATE|\nClaude: after running/)[0].replace(/\s+$/, ''));
  const predicateCount = readdirSync(path.join(root, 'scripts/db-invariant-sweeps/predicates')).filter((f) => f.endsWith('.sql')).length;
  equal(blocks.length, predicateCount, 'one printed block per predicate');
  for (const block of blocks) {
    equal(classifySql(block), { block: false, kind: 'known-sweep-query' }, `printed block is allowed exactly as printed: ${block.slice(0, 80)}`);
  }
  console.log(`ACTOR_ALLOWLIST_MATCH_PASS ${assertions} assertions; actual CLI mutation refusals observed`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
