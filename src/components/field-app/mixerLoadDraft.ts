// What the mixer edits before confirming or correcting a load, and how it becomes the database request.
// The database derives each product's source (CRX stock or Customer) from the job line it names, so a planned
// product must keep its line id; a product picked in place of a planned one is a substitute for that line.
import type { FieldLoad, LoadInputRequest, MixInput, MixableJob, RecipeLine, Choice, LeftoverDisposition } from './mixerTabletApi';

export interface DraftInput {
  key: string;
  product_id: string;
  product_name: string;
  amount: string;
  unit: string;
  job_id: string | null;
  job_chemical_id: string | null;
  substitute_for: string | null;
  rate_per_acre: number | null;
  rate_unit: string | null;
  warehouse_id: string;
  source_label: string | null;
  /** The line's own product and source, so a substitute can be undone. */
  planned_product_id: string | null;
  planned_source_label: string | null;
  /** The planned line's own warehouse, put back with its product when a substitute is undone (mr-e). */
  planned_warehouse_id: string | null;
  /** The plan, shown beside the amount box: "Plan: 0.25 gal/ac × 40 ac = 10 gal". The box itself starts blank. */
  plan_hint: string | null;
}

let nextKey = 0;
const newKey = () => `input-${nextKey++}`;

/** A per-acre unit ("fl oz/ac", "gal per acre", "GPA") as the tank-total unit the database wants ("fl oz", "gal"). */
export function tankUnit(rateUnit: string | null): string {
  const unit = (rateUnit ?? '').trim();
  if (/^gpa$/i.test(unit)) return 'gal';
  return unit.replace(/\s*(\/|\bper\b)\s*(ac|acre|acres|a)\.?$/i, '').trim();
}

/** Rounds a plan amount to 4 significant digits for reading: a small dose never shows as 0 (Luna r2 MED 3). */
export const readable = (value: number) => String(Number(value.toPrecision(4)));

/** The plan's tank total for some acres, as "1280 fl oz"; null when the rate, unit or acres are missing. */
export function planTotal(rate: number | null, rateUnit: string | null, acres: number): string | null {
  if (rate == null || !rateUnit || !(acres > 0)) return null;
  return `${readable(rate * acres)} ${tankUnit(rateUnit)}`;
}

/**
 * The plan for one product on this job, as a hint only. Amount boxes start blank and the mixer types what really went
 * in (Mason, 2026-12-06, mt-c): a suggested amount cannot know the carried-in solution's chemicals, a product the crew
 * removed, or a part tank, so it could take the wrong stock.
 */
function planHint(rate: number | null, rateUnit: string | null, acres: number): string | null {
  const total = planTotal(rate, rateUnit, acres);
  return total && `Plan: ${rate} ${rateUnit} × ${readable(acres)} ac = ${total}`;
}

function warehouseIdFor(name: string | null, warehouses: Choice[]): string {
  // A planned warehouse that is no longer active is left blank for the mixer to pick, never swapped for Main (Sol r1 MED).
  const wanted = (name ?? '').trim().toLowerCase() || 'main warehouse';
  return warehouses.find((w) => w.name.trim().toLowerCase() === wanted)?.id ?? '';
}

/** A job's planned lines as tank rows: amounts blank, the plan for its acres left shown as a hint. */
export function draftFromRecipe(lines: RecipeLine[], acres: number, warehouses: Choice[]): DraftInput[] {
  return lines.map((line) => ({
    key: newKey(),
    product_id: line.product_id,
    product_name: line.product_name,
    amount: '',
    unit: tankUnit(line.rate_unit) || tankUnit(line.unit),
    job_id: line.job_id,
    job_chemical_id: line.id,
    substitute_for: null,
    rate_per_acre: line.rate_per_acre,
    rate_unit: line.rate_unit,
    warehouse_id: warehouseIdFor(line.warehouse, warehouses),
    source_label: line.customer_supplied ? '(customer)' : line.source_label,
    planned_product_id: line.product_id,
    planned_source_label: line.customer_supplied ? '(customer)' : line.source_label,
    planned_warehouse_id: warehouseIdFor(line.warehouse, warehouses),
    plan_hint: planHint(line.rate_per_acre, line.rate_unit, acres),
  }));
}

