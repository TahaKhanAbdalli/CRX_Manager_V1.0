// Read-only details the office needs to tell look-alike passes and fields apart (Sol round 1 on the office close screen):
// which tank each pass sprayed and what was in it, and farm / FSA numbers for fields that share a name. The office may
// read these tables directly (field_loads*_office_select, 20270413210000); nothing here writes.
import { supabaseUntyped } from '../../lib/db';
import { fetchAllRowsForIds } from '../../lib/pagedRead';
import { Sentry } from '../../lib/sentry';
import type { FieldJobWork } from './fieldWorkReviewModel';

export interface TankInfo {
  loadId: string; confirmedAt: string; gallons: number; mixedBy: string; contents: string;
  mix: 'complete' | 'missing' | 'tooLong';
}
export interface FieldWorkDetails {
  tanks: Map<string, TankInfo>;
  /** The job has at least one confirmed tank; the database refuses End unsprayed without one. */
  jobHasLoad: boolean;
  /** Field id → "Farm · FSA farm/tract/field · County", for telling same-named fields apart. */
  fieldTags: Map<string, string>;
  /** Pass record id → gallons per acre; two look-alike passes can differ only in the rate that sets the filed dose. */
  rates: Map<string, number | null>;
  /** Pass record id → crew member names saved with the pass (close copies them into the legal record). */
  /** null when the crew lines could not be read in full; look-alike decisions then wait. */
  crew: Map<string, string[]> | null;
  /** Product id → name, for restricted-use answers given for a particular product. */
  productNames: Map<string, string>;
}

const unique = (values: string[]) => [...new Set(values)];
/** The API returns at most this many rows per read (Supabase default max-rows). */
const TANK_INPUT_READ_CAP = 1000;
const amount = (value: number) => Number(value).toLocaleString('en-US', { maximumFractionDigits: 3 });

interface FieldTagRow {
  id: string; county: string | null; fsa_farm_number: string | null; fsa_tract_number: string | null; fsa_field_number: string | null;
  override_acres: number | string | null; measured_acres: number | string | null; total_acres: number | string | null;
  customer: { farm_name: string | null } | { farm_name: string | null }[] | null;
}

function fieldTag(row: FieldTagRow): string {
  const customer = Array.isArray(row.customer) ? row.customer[0] : row.customer;
  const fsa = [row.fsa_farm_number && `farm ${row.fsa_farm_number}`, row.fsa_tract_number && `tract ${row.fsa_tract_number}`,
    row.fsa_field_number && `field ${row.fsa_field_number}`].filter(Boolean).join(', ');
  // The field's whole size, as the extra-field list counts it: a job's planned acres are a different measure (Sol r2).
  const size = Number(row.override_acres ?? row.measured_acres ?? row.total_acres ?? 0);
  return [customer?.farm_name, fsa && `FSA ${fsa}`, row.county && `${row.county} County`, size > 0 && `${amount(size)} ac field`].filter(Boolean).join(' · ');
}

export async function readFieldTags(ids: string[]): Promise<Map<string, string>> {
  const tags = new Map<string, string>();
  const wanted = unique(ids.filter(Boolean));
  if (wanted.length === 0) return tags;
  // In batches: a long id list in one request can pass the gateway's URL limit (Sol r2).
  for (let at = 0; at < wanted.length; at += 100) {
    const { data, error } = await supabaseUntyped.from('fields')
      .select('id, county, fsa_farm_number, fsa_tract_number, fsa_field_number, override_acres, measured_acres, total_acres, customer:customers(farm_name)')
      .in('id', wanted.slice(at, at + 100));
    if (error) throw error;
    for (const row of (data ?? []) as FieldTagRow[]) tags.set(row.id, fieldTag(row));
  }
  return tags;
}

/**
 * Labels for items that may share a name: a name used once stays as is; a repeated name gets its tag; if the tags
 * still match (or one is missing), the label is null so the caller refuses to offer an ambiguous choice.
 */
export function distinctLabels(items: { id: string; name: string }[], tags: Map<string, string>): Map<string, string | null> {
  const count = (key: (i: { id: string; name: string }) => string) => {
    const seen = new Map<string, number>();
    for (const item of items) seen.set(key(item), (seen.get(key(item)) ?? 0) + 1);
    return seen;
  };
  const byName = count((i) => i.name);
  const byTagged = count((i) => `${i.name}\u0000${tags.get(i.id) ?? ''}`);
  const labels = new Map<string, string | null>();
  for (const item of items) {
    const tag = tags.get(item.id);
    if ((byName.get(item.name) ?? 0) <= 1) labels.set(item.id, item.name);
    else if (tag && (byTagged.get(`${item.name}\u0000${tag}`) ?? 0) <= 1) labels.set(item.id, `${item.name} (${tag})`);
    else labels.set(item.id, null);
  }
  return labels;
}

