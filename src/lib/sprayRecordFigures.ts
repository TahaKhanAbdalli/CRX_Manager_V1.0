/**
 * What a finished job actually sprayed (#3242 audit, KI-185): the acres per field and each line's sprayed
 * quantity, from the completion record billing and stock already read. The Chemical Application Report, the
 * Chemical Summary and the applicator sheet print these, so after a partial spray they match stock and the invoice.
 */
import { supabase } from './db';
import { fetchAllRows } from './pagedRead';
import type { FiledBatchPass, FiledProductSource, RawSheetField, RawSheetProduct } from './applicatorSheetData';

interface RecordedField {
  field_id: string | null;
  acres: number | string | null;
  field: { field_name: string; county: string | null; state: string | null } | null;
}

interface SprayRecordRow {
  id: string;
  created_at: string;
  record_number: string;
  application_date: string;
  application_time: string | null;
  applicator_name: string | null;
  sprayed_revision: number | null;
  planned_acres: number | string | null;
  job_applied_record_id: string | null;
  job_applied_record: { job_applied_record_fields: Array<{ field_id: string | null; extra_field: boolean }> } | null;
  customer_id: string | null;
  product_data: unknown;
  application_record_fields: RecordedField[] | null;
}

type FiledProduct = Pick<RawSheetProduct, 'product_id' | 'product_name' | 'unit' | 'rate_unit' | 'epa_registration'>
  & { total_quantity: number; rate_per_acre: number };

type FiledSourceLine = { product: FiledProduct; source: FiledProductSource; vendor: string | null };

interface BatchFigures {
  fields: Map<string, RawSheetField>;
  products: FiledProduct[];
  fieldPayerAcres: Array<{ fieldId: string; customerId: string | null; acres: number; filedExtra: boolean; date: string }>;
  passes: FiledBatchPass[];
}

export interface SprayedFigures {
  fieldAcres: Map<string, number>;
  /** The record's planned and sprayed acre totals: each line's sprayed quantity is its plan scaled by them. */
  plannedAcres: number | null;
  sprayedAcres: number;
  batch?: BatchFigures;
}

interface SprayedReadOptions { office?: boolean; finished?: boolean; includeBatch?: boolean }

export class SprayReportUnavailableError extends Error {}

function incompleteBatch(): Error {
  return new SprayReportUnavailableError('The filed batch spray records are incomplete or unavailable. Ask the office to verify the job before printing.');
}

async function readFiledRecords(jobId: string): Promise<SprayRecordRow[]> {
  const { data, error } = await fetchAllRows((from, to) => supabase
    .from('application_records')
    .select(`id, created_at, record_number, application_date, application_time, applicator_name,
      sprayed_revision, planned_acres, job_applied_record_id, customer_id, product_data,
      job_applied_record:job_applied_records(job_applied_record_fields(field_id, extra_field)),
      application_record_fields(field_id, acres, field:fields(field_name, county, state))`, { count: 'exact' })
    .eq('source_type', 'job')
    .eq('source_id', jobId)
    .order('id')
    .range(from, to));
  if (error) throw error;
  return (data ?? []) as unknown as SprayRecordRow[];
}

/** The oldest sprayed job-level record for ordinary jobs, or all filed passes for a closed batch. */
export async function readSprayedFigures(jobId: string, options: SprayedReadOptions = {}): Promise<SprayedFigures | null> {
  const { office = true, finished = false, includeBatch = true } = options;
  const rows = await readFiledRecords(jobId);
  if (!office && finished && rows.length === 0) {
    throw new SprayReportUnavailableError('This finished job\'s spray record is not available to you. Ask the office to print it.');
  }
  const record = rows
    .filter((rec) => rec.job_applied_record_id == null && rec.sprayed_revision != null)
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))[0];
  const filedPasses = rows.filter((rec) => rec.job_applied_record_id != null);
  if (includeBatch && filedPasses.length > 0) return readBatchFigures(jobId, filedPasses, office);
  if (record) return jobLevelFigures(record);
  return includeBatch && (office || rows.length === 0) ? readMissingSprayRecord(jobId, office) : null;
}

async function readMissingSprayRecord(jobId: string, office: boolean): Promise<SprayedFigures | null> {
  if (!office) {
    const { data: job, error: jobError } = await supabase.from('jobs_crew').select('status').eq('id', jobId).maybeSingle();
    if (jobError) throw jobError;
    if (!job || job.status === 'completed' || job.status === 'invoiced') throw incompleteBatch();
    return null;
  }
  const { data: job, error: jobError } = await supabase.from('jobs')
    .select('stock_path, status, field_ended_unsprayed_at').eq('id', jobId).maybeSingle();
  if (jobError) throw jobError;
  if (job?.stock_path !== 'batch') return null;
  if (job.field_ended_unsprayed_at) return gatherBatchFigures([]);
  if (job.status === 'completed' || job.status === 'invoiced') throw incompleteBatch();
  return null;
}

