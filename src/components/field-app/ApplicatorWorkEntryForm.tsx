import { useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from '../../contexts/AuthContext';
import { useFormDraft } from '../../hooks/useFormDraft';
import { useIdempotencyKey } from '../../hooks/useIdempotencyKey';
import { useLatestRef } from '../../hooks/useLatestRef';
import { useToast } from '../ui/Toast';
import { type DropdownOption } from '../ui/Dropdown';
import {
  applicatorErrorMessage,
  earlierTankGallons,
  isUncertainApplicatorSaveError,
  saveApplicatorWorkEntry,
  tankOverdrawMessage,
  tankShortMessage,
  type ApplicatorLoadChoice,
  type ApplicatorPhoneField,
  type ApplicatorPhoneJob,
  type ApplicatorWorkEntryDraft,
  type CrewMemberChoice,
  type GaugeDisposition,
  type NextLoadProposal,
  type WorkEntryWeatherDraft,
} from './applicatorPhoneApi';
import { getTankSizeProblem } from './applicatorTankRead';
import {
  CrewSection,
  GaugeSection,
  LoadSegmentsSection,
  NextLoadProposalSection,
  NotesSection,
  PauseFieldSection,
  RestrictedUseSection,
  SavedWorkEntriesSection,
  WeatherSection,
  WorkEntryTimingSection,
  WorkEntrySaveAction,
  EntryProblemNotice,
  EntryConfirmationNotice,
  KeptEntryChanges,
  RestoredDraftNotice,
} from './ApplicatorWorkEntrySections';
import useApplicatorWorkEntryResources from './useApplicatorWorkEntryResources';
import {
  areSegmentsReady,
  centralSprayDate,
  choiceKey,
  firstMissingAnswer,
  getSegmentDrafts,
  instantOf,
  localDateTimeValue,
  nowTime,
  pinnedTime,
  timingProblem,
  type SegmentInput,
  type TappedTime,
} from './applicatorPhoneFormUtils';
import {
  forPhoneZone, isBlankSnapshot, phoneTimeZone, readWorkEntrySnapshot, type WorkEntrySnapshot,
} from './applicatorWorkEntryDraft';

function isGaugeDisposition(value: string): value is GaugeDisposition {
  return value === 'ran_dry' || value === 'carried' || value === 'to_tote';
}

// An answer is required (Mason 2026-12-07): a finished tank left unanswered would carry nothing into the next load.
function isGaugeReady(outcome: string, gallonsLeft: string, finishAlreadyRecorded: boolean): boolean {
  if (finishAlreadyRecorded) return outcome === 'not_finished';
  return outcome === 'not_finished' || outcome === 'ran_dry' || (isGaugeDisposition(outcome) && isPositiveAmount(gallonsLeft));
}

function isPositiveAmount(value: string): boolean {
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0;
}

const acreageFormat = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 21 });
const acreageEstimateFormat = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 6 });

// shortcut: acres left come from the job list loaded when the form opened; a pass saved on another phone meanwhile is not counted (office review is the backstop); upgrade by re-reading the field before save.
function acreageWarning(field: ApplicatorPhoneField, acres: number): string | null {
  const { plannedAcres, plannedAcresLeft, sprayedAcres, closedAcres } = field;
  // The reader also returns a zero plan for fields that have no planned acreage on file.
  if (plannedAcres === null || plannedAcres <= 0 || plannedAcresLeft === null) return null;
  if (!Number.isFinite(acres) || acres <= plannedAcresLeft) return null;
  const details = [
    `${acreageFormat.format(plannedAcresLeft)} left`,
    `${acreageFormat.format(plannedAcres)} planned`,
    sprayedAcres === null ? null : `${acreageFormat.format(sprayedAcres)} already logged`,
    closedAcres ? `${acreageFormat.format(closedAcres)} closed by the office` : null,
  ].filter(Boolean).join(', ');
  return `You entered ${acreageFormat.format(acres)} acres, more than this field has left on the plan (${details}). Check the number.`;
}

