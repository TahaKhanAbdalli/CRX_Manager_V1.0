// Mixer tablet data layer: reads and writes only through the field-load database functions
// (20270413210000_field_loads_and_stock, get_mixable_jobs re-emitted by 20270417120000_field_work_entries).
// shortcut: these RPCs are not in the generated Database types yet (types come from staging later); upgrade to
// typed rpc calls once src/types/supabase.ts is regenerated from staging.
import { assertRpcResult, supabase, supabaseUntyped } from '../../lib/db';
import { fetchAllRows } from '../../lib/pagedRead';

export type LeftoverDisposition = 'ran_dry' | 'carried' | 'to_tote' | 'none';

export interface MixInput {
  product_id: string;
  product_name: string;
  rate_per_acre: number | null;
  rate_unit: string | null;
  amount: number;
  unit: string;
  source_label: string | null;
  customer_supplied: boolean;
  warehouse: string | null;
  warehouse_id?: string | null;
  originating_job_id?: string | null;
  originating_job_chemical_id?: string | null;
  substitute_for?: string | null;
  conversion_missing?: boolean;
}

export interface LoadRevision {
  revision_id: string;
  revision_number: number;
  kind: 'confirm' | 'add' | 'correct';
  reason: string | null;
  created_at: string;
  inputs: MixInput[];
}

export interface FieldLoad {
  load_id: string;
  vehicle_id: string;
  vehicle_name: string;
  mixed_by_name: string;
  confirmed_at: string;
  finished_gallons: number;
  water_gallons: number;
  carried_in_gallons: number;
  leftover_gallons: number | null;
  leftover_disposition: LeftoverDisposition | null;
  current_revision_id: string;
  requires_review: boolean;
  review_flags: string[];
  jobs: { job_id: string; job_number: string; customer_name: string; field_names: string[] }[];
  revisions: LoadRevision[];
  carried_in_mix: MixInput[];
}

export interface MixableJob {
  job_id: string;
  job_number: string;
  customer_name: string;
  field_names: string[];
  rig_id: string | null;
  rig_name: string | null;
  planned_acres: number;
  acres_sprayed_to_date: number;
  acres_left: number;
  latest_mix: MixInput[];
  rig_last_load: FieldLoad | null;
  carried_leftover_gallons: number | null;
}

/** One planned product line of a job, from get_mixable_job_recipe (no price or cost). */
export interface RecipeLine {
  id: string;
  job_id: string;
  product_id: string;
  product_name: string;
  rate_per_acre: number | null;
  rate_unit: string | null;
  /** The line's own quantity unit; the tank row's unit when the line has no rate unit (mr-h). */
  unit: string | null;
  warehouse: string | null;
  source_label: string | null;
  customer_supplied: boolean;
  /** When the office last saved this line (20270422230000); missing before that change, which starts a fresh tank. */
  saved_at: string | null;
}

export interface Choice { id: string; name: string }

/** What the mixer sends for one product in the tank. Source is never sent: the database derives it from the line. */
export interface LoadInputRequest {
  product_id: string;
  amount: number;
  unit: string;
  job_id?: string;
  job_chemical_id?: string;
  substitute_for?: string;
  rate_per_acre?: number;
  rate_unit?: string;
  warehouse_id?: string;
}

export interface ConfirmLoadRequest {
  loadId: string;
  vehicleId: string;
  mixedByName: string;
  finishedGallons: number;
  waterGallons: number;
  leftoverGallons: number | null;
  leftoverDisposition: LeftoverDisposition | null;
  jobIds: string[];
  inputs: LoadInputRequest[];
}

export async function loadMixableJobs(): Promise<MixableJob[]> {
  const { data, error } = await supabaseUntyped.rpc('get_mixable_jobs');
  if (error) throw error;
  return assertRpcResult<MixableJob[]>(data, 'get_mixable_jobs');
}

export async function loadFieldLoad(loadId: string): Promise<FieldLoad> {
  const { data, error } = await supabaseUntyped.rpc('get_field_load', { p_load_id: loadId });
  if (error) throw error;
  return assertRpcResult<FieldLoad>(data, 'get_field_load');
}

export interface JobLoadSummary { load_id: string; confirmed_at: string }

/** Loads on one job, newest first (the database lists oldest first). Office or the job's own crew only; the database refuses anyone else. */
export async function loadJobLoads(jobId: string): Promise<JobLoadSummary[]> {
  const { data, error } = await supabaseUntyped.rpc('get_job_field_loads', { p_job_id: jobId });
  if (error) throw error;
  const loads = assertRpcResult<JobLoadSummary[]>(data, 'get_job_field_loads');
  return loads.map(({ load_id, confirmed_at }) => ({ load_id, confirmed_at })).reverse();
}

interface MixableRecipeRow {
  job_chemical_id: string; job_id: string; product_id: string; product_name: string | null; rate_per_acre: number | null;
  rate_unit: string | null; unit?: string | null; warehouse: string | null; source_label: string | null; customer_supplied: boolean | null;
  saved_at?: string | null;
}

