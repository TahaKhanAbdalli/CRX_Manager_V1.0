// Applicator phone reads and writes through the slice 2 field-work RPCs (20270413210000, 20270417120000).
// Never select price, cost, memo, commission or split columns here: applicators must not see them.
import { assertRpcResult, supabase, supabaseUntyped } from '../../lib/db';
import { isDefinitiveRpcRejection } from '../../lib/idempotency';
import { fetchAllRows, fetchAllRowsForIds } from '../../lib/pagedRead';
import { chunkIds } from '../../lib/dispatchDisplay';
import { Sentry } from '../../lib/sentry';
import type { FieldWorkPassSaveResult } from '../../types';
import { instantOf, timingProblem, type TappedTime } from './applicatorPhoneFormUtils';
import { getTankSizeProblem, loadTankSizes, SAVED_TANK_FINISH_MESSAGE, UNREADABLE_TANK, type TankSize } from './applicatorTankRead';
import { tankCode } from './tankCode';

export interface RestrictedUseFieldDefinition {
  promptId: string;
  key: string;
  label: string;
}

export interface ApplicatorPhoneField {
  fieldId: string;
  fieldName: string;
  state: string | null;
  plannedAcres: number | null;
  sprayedAcres: number | null;
  closedAcres: number | null;
  /** The latest pass's reported acres left on this field. */
  /** The latest pass's reported acres left, when above 0 (the reader returns 0 also when nothing was reported). */
  reportedAcresLeft: number | null;
  /** Planned acres not yet sprayed or closed. Null when the reader does not provide a balance. */
  plannedAcresLeft: number | null;
  /** Null when the reader does not return the field's restricted-use questions (before #3145). */
  restrictedUsePrompts: RestrictedUseFieldDefinition[] | null;
  /** Grower, county and FSA numbers, which tell same-named fields apart; null when not on file or unreadable. */
  detail: string | null;
  /** Another field on the job shows exactly the same name, state, acres and detail (Mason 2026-12-06: warn, still allow saving). */
  looksLikeAnother: boolean;
}

export interface ApplicatorWorkEntrySummary {
  id: string;
  fieldId: string;
  sprayDateCentral: string;
  startAt: string | null;
  acresSprayed: number;
  resumeNote: string | null;
  /** Gallons this entry sprayed from each tank (acres times its rate). */
  tankUse: { loadId: string; gallons: number }[];
}

export interface ApplicatorPhoneJob {
  id: string;
  jobNumber: string | null;
  status: string;
  readyForReview: boolean;
  jobDate: string | null;
  scheduledTime: string | null;
  plannedAcres: number | null;
  appliedAcres: number | null;
  remainingAcres: number | null;
  /** The job's planned carrier rate (gallons per acre), the default for a pass's actual rate. */
  carrierRateGpa: number | null;
  billedCustomerNames: string[];
  /** Null when the job's field work could not be read. */
  fields: ApplicatorPhoneField[] | null;
  entries: ApplicatorWorkEntrySummary[];
}

export interface ApplicatorLoadChoice extends TankSize {
  loadId: string;
  /** The revision sprayed. */
  revisionId: string;
  /** The load's current revision when the phone read it. */
  observedRevisionId: string;
  vehicleId: string | null;
  label: string;
  /** When the mixer confirmed the tank: no spraying from it before then. */
  mixedAt: string | null;
}

export interface WorkEntryWeatherDraft {
  windSpeedMph: string;
  windDirection: string;
  temperatureF: string;
  humidityPercent: string;
}

export type GaugeDisposition = 'ran_dry' | 'carried' | 'to_tote';

export interface WorkEntryGaugeDraft {
  disposition: GaugeDisposition;
  gallonsLeft: string;
}

export interface WorkEntrySegmentDraft extends TankSize {
  loadId: string;
  revisionId: string;
  observedRevisionId: string;
  vehicleId: string | null;
  acres: string;
  mixedAt: string | null;
}

