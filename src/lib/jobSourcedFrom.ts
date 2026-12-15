import { fetchAllRows, pageWithList } from './pagedRead';

// On since lane A (2026-12-07): needs 20270413210000 live, or every office job save is blocked.
export const FIELD_SOURCED_FROM_DB_READY = true;
const JOB_STOCK_PATH_COLUMN = 'stock_path' as const;
const JOB_CHEMICAL_SOURCE_VENDOR_COLUMN = 'source_vendor_id' as const;
const JOB_CHEMICAL_SOURCE_SELECT = 'id, source_vendor_id';
const GET_NEW_JOB_STOCK_PATH_RPC = 'get_new_job_stock_path' as const;
const GET_FIELD_VENDOR_NAMES_RPC = 'get_field_vendor_names' as const;
const FIELD_VENDOR_NAMES_ARGUMENT = 'p_vendor_ids' as const;
const FIELD_VENDOR_NAMES_ID = 'id' as const;
const FIELD_VENDOR_NAMES_NAME = 'name' as const;
const FIELD_VENDOR_NAMES_ARCHIVED = 'archived' as const;
const VENDOR_SOURCE_SELECT = 'id, name, is_customer_source';
export const FIELD_BATCH_STOCK_SETTING_KEY = 'field_batch_stock_enabled' as const;
// The DB-ready round must surface these server error prefixes plainly.
export const TODO_CONFIRM_BATCH_CHEMICAL_SOURCE_INVALID_PREFIX = 'BATCH_CHEMICAL_SOURCE_INVALID' as const;
export const BATCH_JOB_MUST_BE_BORN_OPEN_PREFIX = 'BATCH_JOB_MUST_BE_BORN_OPEN' as const;
// DB 2.2 raises this when a plan field already has recorded spraying.
export const FIELD_PLAN_FIELD_HAS_WORK_PREFIX = 'FIELD_PLAN_FIELD_HAS_WORK' as const;

const FIELD_PLAN_FIELD_HAS_WORK_MESSAGE = "Spraying is already recorded on this field, so it can't be taken off the job yet. Remove that pass in field review first.";

function hasErrorCodePrefix(error: unknown, prefix: string): boolean {
  const message = error instanceof Error
    ? error.message
    : error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
      ? error.message
      : '';
  return message === prefix || message.startsWith(`${prefix}:`) || message.startsWith(`${prefix} `);
}

export function jobSaveErrorMessage(error: unknown): string | null {
  if (hasErrorCodePrefix(error, FIELD_PLAN_FIELD_HAS_WORK_PREFIX)) return FIELD_PLAN_FIELD_HAS_WORK_MESSAGE;
  const line = error && typeof error === 'object' && 'details' in error && typeof error.details === 'string' && error.details
    ? ` Check ${error.details}.`
    : '';
  if (hasErrorCodePrefix(error, 'CHEM_COST_UNIT_UNCONVERTIBLE')) {
    return `Nothing was saved. The catalog cost could not be converted to a chemical line’s unit.${line} Use the product’s stock unit or ask an admin to enter the cost in the line’s unit.`;
  }
  if (hasErrorCodePrefix(error, 'JOB_UNIT_UNCONVERTIBLE')) {
    return `Nothing was saved. A job scheduled from a booking must use a unit that converts to the product’s stock unit.${line} Change the line to the stock unit (for example lb instead of g) and save again.`;
  }
  if (hasErrorCodePrefix(error, 'CHEM_COST_CATALOG_MISSING')) {
    return `Nothing was saved. Enter a cost for the chemical line whose catalog cost is missing.${line}`;
  }
  if (hasErrorCodePrefix(error, 'CHEM_COST_SUPPLIER_CONFLICT')) {
    return `Nothing was saved. The selected supplier has conflicting saved costs for this product and unit.${line} An admin must enter the cost for the line.`;
  }
  return null;
}

export type JobStockPath = 'at_completion' | 'batch';

export interface JobStockPathRead {
  available: boolean;
  path: JobStockPath | null;
}