/**
 * The planned lines of open batch jobs, one get_mixable_job_recipe call per job (20270417200000). Any mixer the job
 * list shows may read them, not only the job's own crew; the database refuses a closed job with JOB_NOT_MIXABLE.
 */
export async function loadRecipe(jobIds: string[]): Promise<RecipeLine[]> {
  const perJob = await Promise.all([...new Set(jobIds)].map(async (jobId) => {
    const { data, error } = await supabaseUntyped.rpc('get_mixable_job_recipe', { p_job_id: jobId });
    if (error) throw error;
    return assertRpcResult<MixableRecipeRow[]>(data, 'get_mixable_job_recipe');
  }));
  return perJob.flat().map((row) => ({
    id: row.job_chemical_id,
    job_id: row.job_id,
    product_id: row.product_id,
    product_name: row.product_name ?? 'Product',
    rate_per_acre: row.rate_per_acre,
    rate_unit: row.rate_unit,
    unit: row.unit ?? null,
    warehouse: row.warehouse,
    source_label: row.source_label,
    customer_supplied: row.customer_supplied === true,
    saved_at: row.saved_at ?? null,
  }));
}

export async function loadProducts(): Promise<Choice[]> {
  // Read whole, page by page: one request stops silently at the server's row cap (Codex App P2).
  const { data, error } = await fetchAllRows((from, to) => supabase
    .from('products').select('id, product_name', { count: 'exact' }).eq('is_active', true)
    .order('product_name').order('id').range(from, to));
  if (error) throw error;
  return (data ?? []).map((row) => ({ id: row.id, name: row.product_name }));
}

export async function loadRigs(): Promise<Choice[]> {
  const { data, error } = await supabase.from('vehicles').select('id, vehicle_name').eq('status', 'active').order('vehicle_name');
  if (error) throw error;
  return (data ?? []).map((row) => ({ id: row.id, name: row.vehicle_name }));
}

export async function loadWarehouses(): Promise<Choice[]> {
  const { data, error } = await supabase.from('warehouses').select('id, name').eq('is_active', true).order('name');
  if (error) throw error;
  return (data ?? []).map((row) => ({ id: row.id, name: row.name }));
}

/**
 * Who can be named as the mixer: active crew members on active crews, plus active applicators (the rule the database
 * checks). An applicator login reads only its own profile, so it sees the crew names plus itself; the office sees all.
 */
export async function loadMixerNames(): Promise<string[]> {
  const [crew, applicators] = await Promise.all([
    supabaseUntyped.from('ground_crew_members').select('name, ground_crews!inner(is_active)').eq('is_active', true).eq('ground_crews.is_active', true),
    supabase.from('profiles').select('full_name').eq('role', 'applicator').eq('is_active', true),
  ]);
  if (crew.error) throw crew.error;
  if (applicators.error) throw applicators.error;
  const names = [
    ...((crew.data ?? []) as { name: string | null }[]).map((row) => row.name),
    ...(applicators.data ?? []).map((row) => row.full_name),
  ].map((name) => name?.trim() ?? '').filter(Boolean);
  return [...new Set(names)].sort((a, b) => a.localeCompare(b));
}

export async function confirmLoad(request: ConfirmLoadRequest, idempotencyKey: string): Promise<FieldLoad> {
  const { data, error } = await supabaseUntyped.rpc('confirm_field_load', {
    p_load_id: request.loadId,
    p_vehicle_id: request.vehicleId,
    p_mixed_by_name: request.mixedByName,
    p_finished_gallons: request.finishedGallons,
    p_water_gallons: request.waterGallons,
    p_leftover_gallons: request.leftoverGallons,
    p_leftover_disposition: request.leftoverDisposition,
    p_job_ids: request.jobIds,
    p_inputs: request.inputs,
    p_idempotency_key: idempotencyKey,
  });
  if (error) throw error;
  return assertRpcResult<FieldLoad>(data, 'confirm_field_load');
}

export async function correctLoad(
  loadId: string, expectedRevisionId: string, reason: string, inputs: LoadInputRequest[], idempotencyKey: string,
): Promise<FieldLoad> {
  const { data, error } = await supabaseUntyped.rpc('correct_field_load', {
    p_load_id: loadId,
    p_expected_revision_id: expectedRevisionId,
    p_reason: reason,
    p_inputs: inputs,
    p_idempotency_key: idempotencyKey,
  });
  if (error) throw error;
  return assertRpcResult<FieldLoad>(data, 'correct_field_load');
}

export async function recordLeftover(
  loadId: string, expectedRevisionId: string, gallons: number, disposition: LeftoverDisposition, idempotencyKey: string,
): Promise<unknown> {
  const { data, error } = await supabaseUntyped.rpc('record_field_load_leftover', {
    p_load_id: loadId,
    p_expected_revision_id: expectedRevisionId,
    p_leftover_gallons: gallons,
    p_disposition: disposition,
    p_idempotency_key: idempotencyKey,
  });
  if (error) throw error;
  return assertRpcResult<unknown>(data, 'record_field_load_leftover');
}

