import { describe, expect, it } from 'vitest';
import { changeProduct, draftFromInputs, needsPlan, planFingerprint, proposeRows, draftFromRecipe, draftProblems, leftoverGallons, leftoverProblem, tankUnit, toRequest, withPlannedProduct } from './mixerLoadDraft';
import { mixerErrorMessage, type MixInput, type MixableJob, type RecipeLine } from './mixerTabletApi';

const BEFORE_TANK = '2026-12-01T10:00:00Z';
const TANK = '2026-12-05T10:00:00Z';
const AFTER_TANK = '2026-12-06T10:00:00Z';
const warehouses = [{ id: 'w-main', name: 'Main Warehouse' }, { id: 'w-east', name: 'East Shed' }];
const line = (patch: Partial<RecipeLine> = {}): RecipeLine => ({
  id: 'line-1', job_id: 'job-1', product_id: 'p-1', product_name: 'Herbicide', rate_per_acre: 32, rate_unit: 'fl oz/ac', unit: null,
  warehouse: 'East Shed', source_label: null, customer_supplied: false, saved_at: BEFORE_TANK, ...patch,
});

describe('tankUnit', () => {
  it('turns a per-acre rate unit into the tank total unit', () => {
    expect(tankUnit('fl oz/ac')).toBe('fl oz');
    expect(tankUnit('gal per acre')).toBe('gal');
    expect(tankUnit('GPA')).toBe('gal');
    expect(tankUnit('lb / A')).toBe('lb');
    expect(tankUnit('oz')).toBe('oz');
  });
});

describe('needsPlan', () => {
  it('is true only for a substitute row that lost its planned product', () => {
    const [planned] = draftFromRecipe([line()], 10, warehouses);
    expect(needsPlan([planned])).toBe(false);
    expect(needsPlan([{ ...planned, job_chemical_id: null, substitute_for: 'line-1', planned_product_id: null }])).toBe(true);
    expect(needsPlan([withPlannedProduct({ ...planned, job_chemical_id: null, substitute_for: 'line-1', planned_product_id: null }, [line()], warehouses)])).toBe(false);
  });
});

describe('draftFromRecipe', () => {
  it('leaves the amount blank, shows the plan for the acres, and keeps its line id and warehouse (mt-c)', () => {
    const [row] = draftFromRecipe([line()], 40, warehouses);
    expect(row).toMatchObject({ amount: '', unit: 'fl oz', job_id: 'job-1', job_chemical_id: 'line-1', warehouse_id: 'w-east' });
    expect(row.plan_hint).toBe('Plan: 32 fl oz/ac × 40 ac = 1280 fl oz');
    expect(draftFromRecipe([line({ rate_per_acre: 0.004, rate_unit: 'gal/ac' })], 1, warehouses)[0].plan_hint).toBe('Plan: 0.004 gal/ac × 1 ac = 0.004 gal');
  });

  it('falls back to the line\'s own unit when it has no rate unit (mr-h)', () => {
    expect(draftFromRecipe([line({ rate_per_acre: null, rate_unit: null, unit: 'gal' })], 10, warehouses)[0].unit).toBe('gal');
    expect(draftFromRecipe([line({ rate_unit: 'fl oz/ac', unit: 'gal' })], 10, warehouses)[0].unit).toBe('fl oz');
  });

  it('marks a Customer-supplied line and falls back to Main Warehouse', () => {
    const [row] = draftFromRecipe([line({ customer_supplied: true, warehouse: null })], 10, warehouses);
    expect(row.source_label).toBe('(customer)');
    expect(row.warehouse_id).toBe('w-main');
  });

  it('leaves a planned warehouse that is no longer active blank for the mixer to pick', () => {
    const [row] = draftFromRecipe([line({ warehouse: 'Closed Barn' })], 10, warehouses);
    expect(row.warehouse_id).toBe('');
    expect(draftProblems([{ ...row, amount: '5' }], false)).toEqual(['Herbicide: pick the warehouse it came from.']);
  });
});

describe('changeProduct', () => {
  it('makes a swapped planned product a substitute for its line, and undoes it', () => {
    const [row] = draftFromRecipe([line({ customer_supplied: true })], 10, warehouses);
    const swapped = changeProduct(row, { id: 'p-2', name: 'Other' });
    expect(swapped).toMatchObject({ product_id: 'p-2', job_chemical_id: null, substitute_for: 'line-1', source_label: null });
    const back = changeProduct(swapped, { id: 'p-1', name: 'Herbicide' });
    expect(back).toMatchObject({ product_id: 'p-1', job_chemical_id: 'line-1', substitute_for: null, source_label: '(customer)' });
  });
});

