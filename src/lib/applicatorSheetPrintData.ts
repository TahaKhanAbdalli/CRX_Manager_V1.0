/**
 * applicatorSheetPrintData — best-effort operational additions to the shared
 * applicator-sheet data model. Office billing allocations and application history
 * are optional add-ons. Crew payer identities are resolved before preparation.
 */
import { assertRpcResult, supabase } from './db';
import { fmtNum, type ApplicatorSheetBillingSplit, type ApplicatorSheetData, type ApplicatorSheetHazards, type ApplicatorSheetSafety, type PreviousFieldApplications } from './applicatorSheetData';
import { type ApplicatorPrintOptions, DEFAULT_APPLICATOR_PRINT_OPTIONS, mapImageOptions } from './applicatorPrintOptions';
import { generateApplicatorSheetPdf } from './applicatorSheetPdf';
import { readSprayedFigures, sprayedAcres, SprayReportUnavailableError } from './sprayRecordFigures';
import { fetchJobFieldLocations, fetchJobMapImages } from './jobMapImages';
import { MARKER_REQUEST_TIMEOUT_MS, readFieldMarkers } from './fieldMarkerData';
import { fieldObstacleName, fieldObstaclePinIdentity, isFieldObstaclePoint } from './fieldObstacles';
import type { FieldObstacle } from '../types';

export const INCOMPLETE_PRINT_FIELDS = 'Could not verify every saved field and its route order. Refresh the job before printing.';
const UNAVAILABLE_PRINT_FIELDS = 'Could not read the saved fields. Try printing again.';

class ApplicatorPrintFieldsError extends Error {
  constructor(readonly reason: 'changed' | 'unavailable') {
    super(reason === 'changed' ? INCOMPLETE_PRINT_FIELDS : UNAVAILABLE_PRINT_FIELDS);
  }
}

export function describeApplicatorPrintFailure(error: unknown, fallback: string, mode: 'single' | 'batch' = 'single') {
  if (error instanceof SprayReportUnavailableError) {
    return { message: mode === 'batch' ? `${fallback} (${error.message})` : error.message, report: false };
  }
  if (!(error instanceof ApplicatorPrintFieldsError)) return { message: fallback, report: true };
  const report = error.reason === 'unavailable';
  const batchReason = report ? 'saved fields could not be read' : 'could not verify saved fields';
  return { message: mode === 'batch' ? `${fallback} (${batchReason})` : error.message, report };
}

interface ApplicationRecordJoin {
  application_date: string;
  product_data: unknown;
  applicator_name: string | null;
  source_type: string;
  source_id: string;
}

interface ApplicationRecordFieldJoin {
  field_id: string;
}