function unfinishedFieldWarning(field: ApplicatorPhoneField, acres: number): string | null {
  if (!Number.isFinite(acres) || acres <= 0) return null;
  const { plannedAcres, plannedAcresLeft, reportedAcresLeft } = field;
  const planRemaining = plannedAcres !== null && plannedAcres > 0 ? plannedAcresLeft ?? 0 : 0;

  // A previous Pause can say there is more left than the plan accounts for.
  // shortcut: A pass backdated before the latest Pause report or an office closure after it can show a false acres-left notice. Upgrade by having the reader return the report time and closure ordering.
  const remaining = Math.max(planRemaining, reportedAcresLeft ?? 0) - acres;
  if (remaining <= 0) return null;
  return `This field still has about ${acreageEstimateFormat.format(remaining)} acres left. Tick Pause this field if you'll spray more of it (including from another tank), or tick here to confirm the field is finished.`;
}

function useAcreageConfirmation(message: string | null, figures: readonly (string | number | boolean | null)[]) {
  const key = message && JSON.stringify(figures);
  const [confirmation, setConfirmation] = useState({ key, checked: false });
  if (confirmation.key !== key) setConfirmation({ key, checked: false });
  const confirmed = confirmation.key === key && confirmation.checked;
  return {
    ready: key === null || confirmed,
    notice: { message, confirmed, onConfirmedChange: (checked: boolean) => setConfirmation({ key, checked }) },
  };
}

function useWorkEntryAcreageChecks(field: ApplicatorPhoneField, acres: string, paused: boolean, retryDraft: ApplicatorWorkEntryDraft | undefined) {
  const figures = [field.fieldId, acres, field.plannedAcres, field.plannedAcresLeft, field.sprayedAcres, field.closedAcres];
  const sprayed = Number(acres);
  // The refreshed balances may already include the pass whose receipt we are recovering.
  const abovePlan = useAcreageConfirmation(retryDraft ? null : acreageWarning(field, sprayed), figures);
  const unfinished = useAcreageConfirmation(retryDraft || paused ? null : unfinishedFieldWarning(field, sprayed), [
    ...figures, paused, field.reportedAcresLeft,
  ]);
  return { abovePlan: abovePlan.notice, unfinished: unfinished.notice, abovePlanReady: abovePlan.ready, unfinishedReady: unfinished.ready };
}

// Over the tank refuses the save; well short of it needs the applicator's confirmation.
function workEntryTankChecks(
  draft: ApplicatorWorkEntryDraft,
  retryDraft: ApplicatorWorkEntryDraft | undefined,
  jobs: ApplicatorPhoneJob[],
  segments: SegmentInput[],
) {
  const tank = (retryDraft ?? draft).segments[0];
  const readings = {
    finishAlreadyRecorded: typeof tank?.savedLeftoverGallons === 'number',
    tankSizeProblem: getTankSizeProblem(tank),
    mixedAt: tank?.mixedAt ?? null,
  };
  // A refresh can include the pass whose receipt we are trying to recover.
  // shortcut: the skip also applies when the first attempt never reached the server (offline before send), so new tank info and the acreage warning in between go unchecked; upgrade with a receipt lookup by key.
  if (!tank || retryDraft) return { ...readings, overTank: null, shortTank: null, shortKey: null };
  const { carrierRateGpa } = draft;
  const gauge = readings.finishAlreadyRecorded ? null : draft.gauge;
  // shortcut: earlier passes only cover this applicator's own open jobs (scheduled/in_progress), excluding closed jobs
  // and other applicators' jobs on a shared tank. The server no longer refuses over-tank work (20270419170000), so
  // office tank flags are the backstop. Upgrade by reading the tank's pass total from the server.
  const earlier = earlierTankGallons(jobs.flatMap((each) => each.entries), tank.loadId);
  const overTank = tankOverdrawMessage(tank, carrierRateGpa, gauge, earlier);
  const shortTank = tankShortMessage(tank, carrierRateGpa, gauge, earlier);
  const shortKey = shortTank && JSON.stringify([shortTank, segments, carrierRateGpa, gauge]);
  return { ...readings, overTank, shortTank, shortKey };
}

