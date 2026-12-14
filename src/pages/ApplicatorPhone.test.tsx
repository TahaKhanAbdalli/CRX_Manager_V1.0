import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ToastProvider } from '../components/ui/Toast';
import ApplicatorPhone from './ApplicatorPhone';

const mocks = vi.hoisted(() => ({
  loadApplicatorPhoneJobs: vi.fn(),
  loadApplicatorLoadChoices: vi.fn(),
  loadCrewMemberChoices: vi.fn(),
  saveApplicatorWorkEntry: vi.fn(),
  markApplicatorJobDone: vi.fn(),
  untypedRpc: vi.fn(),
}));

vi.mock('../lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/db')>()),
  supabaseUntyped: { rpc: mocks.untypedRpc },
}));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ profile: { id: 'applicator-1' }, role: 'applicator' }),
}));

vi.mock('../components/field-app/applicatorPhoneApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../components/field-app/applicatorPhoneApi')>()),
  loadApplicatorPhoneJobs: mocks.loadApplicatorPhoneJobs,
  loadApplicatorLoadChoices: mocks.loadApplicatorLoadChoices,
  loadCrewMemberChoices: mocks.loadCrewMemberChoices,
  saveApplicatorWorkEntry: mocks.saveApplicatorWorkEntry,
  markApplicatorJobDone: mocks.markApplicatorJobDone,
}));

function todayInCentralTime(): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? '';
  return `${value('year')}-${value('month')}-${value('day')}`;
}

const field = {
  fieldId: 'field-1', fieldName: 'North 40', state: 'IA', plannedAcres: 40, sprayedAcres: 0, closedAcres: 0,
  reportedAcresLeft: null, plannedAcresLeft: 40,
  restrictedUsePrompts: [{ promptId: 'prompt-1', key: 'certification', label: 'Certification number' }],
  detail: 'Story County · FSA Farm 1234 Tract 56 Field 7',
  looksLikeAnother: false,
};

const partlySprayedField = { ...field, plannedAcres: 20, sprayedAcres: 10, closedAcres: 2, plannedAcresLeft: 8 };
const unplannedField = { ...field, plannedAcres: 0, plannedAcresLeft: 0 };
const fieldFinishedLabel = 'I confirm the field is finished.';

const job = {
  id: 'job-1',
  jobNumber: 'J-101',
  status: 'in_progress',
  readyForReview: false,
  jobDate: '2026-11-25',
  scheduledTime: null,
  plannedAcres: 40,
  appliedAcres: 0,
  remainingAcres: 40,
  carrierRateGpa: 10,
  billedCustomerNames: ['Acme Farm'],
  fields: [unplannedField],
  entries: [],
};

const loadChoice = { loadId: 'load-1', revisionId: 'rev-1', observedRevisionId: 'rev-1', vehicleId: 'rig-1', label: 'Load 1 · Roundup', tankGallons: 400, savedLeftoverGallons: null, mixedAt: null };

function renderPhone() {
  return render(<ToastProvider><ApplicatorPhone /></ToastProvider>);
}

async function openField() {
  const jobButton = await screen.findByRole('button', { name: /J-101/ });
  await act(async () => { fireEvent.click(jobButton); });
  const fieldButton = screen.getByRole('button', { name: /North 40/ });
  await act(async () => { fireEvent.click(fieldButton); });
}

async function chooseLoad(name = /Load 1/, selectCrew = true) {
  const loadSelect = await screen.findByLabelText('Load and revision 1');
  await waitFor(() => expect(loadSelect).not.toBeDisabled());
  fireEvent.click(loadSelect);
  fireEvent.click(await screen.findByRole('option', { name }));
  fireEvent.change(screen.getByLabelText('Acres for load 1'), { target: { value: '18' } });
  fireEvent.click(screen.getAllByRole('button', { name: 'Now' })[0]);
  fireEvent.click(screen.getByRole('checkbox', { name: 'I sprayed at this rate.' }));
  fireEvent.click(screen.getByLabelText('When this load finished'));
  fireEvent.click(await screen.findByRole('option', { name: 'Load not finished yet' }));
  if (selectCrew) {
    const member = screen.getByRole<HTMLInputElement>('checkbox', { name: /Sam Helper/ });
    if (!member.checked) fireEvent.click(member);
  }
}

async function useRealTankRead(reading: Record<string, unknown>) {
  const api = await vi.importActual<typeof import('../components/field-app/applicatorPhoneApi')>('../components/field-app/applicatorPhoneApi');
  mocks.loadApplicatorLoadChoices.mockImplementationOnce(api.loadApplicatorLoadChoices);
  mocks.saveApplicatorWorkEntry.mockImplementation(api.saveApplicatorWorkEntry);
  mocks.untypedRpc
    .mockResolvedValueOnce({ data: [{ load_id: 'load-1', current_revision_id: 'rev-1', revisions: [{ revision_id: 'rev-1' }] }], error: null })
    .mockResolvedValueOnce({ data: { finished_gallons: 1000, carried_in_gallons: 0, status: 'confirmed', ...reading }, error: null })
    .mockResolvedValueOnce({ data: { record_id: 'pass-1', duplicate: false }, error: null });
}