interface ApplicationRecordHistoryRow extends ApplicationRecordJoin {
  application_record_fields: ApplicationRecordFieldJoin[] | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Convert the stored product JSON snapshot into a compact, crew-readable line. */
function previousApplicationSummary(productData: unknown): string {
  if (!Array.isArray(productData) || productData.length === 0) return 'Product details not recorded';
  const products = productData.flatMap((entry) => {
    const product = asRecord(entry);
    if (!product) return [];
    const name = typeof product.product_name === 'string' && product.product_name.trim()
      ? product.product_name.trim()
      : 'Product';
    const rate = typeof product.rate_per_acre === 'number' && Number.isFinite(product.rate_per_acre)
      ? fmtNum(product.rate_per_acre)
      : '';
    const rateUnit = typeof product.rate_unit === 'string' ? product.rate_unit.trim() : '';
    return [rate ? `${name} (${rate}${rateUnit ? ` ${rateUnit}` : ''})` : name];
  });
  return products.length > 0 ? products.join('; ') : 'Product details not recorded';
}

/**
 * Read the most recent records for the sheet's fields. Application records are
 * the parent so the database applies the date order and ceiling before embeds.
 * Each field is bounded independently so a high-activity field cannot consume
 * another field's history budget. RLS denial is expected for some roles, so
 * this operational enhancement degrades to no history for just that field.
 */
export async function fetchPreviousApplications(
  fields: ApplicatorSheetData['fields'],
  jobId: string,
  limitPerField: number,
): Promise<PreviousFieldApplications[]> {
  const fieldNameById = new Map(fields.flatMap((field) => field.field_id ? [[field.field_id, field.field_name] as const] : []));
  const fieldIds = [...fieldNameById.keys()];
  if (fieldIds.length === 0) return [];
  const safeLimit = Math.min(5, Math.max(1, Math.round(limitPerField)));

  const histories = await Promise.all(fieldIds.map(async (fieldId): Promise<readonly [string, ApplicationRecordHistoryRow[]]> => {
    try {
      const { data, error } = await supabase
        .from('application_records')
        .select('application_date, product_data, applicator_name, source_type, source_id, application_record_fields!inner(field_id)')
        .eq('application_record_fields.field_id', fieldId)
        .order('application_date', { ascending: false })
        // Bound full product-data snapshots while preserving headroom for
        // current-job exclusions within this field.
        .limit(safeLimit * 3);
      if (error) return [fieldId, []];

      const records = ((data ?? []) as unknown as ApplicationRecordHistoryRow[])
        // Exclude ONLY the current job's application record. Other job records
        // and non-job sources remain valid prior-history entries.
        .filter((record) => record.source_type !== 'job' || record.source_id !== jobId)
        .sort((first, second) => second.application_date.localeCompare(first.application_date))
        .slice(0, safeLimit);
      return [fieldId, records];
    } catch {
      return [fieldId, []];
    }
  }));
  const recordsByField = new Map(histories);

  return fields.flatMap((field) => {
    if (!field.field_id) return [];
    const records = (recordsByField.get(field.field_id) ?? [])
      .map((record) => ({
        date: record.application_date,
        summary: previousApplicationSummary(record.product_data),
        applicator: record.applicator_name ?? null,
      }));
    return records.length > 0 ? [{ fieldId: field.field_id, fieldName: field.field_name, records }] : [];
  });
}

interface BilledCustomerRow {
  customer_id: string;
  farm_name: string | null;
  account_number: string | null;
  is_primary: boolean;
}

interface JobFieldRow {
  field_id: string;
  acres_to_treat: number | null;
}

interface CustomerShareRow {
  field_id: string;
  customer_id: string;
  split_pct: number;
}

/**
 * Read billing rows for the packet. Names come from the RLS-safe billed-customer
 * RPC; allocation and phone reads are best effort so a restricted user receives
 * a printable packet without silently inventing a split.
 */
export async function fetchApplicatorSheetBillingSplits(
  jobId: string,
  totalAcres: number,
): Promise<ApplicatorSheetBillingSplit[]> {
  if (totalAcres <= 0) return [];
  try {
    const { data, error } = await supabase.rpc('get_job_billed_customers', { p_job_id: jobId });
    if (error) return [];
    const customers = assertRpcResult<BilledCustomerRow[]>(data, 'get_job_billed_customers');
    if (customers.length === 0) return [];

    const customerById = new Map(customers.map((customer) => [customer.customer_id, customer]));
    const primaryCustomerId = customers.find((customer) => customer.is_primary)?.customer_id ?? customers[0].customer_id;
    const [
      { data: fields, error: fieldsError },
      { data: savedShares, error: savedSharesError },
    ] = await Promise.all([
      supabase.from('job_fields').select('field_id, acres_to_treat').eq('job_id', jobId),
      supabase.from('job_field_shares').select('field_id, customer_id, split_pct').eq('job_id', jobId),
    ]);
    if (fieldsError || savedSharesError) return [];

    const jobFields = (fields ?? []) as JobFieldRow[];
    const shares = (savedShares ?? []) as CustomerShareRow[];
    const sharesByField = new Map<string, CustomerShareRow[]>();
    shares.forEach((share) => {
      const current = sharesByField.get(share.field_id) ?? [];
      current.push(share);
      sharesByField.set(share.field_id, current);
    });

    // Existing jobs may predate saved job shares. Pull field defaults only for
    // those fields, then fall back to the primary customer when no split exists.
    const fieldsWithoutShares = jobFields.filter((field) => !sharesByField.has(field.field_id)).map((field) => field.field_id);
    if (fieldsWithoutShares.length > 0) {
      const { data: defaults, error: defaultsError } = await supabase
        .from('field_billing_defaults')
        .select('field_id, customer_id, split_pct')
        .in('field_id', fieldsWithoutShares);
      if (defaultsError) return [];
      ((defaults ?? []) as CustomerShareRow[]).forEach((share) => {
        const current = sharesByField.get(share.field_id) ?? [];
        current.push(share);
        sharesByField.set(share.field_id, current);
      });
    }

    // #3242 audit: a finished job splits the acres it sprayed, so the shares add up to the sheet's total.
    const sprayed = await readSprayedFigures(jobId, { includeBatch: false });
    const allocatedAcres = new Map<string, number>();
    jobFields.forEach((field) => {
      const acres = sprayedAcres(sprayed, field.field_id, field.acres_to_treat ?? 0);
      const fieldShares = sharesByField.get(field.field_id) ?? [{ field_id: field.field_id, customer_id: primaryCustomerId, split_pct: 100 }];
      fieldShares.forEach((share) => {
        if (!customerById.has(share.customer_id)) return;
        allocatedAcres.set(share.customer_id, (allocatedAcres.get(share.customer_id) ?? 0) + acres * (share.split_pct / 100));
      });
    });

    const { data: phones } = await supabase.from('customers').select('id, phone').in('id', [...customerById.keys()]);
    const phoneById = new Map((phones ?? []).map((customer) => [customer.id, customer.phone]));
    return [...customerById.values()].map((customer) => {
      const acres = allocatedAcres.get(customer.customer_id);
      return {
        customerName: customer.farm_name?.trim() || 'Customer',
        acres: acres == null ? null : Math.round(acres * 10000) / 10000,
        percentOfJob: acres == null || totalAcres <= 0 ? null : Math.round((acres / totalAcres) * 10000) / 100,
        phone: phoneById.get(customer.customer_id) ?? null,
      };
    });
  } catch {
    return [];
  }
}

interface ProductSafetyRow {
  id: string;
  epa_registration: string | null;
  signal_word: string | null;
  rei_hours: number | null;
  phi_days: number | null;
}

/**
 * Safety for the optional safety sheet: exactly the job order's product lines, in
 * order. Every value (EPA no., signal word, REI, PHI) comes from that line's own
 * product record as it is today (by product id, never by name; Mason 2026-11-24),
 * so one row never mixes sources. A failed read, or a line product the reader cannot
 * see, returns null so the sheet says safety could not be loaded. A line without a
 * product id prints "See label".
 */
async function sheetSafety(products: ApplicatorSheetData['products']): Promise<ApplicatorSheetSafety[] | null> {
  const ids = [...new Set(products.map((product) => product.product_id).filter((id): id is string => Boolean(id)))];
  const labels = new Map<string, ProductSafetyRow>();
  if (ids.length > 0) {
    try {
      const { data, error } = await supabase.from('products').select('id, epa_registration, signal_word, rei_hours, phi_days').in('id', ids);
      if (error || !data) return null;
      (data as ProductSafetyRow[]).forEach((row) => labels.set(row.id, row));
    } catch {
      return null;
    }
    if (ids.some((id) => !labels.has(id))) return null;
  }
  return products.map((product) => {
    const label = product.product_id ? labels.get(product.product_id) : undefined;
    return {
      product_name: product.product_name,
      epa_registration: label?.epa_registration?.trim() || null,
      signal_word: label?.signal_word?.trim() || null,
      rei_hours: label?.rei_hours ?? null,
      phi_days: label?.phi_days ?? null,
    };
  });
}

const hazardsUnavailable: ApplicatorSheetHazards = { complete: false, markers: [] };
const PRINT_FIELD_HAZARD_TIMEOUT_MS = 5_000;

async function readPrintFieldMarkers(id: string, jobSignal: AbortSignal) {
  const request = new AbortController();
  const abort = () => request.abort();
  jobSignal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, PRINT_FIELD_HAZARD_TIMEOUT_MS);
  const cutoff = new Promise<null>((resolve) => {
    request.signal.addEventListener('abort', () => resolve(null), { once: true });
  });
  try {
    return await Promise.race([readFieldMarkers(id, request.signal), cutoff]);
  } finally {
    clearTimeout(timer);
    jobSignal.removeEventListener('abort', abort);
  }
}