export interface ApplicatorWorkEntryDraft {
  jobId: string;
  fieldId: string;
  applicatorId: string;
  /** datetime-local value (phone time). */
  startedAt: string;
  finishedAt: string;
  /** The exact moments behind a Now tap, so a clock change cannot shift them. */
  startedNow: TappedTime | null;
  finishedNow: TappedTime | null;
  segments: WorkEntrySegmentDraft[];
  gauge: WorkEntryGaugeDraft | null;
  weather: WorkEntryWeatherDraft;
  /** Answers keyed by restricted-use prompt id. */
  restrictedUseValues: Record<string, string>;
  notes: string;
  pause: { acresLeft: string; resumeNote: string } | null;
  /** Gallons per acre actually sprayed; the database files spray volume and dose from it. */
  carrierRateGpa: string;
  /** Ground crew members who worked this pass (filed on the spray record). */
  crewMemberIds: string[];
}

export interface CrewMemberChoice {
  id: string;
  name: string;
  /** The member's ground crew (plus "1 of 2" when still identical), shown so two people with one name are told apart. */
  detail: string | null;
}

/** Active members of active ground crews, the people a pass can name as its crew. */
export async function loadCrewMemberChoices(): Promise<CrewMemberChoice[]> {
  const { data, error } = await supabaseUntyped
    .from('ground_crew_members')
    .select('id, name, ground_crews!inner(is_active, name)')
    .eq('is_active', true)
    .eq('ground_crews.is_active', true)
    .order('name');
  if (error) throw error;
  return rowsFrom(data).flatMap((row) => (
    typeof row.id === 'string' && typeof row.name === 'string' && row.name.trim()
      ? [{ id: row.id, name: row.name.trim(), detail: isRow(row.ground_crews) ? nullableString(row.ground_crews.name) : null }]
      : []
  )).map((member, _index, members) => ({
    ...member,
    detail: withRepeatTag(member.detail, members.map((other) => `${other.name}|${other.detail}`), `${member.name}|${member.detail}`, members.indexOf(member)),
  }));
}

/**
 * Adds "1 of 2" to a choice whose visible label repeats another's, so the crew never faces two identical
 * choices that would file the wrong field or person on the legal spray record.
 */
function withRepeatTag(detail: string | null, labels: string[], label: string, index: number): string | null {
  const matches = labels.flatMap((other, at) => (other === label ? [at] : []));
  if (matches.length < 2) return detail;
  const tag = `${matches.indexOf(index) + 1} of ${matches.length}`;
  return detail ? `${detail} · ${tag}` : tag;
}

export interface NextLoadProposal {
  fieldId: string;
  fieldName: string;
  reportedAcresLeft: number | null;
  plannedAcresLeft: number | null;
  resumeNote: string | null;
}

interface CrewJobRow {
  id: string;
  job_number: string | null;
  status: string;
  job_date: string | null;
  scheduled_time: string | null;
  total_acres: number | null;
  applied_acres: number | null;
  remaining_acres: number | null;
  carrier_rate_gpa: number | null;
}

interface BilledCustomerRpcRow {
  job_id: string | null;
  customer_id: string;
  farm_name: string | null;
  account_number: string | null;
  is_primary: boolean;
}

interface FieldJobWork {
  readyForReview: boolean;
  fields: ApplicatorPhoneField[];
  entries: ApplicatorWorkEntrySummary[];
}

type Row = Record<string, unknown>;

function nullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

// An unrated pass has no gallons to count; the close check refuses it separately.
function tankUseOf(pass: Row): { loadId: string; gallons: number }[] {
  const rate = nullableNumber(pass.carrier_rate_gpa);
  if (rate === null) return [];
  return rowsFrom(pass.segments).flatMap((segment) => {
    const acres = nullableNumber(segment.applied_acres);
    return typeof segment.load_id === 'string' && acres !== null ? [{ loadId: segment.load_id, gallons: acres * rate }] : [];
  });
}