export function jobStockPathForSourcing(
  jobId: string | null | undefined,
  savedStockPath: JobStockPathRead,
  newJobStockPath: JobStockPathRead,
): JobStockPathRead {
  if (jobId) return savedStockPath;
  return newJobStockPath;
}

export interface JobSourceVendor {
  id: string;
  name: string;
  archived?: boolean;
  /** vendors.is_customer_source: the one protected "Customer" vendor. */
  isCustomerSource?: boolean;
}

export function jobSourceVendorLabel(vendor: JobSourceVendor | null | undefined): string | null {
  if (!vendor) return null;
  return vendor.archived ? `${vendor.name} (archived)` : vendor.name;
}

export interface JobChemicalSourcesRead {
  available: boolean;
  sourcesByChemicalId: Record<string, string | null>;
}

/**
 * On a batch job the vendor picked decides who pays (Mason, 2026-12-02): vendor "Customer" is
 * customer supplied ($0); CRX stock or any other vendor bills. Mirrors batch save_job and the
 * job_chemicals source trigger (20270413210000), which overwrite the tick the same way.
 * null = a vendor id not in the list, so the line's own tick stands.
 */
export function customerSuppliedFromSourceVendor(
  sourceVendorId: string | null | undefined,
  vendors: JobSourceVendor[],
): boolean | null {
  if (!sourceVendorId) return false;
  const vendor = vendors.find((v) => v.id === sourceVendorId);
  return vendor && typeof vendor.isCustomerSource === 'boolean' ? vendor.isCustomerSource : null;
}

export function jobSupportsVendorSourcing(
  featureReady: boolean,
  isOffice: boolean,
  stockPath: JobStockPathRead,
): boolean {
  return featureReady && isOffice && stockPath.available && stockPath.path === 'batch';
}

// The legacy "Customer supplied" tick: batch jobs use Sourced from, and an unknown office path locks it
// so a tick cannot be dropped when the path turns out batch (lane A Sol MED).
export function legacyCustomerSuppliedLocked(
  featureReady: boolean,
  isOffice: boolean,
  stockPath: JobStockPathRead,
): boolean {
  return featureReady && isOffice && (!stockPath.available || stockPath.path === 'batch');
}

export function sourceReadBlocksJobSave(
  featureReady: boolean,
  isOffice: boolean,
  reads: {
    isNew: boolean;
    chemicalSourcesAvailable: boolean;
    stockPath: JobStockPathRead;
    vendorListAvailable: boolean;
    /** Any current line has a source vendor; without one an unread vendor list changes nothing. */
    hasSourceVendorLine: boolean;
  },
): boolean {
  if (!featureReady || !isOffice) return false;
  // An unknown path (failed or still loading) blocks every office save: the screen cannot tell
  // whether the job needs its line sources, and it never falls back to CRX (lane A R1).
  if (!reads.stockPath.available) return true;
  // Only a job known to be at_completion never carries vendor sources.
  if (reads.stockPath.path !== 'batch') return false;
  // A batch job must not save without its saved sources (lines would lose their supplier).
  return !reads.chemicalSourcesAvailable || (!reads.vendorListAvailable && reads.hasSourceVendorLine);
}

const unavailableStockPath: JobStockPathRead = { available: false, path: null };
const unavailableChemicalSources: JobChemicalSourcesRead = { available: false, sourcesByChemicalId: {} };

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export async function loadJobStockPath(jobId: string): Promise<JobStockPathRead> {
  try {
    const { supabaseUntyped } = await import('./db');
    const { data, error } = await supabaseUntyped
      .from('jobs')
      .select(JOB_STOCK_PATH_COLUMN)
      .eq('id', jobId)
      .maybeSingle();
    const row = record(data);
    if (error || !row) return unavailableStockPath;
    const path = row[JOB_STOCK_PATH_COLUMN];
    if (path === 'at_completion' || path === 'batch') return { available: true, path };
  } catch {
    return unavailableStockPath;
  }
  return unavailableStockPath;
}

/**
 * A crew member cannot read jobs.stock_path (office-only policy). get_field_job_work checks the path right after the
 * caller and the job: it refuses FIELD_WORK_BATCH_ONLY on an at-completion job, and on a batch job it answers, or refuses
 * on the caller's scope (FIELD_WORK_SCOPE...). Anything else leaves the path unknown.
 */