// Retries keep their key in memory only: after a reload, a repeated entry is a new save, and the same-day duplicate
// warning and office review catch a pass that had already gone through (Mason, 2026-12-09, PR #3340).
function useWorkEntrySave(draft: ApplicatorWorkEntryDraft) {
  const { getKeyFor, resetKeyFor } = useIdempotencyKey('field_app_work_entry', draft.applicatorId || 'signed-out');
  const [unresolvedDrafts, setUnresolvedDrafts] = useState(() => new Map<string, ApplicatorWorkEntryDraft>());
  // A refreshed tank finish is validation context, so it does not change the scope of a receipt.
  const keyScope = JSON.stringify(draft, (key, value: unknown) => key === 'savedLeftoverGallons' ? undefined : value);
  const retryDraft = unresolvedDrafts.get(keyScope);

  async function save() {
    const idempotencyKey = getKeyFor(keyScope);
    // Typed times are pinned to their exact moment, so a retry sends the same moment as the first try.
    const sent = retryDraft ?? {
      ...draft,
      startedNow: pinnedTime(draft.startedAt, draft.startedNow),
      finishedNow: pinnedTime(draft.finishedAt, draft.finishedNow),
    };
    try {
      const result = await saveApplicatorWorkEntry(sent, idempotencyKey);
      resetKeyFor(keyScope);
      if (retryDraft) {
        setUnresolvedDrafts((current) => new Map([...current].filter(([scope]) => scope !== keyScope)));
      }
      return result;
    } catch (error) {
      // Keep the original validated readings and key until the service confirms the save.
      if (!retryDraft && isUncertainApplicatorSaveError(error)) {
        setUnresolvedDrafts((current) => new Map(current).set(keyScope, sent));
      }
      throw error;
    }
  }

  return { retryDraft, save };
}

// A paused field must say how many acres are left (zero or more).
function isPauseReady(paused: boolean, acresLeft: string): boolean {
  const acres = Number(acresLeft);
  return !paused || (acresLeft.trim() !== '' && Number.isFinite(acres) && acres >= 0);
}

// A pause typed now wins over the proposal from earlier passes.
function proposalText(field: ApplicatorPhoneField, saved: NextLoadProposal | null, pause: { acresLeft: string; resumeNote: string } | null) {
  if (pause && pause.acresLeft.trim() !== '') {
    const acres = Number(pause.acresLeft);
    return {
      proposalLabel: Number.isFinite(acres) ? `${pause.acresLeft} acres to finish on field ${field.fieldName}` : null,
      proposalNote: pause.resumeNote.trim() || null,
    };
  }
  return savedProposalText(saved);
}

// Until a pause amount is typed, the figures from earlier passes still show.
function savedProposalText(saved: NextLoadProposal | null) {
  return {
    proposalLabel: saved ? [
      saved.reportedAcresLeft === null ? null : `You reported ${saved.reportedAcresLeft} acres left`,
      saved.plannedAcresLeft === null ? null : `Plan: ${saved.plannedAcresLeft} acres not sprayed or closed on field ${saved.fieldName}`,
    ].filter(Boolean).join(' · ') : null,
    proposalNote: saved?.resumeNote ?? null,
  };
}

// A refreshed crew list can drop someone the office deactivated; their hidden id would block every save.
// Checked names are kept until the list has loaded, so a restored draft is not unchecked while it loads.
function useActiveCrewSelection(crewChoices: CrewMemberChoice[], listReady: boolean, toast: ReturnType<typeof useToast>['toast'], restored: WorkEntrySnapshot | null) {
  const [crewMemberIds, setCrewMemberIds] = useState<string[]>(restored?.crewMemberIds ?? []);
  const [noCrew, setNoCrew] = useState(restored?.noCrew ?? false);
  const activeCrewIds = useMemo(() => {
    if (!listReady) return crewMemberIds;
    const active = new Set(crewChoices.map((member) => member.id));
    return crewMemberIds.filter((id) => active.has(id));
  }, [crewChoices, crewMemberIds, listReady]);
  useEffect(() => {
    if (activeCrewIds.length === crewMemberIds.length) return;
    setCrewMemberIds(activeCrewIds);
    toast('warning', 'A checked crew member is no longer active and was unchecked. Tell the office if they worked this pass.');
  }, [activeCrewIds, crewMemberIds.length, toast]);

  function toggleMember(id: string) {
    setNoCrew(false);
    setCrewMemberIds((current) => current.includes(id) ? current.filter((memberId) => memberId !== id) : [...current, id]);
  }

  function changeNoCrew(checked: boolean) {
    setNoCrew(checked);
    if (checked) setCrewMemberIds([]);
  }

  return { ids: activeCrewIds, rawIds: crewMemberIds, noCrew, answered: noCrew || activeCrewIds.length > 0, toggleMember, changeNoCrew };
}