function isRow(value: unknown): value is Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rowsFrom(value: unknown): Row[] {
  return Array.isArray(value) ? value.filter(isRow) : [];
}

function parseCrewJob(value: Row): CrewJobRow | null {
  if (typeof value.id !== 'string' || typeof value.status !== 'string') return null;
  return {
    id: value.id,
    job_number: nullableString(value.job_number),
    status: value.status,
    job_date: nullableString(value.job_date),
    scheduled_time: nullableString(value.scheduled_time),
    total_acres: nullableNumber(value.total_acres),
    applied_acres: nullableNumber(value.applied_acres),
    remaining_acres: nullableNumber(value.remaining_acres),
    carrier_rate_gpa: nullableNumber(value.carrier_rate_gpa),
  };
}

// Any unreadable prompt row makes the whole list unknown (null), so saving stays closed instead of skipping a question.
function parsePrompts(value: unknown): RestrictedUseFieldDefinition[] | null {
  if (!Array.isArray(value)) return null;
  const prompts: RestrictedUseFieldDefinition[] = [];
  for (const prompt of value) {
    if (!isRow(prompt) || typeof prompt.prompt_id !== 'string' || typeof prompt.label !== 'string') return null;
    prompts.push({ promptId: prompt.prompt_id, key: nullableString(prompt.field_key) ?? prompt.prompt_id, label: prompt.label });
  }
  return prompts;
}

/**
 * Both acre figures are shown side by side and the crew decides (Mason, 2026-12-06): the reader cannot tell a
 * reported 0 from no report, nor whether an office closure came before or after the report.
 */
function acreFiguresFor(field: Record<string, unknown>): Pick<ApplicatorPhoneField, 'reportedAcresLeft' | 'plannedAcresLeft'> {
  const reported = nullableNumber(field.reported_acres_left);
  const planned = nullableNumber(field.acres_left);
  return {
    reportedAcresLeft: reported !== null && reported > 0 ? reported : null,
    plannedAcresLeft: planned === null ? null : Math.max(0, planned),
  };
}

/** Parses get_field_job_work's jsonb (same shape as FieldWorkJobView, plus #3145's per-field state and prompts). */
function parseFieldJobWork(value: unknown): FieldJobWork {
  if (!isRow(value)) throw new Error('get_field_job_work returned no job.');
  const fields = rowsFrom(value.fields).flatMap((field): ApplicatorPhoneField[] => (
    typeof field.field_id === 'string' ? [{
      fieldId: field.field_id,
      fieldName: nullableString(field.field_name) ?? 'Unnamed field',
      state: nullableString(field.state),
      plannedAcres: nullableNumber(field.planned_acres),
      sprayedAcres: nullableNumber(field.sprayed_acres),
      closedAcres: nullableNumber(field.closed_acres),
      ...acreFiguresFor(field),
      restrictedUsePrompts: parsePrompts(field.rup_prompts),
      detail: null,
      looksLikeAnother: false,
    }] : []
  ));
  const entries = rowsFrom(value.passes).flatMap((pass): ApplicatorWorkEntrySummary[] => {
    const passField = isRow(pass.field) ? pass.field : null;
    const fieldId = nullableString(passField?.field_id);
    const sprayDate = nullableString(pass.spray_date);
    if (typeof pass.record_id !== 'string' || !fieldId || !sprayDate || pass.review_decision === 'removed') return [];
    return [{
      id: pass.record_id,
      fieldId,
      sprayDateCentral: sprayDate,
      startAt: nullableString(pass.start_at),
      acresSprayed: nullableNumber(pass.applied_acres) ?? 0,
      resumeNote: nullableString(passField?.resume_note),
      tankUse: tankUseOf(pass),
    }];
  });
  return { readyForReview: value.ready_for_review === true, fields, entries };
}

