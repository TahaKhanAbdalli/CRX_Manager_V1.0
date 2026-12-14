import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  areSegmentsReady, choiceKey, firstMissingAnswer, getSegmentDrafts, instantOf, localDateTimeValue, nowTime, SKIPPED_TIME_MESSAGE, timingProblem, type SaveReadiness,
} from './applicatorPhoneFormUtils';
import { forPhoneZone, isBlankSnapshot, readWorkEntrySnapshot } from './applicatorWorkEntryDraft';

const tankA = { loadId: 'load-a', revisionId: 'rev-a', observedRevisionId: 'rev-a', vehicleId: 'rig-1', label: 'Tank A', tankGallons: 400, savedLeftoverGallons: null, mixedAt: null };
const tankB = { ...tankA, loadId: 'load-b', revisionId: 'rev-b', observedRevisionId: 'rev-b', label: 'Tank B' };

describe('load picks', () => {
  it('keep naming the same tank when a re-read list reorders, and lapse when it is gone', () => {
    const segments = [{ choiceKey: choiceKey(tankA), acres: '20' }];
    // Tank B moves to the top: the pick still files Tank A, never whatever is first.
    expect(getSegmentDrafts(segments, [tankB, tankA]).map((draft) => draft.loadId)).toEqual(['load-a']);
    // Tank A's revision changed: the old pick no longer matches, so Save waits for a new pick.
    const revised = { ...tankA, observedRevisionId: 'rev-a2' };
    expect(areSegmentsReady(segments, [tankB, revised])).toBe(false);
    expect(getSegmentDrafts(segments, [tankB, revised])).toEqual([]);
  });

  it('hold one tank per entry', () => {
    const two = [{ choiceKey: choiceKey(tankA), acres: '39' }, { choiceKey: choiceKey(tankB), acres: '1' }];
    expect(areSegmentsReady(two, [tankA, tankB])).toBe(false);
    expect(areSegmentsReady([two[0]], [tankA, tankB])).toBe(true);
  });

  it('allow a finish in the same minute as the start, but not before it', () => {
    expect(timingProblem({ startedAt: '2026-11-25T07:30', finishedAt: '2026-11-25T07:30' })).toBeNull();
    expect(timingProblem({ startedAt: '2026-11-25T07:30', finishedAt: '2026-11-25T07:29' })).toBe('The finish time is before the start time.');
    // Now at 07:30:45, finish typed as 07:30: the same minute on screen, so allowed (Luna r2) and never earlier (Sol r1).
    const tapped = nowTime(new Date(2026, 10, 25, 7, 30, 45));
    expect(timingProblem({ startedAt: tapped.local, finishedAt: '2026-11-25T07:30', startedNow: tapped })).toBeNull();
  });
});

// The phone's own zone decides what a typed time means; these run as a Central phone.
describe('clock changes (#3294)', () => {
  const zone = process.env.TZ;
  beforeAll(() => { process.env.TZ = 'America/Chicago'; });
  // Assigning undefined would store the text "undefined" (Sol r3), so an unset zone is removed instead.
  afterAll(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });

  it('keeps the exact moment of a Now tap in the repeated fall-back hour', () => {
    // 1 Nov 2026: 01:30 CDT (06:30Z) and, an hour later, 01:30 CST (07:30Z) read the same on the clock.
    const firstPass = nowTime(new Date('2026-11-01T06:30:00Z'));
    const secondPass = nowTime(new Date('2026-11-01T07:30:00Z'));
    expect(secondPass.local).toBe(firstPass.local);
    expect(instantOf(secondPass.local, secondPass)?.toISOString()).toBe('2026-11-01T07:30:00.000Z');
    // Kept to the minute the box shows (the database compares seconds; Sol r1).
    expect(nowTime(new Date('2026-11-01T07:30:45Z')).iso).toBe('2026-11-01T07:30:00.000Z');
    // Without the tap the typed value reads as the first 01:30.
    expect(instantOf(secondPass.local)?.toISOString()).toBe('2026-11-01T06:30:00.000Z');
    // Started 01:50 CDT, finished 01:10 CST (40 minutes later): not "before the start".
    const start = nowTime(new Date('2026-11-01T06:50:00Z'));
    const finish = nowTime(new Date('2026-11-01T07:10:00Z'));
    expect(finish.local < start.local).toBe(true);
    expect(timingProblem({ startedAt: start.local, finishedAt: finish.local, startedNow: start, finishedNow: finish })).toBeNull();
  });

  it('refuses a typed time the spring-forward change skipped instead of moving it an hour', () => {
    expect(instantOf('2026-03-08T02:30')).toBeNull();
    expect(timingProblem({ startedAt: '2026-03-08T02:30', finishedAt: '' })).toBe(SKIPPED_TIME_MESSAGE);
    expect(timingProblem({ startedAt: '2026-03-08T01:30', finishedAt: '2026-03-08T02:15' })).toBe(SKIPPED_TIME_MESSAGE);
    expect(instantOf('2026-03-08T03:30')?.toISOString()).toBe('2026-03-08T08:30:00.000Z');
  });
});