describe('ApplicatorPhone', () => {
  beforeEach(() => {
    mocks.loadApplicatorPhoneJobs.mockResolvedValue([job]);
    mocks.loadApplicatorLoadChoices.mockResolvedValue([loadChoice]);
    mocks.loadCrewMemberChoices.mockResolvedValue([{ id: 'member-1', name: 'Sam Helper', detail: 'North Crew' }]);
    mocks.saveApplicatorWorkEntry.mockResolvedValue({ recordId: 'pass-1', duplicate: false });
    mocks.markApplicatorJobDone.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    // Unsaved entries are kept in browser storage; each test starts with none.
    localStorage.clear();
    mocks.untypedRpc.mockReset();
    vi.clearAllMocks();
  });

  it('shows assigned jobs and opens a one-handed field entry form with Now and pause proposal controls', async () => {
    renderPhone();
    expect(await screen.findByText('J-101')).toBeInTheDocument();
    expect(screen.getByText(/Acme Farm/)).toBeInTheDocument();

    await openField();
    expect(await screen.findByRole('heading', { name: "Today's work entry" })).toBeInTheDocument();
    const [startNow] = screen.getAllByRole('button', { name: 'Now' });
    fireEvent.click(startNow);
    expect((screen.getByLabelText('Start time') as HTMLInputElement).value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);

    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    fireEvent.change(screen.getByLabelText('Acres left'), { target: { value: '12' } });
    fireEvent.change(screen.getByLabelText('Resume note'), { target: { value: 'Finish the north edge after lunch.' } });
    expect(screen.getByText('12 acres to finish on field North 40')).toBeInTheDocument();
    expect(screen.getByText('Resume note: Finish the north edge after lunch.')).toBeInTheDocument();
  });

  it('saves a pass with the chosen load, the applicator, and the restricted-use answer', async () => {
    renderPhone();
    await openField();
    expect(screen.getByRole('button', { name: 'Save work entry' })).toBeDisabled();
    await chooseLoad();
    fireEvent.change(screen.getByLabelText('Certification number'), { target: { value: 'IA-123' } });
    const save = screen.getByRole('button', { name: 'Save work entry' });
    await waitFor(() => expect(save).not.toBeDisabled());
    fireEvent.click(save);

    await waitFor(() => expect(mocks.saveApplicatorWorkEntry).toHaveBeenCalledTimes(1));
    expect(mocks.saveApplicatorWorkEntry).toHaveBeenCalledWith(expect.objectContaining({
      jobId: 'job-1',
      fieldId: 'field-1',
      applicatorId: 'applicator-1',
      segments: [{ loadId: 'load-1', revisionId: 'rev-1', observedRevisionId: 'rev-1', vehicleId: 'rig-1', acres: '18', tankGallons: 400, savedLeftoverGallons: null, mixedAt: null }],
      restrictedUseValues: { 'prompt-1': 'IA-123' },
      gauge: null,
      // The job's planned rate is the default actual rate.
      carrierRateGpa: '10',
      crewMemberIds: ['member-1'],
    }), expect.any(String));
    expect(await screen.findByText('Work entry saved.')).toBeInTheDocument();
  });

  it('reads only the signed-in applicator\'s jobs and retries failed load choices without leaving the form', async () => {
    mocks.loadApplicatorLoadChoices.mockRejectedValueOnce(new Error('network dropped'));
    renderPhone();
    await openField();
    expect(mocks.loadApplicatorPhoneJobs).toHaveBeenCalledWith('applicator-1');
    fireEvent.change(screen.getByLabelText('Certification number'), { target: { value: 'IA-123' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await chooseLoad();
    // The answer typed before the retry is still there.
    expect((screen.getByLabelText('Certification number') as HTMLInputElement).value).toBe('IA-123');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save work entry' })).not.toBeDisabled());
    expect(mocks.loadApplicatorLoadChoices).toHaveBeenCalledTimes(2);
  });

  it('needs the gallons per acre sprayed before saving and sends what the applicator entered', async () => {
    renderPhone();
    await openField();
    await chooseLoad();
    fireEvent.change(screen.getByLabelText('Certification number'), { target: { value: 'IA-123' } });
    const rate = screen.getByLabelText('Gallons per acre sprayed');
    expect(rate).toHaveValue(10);
    fireEvent.change(rate, { target: { value: '' } });
    const save = screen.getByRole('button', { name: 'Save work entry' });
    expect(save).toBeDisabled();
    fireEvent.change(rate, { target: { value: '12' } });
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'I sprayed at this rate.' }));
    await waitFor(() => expect(save).not.toBeDisabled());
    fireEvent.click(save);
    await waitFor(() => expect(mocks.saveApplicatorWorkEntry).toHaveBeenCalledWith(expect.objectContaining({ carrierRateGpa: '12' }), expect.any(String)));
  });

  it('keeps an unsaved entry when the applicator leaves the field, until it is saved or discarded (#3294)', async () => {
    renderPhone();
    await openField();
    await chooseLoad();
    fireEvent.change(screen.getByLabelText('Work entry notes'), { target: { value: 'Drift to the east' } });
    // Restricted-use answers are optional (Mason 2026-12-06), so Save opens.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save work entry' })).toBeEnabled());
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Fields' })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /North 40/ })); });

    expect(await screen.findByText(/Your unsaved entry for this field was kept/)).toBeInTheDocument();
    expect(screen.getByLabelText('Work entry notes')).toHaveValue('Drift to the east');
    expect(screen.getByLabelText('Acres for load 1')).toHaveValue(18);
    expect(screen.getByRole('checkbox', { name: /Sam Helper/ })).toBeChecked();
    await waitFor(() => expect(screen.getByLabelText('Load and revision 1')).toHaveTextContent('Load 1 · Roundup'));
    // Ticks are asked again, and the hint points at that one answer.
    expect(screen.getByRole('checkbox', { name: 'I sprayed at this rate.' })).not.toBeChecked();
    expect(screen.getByText('Tick I sprayed at this rate.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.queryByText(/Your unsaved entry for this field was kept/)).not.toBeInTheDocument();
    expect(screen.getByLabelText('Work entry notes')).toHaveValue('');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Fields' })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /North 40/ })); });
    expect(screen.getByLabelText('Work entry notes')).toHaveValue('');
    expect(screen.queryByText(/Your unsaved entry for this field was kept/)).not.toBeInTheDocument();
  });

  it('keeps the restored tank when the load list arrives late (#3294, Luna r1)', async () => {
    renderPhone();
    await openField();
    await chooseLoad();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Fields' })); });
    let deliver: (choices: typeof loadChoice[]) => void = () => {};
    mocks.loadApplicatorLoadChoices.mockImplementation(() => new Promise((resolve) => { deliver = resolve; }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /North 40/ })); });
    // Still loading: the kept answers wait for the list instead of being cleared.
    expect(screen.getByLabelText('Acres for load 1')).toHaveValue(18);
    await act(async () => { deliver([loadChoice]); });
    await waitFor(() => expect(screen.getByLabelText('Load and revision 1')).toHaveTextContent('Load 1 · Roundup'));
    expect(screen.getByLabelText('Acres for load 1')).toHaveValue(18);
    expect(screen.getByLabelText('When this load finished')).toHaveTextContent('Load not finished yet');
  });

  it('files a typed time, not an earlier Now tap, once the box is edited (#3294, Luna r2)', async () => {
    renderPhone();
    await openField();
    await chooseLoad();
    fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '2026-11-25T07:30' } });
    const save = screen.getByRole('button', { name: 'Save work entry' });
    await waitFor(() => expect(save).toBeEnabled());
    await act(async () => { fireEvent.click(save); });
    await waitFor(() => expect(mocks.saveApplicatorWorkEntry).toHaveBeenCalled());
    // The typed time is sent as its own exact moment, not the earlier tap's.
    expect(mocks.saveApplicatorWorkEntry.mock.calls[0][0]).toMatchObject({
      startedAt: '2026-11-25T07:30', startedNow: { local: '2026-11-25T07:30', iso: new Date('2026-11-25T07:30').toISOString() },
    });
  });

  it('forgets an entry erased back to blank before leaving (#3294, Sol r1)', async () => {
    renderPhone();
    await openField();
    const notes = await screen.findByLabelText('Work entry notes');
    fireEvent.change(notes, { target: { value: 'Typo' } });
    await waitFor(() => expect(Object.keys(localStorage).some((key) => key.includes('applicator-phone'))).toBe(true), { timeout: 2000 });
    fireEvent.change(notes, { target: { value: '' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Fields' })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /North 40/ })); });
    expect(screen.getByLabelText('Work entry notes')).toHaveValue('');
    expect(screen.queryByText(/Your unsaved entry for this field was kept/)).not.toBeInTheDocument();
  });

  it('forgets a restored entry erased back to blank (#3294, Sol r2)', async () => {
    renderPhone();
    await openField();
    fireEvent.change(await screen.findByLabelText('Work entry notes'), { target: { value: 'Only a note' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Fields' })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /North 40/ })); });
    expect(await screen.findByText(/Your unsaved entry for this field was kept/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Work entry notes'), { target: { value: '' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Fields' })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /North 40/ })); });
    expect(screen.queryByText(/Your unsaved entry for this field was kept/)).not.toBeInTheDocument();
  });

  it('keeps restored acres typed before a tank was chosen (#3294, Sol r4)', async () => {
    renderPhone();
    await openField();
    const acres = await screen.findByLabelText('Acres for load 1');
    await waitFor(() => expect(acres).not.toBeDisabled());
    fireEvent.change(acres, { target: { value: '18' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Fields' })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /North 40/ })); });
    await waitFor(() => expect(screen.getByLabelText('Load and revision 1')).not.toBeDisabled());
    expect(screen.getByLabelText('Acres for load 1')).toHaveValue(18);
  });

  it('keeps an unsaved entry for a whole day, not only four hours (#3294, Sol r4)', async () => {
    renderPhone();
    await openField();
    fireEvent.change(await screen.findByLabelText('Work entry notes'), { target: { value: 'Morning pass' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Fields' })); });
    const key = Object.keys(localStorage).find((name) => name.includes('applicator-phone'))!;
    const stored = JSON.parse(localStorage.getItem(key)!);
    // Saved ten hours ago, as after a long shift.
    localStorage.setItem(key, JSON.stringify({ ...stored, savedAt: Date.now() - 10 * 60 * 60 * 1000 }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /North 40/ })); });
    expect(screen.getByLabelText('Work entry notes')).toHaveValue('Morning pass');
  });

  it('stops keeping an entry another tab saved or discarded, so it cannot come back (Sol r5)', async () => {
    renderPhone();
    await openField();
    fireEvent.change(await screen.findByLabelText('Work entry notes'), { target: { value: 'Old tab note' } });
    await waitFor(() => expect(Object.keys(localStorage).some((name) => name.includes('applicator-phone'))).toBe(true));
    const key = Object.keys(localStorage).find((name) => name.includes('applicator-phone'))!;
    localStorage.removeItem(key);
    await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key, newValue: null })); });
    // The form says so and starts over, so later answers are kept again.
    expect(await screen.findByText(/saved or discarded in another tab/)).toBeInTheDocument();
    expect(screen.getByLabelText('Work entry notes')).toHaveValue('');
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    try {
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    } finally {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    }
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Fields' })); });
    expect(localStorage.getItem(key)).toBeNull();
  });

  it('keeps the acres and asks for the tank again when the mixer corrected it since (Sol r5)', async () => {
    renderPhone();
    await openField();
    await chooseLoad();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Fields' })); });
    // The correction makes a new current revision; the sprayed one is still offered as observed under it.
    mocks.loadApplicatorLoadChoices.mockResolvedValue([{ ...loadChoice, observedRevisionId: 'rev-2' }]);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /North 40/ })); });
    expect(await screen.findByText(/The mixer corrected this tank since the entry was kept/)).toBeInTheDocument();
    expect(screen.getByLabelText('Acres for load 1')).toHaveValue(18);
    expect(screen.getByRole('button', { name: 'Save work entry' })).toBeDisabled();
  });

  it('keeps the zone a typed time was entered in, even if the phone changes zone while the form is open (Codex App on #3340)', async () => {
    const zone = process.env.TZ;
    process.env.TZ = 'America/Chicago';
    try {
      renderPhone();
      await openField();
      fireEvent.change(await screen.findByLabelText('Start time'), { target: { value: '2026-11-25T10:00' } });
      process.env.TZ = 'America/Denver';
      fireEvent.change(screen.getByLabelText('Work entry notes'), { target: { value: 'After the move' } });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Fields' })); });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /North 40/ })); });
      // Reopened in Denver: the Chicago time is cleared to be entered again, not filed an hour later.
      expect(await screen.findByText(/time zone changed since the entry was kept/)).toBeInTheDocument();
      expect(screen.getByLabelText('Start time')).toHaveValue('');
      expect(screen.getByLabelText('Work entry notes')).toHaveValue('After the move');
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it('lets a save in flight finish before starting over when another tab closes the entry (Codex App on #3340)', async () => {
    let fail: (error: Error) => void = () => {};
    mocks.saveApplicatorWorkEntry.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    renderPhone();
    await openField();
    await chooseLoad();
    fireEvent.change(screen.getByLabelText('Work entry notes'), { target: { value: 'In flight' } });
    await waitFor(() => expect(Object.keys(localStorage).some((name) => name.includes('applicator-phone'))).toBe(true));
    const save = screen.getByRole('button', { name: 'Save work entry' });
    await waitFor(() => expect(save).toBeEnabled());
    await act(async () => { fireEvent.click(save); });
    const key = Object.keys(localStorage).find((name) => name.includes('applicator-phone'))!;
    localStorage.removeItem(key);
    await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key, newValue: null })); });
    // Still the same form, locked while its save is out.
    expect(screen.queryByText(/saved or discarded in another tab/)).not.toBeInTheDocument();
    expect(screen.getByLabelText('Work entry notes')).toHaveValue('In flight');
    expect(screen.getByLabelText('Work entry notes')).toBeDisabled();
    await act(async () => { fail(new Error('network dropped')); });
    expect(await screen.findByText(/saved or discarded in another tab/)).toBeInTheDocument();
    expect(screen.getByLabelText('Work entry notes')).toHaveValue('');
  });

  it('drops the kept entry once it saves (#3294)', async () => {
    renderPhone();
    await openField();
    await chooseLoad();
    fireEvent.change(screen.getByLabelText('Work entry notes'), { target: { value: 'Saved note' } });
    const save = screen.getByRole('button', { name: 'Save work entry' });
    await waitFor(() => expect(save).toBeEnabled());
    await act(async () => { fireEvent.click(save); });
    await waitFor(() => expect(mocks.saveApplicatorWorkEntry).toHaveBeenCalled());
    // The Now tap travels with the pass, so the save files that exact moment.
    expect(mocks.saveApplicatorWorkEntry.mock.calls[0][0].startedNow).toMatchObject({ iso: expect.any(String) });
    await screen.findByRole('button', { name: /North 40/ });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /North 40/ })); });
    expect(screen.getByLabelText('Work entry notes')).toHaveValue('');
    expect(screen.queryByText(/Your unsaved entry for this field was kept/)).not.toBeInTheDocument();
  });

  it('sends the checked crew members with the pass', async () => {
    renderPhone();
    await openField();
    await chooseLoad(/Load 1/, false);
    fireEvent.change(screen.getByLabelText('Certification number'), { target: { value: 'IA-123' } });
    const save = screen.getByRole('button', { name: 'Save work entry' });
    expect(save).toBeDisabled();
    expect(screen.getByText(/Select a crew member or check No ground crew on this pass/)).toBeInTheDocument();
    const member = screen.getByRole('checkbox', { name: /Sam Helper\s*· North Crew/ });
    const noCrew = screen.getByRole('checkbox', { name: 'No ground crew on this pass' });
    fireEvent.click(member);
    expect(save).toBeEnabled();
    fireEvent.click(noCrew);
    expect(member).not.toBeChecked();
    expect(save).toBeEnabled();
    fireEvent.click(noCrew);
    expect(save).toBeDisabled();
    fireEvent.click(noCrew);
    fireEvent.click(member);
    expect(noCrew).not.toBeChecked();
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(mocks.saveApplicatorWorkEntry).toHaveBeenCalledWith(expect.objectContaining({ crewMemberIds: ['member-1'] }), expect.any(String)));
  });

  it('requires an explicit no-crew answer with an empty roster before sending an empty crew array', async () => {
    await useRealTankRead({ leftover_disposition: null, leftover_gallons: null });
    mocks.loadCrewMemberChoices.mockResolvedValue([]);
    renderPhone();
    await openField();
    await chooseLoad(/Tank LOAD1/, false);
    const save = screen.getByRole('button', { name: 'Save work entry' });
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(mocks.untypedRpc).not.toHaveBeenCalledWith('save_field_work_pass', expect.anything());
    fireEvent.click(screen.getByRole('checkbox', { name: 'No ground crew on this pass' }));
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(mocks.untypedRpc).toHaveBeenCalledWith('save_field_work_pass', expect.objectContaining({
      p_pass: expect.objectContaining({ crew_member_ids: [] }),
    })));
  });

  it('keeps the open draft when the refresh after a failed save also fails', async () => {
    mocks.loadApplicatorPhoneJobs.mockResolvedValueOnce([job]).mockRejectedValue(new Error('offline'));
    mocks.saveApplicatorWorkEntry.mockRejectedValue(new Error('network dropped'));
    renderPhone();
    await openField();
    await chooseLoad();
    fireEvent.change(screen.getByLabelText('Certification number'), { target: { value: 'IA-123' } });
    const save = screen.getByRole('button', { name: 'Save work entry' });
    await waitFor(() => expect(save).not.toBeDisabled());
    fireEvent.click(save);
    expect(await screen.findByText('The list could not be refreshed. What you entered is kept.')).toBeInTheDocument();
    expect(screen.getByLabelText('Certification number')).toHaveValue('IA-123');
    expect(screen.getByLabelText('Acres for load 1')).toHaveValue(18);
  });

  it('keeps the open draft when only the job field work fails to refresh', async () => {
    mocks.loadApplicatorPhoneJobs.mockResolvedValueOnce([job]).mockResolvedValue([{ ...job, fields: null }]);
    mocks.saveApplicatorWorkEntry.mockRejectedValue(new Error('network dropped'));
    renderPhone();
    await openField();
    await chooseLoad();
    fireEvent.change(screen.getByLabelText('Certification number'), { target: { value: 'IA-123' } });
    const save = screen.getByRole('button', { name: 'Save work entry' });
    await waitFor(() => expect(save).not.toBeDisabled());
    const readsBefore = mocks.loadApplicatorPhoneJobs.mock.calls.length;
    fireEvent.click(save);
    await waitFor(() => expect(mocks.loadApplicatorPhoneJobs).toHaveBeenCalledTimes(readsBefore + 1));
    expect(screen.getByLabelText('Certification number')).toHaveValue('IA-123');
    expect(screen.getByLabelText('Acres for load 1')).toHaveValue(18);
    // The kept old copy is flagged with Try again, so its saved entries are not taken as current.
    expect(await screen.findByText('The list could not be refreshed. What you entered is kept.')).toBeInTheDocument();
  });

  it('unchecks a crew member the office deactivated when the lists reload', async () => {
    mocks.loadCrewMemberChoices
      .mockResolvedValueOnce([{ id: 'member-1', name: 'Sam Helper', detail: 'North Crew' }])
      .mockResolvedValue([]);
    // Each read returns a fresh list, as the database call does.
    mocks.loadApplicatorLoadChoices.mockImplementation(() => Promise.resolve([loadChoice]));
    renderPhone();
    await openField();
    await chooseLoad(/Load 1/, false);
    fireEvent.change(screen.getByLabelText('Certification number'), { target: { value: 'IA-123' } });
    fireEvent.click(await screen.findByRole('checkbox', { name: /Sam Helper/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Reload loads' }));
    await waitFor(() => expect(screen.queryByRole('checkbox', { name: /Sam Helper/ })).not.toBeInTheDocument());
    // The reload cleared the load lines too. Re-picking the load still leaves the crew answer blank.
    await chooseLoad(/Load 1/, false);
    const save = screen.getByRole('button', { name: 'Save work entry' });
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'No ground crew on this pass' }));
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(mocks.saveApplicatorWorkEntry).toHaveBeenCalledWith(expect.objectContaining({ crewMemberIds: [] }), expect.any(String)));
  });

  it('reloads the load list on request and asks for the load again', async () => {
    // Each read returns a fresh list, as the database call does.
    mocks.loadApplicatorLoadChoices.mockImplementation(() => Promise.resolve([loadChoice]));
    renderPhone();
    await openField();
    await chooseLoad();
    fireEvent.change(screen.getByLabelText('Certification number'), { target: { value: 'IA-123' } });
    const save = screen.getByRole('button', { name: 'Save work entry' });
    await waitFor(() => expect(save).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: 'Reload loads' }));
    await waitFor(() => expect(mocks.loadApplicatorLoadChoices).toHaveBeenCalledTimes(2));
    // The old pick may point at a changed tank, so it must be chosen again before saving.
    await waitFor(() => expect(save).toBeDisabled());
    // Its acres go with it, so re-picking tanks in another order cannot carry acres onto the wrong tank.
    expect(screen.getByLabelText('Acres for load 1')).toHaveValue(null);
    await chooseLoad();
    await waitFor(() => expect(save).not.toBeDisabled());
  });

  it('holds one tank per entry, with no way to add a second', async () => {
    renderPhone();
    await openField();
    expect(await screen.findByText(/One tank per entry/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add segment' })).not.toBeInTheDocument();
  });

  it('clears the gallons left with the gauge when the tank changes', async () => {
    mocks.loadApplicatorLoadChoices.mockResolvedValue([
      loadChoice,
      { ...loadChoice, loadId: 'load-2', revisionId: 'rev-2', observedRevisionId: 'rev-2', label: 'Load 2 · Roundup' },
    ]);
    renderPhone();
    await openField();
    await chooseLoad();
    const gauge = screen.getByLabelText('When this load finished');
    fireEvent.click(gauge);
    fireEvent.click(await screen.findByRole('option', { name: 'Gallons left, staying in the tank' }));
    fireEvent.change(screen.getByLabelText('Gallons left'), { target: { value: '20' } });
    fireEvent.click(screen.getByLabelText('Load and revision 1'));
    fireEvent.click(await screen.findByRole('option', { name: /Load 2/ }));
    fireEvent.click(screen.getByLabelText('When this load finished'));
    fireEvent.click(await screen.findByRole('option', { name: 'Gallons left, staying in the tank' }));
    // The old tank's 20 gallons are not carried onto the newly picked tank.
    expect(screen.getByLabelText('Gallons left')).toHaveValue(null);
  });

  it('refuses more acres times rate than the tank held', async () => {
    mocks.loadApplicatorLoadChoices.mockResolvedValue([{ ...loadChoice, tankGallons: 150 }]);
    renderPhone();
    await openField();
    await chooseLoad();
    fireEvent.change(screen.getByLabelText('Certification number'), { target: { value: 'IA-123' } });
    expect(screen.getByRole('alert')).toHaveTextContent('18 acres at 10 gal/ac is 180 gallons, but this tank held 150 gallons.');
    const save = screen.getByRole('button', { name: 'Save work entry' });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Acres for load 1'), { target: { value: '15' } });
    await waitFor(() => expect(save).not.toBeDisabled());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('blocks a late pass 5% over when the tank already has a saved finish', async () => {
    await useRealTankRead({ leftover_disposition: 'carried', leftover_gallons: 400 });
    mocks.loadApplicatorPhoneJobs.mockResolvedValue([{ ...job, entries: [
      { id: 'earlier', fieldId: 'field-9', sprayDateCentral: '2026-11-24', startAt: null, acresSprayed: 60, resumeNote: null, tankUse: [{ loadId: 'load-1', gallons: 600 }] },
    ] }]);
    renderPhone();
    await openField();
    await chooseLoad(/Tank LOAD1/);
    const acres = screen.getByLabelText('Acres for load 1');
    const save = screen.getByRole('button', { name: 'Save work entry' });

    fireEvent.change(acres, { target: { value: '5' } }); // 600 sprayed + 50 now + 400 left = 1,050.
    expect(save).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('This tank was already finished with 400 gallons left.');
    fireEvent.click(save);
    expect(mocks.untypedRpc).not.toHaveBeenCalledWith('save_field_work_pass', expect.anything());
  });

  it('allows only Load not finished yet and saves a late pass that exactly fits', async () => {
    await useRealTankRead({ leftover_disposition: 'carried', leftover_gallons: 400 });
    mocks.loadApplicatorPhoneJobs.mockResolvedValue([{ ...job, entries: [
      { id: 'earlier', fieldId: 'field-9', sprayDateCentral: '2026-11-24', startAt: null, acresSprayed: 56, resumeNote: null, tankUse: [{ loadId: 'load-1', gallons: 560 }] },
    ] }]);
    renderPhone();
    await openField();
    await chooseLoad(/Tank LOAD1/);
    expect(screen.getByText("This tank's finish is already recorded. Answer Load not finished yet. If the office corrected this tank, ask them to record its finish.")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('When this load finished'));
    expect(await screen.findByRole('option', { name: 'Ran dry' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('option', { name: 'Gallons left, staying in the tank' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('option', { name: 'Gallons left, moved to a tote' })).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByRole('option', { name: 'Load not finished yet' }));

    fireEvent.change(screen.getByLabelText('Acres for load 1'), { target: { value: '4' } }); // 560 + 40 + 400 = 1,000.
    const save = screen.getByRole('button', { name: 'Save work entry' });
    expect(save).toBeEnabled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.click(save);
    await waitFor(() => expect(mocks.untypedRpc).toHaveBeenCalledWith('save_field_work_pass', expect.objectContaining({
      p_load_finished: null,
      p_pass: expect.objectContaining({ segments: [expect.objectContaining({ applied_acres: '4' })] }),
    })));
  });

  it('blocks saving when the tank size is readable but its saved finish is missing', async () => {
    await useRealTankRead({ leftover_disposition: 'carried' });
    renderPhone();
    await openField();
    await chooseLoad(/Tank LOAD1/);
    const save = screen.getByRole('button', { name: 'Save work entry' });
    expect(save).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't read this tank's saved finish.");
    fireEvent.click(save);
    expect(mocks.untypedRpc).not.toHaveBeenCalledWith('save_field_work_pass', expect.anything());
  });

  it('blocks an unreadable tank and keeps the draft through retries until its gallons can be checked', async () => {
    const unreadable = { ...loadChoice, tankGallons: null };
    mocks.loadApplicatorLoadChoices.mockResolvedValueOnce([unreadable]).mockResolvedValueOnce([unreadable]);
    renderPhone();
    await openField();
    await chooseLoad();
    fireEvent.change(screen.getByLabelText('Acres for load 1'), { target: { value: '20' } });
    fireEvent.change(screen.getByLabelText('Certification number'), { target: { value: 'IA-123' } });
    fireEvent.click(screen.getByLabelText('When this load finished'));
    fireEvent.click(await screen.findByRole('option', { name: 'Gallons left, staying in the tank' }));
    fireEvent.change(screen.getByLabelText('Gallons left'), { target: { value: '20' } });

    const save = screen.getByRole('button', { name: 'Save work entry' });
    const unreadableMessage = "Couldn't read this tank's size. Tap Reload loads above, or tell the office if it keeps failing.";
    expect(screen.getByText(unreadableMessage)).toBeInTheDocument();
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(mocks.saveApplicatorWorkEntry).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Reload loads' }));
    await screen.findByRole('button', { name: 'Reload loads' });
    expect(screen.getByText(unreadableMessage)).toBeInTheDocument();
    expect(save).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Reload loads' }));
    expect(await screen.findByText('180 gallons from this tank are not accounted for. Check the gallons left.')).toBeInTheDocument();
    expect(screen.queryByText(unreadableMessage)).not.toBeInTheDocument();
    expect(screen.getByLabelText('Acres for load 1')).toHaveValue(20);
    expect(screen.getByLabelText('Gallons left')).toHaveValue(20);
    expect(screen.getByLabelText('Certification number')).toHaveValue('IA-123');
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Gallons left'), { target: { value: '200' } });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(mocks.saveApplicatorWorkEntry).toHaveBeenCalledWith(expect.objectContaining({
      gauge: { disposition: 'carried', gallonsLeft: '200' },
    }), expect.any(String)));
  });

  it('clears the draft finish when reloading an unreadable tank reveals a saved finish', async () => {
    const unreadable = { ...loadChoice, tankGallons: null };
    mocks.loadApplicatorLoadChoices
      .mockResolvedValueOnce([unreadable])
      .mockResolvedValueOnce([{ ...loadChoice, savedLeftoverGallons: 0 }])
      .mockResolvedValueOnce([unreadable]);
    renderPhone();
    await openField();
    await chooseLoad();
    const gauge = screen.getByLabelText('When this load finished');
    fireEvent.click(gauge);
    fireEvent.click(await screen.findByRole('option', { name: 'Gallons left, staying in the tank' }));
    fireEvent.change(screen.getByLabelText('Gallons left'), { target: { value: '20' } });

    fireEvent.click(screen.getByRole('button', { name: 'Reload loads' }));
    await screen.findByText(/This tank's finish is already recorded/);
    expect(gauge).toHaveTextContent('Choose…');
    expect(screen.queryByLabelText('Gallons left')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Acres for load 1')).toHaveValue(18);
    expect(screen.getByRole('checkbox', { name: 'I sprayed at this rate.' })).toBeChecked();

    // A failed read makes finish options available again. Neither draft reading should reappear.
    fireEvent.click(screen.getByRole('button', { name: 'Reload loads' }));
    await screen.findByText(/Couldn't read this tank's size/);
    expect(gauge).toHaveTextContent('Choose…');
    fireEvent.click(gauge);
    fireEvent.click(await screen.findByRole('option', { name: 'Gallons left, staying in the tank' }));
    expect(screen.getByLabelText('Gallons left')).toHaveValue(null);
  });

  it('tells the applicator to ask the office when a job on the selected tank is already billed', async () => {
    const api = await vi.importActual<typeof import('../components/field-app/applicatorPhoneApi')>('../components/field-app/applicatorPhoneApi');
    mocks.loadApplicatorLoadChoices.mockImplementationOnce(api.loadApplicatorLoadChoices);
    mocks.saveApplicatorWorkEntry.mockImplementation(api.saveApplicatorWorkEntry);
    mocks.untypedRpc
      .mockResolvedValueOnce({ data: [{ load_id: 'load-1', current_revision_id: 'rev-1', revisions: [{ revision_id: 'rev-1' }] }], error: null })
      .mockResolvedValueOnce({ data: null, error: { code: 'P0001', message: 'FIELD_LOAD_ALREADY_INVOICED' } });
    renderPhone();
    await openField();
    await chooseLoad(/Tank LOAD1/);
    fireEvent.change(screen.getByLabelText('Acres for load 1'), { target: { value: '20' } });
    fireEvent.change(screen.getByLabelText('Certification number'), { target: { value: 'IA-123' } });
    fireEvent.click(screen.getByLabelText('When this load finished'));
    fireEvent.click(await screen.findByRole('option', { name: 'Gallons left, staying in the tank' }));
    fireEvent.change(screen.getByLabelText('Gallons left'), { target: { value: '20' } });

    expect(mocks.untypedRpc).toHaveBeenCalledWith('get_field_load', { p_load_id: 'load-1' });
    expect(screen.getByRole('alert')).toHaveTextContent("A job on this tank is already billed, so its size can't be checked here. Ask the office.");
    const save = screen.getByRole('button', { name: 'Save work entry' });
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(mocks.saveApplicatorWorkEntry).not.toHaveBeenCalled();
    expect(mocks.untypedRpc).not.toHaveBeenCalledWith('save_field_work_pass', expect.anything());
  });

  it('asks for the tank and its readings again if the mix changes while reloading an unreadable size', async () => {
    mocks.loadApplicatorLoadChoices.mockResolvedValueOnce([{ ...loadChoice, tankGallons: null }]);
    mocks.loadApplicatorLoadChoices.mockResolvedValue([{ ...loadChoice, observedRevisionId: 'rev-2' }]);
    renderPhone();
    await openField();
    await chooseLoad();
    fireEvent.change(screen.getByLabelText('Acres for load 1'), { target: { value: '20' } });
    fireEvent.change(screen.getByLabelText('Certification number'), { target: { value: 'IA-123' } });
    fireEvent.click(screen.getByLabelText('When this load finished'));
    fireEvent.click(await screen.findByRole('option', { name: 'Gallons left, staying in the tank' }));
    fireEvent.change(screen.getByLabelText('Gallons left'), { target: { value: '20' } });

    fireEvent.click(screen.getByRole('button', { name: 'Reload loads' }));
    await screen.findByRole('button', { name: 'Reload loads' });
    expect(screen.getByLabelText('Acres for load 1')).toHaveValue(null);
    expect(screen.queryByLabelText('Gallons left')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Certification number')).toHaveValue('IA-123');
    expect(screen.getByRole('button', { name: 'Save work entry' })).toBeDisabled();
  });

  it('asks the applicator to confirm a finished tank whose gallons fall well short', async () => {
    renderPhone();
    await openField();
    await chooseLoad();
    fireEvent.change(screen.getByLabelText('Certification number'), { target: { value: 'IA-123' } });
    const save = screen.getByRole('button', { name: 'Save work entry' });
    await waitFor(() => expect(save).not.toBeDisabled());
    // 18 acres at 10 gal/ac with 20 left (meant 200) leaves 200 gallons unaccounted for.
    fireEvent.click(screen.getByLabelText('When this load finished'));
    fireEvent.click(await screen.findByRole('option', { name: 'Gallons left, staying in the tank' }));
    fireEvent.change(screen.getByLabelText('Gallons left'), { target: { value: '20' } });
    expect(screen.getByRole('alert')).toHaveTextContent('200 gallons from this tank are not accounted for.');
    expect(save).toBeDisabled();
    const confirm = screen.getByRole('checkbox', { name: 'The gallons left are right; this tank also sprayed work not saved here.' });
    fireEvent.click(confirm);
    await waitFor(() => expect(save).not.toBeDisabled());
    // A changed reading asks again, even one that rounds to the same warning.
    fireEvent.change(screen.getByLabelText('Gallons left'), { target: { value: '20.2' } });
    expect(screen.getByRole('alert')).toHaveTextContent('200 gallons from this tank are not accounted for.');
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Gallons left'), { target: { value: '220' } });
    await waitFor(() => expect(save).not.toBeDisabled());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('requires confirmation above the field’s remaining acres and clears it when the entry changes', async () => {
    mocks.loadApplicatorPhoneJobs.mockResolvedValue([{ ...job, fields: [partlySprayedField] }]);
    renderPhone();
    await openField();
    await chooseLoad();
    const acres = screen.getByLabelText('Acres for load 1');
    const save = screen.getByRole('button', { name: 'Save work entry' });
    fireEvent.change(acres, { target: { value: '9' } });
    expect(screen.getByText(/You entered 9 acres, more than this field has left/)).toHaveTextContent('8 left, 20 planned, 10 already logged, 2 closed by the office');
    expect(save).toBeDisabled();
    const confirmation = screen.getByRole('checkbox', { name: 'I confirm I sprayed this many acres.' });
    fireEvent.click(confirmation);
    expect(save).toBeEnabled();

    fireEvent.change(acres, { target: { value: '8.01' } });
    expect(screen.getByText(/You entered 8\.01 acres, more than this field has left/)).toBeInTheDocument();
    expect(confirmation).not.toBeChecked();
    expect(save).toBeDisabled();
    fireEvent.change(acres, { target: { value: '9' } });
    expect(confirmation).not.toBeChecked();
    expect(save).toBeDisabled();
    fireEvent.click(confirmation);
    fireEvent.click(save);
    expect(await screen.findByText('Work entry saved.')).toBeInTheDocument();
    expect(mocks.saveApplicatorWorkEntry).toHaveBeenCalledWith(expect.objectContaining({
      segments: [expect.objectContaining({ acres: '9' })],
    }), expect.any(String));
  });

  it.each([
    { plannedAcresLeft: 0, sprayedAcres: 10, closedAcres: 10 },
    { plannedAcresLeft: 8, sprayedAcres: 11, closedAcres: 1 },
  ])('clears the acreage confirmation when new figures arrive with $plannedAcresLeft acres left', async (figures) => {
    mocks.loadApplicatorPhoneJobs.mockResolvedValue([{ ...job, fields: [partlySprayedField] }]);
    mocks.saveApplicatorWorkEntry.mockRejectedValueOnce({ code: 'P0001', message: 'FIELD_PASS_CHANGED: Reload the pass.' });
    renderPhone();
    await openField();
    await chooseLoad();
    const confirmation = screen.getByRole('checkbox', { name: 'I confirm I sprayed this many acres.' });
    fireEvent.click(confirmation);
    const save = screen.getByRole('button', { name: 'Save work entry' });
    expect(save).toBeEnabled();

    mocks.loadApplicatorPhoneJobs.mockResolvedValue([{
      ...job, fields: [{ ...partlySprayedField, ...figures }],
    }]);
    await act(async () => { fireEvent.click(save); });
    expect(screen.getByText(/You entered 18 acres, more than this field has left/)).toHaveTextContent(
      `(${figures.plannedAcresLeft} left, 20 planned, ${figures.sprayedAcres} already logged, ${figures.closedAcres} closed by the office)`,
    );
    expect(confirmation).not.toBeChecked();
    expect(save).toBeDisabled();
  });

  it('requires a separate acreage confirmation on a different field with the same balance', async () => {
    const westField = { ...partlySprayedField, fieldId: 'field-2', fieldName: 'West 20' };
    mocks.loadApplicatorPhoneJobs.mockResolvedValue([{ ...job, fields: [partlySprayedField, westField] }]);
    renderPhone();
    await openField();
    await chooseLoad();
    fireEvent.click(screen.getByRole('checkbox', { name: 'I confirm I sprayed this many acres.' }));
    expect(screen.getByRole('button', { name: 'Save work entry' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Fields' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /West 20/ })); });
    await chooseLoad();
    expect(screen.getByRole('checkbox', { name: 'I confirm I sprayed this many acres.' })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Save work entry' })).toBeDisabled();
  });

  it('allows a pass that sprays exactly the acres left', async () => {
    mocks.loadApplicatorPhoneJobs.mockResolvedValue([{ ...job, fields: [{ ...partlySprayedField, reportedAcresLeft: 8 }] }]);
    renderPhone();
    await openField();
    await chooseLoad();
    fireEvent.change(screen.getByLabelText('Acres for load 1'), { target: { value: '8' } });
    expect(screen.queryByText(/more than this field has left/)).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: fieldFinishedLabel })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save work entry' })).toBeEnabled();
  });

  it('asks for confirmation when acres remain on the plan and resets it when acres change', async () => {
    mocks.loadApplicatorPhoneJobs.mockResolvedValue([{ ...job, fields: [field] }]);
    renderPhone();
    await openField();
    await chooseLoad();
    const save = screen.getByRole('button', { name: 'Save work entry' });
    const acres = screen.getByLabelText('Acres for load 1');
    const confirmation = screen.getByRole('checkbox', { name: fieldFinishedLabel });

    expect(screen.getByText("This field still has about 22 acres left. Tick Pause this field if you'll spray more of it (including from another tank), or tick here to confirm the field is finished.")).toBeInTheDocument();
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(mocks.saveApplicatorWorkEntry).not.toHaveBeenCalled();
    fireEvent.click(confirmation);
    expect(save).toBeEnabled();

    fireEvent.change(acres, { target: { value: '18.2' } });
    expect(screen.getByText(/This field still has about 21\.8 acres left/)).toBeInTheDocument();
    expect(confirmation).not.toBeChecked();
    expect(save).toBeDisabled();
    fireEvent.change(acres, { target: { value: '18' } });
    expect(confirmation).not.toBeChecked();
    expect(save).toBeDisabled();
    fireEvent.click(confirmation);
    fireEvent.click(save);
    expect(await screen.findByText('Work entry saved.')).toBeInTheDocument();
    expect(mocks.saveApplicatorWorkEntry).toHaveBeenCalledWith(expect.objectContaining({ pause: null }), expect.any(String));
  });

  it('warns about the earlier Pause report even when the pass finishes the mapped acres', async () => {
    mocks.loadApplicatorPhoneJobs.mockResolvedValue([{
      ...job, fields: [{ ...field, sprayedAcres: 20, plannedAcresLeft: 20, reportedAcresLeft: 40 }],
    }]);
    renderPhone();
    await openField();
    await chooseLoad();
    fireEvent.change(screen.getByLabelText('Acres for load 1'), { target: { value: '20' } });
    expect(screen.getByText(/This field still has about 20 acres left/)).toBeInTheDocument();
    const save = screen.getByRole('button', { name: 'Save work entry' });
    expect(save).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Acres for load 1'), { target: { value: '21' } });
    expect(screen.getByText(/You entered 21 acres, more than this field has left on the plan/)).toBeInTheDocument();
    expect(screen.getByText(/This field still has about 19 acres left/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: fieldFinishedLabel }));
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'I confirm I sprayed this many acres.' }));
    expect(save).toBeEnabled();
  });

  it('clears the finish confirmation when a refreshed report changes even if the plan still shows more', async () => {
    const reportedField = { ...field, reportedAcresLeft: 25 };
    mocks.loadApplicatorPhoneJobs.mockResolvedValue([{ ...job, fields: [reportedField] }]);
    mocks.saveApplicatorWorkEntry.mockImplementationOnce(async () => {
      mocks.loadApplicatorPhoneJobs.mockResolvedValue([{ ...job, fields: [{ ...reportedField, reportedAcresLeft: 30 }] }]);
      throw { code: 'P0001', message: 'FIELD_PASS_CHANGED: Reload this field.' };
    });
    renderPhone();
    await openField();
    await chooseLoad();
    const save = screen.getByRole('button', { name: 'Save work entry' });
    const confirmation = screen.getByRole('checkbox', { name: fieldFinishedLabel });
    fireEvent.click(confirmation);
    await act(async () => { fireEvent.click(save); });
    expect(screen.getByText(/This field still has about 22 acres left/)).toBeInTheDocument();
    expect(confirmation).not.toBeChecked();
    expect(save).toBeDisabled();
  });

  it.each([
    { plannedAcres: null, plannedAcresLeft: 0, reportedAcresLeft: 40 },
    { plannedAcres: 0, plannedAcresLeft: 0, reportedAcresLeft: 40 },
    { plannedAcres: 40, plannedAcresLeft: null, reportedAcresLeft: 40 },
  ])('uses a Pause report when the plan has no acreage balance (%j)', async (figures) => {
    mocks.loadApplicatorPhoneJobs.mockResolvedValue([{ ...job, fields: [{ ...field, ...figures }] }]);
    renderPhone();
    await openField();
    await chooseLoad();
    expect(screen.getByText(/This field still has about 22 acres left/)).toBeInTheDocument();
    expect(screen.queryByText(/more than this field has left/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Plan: null acres/)).not.toBeInTheDocument();
    const save = screen.getByRole('button', { name: 'Save work entry' });
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: fieldFinishedLabel }));
    expect(save).toBeEnabled();
  });

  it.each([null, 0])('allows an entry without a plan or a Pause report (%s)', async (plannedAcres) => {
    mocks.loadApplicatorPhoneJobs.mockResolvedValue([{ ...job, fields: [{ ...unplannedField, plannedAcres }] }]);
    renderPhone();
    await openField();
    await chooseLoad();
    expect(screen.queryByText(/This field still has about/)).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: fieldFinishedLabel })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save work entry' })).toBeEnabled();
  });

  it('refuses a start time before the tank was mixed', async () => {
    mocks.loadApplicatorLoadChoices.mockResolvedValue([{ ...loadChoice, mixedAt: '2026-11-26T18:00:00Z' }]);
    renderPhone();
    await openField();
    await chooseLoad();
    fireEvent.change(screen.getByLabelText('Certification number'), { target: { value: 'IA-123' } });
    fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '2026-11-25T08:00' } });
    expect(screen.getByRole('alert')).toHaveTextContent('This tank was mixed at');
    const save = screen.getByRole('button', { name: 'Save work entry' });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '2026-11-27T08:00' } });
    await waitFor(() => expect(save).not.toBeDisabled());
  });

  it('refuses a start time in the future', async () => {
    renderPhone();
    await openField();
    await chooseLoad();
    fireEvent.change(screen.getByLabelText('Certification number'), { target: { value: 'IA-123' } });
    fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '2999-01-01T08:00' } });
    expect(screen.getByText('The start or finish time is in the future. Enter when you sprayed.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save work entry' })).toBeDisabled();
  });

  it('refuses a finish time before the start time', async () => {
    renderPhone();
    await openField();
    await chooseLoad();
    fireEvent.change(screen.getByLabelText('Certification number'), { target: { value: 'IA-123' } });
    fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '2026-11-25T17:00' } });
    fireEvent.change(screen.getByLabelText('Finish time'), { target: { value: '2026-11-25T15:00' } });
    expect(screen.getByText('The finish time is before the start time.')).toBeInTheDocument();
    const save = screen.getByRole('button', { name: 'Save work entry' });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Finish time'), { target: { value: '2026-11-25T18:00' } });
    await waitFor(() => expect(save).not.toBeDisabled());
  });

  it('leaves the start time blank until it is entered, and saving waits for it', async () => {
    renderPhone();
    await openField();
    expect(await screen.findByLabelText('Start time')).toHaveValue('');
    const loadSelect = await screen.findByLabelText('Load and revision 1');
    await waitFor(() => expect(loadSelect).not.toBeDisabled());
    fireEvent.click(loadSelect);
    fireEvent.click(await screen.findByRole('option', { name: /Load 1/ }));
    fireEvent.change(screen.getByLabelText('Acres for load 1'), { target: { value: '18' } });
    fireEvent.change(screen.getByLabelText('Certification number'), { target: { value: 'IA-123' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'I sprayed at this rate.' }));
    const save = screen.getByRole('button', { name: 'Save work entry' });
    fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '2026-11-25T07:30' } });
    // How the tank finished is a required answer.
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByLabelText('When this load finished'));
    fireEvent.click(await screen.findByRole('option', { name: 'Load not finished yet' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Sam Helper/ }));
    await waitFor(() => expect(save).not.toBeDisabled());
    fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '' } });
    expect(save).toBeDisabled();
  });

  it('counts earlier entries from the same tank, on any of the applicator jobs, in the gallon checks', async () => {
    // The earlier 200 gallons were sprayed on the applicator's other job from the same tank.
    mocks.loadApplicatorPhoneJobs.mockResolvedValue([job, { ...job, id: 'job-other', jobNumber: 'J-OTHER', entries: [
      { id: 'earlier', fieldId: 'field-9', sprayDateCentral: '2026-11-24', startAt: null, acresSprayed: 20, resumeNote: null, tankUse: [{ loadId: 'load-1', gallons: 200 }] },
    ] }]);
    renderPhone();
    await openField();
    await chooseLoad();
    fireEvent.change(screen.getByLabelText('Certification number'), { target: { value: 'IA-123' } });
    // 200 earlier + 180 now + 20 left = 400: accounted for, no warning.
    fireEvent.click(screen.getByLabelText('When this load finished'));
    fireEvent.click(await screen.findByRole('option', { name: 'Gallons left, staying in the tank' }));
    fireEvent.change(screen.getByLabelText('Gallons left'), { target: { value: '20' } });
    const save = screen.getByRole('button', { name: 'Save work entry' });
    await waitFor(() => expect(save).not.toBeDisabled());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    // 200 earlier + 180 now + 100 left = 480: more than the tank held.
    fireEvent.change(screen.getByLabelText('Gallons left'), { target: { value: '100' } });
    expect(screen.getByRole('alert')).toHaveTextContent('plus 200 from earlier entries plus 100 left, but this tank held 400 gallons.');
    expect(save).toBeDisabled();
  });

  it('needs the prefilled planned rate confirmed before a single-load entry saves', async () => {
    renderPhone();
    await openField();
    await chooseLoad();
    fireEvent.change(screen.getByLabelText('Certification number'), { target: { value: 'IA-123' } });
    const save = screen.getByRole('button', { name: 'Save work entry' });
    const confirm = screen.getByRole('checkbox', { name: 'I sprayed at this rate.' });
    fireEvent.click(confirm);
    expect(save).toBeDisabled();
    fireEvent.click(confirm);
    // Changing the rate asks for the tick again.
    fireEvent.change(screen.getByLabelText('Gallons per acre sprayed'), { target: { value: '12' } });
    expect(confirm).not.toBeChecked();
    expect(save).toBeDisabled();
  });

  it('warns about a field that looks the same as another, but still lets it save', async () => {
    const twin = { ...unplannedField, fieldId: 'field-2', detail: '2 of 2', looksLikeAnother: true };
    mocks.loadApplicatorPhoneJobs.mockResolvedValue([{ ...job, fields: [{ ...unplannedField, detail: '1 of 2', looksLikeAnother: true }, twin] }]);
    renderPhone();
    fireEvent.click(await screen.findByRole('button', { name: /J-101/ }));
    expect(screen.getAllByText('Looks the same as another field on this job')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: /North 40.*1 of 2/ }));
    expect(screen.getByText(/Check with the office which one you sprayed/)).toBeInTheDocument();
    await chooseLoad();
    fireEvent.change(screen.getByLabelText('Certification number'), { target: { value: 'IA-123' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save work entry' })).not.toBeDisabled());
  });

  it('lets a chosen gauge outcome be cleared so the pass saves without one', async () => {
    renderPhone();
    await openField();
    await chooseLoad();
    fireEvent.change(screen.getByLabelText('Certification number'), { target: { value: 'IA-123' } });
    const gauge = screen.getByLabelText('When this load finished');
    fireEvent.click(gauge);
    fireEvent.click(await screen.findByRole('option', { name: 'Ran dry' }));
    fireEvent.click(gauge);
    fireEvent.click(await screen.findByRole('option', { name: 'Load not finished yet' }));
    const save = screen.getByRole('button', { name: 'Save work entry' });
    await waitFor(() => expect(save).not.toBeDisabled());
    fireEvent.click(save);
    await waitFor(() => expect(mocks.saveApplicatorWorkEntry).toHaveBeenCalledWith(expect.objectContaining({ gauge: null }), expect.any(String)));
  });

  it('locks the form and hides Job done while a save is in flight', async () => {
    let finish: (value: { recordId: string; duplicate: boolean }) => void = () => {};
    mocks.saveApplicatorWorkEntry.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    renderPhone();
    await openField();
    expect(screen.queryByRole('button', { name: 'Job done' })).not.toBeInTheDocument();
    await chooseLoad();
    fireEvent.click(screen.getByRole('button', { name: 'Save work entry' }));
    await waitFor(() => expect(screen.getByLabelText('Acres for load 1')).toBeDisabled());
    expect(screen.getByLabelText('Certification number')).toBeDisabled();
    // No way back to the job (and its Job done) until the save answers.
    expect(screen.queryByRole('button', { name: /Fields/ })).not.toBeInTheDocument();
    finish({ recordId: 'pass-1', duplicate: false });
    expect(await screen.findByText('Work entry saved.')).toBeInTheDocument();
  });

  it('retries the same entry with the same key and an edited entry with a new key', async () => {
    mocks.loadApplicatorPhoneJobs.mockResolvedValue([{ ...job, fields: [field] }]);
    mocks.saveApplicatorWorkEntry.mockRejectedValue(new Error('network dropped'));
    mocks.saveApplicatorWorkEntry.mockImplementationOnce(async () => {
      mocks.loadApplicatorPhoneJobs.mockResolvedValue([{ ...job, fields: [{ ...field, sprayedAcres: 18, plannedAcresLeft: 22 }] }]);
      throw new Error('Lost the response after the pass was saved');
    });
    renderPhone();
    await openField();
    await chooseLoad();
    const save = screen.getByRole('button', { name: 'Save work entry' });
    const readsBefore = mocks.loadApplicatorPhoneJobs.mock.calls.length;
    fireEvent.click(screen.getByRole('checkbox', { name: fieldFinishedLabel }));
    fireEvent.click(save);
    await waitFor(() => expect(mocks.saveApplicatorWorkEntry).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(save).not.toBeDisabled());
    // The unclear failure re-read the list, keeping the form and its draft open.
    expect(mocks.loadApplicatorPhoneJobs).toHaveBeenCalledTimes(readsBefore + 1);
    expect(screen.getByLabelText('Acres for load 1')).toHaveValue(18);
    expect(screen.queryByRole('checkbox', { name: fieldFinishedLabel })).not.toBeInTheDocument();
    fireEvent.click(save);
    await waitFor(() => expect(mocks.saveApplicatorWorkEntry).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(save).not.toBeDisabled());
    fireEvent.change(screen.getByLabelText('Acres for load 1'), { target: { value: '19' } });
    expect(screen.getByText(/This field still has about 3 acres left/)).toBeInTheDocument();
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: fieldFinishedLabel }));
    fireEvent.click(save);
    await waitFor(() => expect(mocks.saveApplicatorWorkEntry).toHaveBeenCalledTimes(3));
    const keys = mocks.saveApplicatorWorkEntry.mock.calls.map((call) => call[1]);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('retries a typed time as the same moment after the phone changes time zone (Codex App on #3340)', async () => {
    const zone = process.env.TZ;
    process.env.TZ = 'America/Chicago';
    try {
      mocks.saveApplicatorWorkEntry.mockRejectedValueOnce(new Error('Lost the response after the pass was saved'));
      renderPhone();
      await openField();
      await chooseLoad();
      fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '2026-11-25T10:00' } });
      const save = screen.getByRole('button', { name: 'Save work entry' });
      await waitFor(() => expect(save).toBeEnabled());
      await act(async () => { fireEvent.click(save); });
      await waitFor(() => expect(mocks.saveApplicatorWorkEntry).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(save).toBeEnabled());
      process.env.TZ = 'America/Denver';
      await act(async () => { fireEvent.click(save); });
      await waitFor(() => expect(mocks.saveApplicatorWorkEntry).toHaveBeenCalledTimes(2));
      const [[firstDraft, firstKey], [retried, retryKey]] = mocks.saveApplicatorWorkEntry.mock.calls;
      // 10:00 in Chicago, still 16:00 UTC after the move to Denver, under the same key.
      expect(firstDraft.startedNow).toEqual({ local: '2026-11-25T10:00', iso: '2026-11-25T16:00:00.000Z' });
      expect(retried).toEqual(firstDraft);
      expect(retryKey).toBe(firstKey);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it.each([
    { tank: 'an unfinished tank', acres: 40, savedLeftoverGallons: null, ranDry: false, warning: /but this tank held 400 gallons/ },
    { tank: 'a tank finished on this pass', acres: 40, savedLeftoverGallons: null, ranDry: true, warning: /but this tank held 400 gallons/ },
    { tank: 'a tank with a saved finish', acres: 20, savedLeftoverGallons: 200, ranDry: false, warning: /This tank was already finished with 200 gallons left/ },
  ])('replays a pass on $tank after it appears in the refresh', async ({ acres, savedLeftoverGallons, ranDry, warning }) => {
    const api = await vi.importActual<typeof import('../components/field-app/applicatorPhoneApi')>('../components/field-app/applicatorPhoneApi');
    mocks.saveApplicatorWorkEntry.mockImplementation(api.saveApplicatorWorkEntry);
    mocks.loadApplicatorLoadChoices.mockResolvedValue([{ ...loadChoice, savedLeftoverGallons }]);
    const passField = { ...field, plannedAcres: acres, plannedAcresLeft: acres };
    mocks.loadApplicatorPhoneJobs.mockResolvedValue([{ ...job, fields: [passField] }]);
    mocks.untypedRpc.mockImplementationOnce(async () => {
      mocks.loadApplicatorPhoneJobs.mockResolvedValue([{
        ...job,
        fields: [{ ...passField, sprayedAcres: acres, plannedAcresLeft: 0 }],
        entries: [{
          id: 'pass-1', fieldId: field.fieldId, sprayDateCentral: todayInCentralTime(), startAt: null,
          acresSprayed: acres, resumeNote: null, tankUse: [{ loadId: loadChoice.loadId, gallons: acres * 10 }],
        }],
      }]);
      throw new Error('Lost the response after the pass was saved');
    })
      .mockResolvedValueOnce({ data: null, error: { code: 'PGRST301', message: 'JWT expired' } })
      .mockResolvedValueOnce({ data: { record_id: 'pass-1', duplicate: false }, error: null });
    renderPhone();
    await openField();
    await chooseLoad();
    fireEvent.change(screen.getByLabelText('Acres for load 1'), { target: { value: String(acres) } });
    if (ranDry) {
      fireEvent.click(screen.getByLabelText('When this load finished'));
      fireEvent.click(await screen.findByRole('option', { name: 'Ran dry' }));
    }
    const save = screen.getByRole('button', { name: 'Save work entry' });
    expect(save).toBeEnabled();
    await act(async () => { fireEvent.click(save); });

    const savedEntries = screen.getByRole('region', { name: 'Saved work entries' });
    expect(within(savedEntries).getByRole('listitem')).toHaveTextContent(`· ${acres} acres`);
    expect(screen.queryByText(warning)).not.toBeInTheDocument();
    expect(screen.queryByText(/more than this field has left/)).not.toBeInTheDocument();
    expect(save).toBeEnabled();
    expect(mocks.untypedRpc).toHaveBeenCalledWith('save_field_work_pass', expect.objectContaining({
      p_load_finished: ranDry ? expect.objectContaining({ disposition: 'ran_dry' }) : null,
    }));

    // Rate confirmation is still required even though toggling it does not change the payload.
    const confirmRate = screen.getByRole('checkbox', { name: 'I sprayed at this rate.' });
    fireEvent.click(confirmRate);
    expect(save).toBeDisabled();
    fireEvent.click(confirmRate);
    const notes = screen.getByLabelText('Work entry notes');
    fireEvent.change(notes, { target: { value: 'An edited entry' } });
    expect(screen.getByText(warning)).toBeInTheDocument();
    expect(screen.getByText(/more than this field has left on the plan \(0 left,/)).toBeInTheDocument();
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(mocks.untypedRpc).toHaveBeenCalledTimes(1);

    fireEvent.change(notes, { target: { value: '' } });
    expect(save).toBeEnabled();
    await act(async () => { fireEvent.click(save); });
    // An auth refusal did not settle whether the earlier attempt committed.
    expect(save).toBeEnabled();
    await act(async () => { fireEvent.click(save); });
    expect(await screen.findByText('Work entry saved.')).toBeInTheDocument();
    expect(mocks.untypedRpc).toHaveBeenCalledTimes(3);
    expect(mocks.untypedRpc.mock.calls[1]).toEqual(mocks.untypedRpc.mock.calls[0]);
    expect(mocks.untypedRpc.mock.calls[2]).toEqual(mocks.untypedRpc.mock.calls[0]);
  });

  it('reads a job\'s field work again when a job that failed to load is reopened', async () => {
    mocks.loadApplicatorPhoneJobs.mockResolvedValueOnce([{ ...job, fields: null }]).mockResolvedValue([job]);
    renderPhone();
    fireEvent.click(await screen.findByRole('button', { name: /J-101/ }));
    expect(await screen.findByRole('button', { name: /North 40/ })).toBeInTheDocument();
    // County and FSA numbers tell look-alike fields apart.
    expect(screen.getByRole('button', { name: /Story County · FSA Farm 1234 Tract 56 Field 7/ })).toBeInTheDocument();
    expect(mocks.loadApplicatorPhoneJobs).toHaveBeenCalledTimes(2);
  });

  it('uses the existing Pause acres-left entry and clears the finish confirmation when toggled', async () => {
    mocks.loadApplicatorPhoneJobs.mockResolvedValue([{ ...job, fields: [field] }]);
    renderPhone();
    await openField();
    await chooseLoad();
    const save = screen.getByRole('button', { name: 'Save work entry' });
    fireEvent.click(screen.getByRole('checkbox', { name: fieldFinishedLabel }));
    expect(save).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(screen.queryByRole('checkbox', { name: fieldFinishedLabel })).not.toBeInTheDocument();
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Acres left'), { target: { value: '0' } });
    expect(save).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Paused' }));
    expect(screen.getByRole('checkbox', { name: fieldFinishedLabel })).not.toBeChecked();
    expect(save).toBeDisabled();
  });

  it('shows the database refusal sentence when a save is refused', async () => {
    mocks.saveApplicatorWorkEntry.mockImplementationOnce(async () => {
      mocks.loadApplicatorPhoneJobs.mockResolvedValue([{
        ...job,
        entries: [{
          id: 'other-pass', fieldId: field.fieldId, sprayDateCentral: todayInCentralTime(), startAt: null,
          acresSprayed: 40, resumeNote: null, tankUse: [{ loadId: loadChoice.loadId, gallons: 400 }],
        }],
      }]);
      throw { code: 'P0001', message: 'FIELD_LOAD_CHANGED: This load changed. Reload its current mix before saving.' };
    });
    renderPhone();
    await openField();
    await chooseLoad();
    const save = screen.getByRole('button', { name: 'Save work entry' });
    await act(async () => { fireEvent.click(save); });
    expect(await screen.findByText('This load changed. Reload its current mix before saving.')).toBeInTheDocument();
    expect(await screen.findByText(/180 gallons plus 400 from earlier entries/)).toBeInTheDocument();
    expect(save).toBeDisabled();
  });

  it('says the questions are unknown for a field with no state, and refuses an impossible rate', async () => {
    mocks.loadApplicatorPhoneJobs.mockResolvedValue([{ ...job, fields: [{ ...field, state: null, restrictedUsePrompts: [] }] }]);
    renderPhone();
    await openField();
    await chooseLoad();
    expect(screen.getByText(/no state on file, so its restricted-use questions are unknown/)).toBeInTheDocument();
    expect(screen.queryByText(/No extra restricted-use questions/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Gallons per acre sprayed'), { target: { value: '1e309' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'I sprayed at this rate.' }));
    expect(screen.getByRole('button', { name: 'Save work entry' })).toBeDisabled();
  });

  it('reads the field again when it is reopened, so acres the office closed are not shown as open', async () => {
    mocks.loadApplicatorPhoneJobs
      .mockResolvedValueOnce([{ ...job, fields: [{ ...field, sprayedAcres: 20, plannedAcresLeft: 20 }] }])
      .mockResolvedValue([{ ...job, fields: [{ ...field, sprayedAcres: 20, closedAcres: 20, plannedAcresLeft: 0 }] }]);
    renderPhone();
    await openField();
    await waitFor(() => expect(mocks.loadApplicatorPhoneJobs.mock.calls.length).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(screen.queryByText(/Plan: 20 acres/)).not.toBeInTheDocument());
  });

  it('keeps saving closed when the field\'s restricted-use questions cannot be read', async () => {
    mocks.loadApplicatorPhoneJobs.mockResolvedValue([{ ...job, fields: [{ ...field, state: null, restrictedUsePrompts: null }] }]);
    renderPhone();
    await openField();
    await chooseLoad();
    expect(screen.getByRole('button', { name: 'Save work entry' })).toBeDisabled();
    expect(screen.getByText(/questions for this field's state could not be read/)).toBeInTheDocument();
    // The first list, then opening the job and the field each read it again.
    expect(mocks.loadApplicatorPhoneJobs).toHaveBeenCalledTimes(3);
  });

  it('says so when a job\'s fields could not be loaded', async () => {
    mocks.loadApplicatorPhoneJobs.mockResolvedValue([{ ...job, fields: null }]);
    renderPhone();
    fireEvent.click(await screen.findByRole('button', { name: /J-101/ }));
    expect(await screen.findByText(/fields could not be loaded/)).toBeInTheDocument();
  });

  it('warns about a same-field, same-day entry and shows the next-load proposal with its resume note', async () => {
    mocks.loadApplicatorPhoneJobs.mockResolvedValue([{
      ...job,
      fields: [{ ...field, sprayedAcres: 18, reportedAcresLeft: 12, plannedAcresLeft: 22 }],
      entries: [{ id: 'entry-1', fieldId: 'field-1', sprayDateCentral: todayInCentralTime(), startAt: null, acresSprayed: 18, resumeNote: 'Start on the north edge.', tankUse: [] }],
    }]);
    renderPhone();
    await openField();
    expect(await screen.findByRole('alert')).toHaveTextContent(`A work entry already exists for this field on ${todayInCentralTime()}.`);
    expect(screen.getByText('You reported 12 acres left · Plan: 22 acres not sprayed or closed on field North 40')).toBeInTheDocument();
    // Opening Pause before typing an amount keeps the earlier figures on screen.
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(screen.getByText('You reported 12 acres left · Plan: 22 acres not sprayed or closed on field North 40')).toBeInTheDocument();
    expect(screen.getAllByText('Resume note: Start on the north edge.').length).toBeGreaterThan(0);
  });

  it('marks the job ready for review and hides Job done afterwards', async () => {
    mocks.loadApplicatorPhoneJobs
      .mockResolvedValueOnce([job])
      .mockResolvedValue([{ ...job, readyForReview: true }]);
    renderPhone();
    fireEvent.click(await screen.findByRole('button', { name: /J-101/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Job done' }));
    await waitFor(() => expect(mocks.markApplicatorJobDone).toHaveBeenCalledWith('job-1', expect.any(String)));
    expect(await screen.findByText('J-101 marked ready for review.')).toBeInTheDocument();
  });

  it('shows the database refusal when Job done is refused', async () => {
    mocks.markApplicatorJobDone.mockRejectedValue({ message: 'FIELD_WORK_DONE_SCOPE: Other fields on this job belong to another crew. Ask the office to mark it ready.' });
    renderPhone();
    fireEvent.click(await screen.findByRole('button', { name: /J-101/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Job done' }));
    expect(await screen.findByText('Other fields on this job belong to another crew. Ask the office to mark it ready.')).toBeInTheDocument();
  });

  it('does not claim nothing changed when Job done fails unclearly, and reloads the list', async () => {
    mocks.markApplicatorJobDone.mockRejectedValue(new Error('network dropped'));
    renderPhone();
    fireEvent.click(await screen.findByRole('button', { name: /J-101/ }));
    await waitFor(() => expect(mocks.loadApplicatorPhoneJobs).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: 'Job done' }));
    expect(await screen.findByText(/Could not confirm the job was marked ready/)).toBeInTheDocument();
    await waitFor(() => expect(mocks.loadApplicatorPhoneJobs).toHaveBeenCalledTimes(3));
  });
});