async function loadFieldJobWork(jobId: string): Promise<FieldJobWork> {
  const { data, error } = await supabaseUntyped.rpc('get_field_job_work', { p_job_id: jobId });
  if (error) throw error;
  return parseFieldJobWork(assertRpcResult<unknown>(data, 'get_field_job_work'));
}

// One batch call; it skips a job the caller can't view instead of raising (Taha, #2620 LOW 3).
async function loadBilledCustomerNames(jobIds: string[]): Promise<{ names: Map<string, string[]>; growers: Map<string, string> }> {
  const names = new Map<string, string[]>();
  const growers = new Map<string, string>();
  if (jobIds.length === 0) return { names, growers };
  try {
    // Sent 50 jobs at a time, so even 20 payers a job stays under the 1,000-row cap, and the request stays short.
    const rows: BilledCustomerRpcRow[] = [];
    for (const chunk of chunkIds(jobIds, 50)) {
      const { data, error } = await supabase.rpc('get_jobs_billed_customers', { p_job_ids: chunk });
      if (error) throw error;
      for (const row of assertRpcResult<BilledCustomerRpcRow[]>(data, 'get_jobs_billed_customers')) rows.push(row);
    }
    for (const row of rows) {
      const name = row.farm_name?.trim();
      if (!row.job_id || !name) continue;
      if (row.customer_id) growers.set(row.customer_id, name);
      const list = names.get(row.job_id) ?? [];
      if (!list.includes(name)) list.push(name);
      names.set(row.job_id, list);
    }
  } catch (err) {
    // Non-fatal: the jobs still show, each with "Grower not available".
    Sentry.captureException(err, { tags: { source: 'fetch', action: 'applicator_phone_billed_customers' } });
  }
  return { names, growers };
}

interface FieldDetail {
  customerId: string | null;
  location: string | null;
}

/** Owner, county and FSA farm/tract/field numbers per field; a failed read only loses the extra detail. */
async function loadFieldDetails(fieldIds: string[]): Promise<Map<string, FieldDetail>> {
  if (fieldIds.length === 0) return new Map();
  const { data, error } = await fetchAllRowsForIds(fieldIds, (idChunk, from, to) => supabase
    .from('fields')
    .select('id, customer_id, county, fsa_farm_number, fsa_tract_number, fsa_field_number', { count: 'exact' })
    .in('id', idChunk)
    .order('id')
    .range(from, to));
  if (error) {
    Sentry.captureException(error, { tags: { source: 'fetch', action: 'applicator_phone_field_details' } });
    return new Map();
  }
  return new Map((data ?? []).map((field) => {
    const fsa = [field.fsa_farm_number && `Farm ${field.fsa_farm_number}`, field.fsa_tract_number && `Tract ${field.fsa_tract_number}`,
      field.fsa_field_number && `Field ${field.fsa_field_number}`].filter(Boolean).join(' ');
    const location = [field.county && `${field.county} County`, fsa && `FSA ${fsa}`].filter(Boolean).join(' · ');
    return [field.id, { customerId: field.customer_id ?? null, location: location || null }] as const;
  }));
}

function withFieldDetails(fields: ApplicatorPhoneField[], details: Map<string, FieldDetail>, growers: Map<string, string>): ApplicatorPhoneField[] {
  const withDetail = fields.map((field) => {
    const known = details.get(field.fieldId);
    const grower = known?.customerId ? growers.get(known.customerId) : undefined;
    return { ...field, detail: [grower, known?.location].filter(Boolean).join(' · ') || null };
  });
  const labels = withDetail.map((field) => `${field.fieldName}|${field.state}|${field.plannedAcres}|${field.detail}`);
  return withDetail.map((field, index) => ({
    ...field,
    detail: withRepeatTag(field.detail, labels, labels[index], index),
    looksLikeAnother: labels.filter((label) => label === labels[index]).length > 1,
  }));
}