function jobLevelFigures(record: SprayRecordRow): SprayedFigures {
  const fieldAcres = new Map<string, number>();
  for (const rf of record.application_record_fields ?? []) {
    if (rf.field_id) fieldAcres.set(rf.field_id, (fieldAcres.get(rf.field_id) ?? 0) + Number(rf.acres ?? 0));
  }
  const sprayedAcres = [...fieldAcres.values()].reduce((sum, acres) => sum + acres, 0);
  return { fieldAcres, plannedAcres: record.planned_acres == null ? null : Number(record.planned_acres), sprayedAcres };
}

function filedSourceLine(value: unknown): FiledSourceLine {
  if (!value || typeof value !== 'object') throw incompleteBatch();
  const { product_id, product_name, quantity, unit, rate_unit, rate_per_acre, epa_registration, customer_supplied, source_vendor_name } = value as Record<string, unknown>;
  if (typeof product_id !== 'string' || typeof product_name !== 'string' || typeof unit !== 'string'
    || typeof rate_unit !== 'string' || typeof quantity !== 'number' || !Number.isFinite(quantity)
    || typeof rate_per_acre !== 'number' || !Number.isFinite(rate_per_acre)) throw incompleteBatch();
  return {
    product: { product_id, product_name, unit, rate_unit, rate_per_acre, total_quantity: quantity,
      epa_registration: typeof epa_registration === 'string' ? epa_registration : null },
    source: customer_supplied === true ? 'customer' : customer_supplied === false ? 'crx' : 'unrecorded',
    vendor: typeof source_vendor_name === 'string' ? source_vendor_name.trim() || null : null,
  };
}

function gatherBatchFigures(passes: SprayRecordRow[]): SprayedFigures {
  const fieldAcres = new Map<string, number>();
  const fields = new Map<string, RawSheetField>();
  const fieldPayerAcres: BatchFigures['fieldPayerAcres'] = [];
  const products = new Map<string, FiledProduct>();
  const filedPasses: FiledBatchPass[] = [];
  for (const pass of passes) {
    // Batch close files one legal row per pass and field.
    if (pass.application_record_fields?.length !== 1) throw incompleteBatch();
    const recordField = pass.application_record_fields[0];
    const field = filedField(recordField);
    const savedField = pass.job_applied_record?.job_applied_record_fields[0];
    if (savedField?.field_id !== field.field_id) throw incompleteBatch();
    fieldAcres.set(field.field_id, (fieldAcres.get(field.field_id) ?? 0) + field.acres);
    fields.set(field.field_id, field);
    fieldPayerAcres.push({ fieldId: field.field_id, customerId: pass.customer_id, acres: field.acres,
      filedExtra: savedField.extra_field, date: pass.application_date });
    if (!Array.isArray(pass.product_data)) throw incompleteBatch();
    const lines = pass.product_data.map(filedSourceLine);
    for (const product of combinePassProducts(lines)) addFiledQuantity(products, product);
    filedPasses.push({ recordNumber: pass.record_number, fieldName: field.field_name, acres: field.acres,
      date: pass.application_date, time: pass.application_time, applicatorName: pass.applicator_name,
      products: lines.map(({ product, source, vendor }) => ({ name: product.product_name, registration: product.epa_registration,
        quantity: product.total_quantity, unit: product.unit ?? '', rate: product.rate_per_acre, rateUnit: product.rate_unit ?? '', source, vendor })) });
  }
  const sprayedAcres = [...fieldAcres.values()].reduce((sum, acres) => sum + acres, 0);
  return { fieldAcres, plannedAcres: null, sprayedAcres,
    batch: { fields, fieldPayerAcres, products: [...products.values()],
      passes: filedPasses.sort((a, b) => a.date.localeCompare(b.date) || a.recordNumber.localeCompare(b.recordNumber)) } };
}

function filedProductKey(product: FiledProduct): unknown[] {
  return [product.product_id, product.epa_registration, product.unit, product.rate_unit];
}

function combinePassProducts(lines: FiledSourceLine[]): FiledProduct[] {
  const products = new Map<string, FiledProduct>();
  for (const { product } of lines) {
    const key = JSON.stringify(filedProductKey(product));
    const previous = products.get(key);
    // Several sources of the same chemical on one pass contribute to its full dose.
    products.set(key, { ...product,
      total_quantity: (previous?.total_quantity ?? 0) + product.total_quantity,
      rate_per_acre: (previous?.rate_per_acre ?? 0) + product.rate_per_acre,
    });
  }
  return [...products.values()];
}