/** Pass record id → gallons per acre (null when none was recorded). A pass missing from the map could not be read. */
async function readPassRates(recordIds: string[]): Promise<Map<string, number | null>> {
  const rates = new Map<string, number | null>();
  if (recordIds.length === 0) return rates;
  const records = await supabaseUntyped.from('job_applied_records').select('id, carrier_rate_gpa').in('id', recordIds);
  if (records.error) throw records.error;
  for (const r of (records.data ?? []) as { id: string; carrier_rate_gpa: number | null }[]) {
    rates.set(r.id, r.carrier_rate_gpa == null || Number(r.carrier_rate_gpa) <= 0 ? null : Number(r.carrier_rate_gpa));
  }
  return rates;
}

interface LoadRow {
  id: string; confirmed_at: string; finished_gallons: number; mixed_by_name: string; current_revision_id: string | null;
  carried_in_gallons: number | null; carried_in_from_load_id: string | null;
}
interface InputRow {
  load_id: string; revision_id: string; product_name: string; input_amount: number; input_unit: string; is_carried_in?: boolean;
  stock_amount: number | null; stock_unit: string | null;
}
const LOAD_COLUMNS = 'id, confirmed_at, finished_gallons, mixed_by_name, current_revision_id, carried_in_gallons, carried_in_from_load_id';
/** The same depth limit as the database's carried-mix walk (_field_load_carried_mix). */
const CARRY_DEPTH = 100;
const TOO_LONG = Symbol('history beyond filing limit');
const tankGallons = (load: LoadRow) => Number(load.finished_gallons) + Number(load.carried_in_gallons ?? 0);
const carries = (load: LoadRow) => Number(load.carried_in_gallons ?? 0) > 0;

/**
 * What a tank holds from earlier tanks, worked out as _field_load_carried_mix does: each earlier tank's products (in stock
 * units) scaled by the share of that tank carried forward. null when a tank in the chain could not be read; a product with
 * no stock-unit conversion is named with its amount unknown, so the office sees it (close refuses it until fixed).
 */
function carriedProducts(load: LoadRow, loads: Map<string, LoadRow>, inputs: InputRow[]): string | null | typeof TOO_LONG {
  const unconverted = new Set<string>();
  const totals = new Map<string, { name: string; unit: string; amount: number }>();
  let source = load.carried_in_from_load_id ? loads.get(load.carried_in_from_load_id) : undefined;
  if (!source) return null;
  let scale = Number(load.carried_in_gallons) / tankGallons(source);
  for (let depth = 1; ; depth++) {
    if (!source.current_revision_id || !Number.isFinite(scale)) return null;
    for (const line of inputs) {
      if (line.revision_id !== source.current_revision_id) continue;
      if (line.stock_amount === null) {
        if (Number(line.input_amount) > 0) unconverted.add(line.product_name);
        continue;
      }
      const key = `${line.product_name}\u0000${line.stock_unit ?? ''}`;
      const row = totals.get(key) ?? { name: line.product_name, unit: line.stock_unit ?? '', amount: 0 };
      row.amount += Number(line.stock_amount) * scale;
      totals.set(key, row);
    }
    if (!carries(source)) break;
    if (!source.carried_in_from_load_id) return null;
    if (depth >= CARRY_DEPTH) return TOO_LONG;
    const next = loads.get(source.carried_in_from_load_id);
    if (!next) return null;
    scale *= Number(source.carried_in_gallons) / tankGallons(next);
    source = next;
  }
  const listed = [...totals.values()].sort((a, b) => a.name.localeCompare(b.name)).map((t) => `${t.name} ${amount(t.amount)} ${t.unit}`.trim());
  const missing = [...unconverted].sort().map((name) => `${name} (amount unknown: no stock-unit conversion)`);
  return [...listed, ...missing].join(', ');
}

/** Product id → name for the given ids. */
async function readProductNames(ids: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const wanted = unique(ids.filter(Boolean));
  if (wanted.length === 0) return names;
  const read = await supabaseUntyped.from('products').select('id, product_name').in('id', wanted);
  if (read.error) throw read.error;
  for (const row of (read.data ?? []) as { id: string; product_name: string }[]) names.set(row.id, row.product_name);
  return names;
}

/** Pass record id → crew member names saved with the pass. */
async function readPassCrew(recordIds: string[]): Promise<Map<string, string[]>> {
  const crew = new Map<string, string[]>(recordIds.map((id) => [id, []]));
  if (recordIds.length === 0) return crew;
  const read = await supabaseUntyped.from('job_applied_record_crew').select('application_record_id, member_name_snapshot, crew_name_snapshot').in('application_record_id', recordIds);
  if (read.error) throw read.error;
  // A read that may have hit the server's row cap would show passes past it as having no crew.
  if ((read.data ?? []).length >= TANK_INPUT_READ_CAP) throw new Error('Too many crew lines to show at once.');
  for (const row of (read.data ?? []) as { application_record_id: string; member_name_snapshot: string | null; crew_name_snapshot?: string | null }[]) {
    // The crew name tells apart members of the same name on different crews (Sol r2).
    const name = row.member_name_snapshot ?? 'Unnamed crew member';
    crew.get(row.application_record_id)?.push(row.crew_name_snapshot ? `${name} (${row.crew_name_snapshot})` : name);
  }
  for (const names of crew.values()) names.sort((a, b) => a.localeCompare(b));
  return crew;
}

