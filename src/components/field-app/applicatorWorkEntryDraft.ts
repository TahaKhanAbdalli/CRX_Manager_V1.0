import type { WorkEntryWeatherDraft } from './applicatorPhoneApi';
import { localDateTimeValue, type SegmentInput, type TappedTime } from './applicatorPhoneFormUtils';

/** The unsaved work entry kept on the phone (useFormDraft), restored when the applicator reopens the field. */
export interface WorkEntrySnapshot {
  startedAt: string;
  finishedAt: string;
  startedNow: TappedTime | null;
  finishedNow: TappedTime | null;
  weather: WorkEntryWeatherDraft;
  notes: string;
  pauseField: boolean;
  acresLeft: string;
  resumeNote: string;
  restrictedUseValues: Record<string, string>;
  crewMemberIds: string[];
  noCrew: boolean;
  segments: SegmentInput[];
  gaugeOutcome: string;
  gallonsLeft: string;
  carrierRateGpa: string;
  /** The phone's time zone when the entry was kept: a typed time means a wall-clock time there. */
  timeZone: string;
}

type Row = Record<string, unknown>;

const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === 'string' ? value : '');

function tapped(value: unknown): TappedTime | null {
  return isRow(value) && typeof value.local === 'string' && typeof value.iso === 'string' && !Number.isNaN(Date.parse(value.iso))
    ? { local: value.local, iso: value.iso } : null;
}

function texts(value: unknown): Record<string, string> {
  return isRow(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : {};
}

/** Storage is outside the app's control (an older build, a hand edit), so every field is checked; anything unusable is dropped. */
export function readWorkEntrySnapshot(stored: unknown): WorkEntrySnapshot | null {
  if (!isRow(stored)) return null;
  const weather = texts(stored.weather);
  // One tank per entry (Mason 2026-12-07).
  const segment = Array.isArray(stored.segments) && isRow(stored.segments[0]) ? stored.segments[0] : {};
  return {
    startedAt: text(stored.startedAt),
    finishedAt: text(stored.finishedAt),
    startedNow: tapped(stored.startedNow),
    finishedNow: tapped(stored.finishedNow),
    weather: { windSpeedMph: weather.windSpeedMph ?? '', windDirection: weather.windDirection ?? '', temperatureF: weather.temperatureF ?? '', humidityPercent: weather.humidityPercent ?? '' },
    notes: text(stored.notes),
    pauseField: stored.pauseField === true,
    acresLeft: text(stored.acresLeft),
    resumeNote: text(stored.resumeNote),
    restrictedUseValues: texts(stored.restrictedUseValues),
    crewMemberIds: Array.isArray(stored.crewMemberIds) ? stored.crewMemberIds.filter((id): id is string => typeof id === 'string') : [],
    noCrew: stored.noCrew === true,
    segments: [{ choiceKey: text(segment.choiceKey), acres: text(segment.acres) }],
    gaugeOutcome: text(stored.gaugeOutcome),
    gallonsLeft: text(stored.gallonsLeft),
    carrierRateGpa: text(stored.carrierRateGpa),
    timeZone: text(stored.timeZone),
  };
}

export function phoneTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone ?? '';
}

/**
 * A typed time is a wall-clock time in the zone it was typed in. If the phone's zone has changed since, the typed
 * times are cleared to be entered again rather than filing a shifted time (Sol r5); a tapped Now keeps its exact
 * moment and is shown again in the phone's new zone (Luna).
 */
export function forPhoneZone(snapshot: WorkEntrySnapshot, zone: string): { snapshot: WorkEntrySnapshot; timesCleared: boolean } {
  if (snapshot.timeZone === '' || snapshot.timeZone === zone) return { snapshot, timesCleared: false };
  const started = inNewZone(snapshot.startedAt, snapshot.startedNow);
  const finished = inNewZone(snapshot.finishedAt, snapshot.finishedNow);
  return {
    snapshot: { ...snapshot, timeZone: zone, startedAt: started.value, startedNow: started.tapped, finishedAt: finished.value, finishedNow: finished.tapped },
    timesCleared: started.cleared || finished.cleared,
  };
}

function inNewZone(value: string, tapped: TappedTime | null): { value: string; tapped: TappedTime | null; cleared: boolean } {
  if (tapped && tapped.local === value) {
    const local = localDateTimeValue(new Date(tapped.iso));
    return { value: local, tapped: { local, iso: tapped.iso }, cleared: false };
  }
  return { value: '', tapped: null, cleared: value !== '' };
}

/** Nothing typed or picked yet (the planned rate prefill does not count), so there is nothing to keep. */
export function isBlankSnapshot(snapshot: WorkEntrySnapshot, plannedRate: number | null): boolean {
  const texts = [
    snapshot.startedAt, snapshot.finishedAt, snapshot.notes, snapshot.acresLeft, snapshot.resumeNote, snapshot.gaugeOutcome,
    snapshot.gallonsLeft, ...Object.values(snapshot.weather), ...Object.values(snapshot.restrictedUseValues),
    ...snapshot.segments.flatMap((segment) => [segment.choiceKey, segment.acres]),
  ];
  return texts.every((value) => value.trim() === '') && !snapshot.pauseField && !snapshot.noCrew
    && snapshot.crewMemberIds.length === 0 && snapshot.carrierRateGpa === (plannedRate === null ? '' : String(plannedRate));
}