type HazardSnapshot = { complete: boolean; markers: FieldObstacle[] };

async function readSavedFieldHazards(id: string, signal: AbortSignal): Promise<HazardSnapshot | undefined> {
  try {
    const snapshot = await readPrintFieldMarkers(id, signal);
    if (signal.aborted || !snapshot?.available || !Array.isArray(snapshot.markers)) return;
    const markers = new Map(snapshot.markers.filter((marker) => marker?.field_id === id && typeof marker.id === 'string')
      .map((marker) => [marker.id, marker] as const));
    return {
      complete: snapshot.count === markers.size && snapshot.markers.length === markers.size,
      markers: [...markers.values()],
    };
  } catch {
    // This field remains unavailable while the other saved stops can print.
  }
}

function readSheetHazards(fields: ApplicatorSheetData['fields']) {
  const ids = [...new Set(fields.flatMap(({ field_id }) => field_id ? [field_id] : []))];
  const readers = ids.map((id) => {
    let finish!: (snapshot: HazardSnapshot | undefined) => void;
    const promise = new Promise<HazardSnapshot | undefined>((resolve) => { finish = resolve; });
    return { id, promise, finish };
  });
  const results = new Map(readers.map(({ id, promise }) => [id, promise] as const));
  if (ids.length === 0) return results;

  const request = new AbortController();
  let next = 0;
  async function readNextFields() {
    while (!request.signal.aborted && next < readers.length) {
      const { id, finish } = readers[next++];
      finish(await readSavedFieldHazards(id, request.signal));
    }
  }

  const timer = setTimeout(() => request.abort(), MARKER_REQUEST_TIMEOUT_MS);
  void Promise.all(Array.from({ length: Math.min(readers.length, 3) }, readNextFields)).finally(() => {
    clearTimeout(timer);
    readers.forEach(({ finish }) => finish(undefined));
  });
  return results;
}

