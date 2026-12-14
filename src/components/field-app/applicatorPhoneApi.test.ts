import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applicatorErrorMessage,
  buildWorkPassPayload,
  tankOverdrawMessage,
  tankShortMessage,
  earlierTankGallons,
  loadApplicatorLoadChoices,
  loadApplicatorPhoneJobs,
  loadCrewMemberChoices,
  markApplicatorJobDone,
  nextLoadProposalFor,
  saveApplicatorWorkEntry,
  type ApplicatorWorkEntryDraft,
} from './applicatorPhoneApi';
import { choiceKey, getSegmentDrafts } from './applicatorPhoneFormUtils';

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  rpc: vi.fn(),
  untypedRpc: vi.fn(),
  captureException: vi.fn(),
  assertRpcResult: vi.fn((data: unknown) => data),
}));

vi.mock('../../lib/db', () => ({
  supabase: { from: mocks.from, rpc: mocks.rpc },
  supabaseUntyped: { from: mocks.from, rpc: mocks.untypedRpc },
  assertRpcResult: mocks.assertRpcResult,
}));

vi.mock('../../lib/sentry', () => ({
  Sentry: { captureException: mocks.captureException },
}));

interface QueryResult {
  data: unknown;
  error: Error | null;
  count?: number;
}

class MockQueryBuilder implements PromiseLike<QueryResult> {
  readonly select = vi.fn((_columns: string) => this);
  readonly in = vi.fn((_column: string, _values: string[]) => this);
  readonly eq = vi.fn((_column: string, _value: string) => this);
  readonly order = vi.fn((_column: string, _options?: { ascending: boolean; nullsFirst?: boolean }) => this);
  readonly range = vi.fn((_from: number, _to: number) => this);

  constructor(private readonly result: QueryResult) {}

  then<TResult1 = QueryResult, TResult2 = never>(
    onfulfilled?: ((value: QueryResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return Promise.resolve(this.result).then(onfulfilled, onrejected);
  }
}

// get_field_job_work as #3145 returns it: each field carries its state and active restricted-use questions.
const fieldWork = {
  job_id: 'job-1', job_number: 'J-101', status: 'in_progress', ready_for_review: false,
  fields: [{
    field_id: 'field-1', field_name: 'North 40', planned_acres: 40, sprayed_acres: 18, closed_acres: 0,
    acres_left: 22, reported_acres_left: 22, state: 'IA',
    rup_prompts: [{ prompt_id: 'prompt-1', field_key: 'certification', label: 'Certification number' }],
  }],
  passes: [
    { record_id: 'pass-1', spray_date: '2026-11-25', start_at: '2026-11-25T14:00:00Z', applied_acres: 18, review_decision: null, carrier_rate_gpa: 10, segments: [{ load_id: 'load-1', applied_acres: 18 }],
      field: { field_id: 'field-1', resume_note: 'Start on the north edge.' } },
    { record_id: 'pass-removed', spray_date: '2026-11-25', start_at: '2026-11-25T15:00:00Z', applied_acres: 5, review_decision: 'removed',
      field: { field_id: 'field-1', resume_note: 'Removed pass note' } },
  ],
};

const draft: ApplicatorWorkEntryDraft = {
  jobId: 'job-1',
  fieldId: 'field-1',
  applicatorId: 'applicator-1',
  startedAt: '2026-11-25T08:00',
  startedNow: null,
  finishedNow: null,
  finishedAt: '',
  segments: [{ loadId: 'load-1', revisionId: 'rev-1', observedRevisionId: 'rev-2', vehicleId: 'rig-1', acres: '18', tankGallons: 400, savedLeftoverGallons: null, mixedAt: null }],
  gauge: { disposition: 'carried', gallonsLeft: ' 40 ' },
  weather: { windSpeedMph: '6', windDirection: 'NW', temperatureF: '', humidityPercent: '' },
  restrictedUseValues: { 'prompt-1': ' IA-123 ', 'prompt-2': '  ' },
  notes: '',
  pause: { acresLeft: '22', resumeNote: 'Start on the north edge.' },
  carrierRateGpa: '10',
  crewMemberIds: ['member-1'],
};

describe('applicatorPhoneApi', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const jobsCrew = new MockQueryBuilder({
      data: [{
        id: 'job-1', job_number: 'J-101', status: 'in_progress', job_date: '2026-11-25',
        scheduled_time: null, total_acres: 40, applied_acres: 18, remaining_acres: 22,
      }],
      error: null,
      count: 1,
    });
    const fields = new MockQueryBuilder({
      data: [{ id: 'field-1', customer_id: 'cust-1', county: 'Story', fsa_farm_number: '1234', fsa_tract_number: '56', fsa_field_number: '7' }],
      error: null,
      count: 1,
    });
    mocks.from.mockImplementation((table: string) => (table === 'fields' ? fields : jobsCrew));
    mocks.rpc.mockResolvedValue({ data: [{ job_id: 'job-1', customer_id: 'cust-1', farm_name: 'Acme Farm', account_number: 'A-1', is_primary: true }], error: null });
    mocks.untypedRpc.mockResolvedValue({ data: fieldWork, error: null });
  });