/** The signed-in applicator's own scheduled and in-progress jobs. */
export async function loadApplicatorPhoneJobs(applicatorId: string): Promise<ApplicatorPhoneJob[]> {
  // "Ready for review" is in_progress plus field_work_done_at (2.2 contract D5c), not a stored status.
  // Paged, so a long list is never cut off at the server's row cap. The passes and loads come from jsonb functions
  // (one row each), which the cap does not shorten.
  const { data, error } = await fetchAllRows((from, to) => supabaseUntyped
    .from('jobs_crew')
    .select('id, job_number, status, job_date, scheduled_time, total_acres, applied_acres, remaining_acres, carrier_rate_gpa', { count: 'exact' })
    .in('status', ['scheduled', 'in_progress'])
    // The view also shows admins every job and crews the jobs they are dispatched to; this phone saves only as the job's applicator.
    .eq('applicator_id', applicatorId)
    .order('job_date', { ascending: true, nullsFirst: true })
    .order('id')
    .range(from, to));
  if (error) throw error;

  const jobs = rowsFrom(data).map(parseCrewJob).filter((job): job is CrewJobRow => job !== null);
  const [{ names: namesByJob, growers }, workResults] = await Promise.all([
    loadBilledCustomerNames(jobs.map((job) => job.id)),
    Promise.allSettled(jobs.map((job) => loadFieldJobWork(job.id))),
  ]);
  const fieldIds = workResults.flatMap((result) => result.status === 'fulfilled' ? result.value.fields.map((field) => field.fieldId) : []);
  const details = await loadFieldDetails(fieldIds);
  return jobs.map((job, index) => {
    const result = workResults[index];
    const work = result?.status === 'fulfilled' ? result.value : null;
    if (result?.status === 'rejected') {
      Sentry.captureException(result.reason, { tags: { source: 'fetch', action: 'applicator_phone_field_work' } });
    }
    return {
      id: job.id,
      jobNumber: job.job_number,
      status: job.status,
      readyForReview: work?.readyForReview ?? false,
      jobDate: job.job_date,
      scheduledTime: job.scheduled_time,
      plannedAcres: job.total_acres,
      appliedAcres: job.applied_acres,
      remainingAcres: job.remaining_acres,
      carrierRateGpa: job.carrier_rate_gpa,
      billedCustomerNames: namesByJob.get(job.id) ?? [],
      fields: work ? withFieldDetails(work.fields, details, growers) : null,
      entries: work?.entries ?? [],
    };
  });
}

