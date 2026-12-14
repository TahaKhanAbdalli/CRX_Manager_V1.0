import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STATE_FOLDER } from '../target.mjs';
import { localSql } from './local-db';

// #3296: the applicator phone test's invented rows, found by the tags it names them with (AP-1A2B3C, "Phone Test ... 1A2B3C").
// Loaded jobs cannot be deleted through the app by design, so this local-only cleanup runs as the database owner with
// triggers off (session_replication_role = replica) and removes child rows first. It also sweeps rows a killed run left.
const TAG = '[0-9A-F]{6}';

export function removeApplicatorPhoneTestRows(): number {
  return Number(localSql(`BEGIN; SET LOCAL session_replication_role = replica;
    CREATE TEMP TABLE ap_customers ON COMMIT DROP AS SELECT id FROM public.customers WHERE farm_name ~ '^Phone Test Farm ${TAG} \\(invented\\)$';
    -- Only the invented farms' jobs, so a real local job that happens to be numbered AP-xxxxxx is never touched.
    CREATE TEMP TABLE ap_jobs ON COMMIT DROP AS SELECT id FROM public.jobs
      WHERE job_number ~ '^AP-${TAG}$' AND customer_id IN (SELECT id FROM ap_customers);
    CREATE TEMP TABLE ap_products ON COMMIT DROP AS SELECT id FROM public.products WHERE product_name ~ '^Phone Test Product ${TAG}$';
    CREATE TEMP TABLE ap_crews ON COMMIT DROP AS SELECT id FROM public.ground_crews WHERE name ~ '^Phone Test Crew ${TAG}$';
    -- Only tanks used by nothing but the test's jobs: a tank shared with another local job stays, losing only the test's link.
    CREATE TEMP TABLE ap_loads ON COMMIT DROP AS SELECT load_id AS id FROM public.field_load_jobs WHERE job_id IN (SELECT id FROM ap_jobs)
      AND load_id NOT IN (SELECT load_id FROM public.field_load_jobs WHERE job_id NOT IN (SELECT id FROM ap_jobs));
    -- Only rigs the test's jobs drive, so a local rig that happens to share the name pattern is never touched (Luna).
    CREATE TEMP TABLE ap_vehicles ON COMMIT DROP AS SELECT id FROM public.vehicles WHERE vehicle_name ~ '^Phone Test Rig ${TAG}$'
      AND id IN (SELECT vehicle_id FROM public.jobs WHERE id IN (SELECT id FROM ap_jobs))
      AND id NOT IN (SELECT vehicle_id FROM public.jobs WHERE vehicle_id IS NOT NULL AND id NOT IN (SELECT id FROM ap_jobs))
      AND id NOT IN (SELECT vehicle_id FROM public.field_loads WHERE id NOT IN (SELECT id FROM ap_loads));
    CREATE TEMP TABLE ap_records ON COMMIT DROP AS SELECT id FROM public.job_applied_records WHERE job_id IN (SELECT id FROM ap_jobs);
    DELETE FROM public.idempotency_keys k USING ap_jobs j WHERE k.result::text LIKE '%' || j.id::text || '%';
    DELETE FROM public.field_work_pass_receipts r USING ap_jobs j WHERE r.result::text LIKE '%' || j.id::text || '%';
    DELETE FROM public.job_applied_record_crew WHERE application_record_id IN (SELECT id FROM ap_records);
    DELETE FROM public.job_applied_record_segments WHERE record_field_id IN
      (SELECT id FROM public.job_applied_record_fields WHERE application_record_id IN (SELECT id FROM ap_records));
    DELETE FROM public.job_applied_record_fields WHERE application_record_id IN (SELECT id FROM ap_records);
    DELETE FROM public.job_applied_records WHERE id IN (SELECT id FROM ap_records);
    DELETE FROM public.inventory_transactions WHERE job_id IN (SELECT id FROM ap_jobs) OR field_load_id IN (SELECT id FROM ap_loads)
      OR product_id IN (SELECT id FROM ap_products);
    DELETE FROM public.inventory_holds WHERE customer_id IN (SELECT id FROM ap_customers) OR product_id IN (SELECT id FROM ap_products);
    DELETE FROM public.field_load_inputs WHERE load_id IN (SELECT id FROM ap_loads);
    DELETE FROM public.field_load_jobs WHERE load_id IN (SELECT id FROM ap_loads) OR job_id IN (SELECT id FROM ap_jobs);
    DELETE FROM public.field_load_revisions WHERE load_id IN (SELECT id FROM ap_loads);
    DELETE FROM public.field_loads WHERE id IN (SELECT id FROM ap_loads);
    DELETE FROM public.job_epa_sprayed WHERE job_id IN (SELECT id FROM ap_jobs);
    DELETE FROM public.job_product_epa WHERE job_id IN (SELECT id FROM ap_jobs);
    DELETE FROM public.field_job_price_snapshots WHERE job_id IN (SELECT id FROM ap_jobs);
    DELETE FROM public.job_chemicals WHERE job_id IN (SELECT id FROM ap_jobs);
    DELETE FROM public.job_fields WHERE job_id IN (SELECT id FROM ap_jobs);
    DELETE FROM public.jobs WHERE id IN (SELECT id FROM ap_jobs);
    DELETE FROM public.inventory WHERE product_id IN (SELECT id FROM ap_products);
    DELETE FROM public.products WHERE id IN (SELECT id FROM ap_products);
    DELETE FROM public.ground_crew_members WHERE crew_id IN (SELECT id FROM ap_crews);
    DELETE FROM public.ground_crews WHERE id IN (SELECT id FROM ap_crews);
    DELETE FROM public.vehicles WHERE id IN (SELECT id FROM ap_vehicles);
    DELETE FROM public.restricted_use_state_prompts WHERE field_key ~ '^cert_${TAG}$' AND label ~ '^Certification ${TAG}$';
    DELETE FROM public.fields WHERE field_name ~ '^Phone Test Field ${TAG}$' AND customer_id IN (SELECT id FROM ap_customers);
    DELETE FROM public.customers WHERE id IN (SELECT id FROM ap_customers);
    SELECT count(*) FROM ap_jobs;
    COMMIT;`));
}

/** The test plays the applicator with the local admin login; this puts the admin role back. */
export function restoreLocalAdmin(email: string): void {
  localSql(`BEGIN; SET LOCAL session_replication_role = replica;
    UPDATE public.profiles SET role = 'admin' WHERE email = '${email.replaceAll("'", "''")}' AND role = 'applicator'; COMMIT;`);
}

// The batch switch's value before the test turned it on, kept on disk so a recovery after a killed run puts back that
// value rather than assuming off.
const switchFile = join(fileURLToPath(new URL('..', import.meta.url)), STATE_FOLDER, 'applicator-phone-switch-before.txt');

export function rememberBatchSwitch(value: string): void {
  if (!existsSync(switchFile)) writeFileSync(switchFile, value);
}

/** The value to put back, or null when no interrupted run left one (then the switch is left as it is). */
export function batchSwitchBefore(): string | null {
  if (!existsSync(switchFile)) return null;
  return readFileSync(switchFile, 'utf8').trim() === 'true' ? 'true' : 'false';
}

export function forgetBatchSwitch(): void {
  rmSync(switchFile, { force: true });
}