/**
 * What a re-read load list does to the picked tank. A restored draft's tank is kept if that exact revision is still
 * offered; a retried failed size lookup for the same mix keeps it too; anything else starts the tank over.
 */
function tankAfterRefresh(
  previous: ApplicatorLoadChoice | undefined,
  refreshed: ApplicatorLoadChoice | undefined,
  awaitingRestored: boolean,
  selectedKey: string,
  sameLoadOffered = false,
): 'keep' | 'clear-finish' | 'repick' | 'reset' {
  // A restored draft with acres but no tank picked yet keeps its acres when the list arrives (Sol r4).
  if (awaitingRestored && selectedKey === '') return 'keep';
  // The mixer corrected a restored tank: its revision is gone but the load is still offered, so only the pick and its
  // gauge are asked again and the acres stay (Sol r5).
  if (awaitingRestored && !refreshed && sameLoadOffered) return 'repick';
  const retriedSizeRead = previous !== undefined && refreshed !== undefined && (previous.tankGallons === null || refreshed.tankGallons === null);
  if (!refreshed || !(awaitingRestored || retriedSizeRead)) return 'reset';
  return refreshed.savedLeftoverGallons !== null ? 'clear-finish' : 'keep';
}

function useWorkEntryTank(plannedRate: number | null, loadChoices: ApplicatorLoadChoice[], restored: WorkEntrySnapshot | null) {
  const [segments, setSegments] = useState<SegmentInput[]>(restored?.segments ?? [{ choiceKey: '', acres: '' }]);
  const [gaugeOutcome, setGaugeOutcome] = useState(restored?.gaugeOutcome ?? '');
  const [carrierRateGpa, setCarrierRateGpa] = useState(restored?.carrierRateGpa ?? (plannedRate === null ? '' : String(plannedRate)));
  // One pass files one rate; with several loads the applicator confirms they all ran at it.
  const [oneRateConfirmed, setOneRateConfirmed] = useState(false);
  const [gallonsLeft, setGallonsLeft] = useState(restored?.gallonsLeft ?? '');
  // A restored tank waits for the first load list: it is kept only if that exact load revision is still offered.
  const [awaitingRestoredTank, setAwaitingRestoredTank] = useState(restored !== null);
  // The confirmation holds the exact tank and readings it answered, so any change asks again.
  const [shortConfirmedFor, setShortConfirmedFor] = useState<string | null>(null);
  const [tankCorrected, setTankCorrected] = useState(false);

  // The gauge reading (outcome and gallons) belongs to one tank; it is cleared together whenever that tank changes.
  // The one-rate confirmation covers one set of loads, so it is cleared with them.
  function clearGauge() {
    setGaugeOutcome('');
    setGallonsLeft('');
    setOneRateConfirmed(false);
  }

  const [previousLoadChoices, setPreviousLoadChoices] = useState(loadChoices);
  if (previousLoadChoices !== loadChoices) {
    setPreviousLoadChoices(loadChoices);
    // Revisit this if areSegmentsReady and buildWorkPassPayload ever allow more than one tank per entry.
    const selectedKey = segments[0]?.choiceKey;
    const action = tankAfterRefresh(
      previousLoadChoices.find((choice) => choiceKey(choice) === selectedKey),
      loadChoices.find((choice) => choiceKey(choice) === selectedKey),
      awaitingRestoredTank,
      selectedKey ?? '',
      loadChoices.some((choice) => choice.loadId === selectedKey?.split(':')[0]),
    );
    setAwaitingRestoredTank(false);
    if (action === 'repick') {
      setSegments(segments.map((segment) => ({ ...segment, choiceKey: '' })));
      clearGauge();
      setTankCorrected(true);
    } else if (action === 'reset') {
      setSegments(segments.map(() => ({ choiceKey: '', acres: '' })));
      clearGauge();
    } else if (action === 'clear-finish') {
      // A saved finish supersedes any draft finish for this tank.
      if (isGaugeDisposition(gaugeOutcome)) setGaugeOutcome('');
      setGallonsLeft('');
    }
    setShortConfirmedFor(null);
  }

  const loadOptions: DropdownOption[] = useMemo(
    () => loadChoices.map((choice) => ({
      value: choiceKey(choice),
      label: choice.tankGallons === null ? `${choice.label} · Tank details unavailable` : choice.label,
    })),
    [loadChoices],
  );
  function setSegmentValue(index: number, patch: Partial<SegmentInput>) {
    if (patch.choiceKey) setTankCorrected(false);
    if (patch.choiceKey !== undefined && patch.choiceKey !== segments[index].choiceKey) setOneRateConfirmed(false);
    // The gauge reading belongs to the last load; changing which load that is must not move it onto another tank.
    if (index === segments.length - 1 && patch.choiceKey !== undefined && patch.choiceKey !== segments[index].choiceKey) {
      clearGauge();
    }
    setSegments((current) => current.map((segment, segmentIndex) => segmentIndex === index ? { ...segment, ...patch } : segment));
  }

  return {
    segments,
    setSegmentValue,
    loadOptions,
    gaugeOutcome,
    setGaugeOutcome,
    gallonsLeft,
    setGallonsLeft,
    carrierRateGpa,
    setCarrierRateGpa,
    oneRateConfirmed,
    setOneRateConfirmed,
    shortConfirmedFor,
    setShortConfirmedFor,
    tankCorrected,
  };
}

