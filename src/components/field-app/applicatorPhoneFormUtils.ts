import type {
  ApplicatorLoadChoice,
  WorkEntrySegmentDraft,
} from './applicatorPhoneApi';

export interface SegmentInput {
  /** choiceKey() of the picked load, never its list position: a re-read list can reorder. */
  choiceKey: string;
  acres: string;
}

export type ResourceState = 'loading' | 'ready' | 'pending' | 'failed';

export function localDateTimeValue(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function centralSprayDate(dateTimeValue: string): string | null {
  if (!dateTimeValue) return null;
  const instant = new Date(dateTimeValue);
  if (Number.isNaN(instant.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

export function formatDate(date: string): string {
  const [year, month, day] = date.split('-');
  return year && month && day ? `${month}/${day}/${year}` : date;
}

export function helperFor(state: ResourceState, readyText: string, pendingText: string, failedText: string): string {
  if (state === 'ready') return readyText;
  if (state === 'pending') return pendingText;
  if (state === 'failed') return failedText;
  return 'Loading…';
}

export function choiceKey(choice: ApplicatorLoadChoice): string {
  return [choice.loadId, choice.revisionId, choice.observedRevisionId, choice.vehicleId].join(':');
}

function pickedChoice(segment: SegmentInput, loadChoices: ApplicatorLoadChoice[]): ApplicatorLoadChoice | undefined {
  return segment.choiceKey === '' ? undefined : loadChoices.find((choice) => choiceKey(choice) === segment.choiceKey);
}

/** A time set with Now: the box shows the wall clock, `iso` keeps the exact moment (the repeated fall-back hour reads the same twice). */
export interface TappedTime {
  local: string;
  iso: string;
}

// The moment is kept to the minute the box shows: the database compares seconds, and a finish typed in the same minute
// must not land before it.
export function nowTime(date = new Date()): TappedTime {
  return { local: localDateTimeValue(date), iso: new Date(floorToMinute(date)).toISOString() };
}

/**
 * The moment a datetime-local value means. A Now tap wins while the box still shows it. Null for a blank value, and for
 * a time the clocks skipped (02:30 at the spring-forward change), which the phone would otherwise move an hour later.
 * A typed time in the repeated fall-back hour reads as its first occurrence.
 */
export function instantOf(local: string, tapped: TappedTime | null = null): Date | null {
  if (local === '') return null;
  if (tapped?.local === local) return new Date(tapped.iso);
  const date = new Date(local);
  return Number.isNaN(date.getTime()) || localDateTimeValue(date) !== local.slice(0, 16) ? null : date;
}

/**
 * A time pinned to its exact moment: a typed time becomes a tap at the moment it means on this phone now, so a save
 * kept for a resend files the same moment even if the phone's time zone changes before then (Codex App on #3340).
 * A time that cannot be read is left as it is, for the save to refuse.
 */
export function pinnedTime(local: string, tapped: TappedTime | null): TappedTime | null {
  const date = instantOf(local, tapped);
  return date === null ? tapped : { local, iso: date.toISOString() };
}

export interface WorkTimes {
  startedAt: string;
  finishedAt: string;
  startedNow?: TappedTime | null;
  finishedNow?: TappedTime | null;
}

// On the absolute clock: rebuilding from local fields would move a repeated fall-back time to its first occurrence.
// Zone offsets are whole minutes, so this is the start of the local minute too.
function floorToMinute(date: Date): number {
  return Math.floor(date.getTime() / 60_000) * 60_000;
}

const FUTURE_TIME_MESSAGE = 'The start or finish time is in the future. Enter when you sprayed.';
export const SKIPPED_TIME_MESSAGE = "That time did not happen: the clocks moved forward an hour. Enter the time again, or tap Now.";

// Work is logged after it happens; five minutes covers a phone clock running a little fast.
function isFutureTime(at: Date | null, now = new Date()): boolean {
  return at !== null && floorToMinute(at) > floorToMinute(new Date(now.getTime() + 5 * 60_000));
}

// A pass cannot start before its tank was mixed; its date also sets first-spray pricing.
function isBeforeMixed(start: Date | null, mixedAt: string | null): boolean {
  if (start === null || mixedAt === null) return false;
  const mixed = new Date(mixedAt);
  return !Number.isNaN(mixed.getTime()) && floorToMinute(start) < floorToMinute(mixed);
}

export function timingProblem({ startedAt, finishedAt, startedNow = null, finishedNow = null }: WorkTimes, mixedAt: string | null = null): string | null {
  const start = instantOf(startedAt, startedNow);
  const finish = instantOf(finishedAt, finishedNow);
  if ((startedAt !== '' && start === null) || (finishedAt !== '' && finish === null)) return SKIPPED_TIME_MESSAGE;
  if (start !== null && finish !== null && finish < start) return 'The finish time is before the start time.';
  if (isBeforeMixed(start, mixedAt)) return `This tank was mixed at ${new Date(mixedAt as string).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}. The start time must be after that.`;
  return isFutureTime(start) || isFutureTime(finish) ? FUTURE_TIME_MESSAGE : null;
}

export function areSegmentsReady(segments: SegmentInput[], loadChoices: ApplicatorLoadChoice[]): boolean {
  // One tank per entry (Mason 2026-12-07).
  return segments.length === 1 && segments.every((segment) => {
    const acres = Number(segment.acres);
    return Boolean(pickedChoice(segment, loadChoices))
      && segment.acres.trim() !== '' && Number.isFinite(acres) && acres > 0;
  });
}

export function getSegmentDrafts(segments: SegmentInput[], loadChoices: ApplicatorLoadChoice[]): WorkEntrySegmentDraft[] {
  return segments.flatMap((segment) => {
    const choice = pickedChoice(segment, loadChoices);
    return choice ? [{ loadId: choice.loadId, revisionId: choice.revisionId, observedRevisionId: choice.observedRevisionId,
      vehicleId: choice.vehicleId, acres: segment.acres, tankGallons: choice.tankGallons,
      savedLeftoverGallons: choice.savedLeftoverGallons, tankSizeProblem: choice.tankSizeProblem, mixedAt: choice.mixedAt }] : [];
  });
}

export interface SaveReadiness {
  startedAt: string;
  timingProblem: string | null;
  loadsState: ResourceState;
  segments: SegmentInput[];
  loadChoices: ApplicatorLoadChoice[];
  abovePlanConfirmed: boolean;
  tankSizeProblem: string | null;
  crewAnswered: boolean;
  carrierRateGpa: string;
  oneRateConfirmed: boolean;
  gaugeOutcome: string;
  gaugeReady: boolean;
  finishAlreadyRecorded: boolean;
  overTank: boolean;
  shortConfirmed: boolean;
  restrictedState: ResourceState;
  pauseReady: boolean;
  unfinishedConfirmed: boolean;
  signedIn: boolean;
}

function isPositive(value: string): boolean {
  return value.trim() !== '' && Number(value) > 0 && Number.isFinite(Number(value));
}

/** The first answer, top to bottom on the form, that still stops the save; null when the entry can be saved. */
export function firstMissingAnswer(state: SaveReadiness): string | null {
  const segment = state.segments[0];
  const checks: [boolean, string][] = [
    [state.startedAt === '', 'Enter the start time, or tap Now.'],
    [state.timingProblem !== null, 'Fix the start or finish time.'],
    [state.loadsState !== 'ready', state.loadsState === 'loading' ? 'Wait for the load choices to load.' : 'The load choices could not be loaded. Tap Retry.'],
    [!segment || !pickedChoice(segment, state.loadChoices), 'Choose the load you sprayed.'],
    [!segment || !isPositive(segment.acres), 'Enter the acres for the load.'],
    [!state.abovePlanConfirmed, 'Check the acres, then tick I confirm I sprayed this many acres.'],
    [state.tankSizeProblem !== null, "This tank's details could not be read. Tap Reload loads."],
    [!state.crewAnswered, 'Select a crew member or check No ground crew on this pass.'],
    [!isPositive(state.carrierRateGpa), 'Enter the gallons per acre sprayed.'],
    [!state.oneRateConfirmed, 'Tick I sprayed at this rate.'],
    [!state.gaugeReady, state.finishAlreadyRecorded ? 'Choose Load not finished yet under When this load finished.'
      : state.gaugeOutcome === 'carried' || state.gaugeOutcome === 'to_tote' ? 'Enter the gallons left.' : 'Choose when this load finished.'],
    [state.overTank, 'The gallons are more than this tank held. Check the acres, rate and gallons left.'],
    [!state.shortConfirmed, 'Check the gallons left, or tick that this tank also sprayed work not saved here.'],
    [state.restrictedState !== 'ready', 'Saving waits for the restricted-use questions. Go back to Fields and open this field again.'],
    [!state.pauseReady, 'Enter the acres left on the paused field.'],
    [!state.unfinishedConfirmed, 'Tick Pause this field, or confirm the field is finished.'],
    [!state.signedIn, 'Sign in again to save.'],
  ];
  return checks.find(([missing]) => missing)?.[1] ?? null;
}