describe('save hint (#3294)', () => {
  const ready: SaveReadiness = {
    startedAt: '2026-11-25T07:30', timingProblem: null, loadsState: 'ready', segments: [{ choiceKey: choiceKey(tankA), acres: '20' }],
    loadChoices: [tankA], abovePlanConfirmed: true, tankSizeProblem: null, crewAnswered: true, carrierRateGpa: '10', oneRateConfirmed: true,
    gaugeOutcome: 'ran_dry', gaugeReady: true, finishAlreadyRecorded: false, overTank: false, shortConfirmed: true,
    restrictedState: 'ready', pauseReady: true, unfinishedConfirmed: true, signedIn: true,
  };

  it('names only the first missing answer, top to bottom', () => {
    expect(firstMissingAnswer(ready)).toBeNull();
    expect(firstMissingAnswer({ ...ready, startedAt: '', crewAnswered: false, oneRateConfirmed: false })).toBe('Enter the start time, or tap Now.');
    expect(firstMissingAnswer({ ...ready, crewAnswered: false, oneRateConfirmed: false })).toBe('Select a crew member or check No ground crew on this pass.');
    expect(firstMissingAnswer({ ...ready, oneRateConfirmed: false })).toBe('Tick I sprayed at this rate.');
    expect(firstMissingAnswer({ ...ready, segments: [{ choiceKey: '', acres: '' }] })).toBe('Choose the load you sprayed.');
    expect(firstMissingAnswer({ ...ready, segments: [{ choiceKey: choiceKey(tankA), acres: '0' }] })).toBe('Enter the acres for the load.');
    expect(firstMissingAnswer({ ...ready, gaugeOutcome: 'carried', gaugeReady: false })).toBe('Enter the gallons left.');
    expect(firstMissingAnswer({ ...ready, gaugeOutcome: '', gaugeReady: false, finishAlreadyRecorded: true }))
      .toBe('Choose Load not finished yet under When this load finished.');
    expect(firstMissingAnswer({ ...ready, tankSizeProblem: 'unreadable' })).toBe("This tank's details could not be read. Tap Reload loads.");
    expect(firstMissingAnswer({ ...ready, unfinishedConfirmed: false })).toBe('Tick Pause this field, or confirm the field is finished.');
  });
});

describe('kept draft (#3294)', () => {
  it('restores what was typed and drops anything unusable', () => {
    const now = { local: '2026-11-25T07:30', iso: '2026-11-25T13:30:00.000Z' };
    const restored = readWorkEntrySnapshot({
      startedAt: '2026-11-25T07:30', startedNow: now, finishedNow: { local: 'x', iso: 'not a date' }, notes: 'drift east',
      crewMemberIds: ['crew-1', 7], segments: [{ choiceKey: 'load-a:rev-a:rev-a:rig-1', acres: '20' }, { choiceKey: 'second' }],
      weather: { windSpeedMph: '6', temperatureF: 70 }, restrictedUseValues: { prompt: 'IA-1', bad: 3 }, pauseField: 'yes',
    });
    expect(restored).toMatchObject({
      startedAt: '2026-11-25T07:30', startedNow: now, finishedNow: null, finishedAt: '', notes: 'drift east', crewMemberIds: ['crew-1'],
      segments: [{ choiceKey: 'load-a:rev-a:rev-a:rig-1', acres: '20' }], restrictedUseValues: { prompt: 'IA-1' }, pauseField: false,
      weather: { windSpeedMph: '6', windDirection: '', temperatureF: '', humidityPercent: '' },
    });
    expect(readWorkEntrySnapshot(null)).toBeNull();
    // Only the planned-rate prefill: nothing to keep. Any typed answer: keep it (Sol r2).
    const blank = readWorkEntrySnapshot({ carrierRateGpa: '10' })!;
    expect(isBlankSnapshot(blank, 10)).toBe(true);
    expect(isBlankSnapshot({ ...blank, notes: 'x' }, 10)).toBe(false);
    expect(isBlankSnapshot({ ...blank, carrierRateGpa: '12' }, 10)).toBe(false);
    expect(isBlankSnapshot({ ...blank, crewMemberIds: ['crew-1'] }, 10)).toBe(false);
    expect(readWorkEntrySnapshot('text')).toBeNull();
  });
});

describe('kept entry after a time zone change (Sol r5)', () => {
  it('clears typed times but keeps a tapped Now when the phone changed zone', () => {
    const kept = readWorkEntrySnapshot({
      startedAt: '2026-11-25T23:30', finishedAt: '2026-11-26T01:00',
      finishedNow: { local: '2026-11-26T01:00', iso: '2026-11-26T08:00:00.000Z' }, timeZone: 'America/Denver',
    })!;
    const moved = forPhoneZone(kept, 'America/Chicago');
    expect(moved.timesCleared).toBe(true);
    // The tapped finish keeps its exact moment, shown in the phone's zone now.
    const shown = localDateTimeValue(new Date('2026-11-26T08:00:00.000Z'));
    expect(moved.snapshot).toMatchObject({ startedAt: '', finishedAt: shown, finishedNow: { local: shown, iso: '2026-11-26T08:00:00.000Z' }, timeZone: 'America/Chicago' });
    expect(forPhoneZone(kept, 'America/Denver')).toEqual({ snapshot: kept, timesCleared: false });
    // An entry kept by an older build has no zone recorded, so it is left alone.
    expect(forPhoneZone({ ...kept, timeZone: '' }, 'America/Chicago').timesCleared).toBe(false);
  });
});