// The database's refusal codes, said plainly. A message the database already wrote for people (after the code)
// is shown as is; a bare code falls back to this list.
const REFUSALS: Record<string, string | { mixer: string; tankSize: string }> = {
  INSUFFICIENT_ROLE: 'Your login cannot mix loads. Ask the office.',
  AUTH_REQUIRED: 'You are signed out. Sign in again.',
  FIELD_LOAD_JOB_NOT_OPEN_BATCH: 'A job on this load is no longer open for mixing. Refresh the job list.',
  FIELD_LOAD_ALREADY_INVOICED: {
    mixer: 'A job on this load is already billed, so the load cannot change.',
    tankSize: "A job on this tank is already billed, so its size can't be checked here. Ask the office.",
  },
  FIELD_LOAD_RIG_INVALID: 'Pick an active rig.',
  FIELD_LOAD_MIXER_INVALID: 'Pick the mixer from the name list.',
  FIELD_LOAD_WATER_INVALID: 'Water cannot be more than the finished gallons.',
  FIELD_LOAD_GALLONS_INVALID: 'Enter the finished and water gallons as numbers.',
  FIELD_LOAD_REQUEST_INVALID: 'Pick a rig, the mixer, at least one job, and enter finished and water gallons.',
  FIELD_LOAD_INPUT_AMOUNT_INVALID: 'Every product needs an amount above zero.',
  FIELD_LOAD_LEFTOVER_INVALID: 'Pick what happened to the leftover and enter its gallons.',
  LEFTOVER_NONE_REQUIRES_DRY_LOAD: '"None" is only for a dry load with no water. Pick ran dry, carried or to tote.',
  RAN_DRY_REQUIRES_ZERO_GALLONS: 'Ran dry means 0 gallons left.',
  LEFTOVER_GALLONS_REQUIRED: 'Enter how many gallons were left.',
  FIELD_LOAD_NOT_IN_APPLICATOR_SCOPE: {
    mixer: 'You can only change a load you confirmed or one on your own job. Ask the office.',
    tankSize: "Your login can't check this tank's size. Ask the office.",
  },
  IDEMPOTENCY_INTENT_MISMATCH: 'Your earlier save may still be going through. Go back to the job list and open the latest load for the job.',
  IDEMPOTENCY_ARGUMENT_MISMATCH: 'Your earlier save may still be going through. Go back to the job list and open the latest load for the job.',
  FIELD_LOAD_NOT_FOUND: {
    mixer: 'That load was not found. Refresh the job list.',
    tankSize: "This tank couldn't be found, so its size can't be checked. Ask the office.",
  },
  FIELD_LOAD_WAREHOUSE_INVALID: 'Pick an active warehouse for every product.',
  FIELD_LOAD_PRODUCT_NOT_FOUND: 'A product on this load was not found. Pick it again.',
  FIELD_LOAD_DUPLICATE_INPUT: 'A product is listed twice from the same line and warehouse. Combine them into one row.',
  FIELD_LOAD_INPUTS_INVALID: 'Add at least one product.',
  FIELD_LOAD_ID_REQUEST_MISMATCH: 'This load was already saved with different details. Refresh to see it.',
  FIELD_LOAD_CORRECTION_INVALID: 'Enter a reason and at least one product.',
  JOB_NOT_FOUND: 'That job was not found. Refresh the job list.',
  JOB_NOT_MIXABLE: 'A ticked job is no longer open for mixing. Refresh the job list.',
};

function parseRefusalMessage(raw: string) {
  return /^([A-Z][A-Z0-9_]+)(?::\s*(.*))?$/s.exec(raw.trim());
}

export function fieldLoadSizeRefusalMessage(error: unknown): string | null {
  const raw = (error as { message?: unknown } | null)?.message;
  if (typeof raw !== 'string') return null;
  const match = parseRefusalMessage(raw);
  const refusal = match ? REFUSALS[match[1]] : undefined;
  return typeof refusal === 'object' ? refusal.tankSize : null;
}

/** Plain text for a refusal: the database's own words when it gave any, otherwise our wording for its code. */
export function mixerErrorMessage(error: unknown, fallback: string): string {
  const raw = (error as { message?: unknown } | null)?.message;
  if (typeof raw !== 'string' || raw.trim() === '') return fallback;
  // A lost connection is not a database answer: the save may or may not have happened, so show the caller's words.
  if (/failed to fetch|network|load failed/i.test(raw)) return fallback;
  const match = parseRefusalMessage(raw);
  if (!match) return raw.trim();
  const [, code, detail] = match;
  const refusal = REFUSALS[code];
  const message = typeof refusal === 'object' ? refusal.mixer : refusal;
  // These two mean an earlier save may exist, so never add "Nothing was saved" to them (Luna r3 MED).
  if (message) return ['IDEMPOTENCY_INTENT_MISMATCH', 'IDEMPOTENCY_ARGUMENT_MISMATCH', 'FIELD_LOAD_ID_REQUEST_MISMATCH'].includes(code)
    ? message : `${message} Nothing was saved.`;
  if (detail && /\s/.test(detail)) return `${detail.charAt(0).toUpperCase()}${detail.slice(1)}`;
  return `${fallback} (${code})`;
}