/**
 * Rows from saved load inputs, keeping each row's job line. For a correction (no `next`) the amounts are the saved
 * ones. For the next tank (`next`) the amounts start blank with the plan as a hint; inputs of other jobs are left out,
 * a product added off the plan stays in, and one corrected to 0 (taken out of the mix) stays out (Sol r3 HIGH 2).
 */
export function draftFromInputs(inputs: MixInput[], warehouses: Choice[], next?: { jobId: string; acres: number; offPlan: boolean }): DraftInput[] {
  return inputs
    .filter((input) => !next || ((input.originating_job_id == null ? next.offPlan : input.originating_job_id === next.jobId) && input.amount > 0))
    .map((input) => {
      const planUnit = input.rate_per_acre != null && input.rate_unit != null;
      return {
      key: newKey(),
      product_id: input.product_id,
      product_name: input.product_name,
      amount: next ? '' : String(input.amount),
      unit: next && planUnit ? tankUnit(input.rate_unit) : input.unit,
      job_id: input.originating_job_id ?? null,
      job_chemical_id: input.substitute_for ? null : input.originating_job_chemical_id ?? null,
      substitute_for: input.substitute_for ?? null,
      rate_per_acre: input.rate_per_acre,
      rate_unit: input.rate_unit,
      warehouse_id: input.warehouse_id ?? warehouseIdFor(input.warehouse, warehouses),
      source_label: input.customer_supplied ? '(customer)' : input.source_label,
      // A substitute's planned product is not in the saved input; undoing it means removing the row.
      planned_product_id: input.substitute_for ? null : input.product_id,
      planned_source_label: input.substitute_for ? null : (input.customer_supplied ? '(customer)' : input.source_label),
      planned_warehouse_id: input.substitute_for ? null : (input.warehouse_id ?? warehouseIdFor(input.warehouse, warehouses)),
      plan_hint: next ? planHint(input.rate_per_acre, input.rate_unit, next.acres) : null,
      };
    });
}

/** The current revision's inputs of a load (the contents the next correction starts from). */
export function currentInputs(load: FieldLoad): MixInput[] {
  return load.revisions.find((r) => r.revision_id === load.current_revision_id)?.inputs ?? [];
}

/**
 * The first proposal for a tank. A job's first tank starts from its plan. A later tank repeats the job's last tank
 * exactly (its warehouses, substitutes and off-plan products: Sol r2 HIGH 6), unless the office saved the job's products
 * since then: that tank starts fresh from the current plan and the job is named in `changedPlan` (Mason, 2026-12-10,
 * option A). A plan that could not be read (null) leaves the last tank as it is. Jobs with neither plan nor tank are named
 * in `noPlan`.
 */
export function proposeRows(jobs: MixableJob[], recipe: RecipeLine[] | null, warehouses: Choice[]): { rows: DraftInput[]; noPlan: string[]; changedPlan: string[] } {
  const rows: DraftInput[] = [];
  const noPlan: string[] = [];
  const changedPlan: string[] = [];
  const sharedLoads = new Set<string>();
  for (const job of jobs) {
    const lines = (recipe ?? []).filter((line) => line.job_id === job.job_id);
    const last = job.rig_last_load;
    if (!last) {
      if (lines.length > 0) rows.push(...draftFromRecipe(lines, job.acres_left, warehouses));
      else noPlan.push(job.job_number);
      continue;
    }
    const lastInputs = currentInputs(last);
    if (recipe && planChangedSince(lines, lastInputs, job.job_id, last.confirmed_at)) {
      rows.push(...draftFromRecipe(lines, job.acres_left, warehouses));
      changedPlan.push(job.job_number);
      continue;
    }
    // Off-plan products of a load shared by several picked jobs are listed once, not once per job (Luna r6 MED 3).
    const offPlan = !sharedLoads.has(last.load_id);
    sharedLoads.add(last.load_id);
    rows.push(...draftFromInputs(lastInputs, warehouses, { jobId: job.job_id, acres: job.acres_left, offPlan })
      .map((row) => withPlannedProduct(row, lines, warehouses)));
  }
  return { rows, noPlan, changedPlan };
}