function shortTime(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/**
 * One choice per revision of each load linked to the job: a pass names the revision it sprayed (an earlier one if the
 * tank was corrected or added to since) and the load's current revision as the one it observed.
 */
async function loadRigNames(vehicleIds: string[]): Promise<Map<string, string>> {
  if (vehicleIds.length === 0) return new Map();
  const { data, error } = await supabase.from('vehicles').select('id, vehicle_name').in('id', [...new Set(vehicleIds)]);
  if (error) throw error;
  return new Map((data ?? []).map((vehicle) => [vehicle.id, vehicle.vehicle_name]));
}

// The amount actually mixed tells two same-recipe tanks apart; the per-acre rate is the plan.
function productWithRate(input: Record<string, unknown>): string | null {
  const name = nullableString(input.product_name);
  const rate = nullableNumber(input.rate_per_acre);
  const unit = nullableString(input.rate_unit);
  const amount = nullableNumber(input.amount);
  const amountUnit = nullableString(input.unit);
  if (!name) return null;
  const mixed = amount === null ? null : `${amount}${amountUnit ? ` ${amountUnit}` : ''} mixed`;
  const planned = rate === null ? null : `${rate}${unit ? ` ${unit}` : ''}/ac`;
  const details = [mixed, planned].filter(Boolean).join(', ');
  return details ? `${name} ${details}` : name;
}

export async function loadApplicatorLoadChoices(jobId: string): Promise<ApplicatorLoadChoice[]> {
  const { data, error } = await supabaseUntyped.rpc('get_job_field_loads', { p_job_id: jobId });
  if (error) throw error;
  const loads = rowsFrom(assertRpcResult<unknown>(data, 'get_job_field_loads'));
  const [rigNames, tankSizes] = await Promise.all([
    loadRigNames(loads.map((load) => nullableString(load.vehicle_id)).filter((id): id is string => id !== null)),
    loadTankSizes(loads.map((load) => load.load_id).filter((id): id is string => typeof id === 'string')),
  ]);
  return loads.flatMap((load) => {
    const currentRevisionId = nullableString(load.current_revision_id);
    if (typeof load.load_id !== 'string' || !currentRevisionId) return [];
    const loadId = load.load_id;
    const revisions = rowsFrom(load.revisions).filter((row) => typeof row.revision_id === 'string');
    return revisions.map((revision) => {
      const revisionNumber = nullableNumber(revision.revision_number);
      // Rig and per-acre rates let the applicator tell their own tank from another rig's same-product load.
      const products = rowsFrom(revision.inputs).map(productWithRate).filter(Boolean).join(', ');
      const vehicleId = nullableString(load.vehicle_id);
      const label = [
        vehicleId ? rigNames.get(vehicleId) ?? 'Unnamed rig' : 'No rig',
        tankCode(loadId),
        shortTime(load.confirmed_at),
        revisions.length > 1 ? `mix ${revisionNumber ?? '?'}${revision.revision_id === currentRevisionId ? ' (current)' : ' (earlier)'}` : null,
        products || null,
      ].filter(Boolean).join(' · ');
      return { loadId, revisionId: revision.revision_id as string, observedRevisionId: currentRevisionId,
        vehicleId: nullableString(load.vehicle_id), label, ...(tankSizes.get(loadId) ?? UNREADABLE_TANK),
        mixedAt: nullableString(load.confirmed_at) };
    });
  });
}

export function nextLoadProposalFor(job: ApplicatorPhoneJob, field: ApplicatorPhoneField): NextLoadProposal | null {
  if (!field.plannedAcresLeft && field.reportedAcresLeft === null) return null;
  const latest = job.entries
    .filter((entry) => entry.fieldId === field.fieldId)
    .sort((a, b) => (a.startAt ?? '').localeCompare(b.startAt ?? ''))
    .slice(-1)[0];
  return {
    fieldId: field.fieldId,
    fieldName: field.fieldName,
    reportedAcresLeft: field.reportedAcresLeft,
    plannedAcresLeft: field.plannedAcresLeft,
    resumeNote: latest?.resumeNote ?? null,
  };
}

function isoFromLocal(value: string, tapped: TappedTime | null, label: string): string {
  const date = instantOf(value, tapped);
  if (date === null) throw new ApplicatorEntryInvalidError(`Enter a valid ${label}.`);
  return date.toISOString();
}

function trimmedOrNull(value: string): string | null {
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/** A draft the phone refuses before sending; its message is safe to show. */
class ApplicatorEntryInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApplicatorEntryInvalidError';
  }
}

export function isUncertainApplicatorSaveError(error: unknown): boolean {
  return !(error instanceof ApplicatorEntryInvalidError) && !isDefinitiveRpcRejection(error);
}

// Mason "Up to 5%": the close check accepts calibration drift within 5% of what the tank held.
const TANK_TOLERANCE = 0.05;

// Gallons the supplied saved entries already sprayed from the tank.
export function earlierTankGallons(entries: ApplicatorWorkEntrySummary[], loadId: string): number {
  return entries.flatMap((entry) => entry.tankUse).filter((use) => use.loadId === loadId).reduce((sum, use) => sum + use.gallons, 0);
}