  it('reads the growers for a long job list in chunks, and the field details paged (#3294 follow-up)', async () => {
    const rows = Array.from({ length: 250 }, (_, index) => ({
      id: `job-${index}`, job_number: `J-${index}`, status: 'scheduled', job_date: '2026-11-25',
      scheduled_time: null, total_acres: 40, applied_acres: 0, remaining_acres: 40,
    }));
    const fields = new MockQueryBuilder({ data: [], error: null, count: 0 });
    mocks.from.mockImplementation((table: string) => (table === 'fields' ? fields : new MockQueryBuilder({ data: rows, error: null, count: rows.length })));

    await loadApplicatorPhoneJobs('applicator-1');

    const chunks = mocks.rpc.mock.calls.map((call) => (call[1] as { p_job_ids: string[] }).p_job_ids.length);
    expect(chunks).toEqual([50, 50, 50, 50, 50]);
    expect(fields.order).toHaveBeenCalledWith('id');
    expect(fields.range).toHaveBeenCalledWith(0, 999);
  });

  it('reads jobs through the crew view and each job\'s fields and passes through get_field_job_work', async () => {
    const jobs = await loadApplicatorPhoneJobs('applicator-1');

    expect(mocks.from).toHaveBeenCalledWith('jobs_crew');
    // Only the signed-in applicator's own jobs, even for a user the view shows more.
    expect(mocks.from.mock.results[0].value.eq).toHaveBeenCalledWith('applicator_id', 'applicator-1');
    // Paged on a unique sort key, so a long list is never cut off at the row cap (#3294).
    expect(mocks.from.mock.results[0].value.order).toHaveBeenLastCalledWith('id');
    expect(mocks.from.mock.results[0].value.range).toHaveBeenCalledWith(0, 999);
    expect(mocks.from).toHaveBeenCalledWith('fields');
    expect(mocks.from).toHaveBeenCalledTimes(2);
    expect(mocks.rpc).toHaveBeenCalledWith('get_jobs_billed_customers', { p_job_ids: ['job-1'] });
    expect(mocks.untypedRpc).toHaveBeenCalledWith('get_field_job_work', { p_job_id: 'job-1' });
    expect(jobs[0]).toMatchObject({
      jobNumber: 'J-101',
      billedCustomerNames: ['Acme Farm'],
      readyForReview: false,
      fields: [{
        fieldId: 'field-1', fieldName: 'North 40', state: 'IA', plannedAcres: 40, sprayedAcres: 18, closedAcres: 0,
        reportedAcresLeft: 22, plannedAcresLeft: 22,
        restrictedUsePrompts: [{ promptId: 'prompt-1', key: 'certification', label: 'Certification number' }],
        detail: 'Acme Farm · Story County · FSA Farm 1234 Tract 56 Field 7',
        looksLikeAnother: false,
      }],
    });
    // A pass the office removed is not shown and does not trigger the duplicate warning.
    expect(jobs[0].entries.map((entry) => entry.id)).toEqual(['pass-1']);
    expect(jobs[0].entries[0].tankUse).toEqual([{ loadId: 'load-1', gallons: 180 }]);
    expect(JSON.stringify(jobs[0])).not.toMatch(/price|cost|memo|commission|split_pct/i);
  });