describe('draftFromInputs', () => {
  const input = (patch: Partial<MixInput> = {}): MixInput => ({
    product_id: 'p-1', product_name: 'Herbicide', rate_per_acre: 1, rate_unit: 'pt/ac', amount: 3, unit: 'gal',
    source_label: null, customer_supplied: false, warehouse: 'Main Warehouse', warehouse_id: 'w-main',
    originating_job_id: 'job-1', originating_job_chemical_id: 'line-1', substitute_for: null, ...patch,
  });

  it('next tank: this job and off-plan products only, amounts blank in the rate unit, products taken out stay out (Sol r3 HIGH 2)', () => {
    const rows = draftFromInputs([input(), input({ originating_job_id: 'job-2' }), input({ product_id: 'p-x', originating_job_id: null, originating_job_chemical_id: null }),
      input({ product_id: 'p-zero', amount: 0 })], warehouses, { jobId: 'job-1', acres: 20, offPlan: true });
    expect(rows.map((r) => r.product_id)).toEqual(['p-1', 'p-x']);
    expect(rows[0]).toMatchObject({ amount: '', unit: 'pt', job_chemical_id: 'line-1', plan_hint: 'Plan: 1 pt/ac × 20 ac = 20 pt' });
  });

  it('copies a load as it is for a correction, a substitute keeping its line as substitute_for', () => {
    const [row] = draftFromInputs([input({ substitute_for: 'line-1', originating_job_chemical_id: 'line-1' })], warehouses);
    expect(row).toMatchObject({ amount: '3', unit: 'gal', job_chemical_id: null, substitute_for: 'line-1' });
    expect(toRequest([row])[0]).toEqual({
      product_id: 'p-1', amount: 3, unit: 'gal', warehouse_id: 'w-main', job_id: 'job-1', substitute_for: 'line-1', rate_per_acre: 1, rate_unit: 'pt/ac',
    });
  });

  it('a corrected substitute picked back to the planned product restores its line and source (Codex App P2)', () => {
    const [row] = draftFromInputs([input({ product_id: 'p-2', substitute_for: 'line-1', originating_job_chemical_id: 'line-1' })], warehouses);
    const restored = changeProduct(withPlannedProduct(row, [line({ customer_supplied: true })], warehouses), { id: 'p-1', name: 'Herbicide' });
    expect(restored).toMatchObject({ product_id: 'p-1', job_chemical_id: 'line-1', substitute_for: null, source_label: '(customer)' });
    expect(changeProduct(row, { id: 'p-1', name: 'Herbicide' })).toMatchObject({ substitute_for: 'line-1', job_chemical_id: null });
  });

  it('restoring the planned product also restores the planned line\'s warehouse, not the substitute\'s (mr-e)', () => {
    const [row] = draftFromInputs([input({ product_id: 'p-2', substitute_for: 'line-1', originating_job_chemical_id: 'line-1', warehouse_id: 'w-main' })], warehouses);
    const restored = changeProduct(withPlannedProduct(row, [line({ warehouse: 'East Shed' })], warehouses), { id: 'p-1', name: 'Herbicide' });
    expect(restored).toMatchObject({ product_id: 'p-1', job_chemical_id: 'line-1', warehouse_id: 'w-east' });
    // A fresh planned row swapped and swapped back keeps its own warehouse.
    const [planned] = draftFromRecipe([line()], 10, warehouses);
    expect(changeProduct(changeProduct(planned, { id: 'p-2', name: 'Other' }), { id: 'p-1', name: 'Herbicide' }).warehouse_id).toBe('w-east');
  });
});

describe('checks before sending', () => {
  it('needs a positive amount to confirm but allows 0 in a correction', () => {
    const [row] = draftFromRecipe([line()], 10, warehouses);
    expect(draftProblems([{ ...row, amount: '0' }], false)).toEqual(['Herbicide: enter the amount put in the tank (more than 0).']);
    expect(draftProblems([{ ...row, amount: '0' }], true)).toEqual([]);
  });

  it('refuses a per-acre unit for a tank amount', () => {
    const [row] = draftFromRecipe([line()], 10, warehouses);
    expect(draftProblems([{ ...row, amount: '5', unit: 'gal/ac' }], false)).toEqual(['Herbicide: enter the tank total unit, not a per-acre rate.']);
  });

  it('leftover: ran dry and none send 0; carried and to tote need gallons', () => {
    expect(leftoverProblem('ran_dry', '')).toBeNull();
    expect(leftoverGallons('ran_dry', '12')).toBe(0);
    expect(leftoverProblem('carried', '')).toBe('Enter how many gallons were left.');
    expect(leftoverProblem('to_tote', '0')).toBe('Enter how many gallons were left.');
    expect(leftoverGallons('to_tote', '12.5')).toBe(12.5);
  });
});