/**
 * A fingerprint of the plan a tank form was opened on: its lines and their save times. The tablet compares it again at
 * Confirm, so a tank mixed from a plan the office changed while the form was open is started again from the new plan,
 * not saved and repeated (Luna HIGH on option A).
 */
export function planFingerprint(lines: RecipeLine[]): string {
  return lines.map((line) => `${line.id}@${line.saved_at ?? ''}`).sort().join(',');
}

/**
 * Whether the office saved the job's products after its last tank: a line saved later (save_job re-inserts every line,
 * 20270422230000), a line the last tank named that is gone, a line with no saved time (that database change not
 * applied yet), which errs toward the plan, or a planned line whose rate differs from what the last tank sent. An emptied
 * plan is a change only for a tank that named a planned line (that line is gone); a tank of off-plan products alone is
 * repeated, so once the crew confirms a tank on an empty plan the next one keeps it (Codex App P2, 4869802442). The one
 * case this misses, an all-off-plan tank on a full plan that the office then empties, still repeats what the crew mixed.
 */
function planChangedSince(lines: RecipeLine[], lastInputs: MixInput[], jobId: string, confirmedAt: string): boolean {
  const tankTime = Date.parse(confirmedAt);
  // Strictly before: a JS time keeps only milliseconds, so a save in the tank's own millisecond counts as a change (Luna MED).
  if (lines.some((line) => !line.saved_at || !(Date.parse(line.saved_at) < tankTime))) return true;
  const byId = new Map(lines.map((line) => [line.id, line]));
  return lastInputs.some((input) => {
    if (input.originating_job_id !== jobId) return false;
    if ([input.originating_job_chemical_id, input.substitute_for].some((lineId) => lineId != null && !byId.has(lineId))) return true;
    // A planned row sends its plan's rate, so a different rate means the plan changed while that tank's form was open;
    // a save time alone can come before that confirm (Luna HIGH on 20270422230000).
    const line = input.substitute_for == null && input.originating_job_chemical_id ? byId.get(input.originating_job_chemical_id) : undefined;
    return line != null && (Number(line.rate_per_acre) !== Number(input.rate_per_acre) || (line.rate_unit ?? '').trim() !== (input.rate_unit ?? '').trim());
  });
}

/**
 * A substitute carried over from the last tank remembers its planned line's own product and source, so picking the
 * planned product again (say the customer's product has arrived) restores the line, not a CRX substitute (Sol r3 HIGH 3).
 */
export function withPlannedProduct(row: DraftInput, lines: RecipeLine[], warehouses: Choice[]): DraftInput {
  const line = row.substitute_for ? lines.find((l) => l.id === row.substitute_for) : undefined;
  return line ? {
    ...row, planned_product_id: line.product_id, planned_source_label: line.customer_supplied ? '(customer)' : line.source_label,
    planned_warehouse_id: warehouseIdFor(line.warehouse, warehouses),
  } : row;
}

/**
 * Rows that are unsafe without the job's plan: a substitute from the last tank does not know its planned product, so
 * picking the customer's own product again would be sent as a CRX substitute (Codex App P2 on #3202).
 */
export function needsPlan(rows: DraftInput[]): boolean {
  return rows.some((row) => row.substitute_for != null && row.planned_product_id == null);
}