async function verifySavedPrintFields(jobId: string, fields: ApplicatorSheetData['fields']): Promise<void> {
  const { data: saved, count, error } = await supabase.from('job_fields')
    .select('field_id,sort_order', { count: 'exact' })
    .eq('job_id', jobId)
    .abortSignal(AbortSignal.timeout(MARKER_REQUEST_TIMEOUT_MS));
  if (error || !saved || count === null) throw new ApplicatorPrintFieldsError('unavailable');
  const fieldIds = new Set(fields.map(({ field_id }) => field_id));
  if (count !== fields.length || saved.length !== count || fieldIds.size !== count
    || saved.some(({ field_id }) => !field_id || !fieldIds.has(field_id))) {
    throw new ApplicatorPrintFieldsError('changed');
  }
  const savedOrder = new Map(saved.map(({ field_id, sort_order }) => [field_id, sort_order ?? 0] as const));
  if (savedOrder.size !== count) throw new ApplicatorPrintFieldsError('changed');
  // Tied values (including quote-created jobs) have no saved order within the tie.
  let previousOrder = -Infinity;
  for (const { field_id } of fields) {
    const order = savedOrder.get(field_id ?? '') ?? 0;
    if (order < previousOrder) throw new ApplicatorPrintFieldsError('changed');
    previousOrder = order;
  }
}

/** Load maps/history/billing additions for every print entry point in one place. */
export async function prepareApplicatorSheetPrintData(
  jobId: string,
  data: ApplicatorSheetData,
  options: ApplicatorPrintOptions,
  office = true,
): Promise<ApplicatorSheetData> {
  await verifySavedPrintFields(jobId, data.fields.filter((field) => !field.recordedExtraField));
  const mapOptions = mapImageOptions(options.mapPages);
  const hazardSnapshot = readSheetHazards(data.fields);
  const [maps, previousApplications, billingSplits, locations, safety, hazards] = await Promise.all([
    options.mapPages === 'none'
      ? Promise.resolve(null)
      : fetchJobMapImages(jobId, { ...mapOptions, hazards: hazardSnapshot }),
    options.includePreviousApplications
      ? fetchPreviousApplications(data.fields, jobId, options.previousApplicationsPerField)
      : Promise.resolve([]),
    office && options.includeBillingSplits
      ? data.billingSplits ?? fetchApplicatorSheetBillingSplits(jobId, data.total_acres)
      : Promise.resolve([]),
    fetchJobFieldLocations(jobId),
    options.includeSafetySheet ? sheetSafety(data.products) : Promise.resolve(undefined),
    Promise.all(data.fields.map(({ field_id }) => field_id ? hazardSnapshot.get(field_id) : undefined)),
  ]);
  const fields = data.fields.map((field, index) => {
    const snapshot = hazards[index];
    return {
      ...field,
      location: field.field_id ? locations.get(field.field_id) ?? null : null,
      hazards: snapshot ? {
        complete: snapshot.complete,
        markers: snapshot.markers.map((marker) => {
          const point = isFieldObstaclePoint(marker.point_geojson) ? marker.point_geojson : null;
          return {
            name: fieldObstacleName(marker), note: marker.label?.trim() || null,
            pinIdentity: point ? fieldObstaclePinIdentity(marker.id, point) : null,
            coordinates: point ? { lat: point.coordinates[1], lng: point.coordinates[0] } : null,
          };
        }),
      } : hazardsUnavailable,
    };
  });
  return {
    ...data,
    fields,
    maps,
    fieldMapPagesRequested: mapOptions.perField,
    overviewMapRequested: mapOptions.overview,
    previousApplications,
    billingSplits,
    // Safety is off unless chosen; when chosen it prints on its own sheet (Mason, 2026-11-24).
    safety,
  };
}

/**
 * The "Map pages only" print: overview plus per-field maps for a saved job, with no
 * job order. The hazard list still prints when no map image is available.
 */
export async function printApplicatorMapPages(jobId: string, data: ApplicatorSheetData): Promise<void> {
  const options: ApplicatorPrintOptions = {
    ...DEFAULT_APPLICATOR_PRINT_OPTIONS,
    mapPages: 'both',
    includePreviousApplications: false,
    includeBillingSplits: false,
  };
  await generateApplicatorSheetPdf(await prepareApplicatorSheetPrintData(jobId, data, options), 'original', null, { mapsOnly: true });
}