describe('mixerErrorMessage', () => {
  it('shows the database words when it wrote some, and plain words for a bare code', () => {
    expect(mixerErrorMessage({ message: 'FIELD_LOAD_ADD_BLOCKED: Product cannot be added to a mixed tank. Mix a new tank instead; its leftover carries in.' }, 'x'))
      .toBe('Product cannot be added to a mixed tank. Mix a new tank instead; its leftover carries in.');
    expect(mixerErrorMessage({ message: 'INSUFFICIENT_ROLE' }, 'x')).toBe('Your login cannot mix loads. Ask the office. Nothing was saved.');
    expect(mixerErrorMessage({ message: 'This load has changed since you opened it' }, 'x')).toBe('This load has changed since you opened it');
    expect(mixerErrorMessage({ message: 'SOMETHING_NEW' }, 'Not saved.')).toBe('Not saved. (SOMETHING_NEW)');
    expect(mixerErrorMessage(null, 'Not saved.')).toBe('Not saved.');
    expect(mixerErrorMessage({ message: 'IDEMPOTENCY_ARGUMENT_MISMATCH' }, 'x')).not.toMatch(/Nothing was saved/);
    expect(mixerErrorMessage({ message: 'TypeError: Failed to fetch' }, 'May not be saved.')).toBe('May not be saved.');
  });

  it.each([
    ['FIELD_LOAD_ALREADY_INVOICED', 'A job on this load is already billed, so the load cannot change. Nothing was saved.'],
    ['FIELD_LOAD_NOT_FOUND', 'That load was not found. Refresh the job list. Nothing was saved.'],
    ['FIELD_LOAD_NOT_IN_APPLICATOR_SCOPE', 'You can only change a load you confirmed or one on your own job. Ask the office. Nothing was saved.'],
  ])('preserves the mixer wording for %s', (message, expected) => {
    expect(mixerErrorMessage({ message }, 'x')).toBe(expected);
  });
});