function useWorkEntryFields(restored: WorkEntrySnapshot | null) {
  const initial = restored ?? EMPTY_FIELDS;
  // Blank until the applicator taps Now or types it: a pass logged after spraying must not file the time the form opened.
  const [startedAt, setStartedAt] = useState(initial.startedAt);
  const [finishedAt, setFinishedAt] = useState(initial.finishedAt);
  const [startedNow, setStartedNow] = useState<TappedTime | null>(initial.startedNow);
  const [finishedNow, setFinishedNow] = useState<TappedTime | null>(initial.finishedNow);
  const [weather, setWeather] = useState<WorkEntryWeatherDraft>(initial.weather);
  const [notes, setNotes] = useState(initial.notes);
  const [pauseField, setPauseField] = useState(initial.pauseField);
  const [acresLeft, setAcresLeft] = useState(initial.acresLeft);
  const [resumeNote, setResumeNote] = useState(initial.resumeNote);
  const [restrictedUseValues, setRestrictedUseValues] = useState<Record<string, string>>(initial.restrictedUseValues);
  return {
    startedAt, setStartedAt, finishedAt, setFinishedAt, startedNow, setStartedNow, finishedNow, setFinishedNow, weather, setWeather,
    notes, setNotes, pauseField, setPauseField, acresLeft, setAcresLeft, resumeNote, setResumeNote, restrictedUseValues, setRestrictedUseValues,
  };
}

const EMPTY_FIELDS = {
  startedAt: '', finishedAt: '', startedNow: null as TappedTime | null, finishedNow: null as TappedTime | null,
  weather: { windSpeedMph: '', windDirection: '', temperatureF: '', humidityPercent: '' } as WorkEntryWeatherDraft,
  notes: '', pauseField: false, acresLeft: '', resumeNote: '', restrictedUseValues: {} as Record<string, string>,
};

// A whole field day and the next morning's catch-up (Sol r4: four hours could drop a shift's entry unseen).
const WORK_ENTRY_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

// The unsaved entry is written to this phone as it changes and when the form closes; a saved or discarded entry is removed.
function useSaveRunner(onSavingChange: (saving: boolean) => void, toast: ReturnType<typeof useToast>['toast']) {
  const [saving, setSaving] = useState(false);
  async function runSave(send: () => Promise<{ duplicate: boolean }>, onDone: () => void) {
    setSaving(true);
    onSavingChange(true);
    try {
      const result = await send();
      onDone();
      if (result.duplicate) {
        toast('warning', 'Work entry saved. Another entry exists for this field today, so the office will review both.');
      } else {
        toast('success', 'Work entry saved.');
      }
    } catch (error) {
      toast('warning', applicatorErrorMessage(error, 'The save did not finish. It may or may not have saved: check Saved work entries after the list reloads before entering it again.'));
    } finally {
      setSaving(false);
      onSavingChange(false);
    }
  }
  return { saving, runSave };
}

/**
 * Saved or discarded in another tab: this form starts over, so later answers are kept again (Codex App on #3340).
 * A save still in flight here finishes first, keeping its lock and key until it settles.
 */