function tankGallonsUsed(segment: WorkEntrySegmentDraft, carrierRateGpa: string, gauge: WorkEntryGaugeDraft | null, earlier: number) {
  const sprayed = Number(segment.acres) * Number(carrierRateGpa) + earlier;
  const left = gauge && gauge.disposition !== 'ran_dry' ? Number(gauge.gallonsLeft) : 0;
  return Number.isFinite(sprayed) && Number.isFinite(left) ? { sprayed, left } : null;
}

export function tankOverdrawMessage(segment: WorkEntrySegmentDraft, carrierRateGpa: string, gauge: WorkEntryGaugeDraft | null, earlier = 0): string | null {
  const savedLeft = segment.savedLeftoverGallons;
  const used = tankGallonsUsed(segment, carrierRateGpa, savedLeft === null ? gauge : null, earlier);
  if (segment.tankGallons === null || !used) return null;
  if (savedLeft !== null) {
    // Allow for floating-point rounding when the pass exactly fills the tank.
    if (used.sprayed + savedLeft <= segment.tankGallons + 1e-6) return null;
    if (savedLeft === 0) {
      return "This tank was already recorded as finished. This pass would use more than the tank held. Check the acres and rate, or ask the office to review the tank's finish.";
    }
    return `This tank was already finished with ${savedLeft} gallons left. This pass would use more than the tank held. Check the acres and rate, or ask the office to review the tank's finish before saving.`;
  }
  const limit = segment.tankGallons * (1 + TANK_TOLERANCE);
  if (used.sprayed + used.left <= limit) return null;
  const earlierText = earlier > 0 ? ` plus ${Math.round(earlier)} from earlier entries` : '';
  return `${segment.acres.trim()} acres at ${carrierRateGpa.trim()} gal/ac is ${Math.round(used.sprayed - earlier)} gallons${earlierText}${used.left > 0 ? ` plus ${used.left} left` : ''}, but this tank held ${segment.tankGallons} gallons. Check the acres, rate, or gallons left.`;
}

// A finished tank whose gallons fall well short may hide a mistyped reading; the same tank can also have sprayed
// another job's field, so the applicator confirms instead of being refused (Mason 2026-12-07).
export function tankShortMessage(segment: WorkEntrySegmentDraft, carrierRateGpa: string, gauge: WorkEntryGaugeDraft | null, earlier = 0): string | null {
  const used = tankGallonsUsed(segment, carrierRateGpa, gauge, earlier);
  if (segment.tankGallons === null || !gauge || !used || used.sprayed + used.left >= segment.tankGallons * (1 - TANK_TOLERANCE)) return null;
  return `${Math.round(segment.tankGallons - used.sprayed - used.left)} gallons from this tank are not accounted for. Check the gallons left.`;
}