/** An empty row for a product nobody planned; it is CRX stock. */
export function unplannedInput(warehouses: Choice[]): DraftInput {
  return {
    key: newKey(), product_id: '', product_name: '', amount: '', unit: '', job_id: null, job_chemical_id: null,
    substitute_for: null, rate_per_acre: null, rate_unit: null, warehouse_id: warehouseIdFor(null, warehouses), source_label: null,
    planned_product_id: null, planned_source_label: null, planned_warehouse_id: null, plan_hint: null,
  };
}

/**
 * Picking another product on a planned row makes it a substitute for that row's line (CRX stock, flagged for the
 * office); picking the planned product again puts the line back, with its own source.
 */
export function changeProduct(row: DraftInput, product: Choice): DraftInput {
  const line = row.job_chemical_id ?? row.substitute_for;
  if (!line) return { ...row, product_id: product.id, product_name: product.name };
  if (product.id === row.planned_product_id) {
    // The planned line's own warehouse comes back with it; the substitute's warehouse is not the line's (mr-e).
    return {
      ...row, product_id: product.id, product_name: product.name, job_chemical_id: line, substitute_for: null,
      source_label: row.planned_source_label, warehouse_id: row.planned_warehouse_id ?? row.warehouse_id,
    };
  }
  return { ...row, product_id: product.id, product_name: product.name, job_chemical_id: null, substitute_for: line, source_label: null };
}

/** Problems a person can fix before sending; the database checks everything again. Empty when ready. */
export function draftProblems(rows: DraftInput[], allowZero: boolean): string[] {
  const problems: string[] = [];
  if (rows.length === 0) problems.push('Add at least one product.');
  rows.forEach((row, index) => {
    const label = row.product_name || `Row ${index + 1}`;
    const amount = Number(row.amount);
    if (!row.product_id) problems.push(`${label}: pick a product.`);
    if (row.amount.trim() === '' || !Number.isFinite(amount) || amount < 0 || (!allowZero && amount === 0)) {
      problems.push(`${label}: enter the amount put in the tank${allowZero ? '' : ' (more than 0)'}.`);
    }
    if (!row.unit.trim()) problems.push(`${label}: enter the unit (for example gal or fl oz).`);
    else if (/\/|\bper\b|gpa$/i.test(row.unit.trim())) problems.push(`${label}: enter the tank total unit, not a per-acre rate.`);
    if (!row.warehouse_id) problems.push(`${label}: pick the warehouse it came from.`);
  });
  return problems;
}

export function toRequest(rows: DraftInput[]): LoadInputRequest[] {
  return rows.map((row) => {
    const input: LoadInputRequest = { product_id: row.product_id, amount: Number(row.amount), unit: row.unit.trim(), warehouse_id: row.warehouse_id };
    if (row.job_id) input.job_id = row.job_id;
    if (row.job_chemical_id) input.job_chemical_id = row.job_chemical_id;
    if (row.substitute_for) input.substitute_for = row.substitute_for;
    if (row.rate_per_acre != null) input.rate_per_acre = row.rate_per_acre;
    if (row.rate_unit) input.rate_unit = row.rate_unit;
    return input;
  });
}

export interface LeftoverChoice { disposition: LeftoverDisposition; gallons: number }

/** Leftover as the database wants it: ran dry and none are 0 gallons; carried and to tote need gallons above 0. */
export function leftoverProblem(disposition: LeftoverDisposition | '', gallonsText: string): string | null {
  if (!disposition) return 'Pick what happened to the leftover.';
  if (disposition === 'ran_dry' || disposition === 'none') return null;
  const gallons = Number(gallonsText);
  return gallonsText.trim() !== '' && Number.isFinite(gallons) && gallons > 0 ? null : 'Enter how many gallons were left.';
}

export function leftoverGallons(disposition: LeftoverDisposition, gallonsText: string): number {
  return disposition === 'ran_dry' || disposition === 'none' ? 0 : Number(gallonsText);
}

export const LEFTOVER_LABELS: Record<LeftoverDisposition, string> = {
  ran_dry: 'Ran dry',
  carried: 'Carried to next load',
  to_tote: 'To a tote',
  none: 'None (dry load)',
};