function useStartOver(saving: boolean, toast: ReturnType<typeof useToast>['toast'], onDiscard: () => void) {
  const closedWhileSaving = useRef(false);
  function startOver() {
    toast('warning', 'This entry was saved or discarded in another tab, so this form started over.');
    onDiscard();
  }
  return {
    onClosedElsewhere: () => {
      if (saving) closedWhileSaving.current = true;
      else startOver();
    },
    afterSave: (saved: boolean) => {
      if (closedWhileSaving.current && !saved) startOver();
      closedWhileSaving.current = false;
    },
  };
}

function useKeptDraft(draftKey: string, snapshot: WorkEntrySnapshot, plannedRate: number | null, onClosedElsewhere: () => void) {
  const hasInput = !isBlankSnapshot(snapshot, plannedRate);
  // Saved or discarded in another tab: this tab stops keeping its copy, so it cannot bring the entry back (Sol r5).
  const [closedElsewhere, setClosedElsewhere] = useState(false);
  const onClosedElsewhereRef = useLatestRef(onClosedElsewhere);
  const doneRef = useRef(false);
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === `crx_form_draft_${draftKey}` && event.newValue === null) {
        doneRef.current = true;
        setClosedElsewhere(true);
        onClosedElsewhereRef.current();
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [draftKey, onClosedElsewhereRef]);
  const { clearDraft, flushLatest } = useFormDraft<WorkEntrySnapshot>(
    draftKey, hasInput && !closedElsewhere ? snapshot : undefined, WORK_ENTRY_DRAFT_TTL_MS,
  );
  // Erasing everything typed removes the kept copy, so reopening cannot bring the erased answers back. Clearing also
  // cancels a write still waiting when another tab closed the entry.
  useEffect(() => { if (!hasInput || closedElsewhere) clearDraft(); }, [hasInput, closedElsewhere, clearDraft]);
  useEffect(() => () => { if (!doneRef.current) flushLatest(); }, [flushLatest]);
  return () => { doneRef.current = true; clearDraft(); };
}

interface WorkEntryFormProps {
  job: ApplicatorPhoneJob;
  /** The applicator's other open jobs: one tank can spray several of them (Mason 2026-12-07). */
  otherJobs: ApplicatorPhoneJob[];
  field: ApplicatorPhoneField;
  onSaved: (fieldId: string) => void;
  onSavingChange: (saving: boolean) => void;
}

// Discard starts a fresh form; the unsaved entry is kept on this phone until it is saved or discarded.
export default function ApplicatorWorkEntryForm(props: WorkEntryFormProps) {
  const { profile } = useAuth();
  const draftKey = `applicator-phone:${profile?.id ?? 'signed-out'}:${props.job.id}:${props.field.fieldId}`;
  const [generation, setGeneration] = useState(0);
  return <WorkEntryForm key={generation} {...props} draftKey={draftKey} onDiscard={() => setGeneration((value) => value + 1)} />;
}