  it('numbers choices that would otherwise look identical', async () => {
    const twin = { ...fieldWork.fields[0], field_id: 'field-2' };
    mocks.untypedRpc.mockResolvedValueOnce({ data: { ...fieldWork, fields: [{ ...fieldWork.fields[0], field_id: 'field-3' }, twin] }, error: null });
    const fields = (await loadApplicatorPhoneJobs('applicator-1'))[0].fields ?? [];
    expect(fields.map((field) => [field.detail, field.looksLikeAnother])).toEqual([['1 of 2', true], ['2 of 2', true]]);

    const crew = new MockQueryBuilder({ data: [
      { id: 'a', name: 'Jose', ground_crews: { name: 'North Crew' } },
      { id: 'b', name: 'Jose', ground_crews: { name: 'North Crew' } },
      { id: 'c', name: 'Jose', ground_crews: { name: 'South Crew' } },
    ], error: null });
    Object.assign(crew, { eq: vi.fn(() => crew) });
    mocks.from.mockReturnValue(crew);
    expect((await loadCrewMemberChoices()).map((member) => member.detail)).toEqual(['North Crew · 1 of 2', 'North Crew · 2 of 2', 'South Crew']);
  });

  it('still lists the fields when their county and FSA numbers cannot be read', async () => {
    const jobsCrew = mocks.from('jobs_crew');
    mocks.from.mockImplementation((table: string) => (table === 'fields' ? new MockQueryBuilder({ data: null, error: new Error('denied') }) : jobsCrew));
    const jobs = await loadApplicatorPhoneJobs('applicator-1');
    expect(jobs[0].fields?.[0]).toMatchObject({ fieldId: 'field-1', detail: null });
  });

  it('keeps the reported and the planned acres left as two separate figures', async () => {
    const withField = (extra: Record<string, unknown>) => ({ data: { ...fieldWork, fields: [{ ...fieldWork.fields[0], ...extra }] }, error: null });
    const figures = async () => {
      const field = (await loadApplicatorPhoneJobs('applicator-1'))[0].fields?.[0];
      return [field?.reportedAcresLeft, field?.plannedAcresLeft];
    };
    // Reported 20 left, then the office closed those 20: both facts are kept.
    mocks.untypedRpc.mockResolvedValueOnce(withField({ reported_acres_left: 20, sprayed_acres: 20, closed_acres: 20, acres_left: 0 }));
    expect(await figures()).toEqual([20, 0]);
    // A 0 from the reader (also returned when nothing was reported) is not shown as a report.
    mocks.untypedRpc.mockResolvedValueOnce(withField({ reported_acres_left: 0, sprayed_acres: 15, closed_acres: 0, acres_left: 25 }));
    expect(await figures()).toEqual([null, 25]);
    // A missing figure is different from the field having zero left.
    mocks.untypedRpc.mockResolvedValueOnce(withField({ acres_left: null }));
    expect(await figures()).toEqual([22, null]);
  });

  it('lists active ground crew members as crew choices', async () => {
    const crew = new MockQueryBuilder({ data: [{ id: 'member-1', name: ' Sam Helper ', ground_crews: { is_active: true, name: 'North Crew' } }, { id: 'member-2', name: '   ' }], error: null });
    const eq = vi.fn(() => crew);
    Object.assign(crew, { eq });
    mocks.from.mockReturnValue(crew);
    await expect(loadCrewMemberChoices()).resolves.toEqual([{ id: 'member-1', name: 'Sam Helper', detail: 'North Crew' }]);
    expect(mocks.from).toHaveBeenCalledWith('ground_crew_members');
    expect(eq).toHaveBeenCalledWith('is_active', true);
    expect(eq).toHaveBeenCalledWith('ground_crews.is_active', true);
  });

