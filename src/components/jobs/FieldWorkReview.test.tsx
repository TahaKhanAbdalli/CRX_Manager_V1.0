import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';

const rpc = vi.fn();
const toast = vi.fn();
const creator = vi.fn(() => ({ data: { created_by: 'someone-else', customer_id: 'C1' }, error: null }));
// Direct office reads: the job's tanks and the fields' farm / FSA tags (fieldWorkDetails).
const defaultTables = (): Record<string, unknown[]> => ({
  field_load_jobs: [{ load_id: 'L1' }],
  field_loads: [{ id: 'L1', confirmed_at: '2026-12-01T14:00:00Z', finished_gallons: 400, mixed_by_name: 'Pat Mixer', current_revision_id: 'V1' }],
  field_load_inputs: [{ load_id: 'L1', revision_id: 'V1', product_name: 'Weedout', input_amount: 10, input_unit: 'gal' },
    { load_id: 'L1', revision_id: 'V0', product_name: 'Old mix', input_amount: 5, input_unit: 'gal' }],
  job_applied_records: [{ id: 'R1', carrier_rate_gpa: 10 }, { id: 'R2', carrier_rate_gpa: 5 }],
  fields: [{ id: 'F1', county: 'Story', fsa_farm_number: '12', fsa_tract_number: '3', fsa_field_number: '4', customer: { farm_name: 'Hill Farm' } }],
});
let tables = defaultTables();
let tableError: { message: string } | null = null;
vi.mock('../../lib/db', () => ({
  supabaseUntyped: {
    rpc: (...args: unknown[]) => rpc(...args),
    from: (table: string) => {
      if (table === 'jobs') return { select: () => ({ eq: () => ({ maybeSingle: async () => creator() }) }) };
      const result = () => Promise.resolve({ data: tables[table] ?? [], error: tableError });
      if (table === 'field_loads') return { select: () => ({ in: (_: string, ids: string[]) => Promise.resolve({
        data: tables.field_loads.filter((row) => ids.includes((row as { id: string }).id)), error: tableError,
      }) }) };
      if (table === 'field_load_inputs') {
        const rows = tables[table];
        const range = (from: number, to: number) => Promise.resolve({
          data: rows.slice(from, to + 1), count: rows.length, error: tableError,
        });
        return { select: () => ({ in: () => ({ order: () => ({ range }) }) }) };
      }
      return { select: () => ({ eq: result, in: result }) };
    },
  },
  assertRpcResult: (data: unknown) => data,
  sanitizeError: () => 'Something went wrong.',
}));
vi.mock('../ui/Toast', () => ({ useToast: () => ({ toast }) }));

import FieldWorkReview from './FieldWorkReview';
import { fieldWorkErrorMessage, suggestedClosureAcres, type FieldJobWork, type FieldWorkPass } from './fieldWorkReviewModel';
import { distinctLabels } from './fieldWorkDetails';

const pass = (over: Partial<FieldWorkPass> = {}): FieldWorkPass => ({
  record_id: 'R1', applicator_id: 'a1', vehicle_id: 'v1', spray_date: '2026-12-01', start_at: '2026-12-01T15:00:00Z',
  end_at: '2026-12-01T16:00:00Z', entry_source: 'phone', entry_version: 3, review_decision: null, review_reason: null,
  notes: null, applied_acres: 40, duplicate: false, created_by: 'a1',
  field: { field_id: 'F1', field_name: 'North', extra_field: false, extra_field_note: null, acres_left: 0, resume_note: null },
  segments: [{ segment_id: 'S1', load_id: 'L1', applied_acres: 40, changed: false }],
  ...over,
});
const work = (over: Partial<FieldJobWork> = {}): FieldJobWork => ({
  job_id: 'J1', status: 'in_progress', ready_for_review: true, planned_acres: 40, applied_acres: 40,
  fields: [{ field_id: 'F1', field_name: 'North', planned_acres: 40, sprayed_acres: 40, closed_acres: 0, acres_left: 0, reported_acres_left: 0 }],
  passes: [pass()], close_blockers: [], ...over,
});
const onJobClosed = vi.fn();
const show = (props: Partial<{ isAdmin: boolean; hasUnsavedEdits: boolean }> = {}) => render(
  <FieldWorkReview jobId="J1" actorId="u1" applicators={[{ id: 'a1', full_name: 'Sam Spray' }]}
    vehicles={[{ id: 'v1', vehicle_name: 'Rig 3' }]} isAdmin={props.isAdmin ?? true}
    hasUnsavedEdits={props.hasUnsavedEdits ?? false} shownCustomerId="C1" onJobClosed={onJobClosed} />,
);

describe('fieldWorkReviewModel', () => {
  it('shows the database sentence after its code, else the shared wording', () => {
    expect(fieldWorkErrorMessage({ message: 'FIELD_PASS_CHANGED: This pass changed. Reload it before reviewing.' }))
      .toBe('This pass changed. Reload it before reviewing.');
    expect(fieldWorkErrorMessage({ message: 'IDEMPOTENCY_PAYLOAD_CONFLICT: That retry key was used for another change.' }))
      .toBe('That retry key was used for another change.');
    expect(fieldWorkErrorMessage({ message: 'permission denied for table jobs' })).toBe('Something went wrong.');
  });

  it('suggests the crew-reported acres left first, else the plan acres left', () => {
    const f = { field_id: 'F', field_name: 'F', planned_acres: 100, sprayed_acres: 60, closed_acres: 0, acres_left: 40, reported_acres_left: 10 };
    expect(suggestedClosureAcres(f)).toBe(10);
    expect(suggestedClosureAcres({ ...f, reported_acres_left: 0 })).toBe(40);
    // Changing an existing closure starts from what is closed: accepting it never quietly reopens acres.
    expect(suggestedClosureAcres({ ...f, closed_acres: 45, acres_left: 15, reported_acres_left: 0 })).toBe(45);
    expect(suggestedClosureAcres({ ...f, closed_acres: 5, reported_acres_left: 10 })).toBe(10);
  });

  it('tells same-named fields apart by tag, and refuses a label it cannot make unique', () => {
    const items = [{ id: 'A', name: 'North' }, { id: 'B', name: 'North' }, { id: 'C', name: 'South' }];
    expect([...distinctLabels(items, new Map([['A', 'Hill Farm'], ['B', 'Lake Farm']])).values()])
      .toEqual(['North (Hill Farm)', 'North (Lake Farm)', 'South']);
    expect([...distinctLabels(items, new Map([['A', 'Hill Farm'], ['B', 'Hill Farm']])).values()]).toEqual([null, null, 'South']);
    expect([...distinctLabels(items, new Map()).values()]).toEqual([null, null, 'South']);
  });
});