export async function loadCrewJobStockPath(jobId: string): Promise<JobStockPathRead> {
  try {
    const { assertRpcResult, supabaseUntyped } = await import('./db');
    const { data, error } = await supabaseUntyped.rpc('get_field_job_work', { p_job_id: jobId });
    if (!error) {
      assertRpcResult<unknown>(data, 'get_field_job_work');
      return { available: true, path: 'batch' };
    }
    const message = typeof error.message === 'string' ? error.message : '';
    if (message.startsWith('FIELD_WORK_BATCH_ONLY')) return { available: true, path: 'at_completion' };
    if (message.startsWith('FIELD_WORK_SCOPE')) return { available: true, path: 'batch' };
  } catch {
    return unavailableStockPath;
  }
  return unavailableStockPath;
}

/** Reads the field job's stock path for a new, unsaved office job. */
export async function loadNewJobStockPath(): Promise<JobStockPathRead> {
  try {
    const { assertRpcResult, supabaseUntyped } = await import('./db');
    const { data, error } = await supabaseUntyped.rpc('get_new_job_stock_path');
    if (error) return unavailableStockPath;
    const path = assertRpcResult<unknown>(data, GET_NEW_JOB_STOCK_PATH_RPC);
    if (path === 'at_completion' || path === 'batch') return { available: true, path };
  } catch {
    return unavailableStockPath;
  }
  return unavailableStockPath;
}

export const BATCH_APP_RECORD_NO_LOAD_WARNING =
  'Application record saved. No field load has been entered for this job yet, so no stock has come out for it. Enter the load so inventory is right.';
export const BATCH_APP_RECORD_LOAD_UNKNOWN_WARNING =
  'Application record saved. We could not check whether this job has a field load. If none was entered, inventory is still too high.';

/**
 * Mason 2026-11-30 (Sol r4, "warn now"): a blend-ticket application record on a batch job takes no
 * stock, so say so when no confirmed load has drawn this job's stock yet. Never blocks the save.
 */
export async function batchAppRecordLoadWarning(jobId: string | null | undefined): Promise<string | null> {
  if (!jobId) return null;
  const stockPath = await loadJobStockPath(jobId);
  // An unreadable stock path might be a batch job, so it gets the soft warning, never plain success.
  if (!stockPath.available) return BATCH_APP_RECORD_LOAD_UNKNOWN_WARNING;
  if (stockPath.path !== 'batch') return null;
  try {
    const { supabaseUntyped } = await import('./db');
    const { data, error } = await supabaseUntyped
      .from('field_load_jobs')
      .select('load_id')
      .eq('job_id', jobId)
      .limit(1);
    if (error || !Array.isArray(data)) return BATCH_APP_RECORD_LOAD_UNKNOWN_WARNING;
    return data.length === 0 ? BATCH_APP_RECORD_NO_LOAD_WARNING : null;
  } catch {
    return BATCH_APP_RECORD_LOAD_UNKNOWN_WARNING;
  }
}

/** Reads the new column separately so a missing database migration never breaks the job load. */
export async function loadJobChemicalSources(jobId: string | null): Promise<JobChemicalSourcesRead> {
  try {
    const { supabaseUntyped } = await import('./db');
    let query = supabaseUntyped
      .from('job_chemicals')
      .select(JOB_CHEMICAL_SOURCE_SELECT);
    query = jobId ? query.eq('job_id', jobId) : query.limit(0);
    const { data, error } = await query;
    if (error || !Array.isArray(data)) return unavailableChemicalSources;

    const sourcesByChemicalId: Record<string, string | null> = {};
    for (const value of data) {
      const row = record(value);
      if (!row || typeof row.id !== 'string') return unavailableChemicalSources;
      const vendorId = row[JOB_CHEMICAL_SOURCE_VENDOR_COLUMN];
      if (vendorId !== null && (typeof vendorId !== 'string' || vendorId.length === 0)) return unavailableChemicalSources;
      sourcesByChemicalId[row.id] = vendorId;
    }
    return { available: true, sourcesByChemicalId };
  } catch {
    return unavailableChemicalSources;
  }
}