export function buildWorkPassPayload(draft: ApplicatorWorkEntryDraft) {
  if (draft.segments.length === 0) throw new ApplicatorEntryInvalidError('Choose the load you sprayed.');
  // One tank per entry (Mason 2026-12-07), so each tank's leftover reading is recorded.
  if (draft.segments.length > 1) throw new ApplicatorEntryInvalidError('Save each tank as its own entry.');
  const gaugeSegment = draft.segments[0];
  const sizeProblem = getTankSizeProblem(gaugeSegment);
  if (sizeProblem !== null) throw new ApplicatorEntryInvalidError(sizeProblem);
  if (gaugeSegment.savedLeftoverGallons !== null && draft.gauge !== null) throw new ApplicatorEntryInvalidError(SAVED_TANK_FINISH_MESSAGE);
  if (!(Number(draft.carrierRateGpa) > 0)) throw new ApplicatorEntryInvalidError('Enter the gallons per acre you sprayed.');
  const overTank = tankOverdrawMessage(gaugeSegment, draft.carrierRateGpa, draft.gauge);
  if (overTank) throw new ApplicatorEntryInvalidError(overTank);
  const timing = timingProblem(draft, gaugeSegment.mixedAt);
  if (timing) throw new ApplicatorEntryInvalidError(timing);
  const weather = draft.weather;
  const hasWeather = [weather.windSpeedMph, weather.windDirection, weather.temperatureF, weather.humidityPercent].some((v) => v.trim() !== '');
  const pass = {
    applicator_id: draft.applicatorId,
    // The gauge must be on a load this pass's rig carried, so the pass takes that load's rig.
    vehicle_id: gaugeSegment.vehicleId,
    field_id: draft.fieldId,
    start_at: isoFromLocal(draft.startedAt, draft.startedNow, 'start time'),
    end_at: draft.finishedAt ? isoFromLocal(draft.finishedAt, draft.finishedNow, 'finish time') : null,
    // Omitted on purpose: with segments the database stores their total as the pass's acres.
    acres_left: draft.pause ? trimmedOrNull(draft.pause.acresLeft) : null,
    resume_note: draft.pause ? trimmedOrNull(draft.pause.resumeNote) : null,
    notes: trimmedOrNull(draft.notes),
    carrier_rate_gpa: draft.carrierRateGpa.trim(),
    crew_member_ids: draft.crewMemberIds,
    segments: draft.segments.map((segment) => ({
      load_id: segment.loadId,
      sprayed_revision_id: segment.revisionId,
      observed_revision_id: segment.observedRevisionId,
      applied_acres: segment.acres.trim(),
    })),
    rup_values: Object.entries(draft.restrictedUseValues)
      .filter(([, value]) => value.trim() !== '')
      .map(([promptId, value]) => ({ prompt_id: promptId, value: value.trim() })),
    start_weather: hasWeather ? {
      time: draft.startedAt.slice(11, 16),
      temp_f: trimmedOrNull(weather.temperatureF),
      wind_direction: trimmedOrNull(weather.windDirection),
      wind_mph: trimmedOrNull(weather.windSpeedMph),
      humidity_pct: trimmedOrNull(weather.humidityPercent),
      source: 'manual',
    } : null,
  };
  const loadFinished = draft.gauge ? {
    load_id: gaugeSegment.loadId,
    observed_revision_id: gaugeSegment.observedRevisionId,
    leftover_gallons: draft.gauge.disposition === 'ran_dry' ? '0' : draft.gauge.gallonsLeft.trim(),
    disposition: draft.gauge.disposition,
  } : null;
  return { pass, loadFinished };
}

export async function saveApplicatorWorkEntry(
  draft: ApplicatorWorkEntryDraft,
  idempotencyKey: string,
): Promise<{ recordId: string; duplicate: boolean }> {
  const { pass, loadFinished } = buildWorkPassPayload(draft);
  const { data, error } = await supabaseUntyped.rpc('save_field_work_pass', {
    p_job_id: draft.jobId,
    p_pass: pass,
    p_record_id: null,
    p_expected_version: null,
    p_load_finished: loadFinished,
    p_idempotency_key: idempotencyKey,
  });
  if (error) throw error;
  const result = assertRpcResult<FieldWorkPassSaveResult>(data, 'save_field_work_pass');
  return { recordId: result.record_id, duplicate: result.duplicate === true };
}

export async function markApplicatorJobDone(jobId: string, idempotencyKey: string): Promise<void> {
  const { data, error } = await supabaseUntyped.rpc('set_field_job_done', {
    p_job_id: jobId,
    p_done: true,
    p_idempotency_key: idempotencyKey,
  });
  if (error) throw error;
  assertRpcResult(data, 'set_field_job_done');
}

/** The database's own sentence from a FIELD_* refusal ("FIELD_LOAD_CHANGED: This load changed..."), else the fallback. */
export function applicatorErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApplicatorEntryInvalidError) return error.message;
  const message = isRow(error) && typeof error.message === 'string' ? error.message : '';
  const match = /^(?:FIELD_[A-Z_]+|JOB_[A-Z_]+):\s*(.+)$/s.exec(message);
  return match ? match[1] : fallback;
}