describe('proposeRows', () => {
  const job = (patch: Partial<MixableJob> = {}): MixableJob => ({
    job_id: 'job-1', job_number: 'J-1', customer_name: 'Farm', field_names: [], rig_id: null, rig_name: null, planned_acres: 10,
    acres_sprayed_to_date: 0, acres_left: 10, latest_mix: [], rig_last_load: null, carried_leftover_gallons: null, ...patch,
  });

  it('uses the plan when readable and names a job with no plan and no load', () => {
    const { rows, noPlan } = proposeRows([job(), job({ job_id: 'job-2', job_number: 'J-2' })], [line()], warehouses);
    expect(rows.map((r) => r.job_chemical_id)).toEqual(['line-1']);
    expect(noPlan).toEqual(['J-2']);
  });

  it('reuses the last confirmed mix over the plan (Sol r2 HIGH 6)', () => {
    const lastLoad = { confirmed_at: TANK, current_revision_id: 'r1', revisions: [{ revision_id: 'r1', revision_number: 1, inputs: [{
      product_id: 'p-sub', product_name: 'Substitute', rate_per_acre: 1, rate_unit: 'gal/ac', amount: 10, unit: 'gal', source_label: null,
      customer_supplied: false, warehouse: 'Main Warehouse', warehouse_id: 'w-main', originating_job_id: 'job-1',
      originating_job_chemical_id: null, substitute_for: 'line-1' }] }] } as unknown as MixableJob['rig_last_load'];
    const { rows } = proposeRows([job({ rig_last_load: lastLoad })], [line()], warehouses);
    expect(rows.map((r) => [r.product_id, r.substitute_for, r.amount])).toEqual([['p-sub', 'line-1', '']]);
    // The customer's planned product is back: picking it restores the line and its Customer source (Sol r3 HIGH 3).
    const restored = changeProduct(proposeRows([job({ rig_last_load: lastLoad })], [line({ customer_supplied: true })], warehouses).rows[0], { id: 'p-1', name: 'Herbicide' });
    expect(restored).toMatchObject({ job_chemical_id: 'line-1', substitute_for: null, source_label: '(customer)' });
  });

  // Mason, 2026-12-10, option A: an office save since the last tank starts the next one fresh from the plan.
  const herbLoad = (patch: object = {}) => ({ load_id: 'L1', confirmed_at: TANK, current_revision_id: 'r1', revisions: [{ revision_id: 'r1', revision_number: 1, inputs: [{
    product_id: 'p-1', product_name: 'Herbicide', rate_per_acre: 32, rate_unit: 'fl oz/ac', amount: 40, unit: 'fl oz', source_label: null,
    customer_supplied: false, warehouse: 'Main Warehouse', warehouse_id: 'w-main', originating_job_id: 'job-1',
    originating_job_chemical_id: 'line-1', substitute_for: null, ...patch }] }] }) as unknown as MixableJob['rig_last_load'];

  it('an unchanged plan repeats the last tank exactly, keeping the warehouse the crew drew from (Sol r4 HIGH 4 on #3331)', () => {
    // Planned East Shed, but the crew drew tank 1 from Main Warehouse; the office saved nothing since.
    const { rows, changedPlan } = proposeRows([job({ rig_last_load: herbLoad() })], [line()], warehouses);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ job_chemical_id: 'line-1', warehouse_id: 'w-main', amount: '' });
    expect(changedPlan).toEqual([]);
  });

  it('an office rate or warehouse save since the last tank starts fresh from the plan and names the job (Sol on #3353)', () => {
    const { rows, changedPlan } = proposeRows([job({ rig_last_load: herbLoad(), acres_left: 20 })],
      [line({ rate_per_acre: 4, warehouse: 'East Shed', saved_at: AFTER_TANK })], warehouses);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ job_chemical_id: 'line-1', rate_per_acre: 4, warehouse_id: 'w-east', plan_hint: 'Plan: 4 fl oz/ac × 20 ac = 80 fl oz' });
    expect(changedPlan).toEqual(['J-1']);
  });

  it('a supplier change starts fresh from the plan: every planned line with its own source, never a guessed match (Sol r4 HIGH 5 on #3331)', () => {
    // Three lines of one product; the crew used two, the office then moved the CRX line to a vendor (new id).
    const plan = [line({ id: 'line-cust', customer_supplied: true, source_label: '(customer)', saved_at: AFTER_TANK }),
      line({ id: 'line-vend', source_label: 'Vendor', saved_at: AFTER_TANK }), line({ id: 'line-new', source_label: 'Vendor', saved_at: AFTER_TANK })];
    const { rows, changedPlan } = proposeRows([job({ rig_last_load: herbLoad() })], plan, warehouses);
    expect(rows.map((r) => [r.job_chemical_id, r.source_label])).toEqual([['line-cust', '(customer)'], ['line-vend', 'Vendor'], ['line-new', 'Vendor']]);
    expect(changedPlan).toEqual(['J-1']);
  });

  it('a gone line starts fresh even when the save times look older (clock or order), so a stale id is never sent', () => {
    const { rows, changedPlan } = proposeRows([job({ rig_last_load: herbLoad() })], [line({ id: 'line-3', product_id: 'p-3', product_name: 'Fungicide' })], warehouses);
    expect(rows.map((r) => r.job_chemical_id)).toEqual(['line-3']);
    expect(changedPlan).toEqual(['J-1']);
  });

  it('a rate the office changed while the last tank\'s form was open starts fresh, even with an older save time (Luna HIGH)', () => {
    const { rows, changedPlan } = proposeRows([job({ rig_last_load: herbLoad() })], [line({ rate_per_acre: 40 })], warehouses);
    expect(rows[0]).toMatchObject({ job_chemical_id: 'line-1', rate_per_acre: 40, warehouse_id: 'w-east' });
    expect(changedPlan).toEqual(['J-1']);
  });

  it('a save in the tank\'s own millisecond starts fresh, as finer database time is lost (Luna MED)', () => {
    const { changedPlan } = proposeRows([job({ rig_last_load: herbLoad() })], [line({ saved_at: TANK })], warehouses);
    expect(changedPlan).toEqual(['J-1']);
  });

  it('a line with no saved time (database change not applied yet) starts fresh from the plan', () => {
    expect(proposeRows([job({ rig_last_load: herbLoad() })], [line({ saved_at: null })], warehouses).changedPlan).toEqual(['J-1']);
  });

  it('a plan the office emptied starts an empty tank and names the job; an unreadable plan repeats the last tank (Codex App P2)', () => {
    expect(proposeRows([job({ rig_last_load: herbLoad() })], [], warehouses)).toMatchObject({ rows: [], changedPlan: ['J-1'] });
    const unread = proposeRows([job({ rig_last_load: herbLoad() })], null, warehouses);
    expect(unread.rows.map((r) => r.job_chemical_id)).toEqual(['line-1']);
    expect(unread.changedPlan).toEqual([]);
  });

  it('a tank of off-plan products on an empty plan is repeated by the next tank, with no note (Codex App P2)', () => {
    const offPlanOnly = herbLoad({ product_id: 'p-x', originating_job_id: null, originating_job_chemical_id: null, rate_per_acre: null, rate_unit: null });
    const { rows, changedPlan } = proposeRows([job({ rig_last_load: offPlanOnly })], [], warehouses);
    expect(rows).toMatchObject([{ product_id: 'p-x', job_chemical_id: null }]);
    expect(changedPlan).toEqual([]);
  });

  it('a job whose last load took every product out does not fall back to the plan (Luna r6 MED 2)', () => {
    const lastLoad = { load_id: 'L1', confirmed_at: TANK, current_revision_id: 'r1', revisions: [{ revision_id: 'r1', revision_number: 2, inputs: [{
      product_id: 'p-1', product_name: 'Herbicide', rate_per_acre: 32, rate_unit: 'fl oz/ac', amount: 0, unit: 'fl oz', source_label: null,
      customer_supplied: false, warehouse: 'Main Warehouse', warehouse_id: 'w-main', originating_job_id: 'job-1',
      originating_job_chemical_id: 'line-1', substitute_for: null }] }] } as unknown as MixableJob['rig_last_load'];
    expect(proposeRows([job({ rig_last_load: lastLoad })], [line()], warehouses)).toEqual({ rows: [], noPlan: [], changedPlan: [] });
  });

  it('a last load of off-plan products only is followed, not replaced by the plan (Codex App P2)', () => {
    const lastLoad = { load_id: 'L1', confirmed_at: TANK, current_revision_id: 'r1', revisions: [{ revision_id: 'r1', revision_number: 1, inputs: [{
      product_id: 'p-x', product_name: 'Other', rate_per_acre: null, rate_unit: null, amount: 3, unit: 'gal', source_label: null,
      customer_supplied: false, warehouse: 'Main Warehouse', warehouse_id: 'w-main', originating_job_id: null,
      originating_job_chemical_id: null, substitute_for: null }] }] } as unknown as MixableJob['rig_last_load'];
    expect(proposeRows([job({ rig_last_load: lastLoad })], [line()], warehouses).rows.map((r) => r.product_id)).toEqual(['p-x']);
  });

  it('an off-plan product on a load shared by two picked jobs is listed once (Luna r6 MED 3)', () => {
    const input = (patch: object) => ({ product_id: 'p-1', product_name: 'Herbicide', rate_per_acre: 1, rate_unit: 'gal/ac', amount: 5, unit: 'gal',
      source_label: null, customer_supplied: false, warehouse: 'Main Warehouse', warehouse_id: 'w-main', originating_job_id: 'job-1',
      originating_job_chemical_id: 'line-1', substitute_for: null, ...patch });
    const shared = { load_id: 'L1', confirmed_at: TANK, current_revision_id: 'r1', revisions: [{ revision_id: 'r1', revision_number: 1, inputs: [
      input({}), input({ originating_job_id: 'job-2', originating_job_chemical_id: 'line-2' }),
      input({ product_id: 'p-x', originating_job_id: null, originating_job_chemical_id: null })] }] } as unknown as MixableJob['rig_last_load'];
    const { rows } = proposeRows([job({ rig_last_load: shared }), job({ job_id: 'job-2', job_number: 'J-2', rig_last_load: shared })], null, warehouses);
    expect(rows.map((r) => r.product_id).sort()).toEqual(['p-1', 'p-1', 'p-x']);
  });
});

describe('planFingerprint', () => {
  it('changes when the office adds, removes or re-saves a line, not when the order of reading changes (Luna HIGH)', () => {
    const plan = [line(), line({ id: 'line-2' })];
    expect(planFingerprint([...plan].reverse())).toBe(planFingerprint(plan));
    expect(planFingerprint([...plan, line({ id: 'line-3' })])).not.toBe(planFingerprint(plan));
    expect(planFingerprint([plan[0]])).not.toBe(planFingerprint(plan));
    expect(planFingerprint([plan[0], line({ id: 'line-2', saved_at: AFTER_TANK })])).not.toBe(planFingerprint(plan));
  });
});