export async function loadActiveJobSourceVendors(): Promise<{ available: boolean; vendors: JobSourceVendor[] }> {
  try {
    const { supabaseUntyped } = await import('./db');
    const { data, error } = await fetchAllRows<{ id: unknown; name: unknown; is_customer_source?: unknown }>((from, to) => pageWithList(
      supabaseUntyped
        .from('vendors')
        .select(VENDOR_SOURCE_SELECT, { count: 'exact' })
        .is('deleted_at', null)
        .order('name')
        .order('id')
        .range(from, to),
    ));
    if (error || !data) return { available: false, vendors: [] };
    const vendors = data.flatMap((vendor) => (typeof vendor.id === 'string' && typeof vendor.name === 'string'
      ? [{ id: vendor.id, name: vendor.name, isCustomerSource: vendor.is_customer_source === true }]
      : []));
    return { available: true, vendors };
  } catch {
    return { available: false, vendors: [] };
  }
}

export async function loadFieldVendorNames(
  vendorIds: readonly (string | null | undefined)[],
): Promise<{ available: boolean; vendors: JobSourceVendor[] }> {
  const uniqueVendorIds = [...new Set(vendorIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  if (uniqueVendorIds.length === 0) return { available: true, vendors: [] };
  try {
    const { assertRpcResult, supabaseUntyped } = await import('./db');
    const { data, error } = await supabaseUntyped.rpc('get_field_vendor_names', {
      [FIELD_VENDOR_NAMES_ARGUMENT]: uniqueVendorIds,
    });
    if (error) return { available: false, vendors: [] };
    const rows = assertRpcResult<unknown>(data, GET_FIELD_VENDOR_NAMES_RPC);
    if (!Array.isArray(rows)) return { available: false, vendors: [] };
    const vendors = rows.flatMap((value) => {
      const row = record(value);
      const id = row?.[FIELD_VENDOR_NAMES_ID];
      const name = row?.[FIELD_VENDOR_NAMES_NAME];
      const archived = row?.[FIELD_VENDOR_NAMES_ARCHIVED];
      if (typeof id !== 'string' || typeof name !== 'string' || typeof archived !== 'boolean') return [];
      return [{ id, name, archived }];
    });
    const returnedIds = new Set(vendors.map((vendor) => vendor.id));
    if (vendors.length !== rows.length
        || returnedIds.size !== uniqueVendorIds.length
        || uniqueVendorIds.some((id) => !returnedIds.has(id))) {
      return { available: false, vendors: [] };
    }
    return { available: true, vendors };
  } catch {
    return { available: false, vendors: [] };
  }
}

export async function loadJobVendorDisplayData(args: {
  sourceVendorIds: readonly (string | null | undefined)[];
  includeSourceVendors: boolean;
  outsideVendorId: unknown;
  includeOutsideVendor: boolean;
}): Promise<{
  available: boolean;
  sourceVendorIds: string[];
  sourceVendors: JobSourceVendor[];
  outsideVendorId: string | null;
  outsideCompanyName: string | null;
}> {
  const sourceVendorIds = args.includeSourceVendors
    ? [...new Set(args.sourceVendorIds.filter((id): id is string => typeof id === 'string' && id.length > 0))]
    : [];
  const outsideVendorId = args.includeOutsideVendor
    && typeof args.outsideVendorId === 'string'
    && args.outsideVendorId.length > 0
    ? args.outsideVendorId
    : null;
  const vendorIds = [...new Set([...sourceVendorIds, ...(outsideVendorId ? [outsideVendorId] : [])])];
  const read = await loadFieldVendorNames(vendorIds);
  return {
    available: read.available,
    sourceVendorIds,
    sourceVendors: read.available ? read.vendors.filter((vendor) => sourceVendorIds.includes(vendor.id)) : [],
    outsideVendorId,
    outsideCompanyName: read.available
      ? jobSourceVendorLabel(read.vendors.find((vendor) => vendor.id === outsideVendorId))
      : null,
  };
}