function WorkEntryForm({
  job,
  otherJobs,
  field,
  onSaved,
  onSavingChange,
  draftKey,
  onDiscard,
}: WorkEntryFormProps & { draftKey: string; onDiscard: () => void }) {
  const { profile } = useAuth();
  const { toast } = useToast();
  // Typed times mean wall-clock times in the zone the form opened in, even if the phone's zone changes while it is open.
  const [entryZone] = useState(phoneTimeZone);
  const applicatorId = profile?.id ?? '';
  const { draft: storedDraft } = useFormDraft<object>(draftKey, undefined, WORK_ENTRY_DRAFT_TTL_MS);
  const [{ snapshot: restored, timesCleared }] = useState(() => {
    const kept = readWorkEntrySnapshot(storedDraft);
    return kept ? forPhoneZone(kept, phoneTimeZone()) : { snapshot: null, timesCleared: false };
  });
  const {
    startedAt, setStartedAt, finishedAt, setFinishedAt, startedNow, setStartedNow, finishedNow, setFinishedNow, weather, setWeather,
    notes, setNotes, pauseField, setPauseField, acresLeft, setAcresLeft, resumeNote, setResumeNote, restrictedUseValues, setRestrictedUseValues,
  } = useWorkEntryFields(restored);
  const { saving, runSave } = useSaveRunner(onSavingChange, toast);
  const {
    savedEntries,
    loadChoices,
    restrictedFields,
    nextLoadProposal,
    loadsState,
    restrictedState,
    retryLoads,
    crewChoices,
  } = useApplicatorWorkEntryResources(job, field);
  const crew = useActiveCrewSelection(crewChoices, loadsState === 'ready', toast, restored);
  const {
    segments,
    setSegmentValue,
    loadOptions,
    gaugeOutcome,
    setGaugeOutcome,
    gallonsLeft,
    setGallonsLeft,
    carrierRateGpa,
    setCarrierRateGpa,
    oneRateConfirmed,
    setOneRateConfirmed,
    shortConfirmedFor,
    setShortConfirmedFor,
    tankCorrected,
  } = useWorkEntryTank(job.carrierRateGpa, loadChoices, restored);

  // Confirmation ticks are left out on purpose: a restored entry is checked again before it is saved.
  const snapshot: WorkEntrySnapshot = {
    startedAt, finishedAt, startedNow, finishedNow, weather, notes, pauseField, acresLeft, resumeNote, restrictedUseValues,
    crewMemberIds: crew.rawIds, noCrew: crew.noCrew, segments, gaugeOutcome, gallonsLeft, carrierRateGpa, timeZone: entryZone,
  };
  const startOver = useStartOver(saving, toast, onDiscard);
  const dropDraft = useKeptDraft(draftKey, snapshot, job.carrierRateGpa, startOver.onClosedElsewhere);

  const draft: ApplicatorWorkEntryDraft = {
    jobId: job.id,
    fieldId: field.fieldId,
    applicatorId,
    startedAt,
    finishedAt,
    startedNow: startedNow?.local === startedAt ? startedNow : null,
    finishedNow: finishedNow?.local === finishedAt ? finishedNow : null,
    segments: getSegmentDrafts(segments, loadChoices),
    gauge: isGaugeDisposition(gaugeOutcome) ? { disposition: gaugeOutcome, gallonsLeft } : null,
    weather,
    // A refresh can replace the questions, so send only the answers on screen.
    restrictedUseValues: Object.fromEntries(restrictedFields.map((prompt) => [prompt.promptId, restrictedUseValues[prompt.promptId] ?? ''])),
    notes,
    pause: pauseField ? { acresLeft, resumeNote } : null,
    carrierRateGpa,
    crewMemberIds: crew.ids,
  };
  const { retryDraft, save } = useWorkEntrySave(draft);
  const acreageChecks = useWorkEntryAcreageChecks(field, segments[0].acres, pauseField, retryDraft);
  const { finishAlreadyRecorded, tankSizeProblem, mixedAt, overTank, shortTank, shortKey } =
    workEntryTankChecks(draft, retryDraft, [job, ...otherJobs], segments);

  // Until a start time is entered, the same-day warning checks today.
  const sprayDate = centralSprayDate(instantOf(startedAt, startedNow)?.toISOString() ?? localDateTimeValue(new Date()));
  const matchingEntries = useMemo(
    () => savedEntries.filter((entry) => entry.sprayDateCentral === sprayDate),
    [savedEntries, sprayDate],
  );
  const { proposalLabel, proposalNote } = proposalText(field, nextLoadProposal, draft.pause);
  const timing = timingProblem(draft, mixedAt);
  const missingAnswer = firstMissingAnswer({
    startedAt,
    timingProblem: timing,
    loadsState,
    segments,
    loadChoices,
    abovePlanConfirmed: acreageChecks.abovePlanReady,
    tankSizeProblem,
    crewAnswered: crew.answered,
    carrierRateGpa,
    oneRateConfirmed,
    gaugeOutcome,
    gaugeReady: isGaugeReady(gaugeOutcome, gallonsLeft, finishAlreadyRecorded),
    finishAlreadyRecorded,
    overTank: overTank !== null,
    shortConfirmed: shortKey === null || shortKey === shortConfirmedFor,
    restrictedState,
    pauseReady: isPauseReady(pauseField, acresLeft),
    unfinishedConfirmed: acreageChecks.unfinishedReady,
    signedIn: Boolean(applicatorId),
  });
  // One tank per entry (Mason 2026-12-07): firstMissingAnswer names what is missing on the one segment.
  const canSave = missingAnswer === null && areSegmentsReady(segments, loadChoices) && !saving;

  function saveEntry() {
    if (!canSave) return;
    let saved = false;
    void runSave(save, () => { saved = true; dropDraft(); onSaved(field.fieldId); }).then(() => startOver.afterSave(saved));
  }

  return (
    <div className="pb-28">
      {/* Locked while a save is in flight, so what was sent is what the screen shows. */}
      <fieldset disabled={saving} className="m-0 min-w-0 space-y-4 border-0 p-0">
      {restored && (
        <RestoredDraftNotice
          onDiscard={() => { dropDraft(); onDiscard(); }}
        />
      )}
      <KeptEntryChanges timesCleared={timesCleared} tankCorrected={tankCorrected} />
      <WorkEntryTimingSection
        field={field}
        startedAt={startedAt}
        finishedAt={finishedAt}
        // A typed time forgets the tapped moment, so retyping the same clock time means what was typed.
        onStartedAtChange={(value) => { setStartedNow(null); setStartedAt(value); }}
        onFinishedAtChange={(value) => { setFinishedNow(null); setFinishedAt(value); }}
        onStartedAtNow={() => { const now = nowTime(); setStartedNow(now); setStartedAt(now.local); }}
        onFinishedAtNow={() => { const now = nowTime(); setFinishedNow(now); setFinishedAt(now.local); }}
      />
      <LoadSegmentsSection
        segments={segments}
        loadOptions={loadOptions}
        loadsState={loadsState}
        onRetryLoads={retryLoads}
        onSegmentChange={setSegmentValue}
      />
      <EntryConfirmationNotice {...acreageChecks.abovePlan} label="I confirm I sprayed this many acres." />
      <EntryProblemNotice message={tankSizeProblem} />
      <EntryProblemNotice message={timing} />
      <CrewSection
        choices={crewChoices}
        selected={crew.ids}
        noCrew={crew.noCrew}
        onToggle={crew.toggleMember}
        onNoCrewChange={crew.changeNoCrew}
      />
      <GaugeSection
        gaugeOutcome={gaugeOutcome}
        finishAlreadyRecorded={finishAlreadyRecorded}
        gallonsLeft={gallonsLeft}
        carrierRateGpa={carrierRateGpa}
        plannedRateGpa={job.carrierRateGpa}
        oneRateConfirmation={oneRateConfirmed}
        onGaugeOutcomeChange={setGaugeOutcome}
        onGallonsLeftChange={setGallonsLeft}
        onCarrierRateChange={(value) => { setCarrierRateGpa(value); setOneRateConfirmed(false); }}
        onOneRateConfirmedChange={setOneRateConfirmed}
      />
      <EntryProblemNotice message={overTank} />
      <EntryConfirmationNotice
        message={shortTank}
        label="The gallons left are right; this tank also sprayed work not saved here."
        confirmed={shortKey === shortConfirmedFor}
        onConfirmedChange={(checked) => setShortConfirmedFor(checked ? shortKey : null)}
      />
      <WeatherSection
        weather={weather}
        onWeatherChange={(weatherField, value) => setWeather((current) => ({ ...current, [weatherField]: value }))}
      />
      <RestrictedUseSection
        field={field}
        restrictedState={restrictedState}
        restrictedFields={restrictedFields}
        values={restrictedUseValues}
        onValueChange={(promptId, value) => setRestrictedUseValues((current) => ({ ...current, [promptId]: value }))}
      />
      <NotesSection notes={notes} onNotesChange={setNotes} />
      <PauseFieldSection
        paused={pauseField}
        acresLeft={acresLeft}
        resumeNote={resumeNote}
        onToggle={() => setPauseField((current) => !current)}
        onAcresLeftChange={setAcresLeft}
        onResumeNoteChange={setResumeNote}
      />
      <EntryConfirmationNotice {...acreageChecks.unfinished} label="I confirm the field is finished." />
      <NextLoadProposalSection proposalLabel={proposalLabel} proposalNote={proposalNote} />
      <SavedWorkEntriesSection entries={savedEntries} matchingEntries={matchingEntries} sprayDate={sprayDate} />
      </fieldset>
      <WorkEntrySaveAction canSave={canSave} saving={saving} hint={missingAnswer} onSave={() => saveEntry()} />
    </div>
  );
}