/** One tank as the review shows it: its own lines on the current revision, then what it carried in. */
function tankInfo(load: LoadRow, loads: Map<string, LoadRow>, inputRows: InputRow[]): TankInfo {
  const contents = inputRows.filter((i) => i.load_id === load.id && i.revision_id === load.current_revision_id)
    .map((i) => `${i.product_name} ${amount(i.input_amount)} ${i.input_unit}${i.is_carried_in ? ' (carried in)' : ''}`).join(', ');
  // Mix carried from an earlier tank is part of what this tank sprayed: list its products and gallons.
  let carried = '';
  let mix: TankInfo['mix'] = load.current_revision_id ? 'complete' : 'missing';
  if (carries(load)) {
    const products = carriedProducts(load, loads, inputRows);
    carried = `; carried in from an earlier tank: ${amount(Number(load.carried_in_gallons))} gal`;
    if (products === TOO_LONG) {
      if (load.current_revision_id) mix = 'tooLong';
      carried += ` (more than ${CARRY_DEPTH} earlier tanks, this pass cannot be filed)`;
    } else if (products === null) {
      mix = 'missing';
      carried += ' (its products could not be read)';
    } else if (products) carried += ` holding ${products}`;
  }
  return { loadId: load.id, confirmedAt: load.confirmed_at, gallons: tankGallons(load), mixedBy: load.mixed_by_name, mix, contents: `${contents || 'no products listed'}${carried}` };
}

/** The job's tanks, each with its full volume and contents (carried-in products included). */
async function readTanks(ids: string[]): Promise<Map<string, TankInfo>> {
  const tanks = new Map<string, TankInfo>();
  if (ids.length === 0) return tanks;
  // The job's tanks, then the earlier tanks they carried mix from (another job's tanks too), so carried products show.
  const loads = new Map<string, LoadRow>();
  const asked = new Set<string>();
  for (let want = ids; want.length > 0 && asked.size <= CARRY_DEPTH * ids.length;) {
    want.forEach((id) => asked.add(id));
    const read = await supabaseUntyped.from('field_loads').select(LOAD_COLUMNS).in('id', want);
    if (read.error) throw read.error;
    for (const row of (read.data ?? []) as LoadRow[]) loads.set(row.id, row);
    if (loads.size >= TANK_INPUT_READ_CAP) throw new Error('Too many tank lines to show at once.');
    want = unique([...loads.values()].flatMap((l) => carries(l) && l.carried_in_from_load_id && !asked.has(l.carried_in_from_load_id)
      ? [l.carried_in_from_load_id] : []));
  }
  const revisions = unique([...loads.values()].map((l) => l.current_revision_id ?? '').filter(Boolean));
  // Earlier tanks can take a single read past the row cap. Compare only complete, counted pages.
  const inputs = await fetchAllRowsForIds<InputRow, string>(revisions, (chunk, from, to) =>
    supabaseUntyped.from('field_load_inputs')
      .select('id, load_id, revision_id, product_name, input_amount, input_unit, is_carried_in, stock_amount, stock_unit', { count: 'exact' })
      .in('revision_id', chunk).order('id').range(from, to));
  if (inputs.error) throw inputs.error;
  const inputRows = (inputs.data ?? []) as InputRow[];
  for (const id of ids) {
    const load = loads.get(id);
    if (load) tanks.set(load.id, tankInfo(load, loads, inputRows));
  }
  return tanks;
}

export async function readFieldWorkDetails(jobId: string, work: FieldJobWork): Promise<FieldWorkDetails> {
  const links = await supabaseUntyped.from('field_load_jobs').select('load_id').eq('job_id', jobId);
  if (links.error) throw links.error;
  const jobLoads = ((links.data ?? []) as { load_id: string }[]).map((row) => row.load_id);
  // Only pass cards display mixes. A job with no passes needs just the confirmed link.
  const ids = unique(work.passes.flatMap((pass) => pass.segments.map((segment) => segment.load_id)));
  // A tag read failure only leaves same-named fields untold (and unactionable); the tanks still show.
  const fieldTags = await readFieldTags([...work.fields.map((f) => f.field_id), ...work.passes.map((p) => p.field.field_id ?? '')])
    .catch(() => new Map<string, string>());
  const recordIds = work.passes.map((p) => p.record_id);
  const rates = await readPassRates(recordIds).catch(() => new Map<string, number | null>());
  // These two only add words to the cards: a failed read must not throw away the tanks and rates read above (Sol r1).
  const crew = await readPassCrew(recordIds).catch(() => null);
  const productNames = await readProductNames(work.passes.flatMap((p) => (p.field.rup_values ?? []).map((a) => a.product_id ?? ''))).catch(() => new Map<string, string>());
  // End unsprayed needs the confirmed job link, independent of the tank contents.
  const tanks = await readTanks(ids).catch((error) => {
    Sentry.captureException(error, { tags: { source: 'fieldWorkDetails', action: 'readTanks' } });
    return new Map<string, TankInfo>();
  });
  return { tanks, jobHasLoad: jobLoads.length > 0, fieldTags, rates, crew, productNames };
}