function addFiledQuantity(products: Map<string, FiledProduct>, product: FiledProduct): void {
  // Rates can differ by pass. Keep each recorded rate and measure on its own line.
  const key = JSON.stringify([...filedProductKey(product), product.product_name, product.rate_per_acre]);
  const existing = products.get(key);
  products.set(key, { ...product, total_quantity: (existing?.total_quantity ?? 0) + product.total_quantity });
}

function filedField({ field_id, acres: value, field }: RecordedField): RawSheetField {
  const acres = Number(value);
  if (!field_id || !Number.isFinite(acres) || acres <= 0) throw incompleteBatch();
  return { field_id, field_name: field?.field_name ?? 'Field', county: field?.county ?? null,
    state: field?.state ?? null, crop: null, pest: null, acres, sort_order: 0 };
}

async function readBatchFigures(jobId: string, passes: SprayRecordRow[], office: boolean): Promise<SprayedFigures> {
  const query = office ? supabase.from('jobs').select('applied_acres') : supabase.from('jobs_crew').select('applied_acres');
  const { data: job, error } = await query.eq('id', jobId).maybeSingle();
  if (error) throw error;
  const figures = gatherBatchFigures(passes);
  // RLS can let crew read their own records while hiding another applicator's passes.
  const expectedAcres = Number(job?.applied_acres ?? NaN);
  if (!Number.isFinite(expectedAcres) || Math.abs(expectedAcres - figures.sprayedAcres) > 0.000001) throw incompleteBatch();
  return figures;
}

/** A job field's sprayed acres when the record kept them, else its planned acres. */
export function sprayedAcres(figures: SprayedFigures | null, fieldId: string, planned: number): number {
  return figures ? figures.fieldAcres.get(fieldId) ?? 0 : planned;
}

/**
 * Fields at their sprayed acres. A field with 0 sprayed stays listed at 0: the record shows it was not sprayed, and the
 * applicator sheet refuses to print when its field list differs from the saved job's.
 */
export function sprayedFields(figures: SprayedFigures | null, fields: RawSheetField[]): RawSheetField[] {
  if (!figures) return fields;
  // An extra-only field has no crop snapshot, even if the field appears on a later plan.
  const passes = figures.batch?.fieldPayerAcres ?? [];
  const extraOnlyIds = new Set(passes.filter((pass) => pass.filedExtra).map((pass) => pass.fieldId));
  for (const pass of passes) {
    if (!pass.filedExtra) extraOnlyIds.delete(pass.fieldId);
  }
  const planned = fields.map((f) => ({ ...f, crop: extraOnlyIds.has(f.field_id) ? null : f.crop,
    acres: sprayedAcres(figures, f.field_id, f.acres) }));
  const plannedIds = new Set(fields.map((f) => f.field_id));
  const extra = [...(figures.batch?.fields.values() ?? [])].filter((f) => !plannedIds.has(f.field_id));
  return [...planned, ...extra.sort((a, b) => a.field_name.localeCompare(b.field_name)).map((f) => ({
    ...f, recordedExtraField: true, sort_order: Number.MAX_SAFE_INTEGER, acres: figures.fieldAcres.get(f.field_id) ?? 0,
  }))];
}

export function sprayedProducts(
  figures: SprayedFigures | null,
  planned: RawSheetProduct[],
): RawSheetProduct[] {
  if (!figures?.batch) return planned.map((p) => ({ ...p, total_quantity: sprayedQuantity(figures, p.total_quantity) }));
  // Filed batches preserve the applied unit and EPA number. They do not snapshot form, REI or PHI.
  return figures.batch.products.map((p) => ({ ...p, product_form: null, rei_hours: null, phi_days: null }));
}

/**
 * A job line's sprayed quantity: its planned quantity scaled by sprayed / planned acres, rounded to 4 places, exactly as
 * billing and stock compute it (_job_sprayed_qty_20270418). Not matched by line id: a later save of the job replaces
 * the line ids (Codex review on #3402).
 */
export function sprayedQuantity(figures: SprayedFigures | null, planned: number | null): number | null {
  if (!figures || planned == null || figures.plannedAcres == null) return planned;
  const { plannedAcres, sprayedAcres } = figures;
  if (sprayedAcres === plannedAcres || plannedAcres <= 0) return planned;
  return Math.round((planned * sprayedAcres / plannedAcres) * 10000) / 10000;
}