describe('FieldWorkReview', () => {
  beforeEach(() => {
    rpc.mockReset(); toast.mockReset(); onJobClosed.mockReset(); tables = defaultTables(); tableError = null;
    creator.mockReset(); creator.mockImplementation(() => ({ data: { created_by: 'someone-else', customer_id: 'C1' }, error: null }));
  });

  it('shows nothing on a job that is not a batch job (the reader refuses those)', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'FIELD_WORK_BATCH_ONLY: Work entries are only available for batch jobs.' } });
    const { container } = show();
    await waitFor(() => expect(rpc).toHaveBeenCalledWith('get_field_job_work', { p_job_id: 'J1' }));
    expect(container).toBeEmptyDOMElement();
  });

  it('a failed read shows the error with Try again, never an empty review with Close', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'FIELD_WORK_SCOPE: You do not have access to this job.' } });
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('You do not have access to this job.');
    expect(screen.queryByRole('button', { name: 'Close job' })).not.toBeInTheDocument();
  });

  it('lists fields and passes; blockers disable Close', async () => {
    rpc.mockResolvedValueOnce({ data: work({ close_blockers: ['Reported acres remain open.'],
      fields: [{ field_id: 'F1', field_name: 'North', planned_acres: 100, sprayed_acres: 60, closed_acres: 0, acres_left: 40, reported_acres_left: 10 }] }), error: null });
    show();
    expect(await screen.findByText('Reported acres remain open.')).toBeInTheDocument();
    expect(screen.getByText(/Sam Spray · Rig 3 · logged on the phone · 1 tank/)).toBeInTheDocument();
    const row = screen.getByRole('row', { name: /North/ });
    expect(within(row).getByText('40 ac')).toBeInTheDocument();
    expect(within(row).getByText('10 ac')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close job' })).toBeDisabled();
  });

  it('Close re-reads, confirms, sends one retry key, and tells the page', async () => {
    rpc.mockResolvedValueOnce({ data: work(), error: null })
      .mockResolvedValueOnce({ data: work({ ready_for_review: false }), error: null })
      .mockResolvedValueOnce({ data: work({ ready_for_review: false }), error: null })
      .mockResolvedValueOnce({ data: { success: true, status: 'completed' }, error: null })
      .mockResolvedValueOnce({ data: work({ status: 'completed' }), error: null });
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Close job' }));
    expect(await screen.findByText(/1 passes, 40 ac sprayed.*The crew has not marked this job done/)).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Close job' }).at(-1)!);
    await waitFor(() => expect(onJobClosed).toHaveBeenCalled());
    expect(rpc.mock.calls[3][0]).toBe('close_field_job');
    expect(rpc.mock.calls[3][1]).toEqual({ p_job_id: 'J1', p_idempotency_key: expect.any(String) });
    expect(await screen.findByText('Closed', { selector: 'span' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Close job' })).not.toBeInTheDocument();
  });

  it('a lost reply on Close keeps the same retry key for the next try', async () => {
    rpc.mockResolvedValueOnce({ data: work(), error: null })
      .mockResolvedValueOnce({ data: work(), error: null })
      .mockResolvedValueOnce({ data: work(), error: null })
      .mockResolvedValueOnce({ data: null, error: { message: 'Failed to fetch' } })
      .mockResolvedValueOnce({ data: work(), error: null })
      .mockResolvedValueOnce({ data: work(), error: null })
      .mockResolvedValueOnce({ data: work(), error: null })
      .mockResolvedValueOnce({ data: { success: true }, error: null })
      .mockResolvedValueOnce({ data: work({ status: 'completed' }), error: null });
    show();
    for (let round = 0; round < 2; round += 1) {
      fireEvent.click(await screen.findByRole('button', { name: 'Close job' }));
      await screen.findByText('Close this job?');
      fireEvent.click(screen.getAllByRole('button', { name: 'Close job' }).at(-1)!);
      await waitFor(() => expect(rpc).toHaveBeenCalledTimes(round === 0 ? 5 : 9));
    }
    const closes = rpc.mock.calls.filter((c) => c[0] === 'close_field_job');
    expect(closes[0][1].p_idempotency_key).toBe(closes[1][1].p_idempotency_key);
    expect(onJobClosed).toHaveBeenCalledTimes(1);
  });

  it('a close that committed but lost its reply still tells the page the job closed', async () => {
    rpc.mockResolvedValueOnce({ data: work(), error: null })
      .mockResolvedValueOnce({ data: work(), error: null })
      .mockResolvedValueOnce({ data: work(), error: null })
      .mockResolvedValueOnce({ data: null, error: { message: 'Failed to fetch' } })
      .mockResolvedValueOnce({ data: work({ status: 'completed' }), error: null });
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Close job' }));
    await screen.findByText('Close this job?');
    fireEvent.click(screen.getAllByRole('button', { name: 'Close job' }).at(-1)!);
    await waitFor(() => expect(onJobClosed).toHaveBeenCalledTimes(1));
  });

  it('passes that change while the close confirmation is open withdraw it; nothing is filed', async () => {
    rpc.mockResolvedValueOnce({ data: work(), error: null })
      .mockResolvedValueOnce({ data: work(), error: null })
      .mockResolvedValueOnce({ data: work({ passes: [pass(), pass({ record_id: 'R2' })], applied_acres: 80 }), error: null });
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Close job' }));
    await screen.findByText('Close this job?');
    fireEvent.click(screen.getAllByRole('button', { name: 'Close job' }).at(-1)!);
    await waitFor(() => expect(toast).toHaveBeenCalledWith('error', 'The passes changed while the confirmation was open. Review them and press Close job again.'));
    expect(rpc.mock.calls.some((c) => c[0] === 'close_field_job')).toBe(false);
    expect(screen.queryByText('Close this job?')).not.toBeInTheDocument();
  });

  it('look-alike passes show their gallons per acre, and a pass whose rate cannot be read cannot be kept', async () => {
    tables.job_applied_records = [{ id: 'R1', carrier_rate_gpa: 10 }, { id: 'R2', carrier_rate_gpa: 5 }];
    rpc.mockResolvedValueOnce({ data: work({ passes: [pass({ duplicate: true }), pass({ record_id: 'R2', duplicate: true }), pass({ record_id: 'R3', duplicate: true })] }), error: null });
    show();
    expect(await screen.findByText(/10 gal\/acre/)).toBeInTheDocument();
    expect(screen.getByText(/· 5 gal\/acre/)).toBeInTheDocument();
    expect(screen.getAllByText('Tank details, gallons per acre or crew could not load. Refresh before keeping or removing this pass.')).toHaveLength(3);
    expect(screen.queryByText(/Differs from pass/)).not.toBeInTheDocument();
  });

  it('each pass names the tank it sprayed and what is in it now', async () => {
    rpc.mockResolvedValueOnce({ data: work(), error: null });
    show();
    expect(await screen.findByText(/^40 ac from: Tank mixed Dec 1, 8:00 AM by Pat Mixer, 400 gal: Weedout 10 gal$/)).toBeInTheDocument();
    expect(screen.queryByText(/Old mix/)).not.toBeInTheDocument();
  });

  it('reads past the tank input cap but still holds decisions for a missing tank', async () => {
    tables.field_load_inputs = Array.from({ length: 1001 }, (_, i) => ({ id: i, load_id: 'L1', revision_id: 'V1', product_name: `P${i}`, input_amount: 1, input_unit: 'gal' }));
    rpc.mockResolvedValueOnce({ data: work({ passes: [pass({ duplicate: true })] }), error: null });
    const view = show();
    expect(await screen.findByText(/P1000 1 gal$/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Keep pass/ })).toBeEnabled();
    view.unmount();
    tables = defaultTables();
    rpc.mockResolvedValueOnce({ data: work({ passes: [pass({ duplicate: true, segments: [{ segment_id: 'S9', load_id: 'L9', applied_acres: 40, changed: false }] })] }), error: null });
    show();
    expect(await screen.findByText('Tank details, gallons per acre or crew could not load. Refresh before keeping or removing this pass.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(Keep|Remove) pass/ })).not.toBeInTheDocument();
  });

  it('look-alike passes on the same tanks show how many acres each tank sprayed', async () => {
    tables.field_load_jobs = [{ load_id: 'L1' }, { load_id: 'L2' }];
    tables.field_loads = [
      { id: 'L1', confirmed_at: '2026-12-01T14:00:00Z', finished_gallons: 400, mixed_by_name: 'Pat Mixer', current_revision_id: 'V1' },
      { id: 'L2', confirmed_at: '2026-12-01T15:00:00Z', finished_gallons: 400, mixed_by_name: 'Pat Mixer', current_revision_id: 'V2' }];
    tables.field_load_inputs = [];
    const split = (id: string, a: number, b: number) => pass({ record_id: id, duplicate: true, segments: [
      { segment_id: `${id}-1`, load_id: 'L1', applied_acres: a, changed: false }, { segment_id: `${id}-2`, load_id: 'L2', applied_acres: b, changed: false }] });
    rpc.mockResolvedValueOnce({ data: work({ passes: [split('R1', 30, 10), split('R2', 10, 30)] }), error: null });
    show();
    const cards = await screen.findAllByRole('listitem');
    const first = cards.find((c) => c.textContent?.includes('30 ac from: Tank mixed Dec 1, 8:00 AM'));
    const second = cards.find((c) => c.textContent?.includes('10 ac from: Tank mixed Dec 1, 8:00 AM'));
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(within(first!).getByText(/^10 ac from: Tank mixed Dec 1, 9:00 AM/)).toBeInTheDocument();
    expect(within(second!).getByText(/^30 ac from: Tank mixed Dec 1, 9:00 AM/)).toBeInTheDocument();
  });

  it('without tank details a duplicate pass cannot be kept or removed', async () => {
    tableError = { message: 'permission denied' };
    rpc.mockResolvedValueOnce({ data: work({ passes: [pass({ duplicate: true })] }), error: null });
    show();
    expect(await screen.findByText('Tank details, gallons per acre or crew could not load. Refresh before keeping or removing this pass.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(Keep|Remove) pass/ })).not.toBeInTheDocument();
  });

  it('same-named fields show their farm and FSA numbers', async () => {
    tables.fields = [
      { id: 'F1', county: null, fsa_farm_number: '12', fsa_tract_number: null, fsa_field_number: null, customer: { farm_name: 'Hill Farm' } },
      { id: 'F2', county: null, fsa_farm_number: '99', fsa_tract_number: null, fsa_field_number: null, customer: { farm_name: 'Lake Farm' } },
    ];
    rpc.mockResolvedValueOnce({ data: work({ fields: [
      { field_id: 'F1', field_name: 'North', planned_acres: 40, sprayed_acres: 40, closed_acres: 0, acres_left: 0, reported_acres_left: 0 },
      { field_id: 'F2', field_name: 'North', planned_acres: 40, sprayed_acres: 0, closed_acres: 0, acres_left: 40, reported_acres_left: 0 }] }), error: null });
    show();
    expect(await screen.findByRole('rowheader', { name: 'North (Hill Farm · FSA farm 12)' })).toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: 'North (Lake Farm · FSA farm 99)' })).toBeInTheDocument();
    expect(screen.getByText(/^North \(Hill Farm · FSA farm 12\) · Dec 1, 2026/)).toBeInTheDocument();
  });

  it('same-named fields that cannot be told apart offer no acre closure', async () => {
    tables.fields = [];
    rpc.mockResolvedValueOnce({ data: work({ passes: [], fields: [
      { field_id: 'F1', field_name: 'North', planned_acres: 40, sprayed_acres: 30, closed_acres: 0, acres_left: 10, reported_acres_left: 0 },
      { field_id: 'F2', field_name: 'North', planned_acres: 40, sprayed_acres: 30, closed_acres: 0, acres_left: 10, reported_acres_left: 0 }] }), error: null });
    show();
    expect(await screen.findAllByText('Same name as another field: Refresh to tell them apart')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /^Close remaining acres/ })).not.toBeInTheDocument();
  });

  it('a tank shows its full volume and the products carried in from earlier tanks, two tanks back (#3431)', async () => {
    tables.field_loads = [
      { id: 'L1', confirmed_at: '2026-12-01T14:00:00Z', finished_gallons: 300, mixed_by_name: 'Pat Mixer', current_revision_id: 'V1', carried_in_gallons: 100, carried_in_from_load_id: 'L0' },
      { id: 'L0', confirmed_at: '2026-11-30T14:00:00Z', finished_gallons: 150, mixed_by_name: 'Pat Mixer', current_revision_id: 'V0', carried_in_gallons: 50, carried_in_from_load_id: 'LA' },
      { id: 'LA', confirmed_at: '2026-11-29T14:00:00Z', finished_gallons: 100, mixed_by_name: 'Pat Mixer', current_revision_id: 'VA', carried_in_gallons: 0, carried_in_from_load_id: null }];
    tables.field_load_inputs = [
      { load_id: 'L1', revision_id: 'V1', product_name: 'Boost', input_amount: 1, input_unit: 'gal', stock_amount: 1, stock_unit: 'gal' },
      { load_id: 'L0', revision_id: 'V0', product_name: 'Weedout', input_amount: 20, input_unit: 'gal', stock_amount: 20, stock_unit: 'gal' },
      { load_id: 'LA', revision_id: 'VA', product_name: 'Grassout', input_amount: 8, input_unit: 'qt', stock_amount: 8, stock_unit: 'qt' }];
    rpc.mockResolvedValueOnce({ data: work(), error: null });
    show();
    // Half of L0 (100 of 200 gal) came forward, and L0 held a quarter of LA's tank.
    expect(await screen.findByText(/^40 ac from: Tank mixed Dec 1, 8:00 AM by Pat Mixer, 400 gal: Boost 1 gal; carried in from an earlier tank: 100 gal holding Grassout 2 qt, Weedout 10 gal$/)).toBeInTheDocument();
  });

  it.each(['unreadable', 'no source', 'missing upstream source'])('holds both duplicate decisions for %s (#3728)', async (problem) => {
    const load = { id: 'L1', confirmed_at: '2026-12-01T14:00:00Z', finished_gallons: 400, mixed_by_name: 'Pat Mixer', current_revision_id: 'V1', carried_in_gallons: 50, carried_in_from_load_id: problem === 'no source' ? null : 'LX' };
    tables.field_loads = [load];
    if (problem === 'missing upstream source') tables.field_loads.push({ ...load, id: 'LX', current_revision_id: 'VX', carried_in_from_load_id: null });
    tables.field_load_inputs = [{ load_id: 'L1', revision_id: 'V1', product_name: 'Weedout', input_amount: 10, input_unit: 'gal', is_carried_in: false, stock_amount: 10, stock_unit: 'gal' }];
    rpc.mockResolvedValueOnce({ data: work({ passes: [pass({ duplicate: true })] }), error: null });
    show();
    expect(await screen.findByText(/450 gal: Weedout 10 gal; carried in from an earlier tank: 50 gal \(its products could not be read\)$/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(Keep|Remove) pass/ })).not.toBeInTheDocument();
  });

  it('a capped tank input read does not hide End unsprayed (#3728)', async () => {
    tables.field_load_inputs = Array(1000).fill(tables.field_load_inputs[0]);
    const slice = vi.spyOn(tables.field_load_inputs, 'slice');
    rpc.mockResolvedValueOnce({ data: work({ applied_acres: 0, passes: [] }), error: null });
    show();
    expect(await screen.findByRole('button', { name: 'End unsprayed' })).toBeEnabled();
    expect(slice).not.toHaveBeenCalled();
  });

  it('a failed tank input read leaves the confirmed link available to End unsprayed', async () => {
    tables.field_load_inputs = [];
    const slice = vi.spyOn(tables.field_load_inputs, 'slice').mockImplementation(() => { throw new Error('read failed'); });
    rpc.mockResolvedValueOnce({ data: work({ applied_acres: 0, passes: [pass({ applied_acres: 0 })] }), error: null });
    show();
    expect(await screen.findByRole('button', { name: 'End unsprayed' })).toBeEnabled();
    expect(slice).toHaveBeenCalled();
    expect(screen.getByText(/Tank details could not load/)).toBeVisible();
  });

  it.each([100, 101])('handles a chain with %i earlier tanks at the filing limit', async (count) => {
    tables.field_loads = Array.from({ length: count + 1 }, (_, index) => ({
      id: 'L' + (index + 1), current_revision_id: 'V' + (index + 1),
      finished_gallons: 100, mixed_by_name: 'Pat', confirmed_at: '2026-12-01T14:00:00Z',
      carried_in_from_load_id: index < count ? 'L' + (index + 2) : null, carried_in_gallons: index < count ? 10 : 0,
    }));
    tables.job_applied_records.push({ id: 'R3', carrier_rate_gpa: 5 });
    const others = ['R2', 'R3'].map((record_id) => pass({ record_id, duplicate: true, segments: [{ ...pass().segments[0], load_id: 'L2' }] }));
    rpc.mockResolvedValueOnce({ data: work({ passes: [pass({ duplicate: true }), ...others] }), error: null });
    show();
    if (count === 100) {
      expect(await screen.findByText(/Matches pass 3/)).toBeVisible();
      expect(screen.getAllByRole('button', { name: /^(Keep|Remove) pass North/ })).toHaveLength(6);
    } else {
      expect(await screen.findByText(/more than 100 earlier tanks/)).toBeVisible();
      expect(screen.queryAllByRole('button', { name: /^(Keep|Remove) pass North/ })).toHaveLength(0);
      expect(screen.queryByText(/Matches pass/)).not.toBeInTheDocument();
    }
  });

  it('holds removal even for an overlong history if a peer is unreadable', async () => {
    tables.field_loads = Array.from({ length: 101 }, (_, index) => ({
      id: 'L' + (index + 1), current_revision_id: 'V' + (index + 1),
      finished_gallons: 100, mixed_by_name: 'Pat', confirmed_at: '2026-12-01T14:00:00Z',
      carried_in_from_load_id: 'L' + (index + 2), carried_in_gallons: 10,
    }));
    const peer = pass({ record_id: 'R2', duplicate: true, segments: [{ ...pass().segments[0], load_id: 'missing' }] });
    rpc.mockResolvedValueOnce({ data: work({ passes: [pass({ duplicate: true }), peer] }), error: null });
    show();
    expect(await screen.findByText(/more than 100 earlier tanks/)).toBeVisible();
    expect(screen.queryByRole('button', { name: /^(Keep|Remove) pass/ })).not.toBeInTheDocument();
  });

  it('identifies the matching pair among three look-alikes (#3728)', async () => {
    tables.job_applied_records.push({ id: 'R3', carrier_rate_gpa: 10 });
    const passes = ['R1', 'R2', 'R3'].map((record_id) => pass({ record_id, duplicate: true }));
    rpc.mockResolvedValueOnce({ data: work({ passes }), error: null });
    show();
    const cards = (await screen.findAllByText('Possible duplicate')).map((badge) => badge.closest('li')!);
    expect(cards[0]).toHaveTextContent('Matches pass 3');
    expect(cards[0]).toHaveTextContent('Differs from pass 2 in gallons per acre');
    expect(cards[1]).toHaveTextContent('Differs from pass 3 in gallons per acre');
    expect(cards[2]).toHaveTextContent('Matches pass 1');
  });

  it('look-alikes compare the crew members filed, not their names (Sol r1)', async () => {
    tables.job_applied_records = [{ id: 'R1', carrier_rate_gpa: 10 }, { id: 'R2', carrier_rate_gpa: 10 }];
    tables.job_applied_record_crew = [{ application_record_id: 'R1', member_name_snapshot: 'Ann Crew' }, { application_record_id: 'R2', member_name_snapshot: 'Ann Crew' }];
    rpc.mockResolvedValueOnce({ data: work({ passes: [pass({ duplicate: true, crew_member_ids: ['M1'] }), pass({ record_id: 'R2', duplicate: true, crew_member_ids: ['M9'] })] }), error: null });
    show();
    expect(await screen.findAllByText('Differs from the other pass on this field and day in: crew.')).toHaveLength(2);
  });

  it('look-alikes compare the saved rate, not its rounded text (Sol r3)', async () => {
    tables.job_applied_records = [{ id: 'R1', carrier_rate_gpa: 8.0001 }, { id: 'R2', carrier_rate_gpa: 8.0004 }];
    rpc.mockResolvedValueOnce({ data: work({ passes: [pass({ duplicate: true }), pass({ record_id: 'R2', duplicate: true })] }), error: null });
    show();
    expect(await screen.findAllByText('Differs from the other pass on this field and day in: gallons per acre.')).toHaveLength(2);
  });

  it('a zero-acre note on the same field and day is not a look-alike (Sol r1)', async () => {
    tables.job_applied_records = [{ id: 'R1', carrier_rate_gpa: 10 }, { id: 'R2', carrier_rate_gpa: 10 }, { id: 'R3', carrier_rate_gpa: 10 }];
    rpc.mockResolvedValueOnce({ data: work({ passes: [pass({ duplicate: true }), pass({ record_id: 'R2', duplicate: true }), pass({ record_id: 'R3', applied_acres: 0, notes: 'missed the corner' })] }), error: null });
    show();
    expect(await screen.findAllByText('Matches the other pass on this field and day in every detail shown.')).toHaveLength(2);
  });

  it('look-alike passes show weather, crew and restricted-use answers, and say where they differ (#3446)', async () => {
    tables.job_applied_records = [{ id: 'R1', carrier_rate_gpa: 10 }, { id: 'R2', carrier_rate_gpa: 10 }];
    tables.job_applied_record_crew = [{ application_record_id: 'R1', member_name_snapshot: 'Ann Crew' }];
    const weather = { time: '09:00', temp_f: 70, wind_direction: 'NW', wind_mph: 5, humidity_pct: 40 };
    const answered = { ...pass().field, rup_values: [{ prompt_id: 'P1', label: 'Wind check', product_id: null, value: 'Done' }] };
    rpc.mockResolvedValueOnce({ data: work({ passes: [pass({ duplicate: true, start_weather: weather, crew_member_ids: ['M1'] }), pass({ record_id: 'R2', duplicate: true, field: answered })] }), error: null });
    show();
    expect(await screen.findByText('Weather: start 09:00: 70°F, wind NW 5 mph, 40% humidity')).toBeInTheDocument();
    expect(screen.getByText('Crew: Ann Crew')).toBeInTheDocument();
    expect(screen.getByText('Restricted-use answers: Wind check: Done')).toBeInTheDocument();
    expect(screen.getAllByText('Differs from the other pass on this field and day in: weather, crew, restricted-use answers.')).toHaveLength(2);
  });

  it('look-alike passes that match in every shown detail say so', async () => {
    tables.job_applied_records = [{ id: 'R1', carrier_rate_gpa: 10 }, { id: 'R2', carrier_rate_gpa: 10 }];
    rpc.mockResolvedValueOnce({ data: work({ passes: [pass({ duplicate: true }), pass({ record_id: 'R2', duplicate: true })] }), error: null });
    show();
    expect(await screen.findAllByText('Matches the other pass on this field and day in every detail shown.')).toHaveLength(2);
    expect(screen.getAllByText('Crew: none')).toHaveLength(2);
    expect(screen.getAllByText('Weather: none recorded')).toHaveLength(2);
  });

  it('the link picker keeps Link off when the farm and FSA numbers cannot load (Luna r1)', async () => {
    const noteOnly = pass({ field: { ...pass().field, field_id: null, field_name: null, extra_field: true, extra_field_note: 'corner' } } as Partial<FieldWorkPass>);
    rpc.mockResolvedValueOnce({ data: work({ passes: [noteOnly] }), error: null })
      .mockResolvedValueOnce({ data: [{ field_id: 'F7', field_name: 'Creek', acres: 20 }], error: null });
    show();
    fireEvent.click(await screen.findByRole('button', { name: /^Link pass .* to a field/ }));
    tableError = { message: 'permission denied' };
    expect(await screen.findByText(/The farm and FSA numbers could not load, so Link stays off/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Link' })).toBeDisabled();
  });

  it('the link picker tells same-named fields apart by acres, and holds back ones it cannot (#3430)', async () => {
    tables.fields = [['F7', 20], ['F8', 35], ['F9', 10], ['F10', 10]].map(([id, size]) => ({ id, total_acres: size }));
    const noteOnly = pass({ field: { ...pass().field, field_id: null, field_name: null, extra_field: true, extra_field_note: 'corner by the creek' } } as Partial<FieldWorkPass>);
    rpc.mockResolvedValueOnce({ data: work({ fields: [], passes: [noteOnly] }), error: null })
      .mockResolvedValueOnce({ data: [{ field_id: 'F7', field_name: 'Creek', acres: 20 }, { field_id: 'F8', field_name: 'Creek', acres: 35 },
        { field_id: 'F9', field_name: 'Pond', acres: 10 }, { field_id: 'F10', field_name: 'Pond', acres: 10 }], error: null });
    show();
    fireEvent.click(await screen.findByRole('button', { name: /^Link pass .* to a field/ }));
    expect(await screen.findByRole('option', { name: 'Creek · 20 ac field (extra, 20 ac)' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Creek · 35 ac field (extra, 35 ac)' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Pond/ })).not.toBeInTheDocument();
    expect(screen.getByText(/2 fields share a name and could not be told apart/)).toBeInTheDocument();
  });

  it('a planned and an extra field with the same name and field size are withheld, whatever the planned acres (Sol r1, r2)', async () => {
    tables.fields = [];
    const noteOnly = pass({ field: { ...pass().field, field_id: null, field_name: null, extra_field: true, extra_field_note: 'corner' } } as Partial<FieldWorkPass>);
    // Sol r2: a job planning 20 of a 35-acre field must not look different from another 35-acre field of that name.
    tables.fields = [{ id: 'F1', total_acres: 35 }, { id: 'F7', total_acres: 35 }];
    const planned = { ...work().fields[0], field_id: 'F1', field_name: 'Creek', planned_acres: 20 };
    rpc.mockResolvedValueOnce({ data: work({ fields: [planned], passes: [noteOnly] }), error: null })
      .mockResolvedValueOnce({ data: [{ field_id: 'F7', field_name: 'Creek', acres: 35 }], error: null });
    show();
    fireEvent.click(await screen.findByRole('button', { name: /^Link pass .* to a field/ }));
    expect(await screen.findByText(/2 fields share a name and could not be told apart/)).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Creek/ })).not.toBeInTheDocument();
  });

  it('a carried-in product with no stock-unit conversion is named, and the office can still decide (Luna r1, Sol r2)', async () => {
    tables.field_loads = [
      { id: 'L1', confirmed_at: '2026-12-01T14:00:00Z', finished_gallons: 300, mixed_by_name: 'Pat Mixer', current_revision_id: 'V1', carried_in_gallons: 100, carried_in_from_load_id: 'L0' },
      { id: 'L0', confirmed_at: '2026-11-30T14:00:00Z', finished_gallons: 200, mixed_by_name: 'Pat Mixer', current_revision_id: 'V0', carried_in_gallons: 0, carried_in_from_load_id: null }];
    tables.field_load_inputs = [{ load_id: 'L0', revision_id: 'V0', product_name: 'Oddunit', input_amount: 3, input_unit: 'bag', stock_amount: null, stock_unit: null }];
    rpc.mockResolvedValueOnce({ data: work({ passes: [pass({ duplicate: true }), pass({ record_id: 'R2', duplicate: true })] }), error: null });
    show();
    expect(await screen.findAllByText(/holding Oddunit \(amount unknown: no stock-unit conversion\)$/)).toHaveLength(2);
    expect(screen.queryByText(/could not load\. Refresh before keeping/)).not.toBeInTheDocument();
  });

  it('a restricted-use answer for a product names the product (Luna r1)', async () => {
    tables.products = [{ id: 'PX', product_name: 'Strongkill' }];
    const answered = { ...pass().field, rup_values: [{ prompt_id: 'P1', label: 'Buffer checked', product_id: 'PX', value: 'Yes' }] };
    rpc.mockResolvedValueOnce({ data: work({ passes: [pass({ field: answered })] }), error: null });
    show();
    expect(await screen.findByText('Restricted-use answers: Buffer checked (Strongkill): Yes')).toBeInTheDocument();
  });

  it('a crew read that may be cut off holds look-alike decisions (Luna r1)', async () => {
    tables.job_applied_record_crew = Array.from({ length: 1000 }, (_, i) => ({ application_record_id: 'R1', member_name_snapshot: `M${i}` }));
    rpc.mockResolvedValueOnce({ data: work({ passes: [pass({ duplicate: true })] }), error: null });
    show();
    expect(await screen.findByText('Tank details, gallons per acre or crew could not load. Refresh before keeping or removing this pass.')).toBeInTheDocument();
  });

  it('a tank corrected while the close confirmation is open withdraws it', async () => {
    const corrected = pass({ segments: [{ segment_id: 'S1', load_id: 'L1', applied_acres: 40, changed: true, current_revision_id: 'V2' }] });
    rpc.mockResolvedValueOnce({ data: work(), error: null })
      .mockResolvedValueOnce({ data: work(), error: null })
      .mockResolvedValueOnce({ data: work({ passes: [corrected] }), error: null });
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Close job' }));
    await screen.findByText('Close this job?');
    fireEvent.click(screen.getAllByRole('button', { name: 'Close job' }).at(-1)!);
    await waitFor(() => expect(toast).toHaveBeenCalledWith('error', expect.stringContaining('changed while the confirmation was open')));
    expect(rpc.mock.calls.some((c) => c[0] === 'close_field_job')).toBe(false);
  });

  it('a refused Remove keeps its dialog and the typed reason', async () => {
    rpc.mockResolvedValueOnce({ data: work({ passes: [pass({ duplicate: true })] }), error: null })
      .mockResolvedValueOnce({ data: null, error: { message: 'FIELD_PASS_CHANGED: This pass changed. Reload it before reviewing.' } })
      .mockResolvedValueOnce({ data: work({ passes: [pass({ duplicate: true })] }), error: null });
    show();
    fireEvent.click(await screen.findByRole('button', { name: /^Remove pass North/ }));
    const reason = await screen.findByRole('textbox');
    fireEvent.change(reason, { target: { value: 'Typed twice' } });
    fireEvent.click(screen.getByRole('button', { name: /^Remove pass$/ }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('error', 'This pass changed. Reload it before reviewing.'));
    expect(screen.getByRole('textbox')).toHaveValue('Typed twice');
  });

  it('a pass changed by someone else withdraws its open Remove dialog', async () => {
    rpc.mockResolvedValueOnce({ data: work({ passes: [pass({ duplicate: true })] }), error: null })
      .mockResolvedValueOnce({ data: null, error: { message: 'FIELD_PASS_CHANGED: This pass changed. Reload it before reviewing.' } })
      .mockResolvedValueOnce({ data: work({ passes: [pass({ duplicate: true, entry_version: 4 })] }), error: null });
    show();
    fireEvent.click(await screen.findByRole('button', { name: /^Remove pass North/ }));
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'Typed twice' } });
    fireEvent.click(screen.getByRole('button', { name: /^Remove pass$/ }));
    await waitFor(() => expect(screen.queryByRole('textbox')).not.toBeInTheDocument());
    expect(rpc.mock.calls.filter((c) => c[0] === 'review_field_work_pass')).toHaveLength(1);
  });

  it('a removed pass on an off-plan field with the same name is told apart, or held', async () => {
    const offPlan = pass({ record_id: 'R2', review_decision: 'removed', review_reason: 'Wrong field',
      field: { ...pass().field, field_id: 'F2', field_name: 'North' } });
    tables.fields = [
      { id: 'F1', county: null, fsa_farm_number: '12', fsa_tract_number: null, fsa_field_number: null, customer: { farm_name: 'Hill Farm' } },
      { id: 'F2', county: null, fsa_farm_number: '99', fsa_tract_number: null, fsa_field_number: null, customer: { farm_name: 'Lake Farm' } },
    ];
    rpc.mockResolvedValueOnce({ data: work({ passes: [pass(), offPlan] }), error: null });
    const view = show();
    expect(await screen.findByText(/^North \(Lake Farm · FSA farm 99\) · Dec 1, 2026/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Restore pass North \(Lake Farm/ })).toBeInTheDocument();
    view.unmount();
    tables.fields = [];
    rpc.mockResolvedValueOnce({ data: work({ passes: [pass(), offPlan] }), error: null });
    show();
    expect(await screen.findAllByText('This field has the same name as another. Refresh to tell them apart before changing this pass.')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /^Restore pass/ })).not.toBeInTheDocument();
  });

  it('a customer changed by someone else withdraws the close and reloads the page; nothing is filed', async () => {
    rpc.mockResolvedValueOnce({ data: work(), error: null })
      .mockResolvedValueOnce({ data: work(), error: null })
      .mockResolvedValueOnce({ data: work(), error: null });
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Close job' }));
    await screen.findByText('Close this job?');
    creator.mockReturnValue({ data: { created_by: 'someone-else', customer_id: 'C2' }, error: null });
    fireEvent.click(screen.getAllByRole('button', { name: 'Close job' }).at(-1)!);
    await waitFor(() => expect(toast).toHaveBeenCalledWith('error', expect.stringContaining("customer was changed by someone else")));
    expect(rpc.mock.calls.some((c) => c[0] === 'close_field_job')).toBe(false);
    expect(onJobClosed).toHaveBeenCalledTimes(1);
  });

  it('End unsprayed is offered only once a tank is confirmed for the job', async () => {
    tables.field_load_jobs = [];
    rpc.mockResolvedValueOnce({ data: work({ applied_acres: 0, passes: [] }), error: null });
    show();
    expect(await screen.findByRole('button', { name: 'Close job' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'End unsprayed' })).not.toBeInTheDocument();
  });

  it('a job edit made while the close confirmation is open withdraws it', async () => {
    rpc.mockResolvedValueOnce({ data: work(), error: null }).mockResolvedValueOnce({ data: work(), error: null });
    const view = show();
    fireEvent.click(await screen.findByRole('button', { name: 'Close job' }));
    await screen.findByText('Close this job?');
    view.rerender(<FieldWorkReview jobId="J1" actorId="u1" applicators={[]} vehicles={[]} isAdmin hasUnsavedEdits shownCustomerId="C1" onJobClosed={onJobClosed} />);
    await waitFor(() => expect(screen.queryByText('Close this job?')).not.toBeInTheDocument());
    // Saving the edit must not bring the old confirmation back.
    view.rerender(<FieldWorkReview jobId="J1" actorId="u1" applicators={[]} vehicles={[]} isAdmin hasUnsavedEdits={false} shownCustomerId="C1" onJobClosed={onJobClosed} />);
    await screen.findByRole('button', { name: 'Close job' });
    expect(screen.queryByText('Close this job?')).not.toBeInTheDocument();
    expect(rpc.mock.calls.some((c) => c[0] === 'close_field_job')).toBe(false);
  });

  it('unsaved job edits hold Close and End unsprayed', async () => {
    rpc.mockResolvedValueOnce({ data: work({ applied_acres: 0, passes: [] }), error: null });
    show({ hasUnsavedEdits: true });
    expect(await screen.findByRole('button', { name: 'Close job' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'End unsprayed' })).toBeDisabled();
    expect(screen.getByText(/Save or discard your job edits/)).toBeInTheDocument();
  });

  it('unsaved job edits hold Link: the link takes its payer from the saved customer', async () => {
    const noteOnly = pass({ field: { ...pass().field, field_id: null, field_name: null, extra_field: true, extra_field_note: 'corner by the creek' } } as Partial<FieldWorkPass>);
    rpc.mockResolvedValueOnce({ data: work({ passes: [noteOnly] }), error: null })
      .mockResolvedValueOnce({ data: [], error: null });
    show({ hasUnsavedEdits: true });
    fireEvent.click(await screen.findByRole('button', { name: /^Link pass .* to a field/ }));
    fireEvent.change(await screen.findByLabelText('Field'), { target: { value: 'F1' } });
    expect(screen.getByText(/Save or discard your job edits before linking/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Link' })).toBeDisabled());
    expect(rpc.mock.calls.some((c) => c[0] === 'link_field_work_pass_field')).toBe(false);
  });

  it('Keep sends the pass version it saw; Remove asks for a reason', async () => {
    rpc.mockResolvedValueOnce({ data: work({ passes: [pass({ duplicate: true })] }), error: null })
      .mockResolvedValueOnce({ data: { success: true }, error: null })
      .mockResolvedValueOnce({ data: work({ passes: [pass({ review_decision: 'kept', entry_version: 4 })] }), error: null });
    show();
    fireEvent.click(await screen.findByRole('button', { name: /^Keep pass North/ }));
    await waitFor(() => expect(rpc).toHaveBeenCalledTimes(3));
    expect(rpc.mock.calls[1]).toEqual(['review_field_work_pass', expect.objectContaining({
      p_record_id: 'R1', p_decision: 'kept', p_reason: null, p_expected_version: 3 })]);
    expect(await screen.findByText('Kept')).toBeInTheDocument();
  });

  it('the job creator may remove any pass', async () => {
    creator.mockReturnValueOnce({ data: { created_by: 'u1', customer_id: 'C1' }, error: null });
    rpc.mockResolvedValueOnce({ data: work(), error: null });
    show({ isAdmin: false });
    expect(await screen.findByRole('button', { name: /^Remove pass North/ })).toBeInTheDocument();
  });

  it('Remove is offered only to an admin or the job creator, or on a pass the viewer entered', async () => {
    rpc.mockResolvedValueOnce({ data: work({ passes: [pass(), pass({ record_id: 'R2', created_by: 'u1', field: { ...pass().field, field_id: 'F2', field_name: 'South' } })] }), error: null });
    show({ isAdmin: false });
    expect(await screen.findByRole('button', { name: /^Remove pass South/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Remove pass North/ })).not.toBeInTheDocument();
  });

  it('closing acres sends the total and reason; a refusal is shown in plain words', async () => {
    const field = { field_id: 'F1', field_name: 'North', planned_acres: 100, sprayed_acres: 60, closed_acres: 0, acres_left: 40, reported_acres_left: 10 };
    rpc.mockResolvedValueOnce({ data: work({ fields: [field] }), error: null })
      .mockResolvedValueOnce({ data: null, error: { message: "FIELD_WORK_CLOSURE_TOO_LARGE: Closed acres cannot exceed the field's planned or reported remaining acres." } })
      .mockResolvedValueOnce({ data: work({ fields: [field] }), error: null });
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Close remaining acres on North' }));
    expect(screen.getByLabelText('Acres to close')).toHaveValue(10);
    fireEvent.change(screen.getByLabelText('Acres to close'), { target: { value: '500' } });
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Too wet' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(rpc).toHaveBeenCalledTimes(3));
    expect(rpc.mock.calls[1]).toEqual(['close_field_remaining_acres', expect.objectContaining({
      p_job_id: 'J1', p_field_id: 'F1', p_acres: 500, p_reason: 'Too wet' })]);
    expect(toast).toHaveBeenCalledWith('error', "Closed acres cannot exceed the field's planned or reported remaining acres.");
    // A refused save keeps the dialog and what was typed, so it can be corrected.
    expect(screen.getByLabelText('Acres to close')).toHaveValue(500);
    expect(screen.getByLabelText('Reason')).toHaveValue('Too wet');
  });

  it('a closed job shows no actions', async () => {
    rpc.mockResolvedValueOnce({ data: work({ status: 'completed', passes: [pass({ duplicate: true })] }), error: null });
    show();
    expect(await screen.findByText('Closed', { selector: 'span' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(Keep|Remove) pass/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Close job' })).not.toBeInTheDocument();
  });

  it('a job ended unsprayed or cancelled is not labelled as closed with spraying', async () => {
    rpc.mockResolvedValueOnce({ data: work({ status: 'completed', applied_acres: 0, passes: [] }), error: null });
    const view = show();
    expect(await screen.findByText('Closed · nothing sprayed', { selector: 'span' })).toBeInTheDocument();
    view.unmount();
    rpc.mockResolvedValueOnce({ data: work({ status: 'cancelled', passes: [] }), error: null });
    show();
    expect(await screen.findByText('Cancelled', { selector: 'span' })).toBeInTheDocument();
  });
});