  it('keeps restricted-use prompts null when the reader predates the per-field prompts, so saving stays closed', async () => {
    mocks.untypedRpc.mockResolvedValue({ data: { ...fieldWork, fields: [{ field_id: 'field-1', field_name: 'North 40', planned_acres: 40 }] }, error: null });
    const [job] = await loadApplicatorPhoneJobs('applicator-1');
    expect(job.fields?.[0]).toMatchObject({ state: null, restrictedUsePrompts: null, sprayedAcres: null, closedAcres: null });
  });

  it('treats an unreadable restricted-use prompt as unknown questions, so saving stays closed', async () => {
    mocks.untypedRpc.mockResolvedValue({ data: { ...fieldWork, fields: [{ ...fieldWork.fields[0],
      rup_prompts: [{ prompt_id: 'prompt-1', label: 'Certification number' }, { label: 'No id' }] }] }, error: null });
    const [job] = await loadApplicatorPhoneJobs('applicator-1');
    expect(job.fields?.[0].restrictedUsePrompts).toBeNull();
  });

  it('still lists a job when its field work or grower lookup fails', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: new Error('dropped') });
    mocks.untypedRpc.mockResolvedValue({ data: null, error: new Error('FIELD_WORK_AUTH: Sign in to view field work.') });
    const jobs = await loadApplicatorPhoneJobs('applicator-1');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ jobNumber: 'J-101', billedCustomerNames: [], fields: null, entries: [] });
  });

  it('offers every revision of each linked load, each observing the current one', async () => {
    mocks.untypedRpc.mockResolvedValueOnce({
      data: [
        { load_id: '3f2a9c1e-0000-4000-8000-000000000001', vehicle_id: 'rig-1', confirmed_at: '2026-11-25T13:00:00Z', current_revision_id: 'rev-2',
          revisions: [
            { revision_id: 'rev-1', revision_number: 1, inputs: [] },
            { revision_id: 'rev-2', revision_number: 2, inputs: [{ product_name: 'Roundup', rate_per_acre: 32, rate_unit: 'oz', amount: 10.4, unit: 'gal' }, { product_name: 'AMS' }] },
          ] },
        { load_id: 'load-unconfirmed', vehicle_id: 'rig-1', current_revision_id: null, revisions: [] },
      ],
      error: null,
    }).mockResolvedValueOnce({ data: {
      finished_gallons: 350, carried_in_gallons: 50, leftover_disposition: 'to_tote', leftover_gallons: 24.5,
    }, error: null });
    const vehicles = new MockQueryBuilder({ data: [{ id: 'rig-1', vehicle_name: 'Sprayer 3' }], error: null });
    mocks.from.mockReturnValue(vehicles);
    const choices = await loadApplicatorLoadChoices('job-1');
    expect(mocks.from).toHaveBeenCalledWith('vehicles');
    expect(vehicles.in).toHaveBeenCalledWith('id', ['rig-1']);
    expect(mocks.untypedRpc).toHaveBeenCalledWith('get_job_field_loads', { p_job_id: 'job-1' });
    expect(choices).toHaveLength(2);
    expect(choices.map((choice) => [choice.revisionId, choice.observedRevisionId, choice.vehicleId])).toEqual([
      ['rev-1', 'rev-2', 'rig-1'], ['rev-2', 'rev-2', 'rig-1'],
    ]);
    expect(choices.map((choice) => [choice.tankGallons, choice.savedLeftoverGallons])).toEqual([[400, 24.5], [400, 24.5]]);
    expect(choices[0].label).toContain('mix 1 (earlier)');
    expect(choices[1].label).toContain('mix 2 (current)');
    // The rig, the tank code the mixer tablet also shows, and the amounts actually mixed tell look-alike tanks apart.
    expect(choices[1].label).toMatch(/^Sprayer 3 · Tank 3F2A9C/);
    expect(choices[1].label).toContain('Roundup 10.4 gal mixed, 32 oz/ac, AMS');
  });

  it('marks only unreadable tank sizes and refuses to send a pass for one', async () => {
    const loadIds = ['timed-out', 'readable', 'invalid-size', 'zero-gallons'];
    const timeout = new Error('Tank size lookup timed out');
    mocks.untypedRpc
      .mockResolvedValueOnce({ data: loadIds.map((load_id) => ({
        load_id, current_revision_id: 'rev-1', revisions: [{ revision_id: 'rev-1' }],
      })), error: null })
      .mockResolvedValueOnce({ data: null, error: timeout })
      .mockResolvedValueOnce({ data: { finished_gallons: 350, carried_in_gallons: 50, leftover_disposition: null, leftover_gallons: null }, error: null })
      .mockResolvedValueOnce({ data: { finished_gallons: null, carried_in_gallons: 50, leftover_disposition: null, leftover_gallons: null }, error: null })
      .mockResolvedValueOnce({ data: { finished_gallons: 0, carried_in_gallons: 0, leftover_disposition: 'none', leftover_gallons: 0 }, error: null });

    const choices = await loadApplicatorLoadChoices('job-1');
    expect(choices.map(({ loadId, tankGallons }) => [loadId, tankGallons])).toEqual([
      ['timed-out', null], ['readable', 400], ['invalid-size', null], ['zero-gallons', 0],
    ]);
    const gauge = { disposition: 'carried' as const, gallonsLeft: '20' };
    const segments = getSegmentDrafts([{ choiceKey: choiceKey(choices[0]), acres: '20' }], choices);
    await expect(saveApplicatorWorkEntry({ ...draft, segments, gauge }, 'retry-key'))
      .rejects.toThrow("Couldn't read this tank's size. Tap Reload loads above, or tell the office if it keeps failing.");
    expect(mocks.captureException).toHaveBeenCalledWith(timeout, { tags: { source: 'fetch', action: 'applicator_phone_tank_gallons' } });
    expect(mocks.captureException).toHaveBeenCalledWith(new Error('Invalid field load gallons'), expect.anything());
    expect(mocks.untypedRpc).not.toHaveBeenCalledWith('save_field_work_pass', expect.anything());
  });

  it.each([
    [undefined, undefined],
    [null, 40],
    ['carried', null],
    ['carried', 0],
    ['ran_dry', 40],
    ['to_tote', -1],
    ['to_tote', '40'],
    ['unknown', 40],
  ])('fails closed for unreadable saved finish %s / %s', async (leftover_disposition, leftover_gallons) => {
    mocks.untypedRpc
      .mockResolvedValueOnce({ data: [{ load_id: 'load-1', current_revision_id: 'rev-1', revisions: [{ revision_id: 'rev-1' }] }], error: null })
      .mockResolvedValueOnce({ data: { finished_gallons: 400, carried_in_gallons: 0, leftover_disposition, leftover_gallons }, error: null });

    const choices = await loadApplicatorLoadChoices('job-1');
    expect(choices).toMatchObject([{ tankGallons: null, tankSizeProblem: expect.stringContaining("Couldn't read this tank's saved finish.") }]);
    const segments = getSegmentDrafts([{ choiceKey: choiceKey(choices[0]), acres: '20' }], choices);
    await expect(saveApplicatorWorkEntry({ ...draft, segments }, 'retry-key')).rejects.toThrow("Couldn't read this tank's saved finish.");
    expect(mocks.untypedRpc).not.toHaveBeenCalledWith('save_field_work_pass', expect.anything());
  });

  it.each([
    ['FIELD_LOAD_ALREADY_INVOICED', "A job on this tank is already billed, so its size can't be checked here. Ask the office."],
    ['FIELD_LOAD_NOT_FOUND', "This tank couldn't be found, so its size can't be checked. Ask the office."],
    ['FIELD_LOAD_NOT_IN_APPLICATOR_SCOPE: Access denied.', "Your login can't check this tank's size. Ask the office."],
  ])('blocks %s with office guidance and skips error reporting', async (message, tankSizeProblem) => {
    mocks.untypedRpc
      .mockResolvedValueOnce({ data: [{ load_id: 'load-1', current_revision_id: 'rev-1', revisions: [{ revision_id: 'rev-1' }] }], error: null })
      .mockResolvedValueOnce({ data: null, error: { code: 'P0001', message } });

    const choices = await loadApplicatorLoadChoices('job-1');
    expect(choices).toMatchObject([{ tankGallons: null, tankSizeProblem }]);
    const segments = getSegmentDrafts([{ choiceKey: choiceKey(choices[0]), acres: '20' }], choices);
    await expect(saveApplicatorWorkEntry({ ...draft, segments }, 'retry-key')).rejects.toThrow(tankSizeProblem);
    expect(mocks.untypedRpc).not.toHaveBeenCalledWith('save_field_work_pass', expect.anything());
    expect(mocks.captureException).not.toHaveBeenCalled();
  });

  it('builds the save_field_work_pass payload the database checks', () => {
    const { pass, loadFinished } = buildWorkPassPayload(draft);
    expect(pass).toMatchObject({
      applicator_id: 'applicator-1',
      vehicle_id: 'rig-1',
      field_id: 'field-1',
      start_at: new Date('2026-11-25T08:00').toISOString(),
      end_at: null,
      acres_left: '22',
      resume_note: 'Start on the north edge.',
      notes: null,
      carrier_rate_gpa: '10',
      crew_member_ids: ['member-1'],
      segments: [{ load_id: 'load-1', sprayed_revision_id: 'rev-1', observed_revision_id: 'rev-2', applied_acres: '18' }],
      rup_values: [{ prompt_id: 'prompt-1', value: 'IA-123' }],
      start_weather: { time: '08:00', wind_mph: '6', wind_direction: 'NW', temp_f: null, humidity_pct: null, source: 'manual' },
    });
    // With segments the database stores their total as the pass's acres, so the phone sends none of its own.
    expect(pass).not.toHaveProperty('applied_acres');
    // The database's start-time check needs an explicit UTC offset.
    expect(pass.start_at).toMatch(/Z$/);
    expect(loadFinished).toEqual({ load_id: 'load-1', observed_revision_id: 'rev-2', leftover_gallons: '40', disposition: 'carried' });
    expect(buildWorkPassPayload({ ...draft, gauge: { disposition: 'ran_dry', gallonsLeft: '12' } }).loadFinished)
      .toMatchObject({ leftover_gallons: '0', disposition: 'ran_dry' });
    expect(buildWorkPassPayload({ ...draft, gauge: null, weather: { windSpeedMph: '', windDirection: '', temperatureF: '', humidityPercent: '' } }))
      .toMatchObject({ loadFinished: null, pass: { start_weather: null } });
  });

  it('refuses a draft with no load or no valid start time before calling the database', () => {
    expect(() => buildWorkPassPayload({ ...draft, segments: [] })).toThrow('Choose the load you sprayed.');
    expect(() => buildWorkPassPayload({ ...draft, startedAt: '' })).toThrow('Enter a valid start time.');
    expect(() => buildWorkPassPayload({ ...draft, carrierRateGpa: ' ' })).toThrow('Enter the gallons per acre you sprayed.');
    expect(() => buildWorkPassPayload({ ...draft, segments: [...draft.segments, { ...draft.segments[0], loadId: 'load-2' }] }))
      .toThrow('Save each tank as its own entry.');
    // 40 acres at 12 gal/ac is 480 gallons, more than a 400-gallon tank.
    expect(() => buildWorkPassPayload({ ...draft, carrierRateGpa: '12', gauge: { disposition: 'ran_dry', gallonsLeft: '' },
      segments: [{ ...draft.segments[0], acres: '40' }] })).toThrow('but this tank held 400 gallons');
    // 18 acres at 10 gal/ac with 300 left is 480 gallons from a 400-gallon tank.
    expect(() => buildWorkPassPayload({ ...draft, gauge: { disposition: 'carried', gallonsLeft: '300' } })).toThrow('plus 300 left');
    // With no saved finish, exactly 5% over is allowed: 42 acres at 10 gal/ac from 400 gallons.
    expect(() => buildWorkPassPayload({ ...draft, gauge: { disposition: 'ran_dry', gallonsLeft: '' }, segments: [{ ...draft.segments[0], acres: '42' }] })).not.toThrow();
    expect(() => buildWorkPassPayload({ ...draft, startedAt: '2999-01-01T08:00' })).toThrow('in the future');
    expect(() => buildWorkPassPayload({ ...draft, finishedAt: '2999-01-01T08:00' })).toThrow('in the future');
    // No spraying from a tank before it was mixed (the date also sets first-spray pricing).
    expect(() => buildWorkPassPayload({ ...draft, segments: [{ ...draft.segments[0], mixedAt: '2026-11-26T18:00:00Z' }] })).toThrow('This tank was mixed at');
    expect(() => buildWorkPassPayload({ ...draft, segments: [{ ...draft.segments[0], mixedAt: '2026-11-24T18:00:00Z' }] })).not.toThrow();
  });

  it('adds up the gallons earlier entries sprayed from a tank', () => {
    const entries = [
      { id: 'a', fieldId: 'f1', sprayDateCentral: '2026-11-24', startAt: null, acresSprayed: 20, resumeNote: null, tankUse: [{ loadId: 'load-1', gallons: 200 }] },
      { id: 'b', fieldId: 'f2', sprayDateCentral: '2026-11-24', startAt: null, acresSprayed: 5, resumeNote: null, tankUse: [{ loadId: 'load-2', gallons: 50 }, { loadId: 'load-1', gallons: 30 }] },
    ];
    expect(earlierTankGallons(entries, 'load-1')).toBe(230);
    expect(earlierTankGallons(entries, 'load-9')).toBe(0);
  });

  it('applies the tank limit even when the saved finish has zero gallons left', () => {
    const tank = { ...draft.segments[0], acres: '5', tankGallons: 1000, savedLeftoverGallons: 0 };
    expect(tankOverdrawMessage(tank, '10', null, 951))
      .toBe("This tank was already recorded as finished. This pass would use more than the tank held. Check the acres and rate, or ask the office to review the tank's finish.");
    expect(tankOverdrawMessage(tank, '10', null, 950)).toBeNull();
  });

  it('allows decimal acres that exactly fill a tank with a saved finish', async () => {
    mocks.untypedRpc
      .mockResolvedValueOnce({ data: [{ load_id: 'load-1', current_revision_id: 'rev-1', revisions: [{ revision_id: 'rev-1' }] }], error: null })
      .mockResolvedValueOnce({ data: { finished_gallons: 100.1, carried_in_gallons: 23, leftover_disposition: 'ran_dry', leftover_gallons: 0 }, error: null });
    const choices = await loadApplicatorLoadChoices('job-1');
    const segments = getSegmentDrafts([{ choiceKey: choiceKey(choices[0]), acres: '12.31' }], choices);
    expect(segments).toMatchObject([{ tankGallons: 123.1, savedLeftoverGallons: 0 }]);
    expect(buildWorkPassPayload({ ...draft, segments, gauge: null }).loadFinished).toBeNull();
  });

  it('refuses a decimal-acre pass 0.1 gallon over a tank with a saved finish', () => {
    const tank = { ...draft.segments[0], acres: '12.32', tankGallons: 123.1, savedLeftoverGallons: 0 };
    expect(() => buildWorkPassPayload({ ...draft, segments: [tank], gauge: null })).toThrow('This pass would use more than the tank held.');
  });

  it.each(['ran_dry', 'carried', 'to_tote'] as const)('refuses a second %s finish before sending a pass', async (disposition) => {
    await expect(saveApplicatorWorkEntry({
      ...draft,
      gauge: { disposition, gallonsLeft: '20' },
      segments: [{ ...draft.segments[0], savedLeftoverGallons: 0 }],
    }, 'retry-key')).rejects.toThrow("This tank's finish is already recorded. Answer Load not finished yet.");
    expect(mocks.untypedRpc).not.toHaveBeenCalledWith('save_field_work_pass', expect.anything());
  });

  it('flags a finished tank whose gallons fall well short, but not an unfinished one', () => {
    const tank = { ...draft.segments[0], acres: '20', tankGallons: 400, mixedAt: null };
    // 20 acres at 10 gal/ac with 20 left (meant 200) leaves 180 gallons unaccounted for.
    expect(tankShortMessage(tank, '10', { disposition: 'carried', gallonsLeft: '20' })).toBe('180 gallons from this tank are not accounted for. Check the gallons left.');
    expect(tankShortMessage(tank, '10', { disposition: 'carried', gallonsLeft: '200' })).toBeNull();
    expect(tankShortMessage(tank, '10', null)).toBeNull();
  });

  it('saves a new pass with its retry key and reports a duplicate', async () => {
    mocks.untypedRpc.mockResolvedValue({ data: { success: true, record_id: 'pass-9', duplicate: true }, error: null });
    await expect(saveApplicatorWorkEntry(draft, 'retry-key')).resolves.toEqual({ recordId: 'pass-9', duplicate: true });
    expect(mocks.untypedRpc).toHaveBeenCalledWith('save_field_work_pass', expect.objectContaining({
      p_job_id: 'job-1', p_record_id: null, p_expected_version: null, p_idempotency_key: 'retry-key',
    }));
  });

  it('marks the job done through set_field_job_done with its retry key', async () => {
    mocks.untypedRpc.mockResolvedValue({ data: { success: true, job_id: 'job-1' }, error: null });
    await markApplicatorJobDone('job-1', 'done-key');
    expect(mocks.untypedRpc).toHaveBeenCalledWith('set_field_job_done', { p_job_id: 'job-1', p_done: true, p_idempotency_key: 'done-key' });
  });

  it('shows the database sentence of a field-work refusal and hides anything else', () => {
    expect(applicatorErrorMessage({ message: 'FIELD_LOAD_CHANGED: This load changed. Reload its current mix before saving.' }, 'fallback'))
      .toBe('This load changed. Reload its current mix before saving.');
    expect(applicatorErrorMessage(new Error('permission denied for table jobs'), 'fallback')).toBe('fallback');
  });

  it('proposes both acre figures with the latest pass note', () => {
    const field = { fieldId: 'field-1', fieldName: 'North 40', state: 'IA', plannedAcres: 40, sprayedAcres: 18, closedAcres: 0, reportedAcresLeft: 12, plannedAcresLeft: 22, restrictedUsePrompts: [], detail: null, looksLikeAnother: false };
    const job = {
      id: 'job-1', jobNumber: 'J-101', status: 'in_progress', readyForReview: false, jobDate: null, scheduledTime: null,
      plannedAcres: 40, appliedAcres: 18, remainingAcres: 22, carrierRateGpa: 10, billedCustomerNames: [], fields: [field],
      entries: [
        { id: 'a', fieldId: 'field-1', sprayDateCentral: '2026-11-24', startAt: '2026-11-24T14:00:00Z', acresSprayed: 9, resumeNote: 'old', tankUse: [] },
        { id: 'b', fieldId: 'field-1', sprayDateCentral: '2026-11-25', startAt: '2026-11-25T14:00:00Z', acresSprayed: 9, resumeNote: 'newest', tankUse: [] },
      ],
    };
    expect(nextLoadProposalFor(job, field)).toEqual({ fieldId: 'field-1', fieldName: 'North 40', reportedAcresLeft: 12, plannedAcresLeft: 22, resumeNote: 'newest' });
    expect(nextLoadProposalFor(job, { ...field, reportedAcresLeft: null, plannedAcresLeft: 0 })).toBeNull();
  });
});
