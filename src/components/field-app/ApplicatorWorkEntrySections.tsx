import { Gauge, Save } from 'lucide-react';
import Button from '../ui/Button';
import Dropdown, { type DropdownOption } from '../ui/Dropdown';
import Input from '../ui/Input';
import type {
  ApplicatorPhoneField,
  CrewMemberChoice,
  ApplicatorWorkEntrySummary,
  RestrictedUseFieldDefinition,
  WorkEntryWeatherDraft,
} from './applicatorPhoneApi';
import { formatDate, helperFor, type ResourceState, type SegmentInput } from './applicatorPhoneFormUtils';
import { SAVED_TANK_FINISH_MESSAGE } from './applicatorTankRead';

export function WorkEntryTimingSection({
  field,
  startedAt,
  finishedAt,
  onStartedAtChange,
  onFinishedAtChange,
  onStartedAtNow,
  onFinishedAtNow,
}: {
  field: ApplicatorPhoneField;
  startedAt: string;
  finishedAt: string;
  onStartedAtChange: (value: string) => void;
  onFinishedAtChange: (value: string) => void;
  onStartedAtNow: () => void;
  onFinishedAtNow: () => void;
}) {
  return (
    <section className="rounded-xl border border-gray-200 bg-white p-4" aria-labelledby="today-entry-heading">
      <div className="mb-3 flex items-start justify-between gap-3">
        <div>
          <h2 id="today-entry-heading" className="font-heading text-xl font-bold text-nav-dark">Today's work entry</h2>
          <p className="mt-1 text-sm text-secondary">{field.fieldName}{field.state ? ` · ${field.state}` : ''}</p>
          {field.detail && <p className="text-xs text-secondary">{field.detail}</p>}
          {field.looksLikeAnother && <LookAlikeWarning />}
        </div>
        <span className="rounded-full bg-gray-100 px-2.5 py-1 text-sm font-semibold tabular-nums text-nav-dark">
          {field.plannedAcres === null ? 'Acres not set' : `${field.plannedAcres} planned acres`}
        </span>
      </div>
      <div className="space-y-3">
        <div className="grid grid-cols-[1fr_auto] items-end gap-2">
          <Input label="Start time" type="datetime-local" value={startedAt} onChange={(event) => onStartedAtChange(event.target.value)} className="h-11 text-base" />
          <Button variant="secondary" className="h-11 min-w-16" onClick={onStartedAtNow}>Now</Button>
        </div>
        <p className="-mt-2 text-xs text-gray-500">The spray date follows the start time in Central time.</p>
        <div className="grid grid-cols-[1fr_auto] items-end gap-2">
          <Input label="Finish time" type="datetime-local" value={finishedAt} onChange={(event) => onFinishedAtChange(event.target.value)} className="h-11 text-base" />
          <Button variant="secondary" className="h-11 min-w-16" onClick={onFinishedAtNow}>Now</Button>
        </div>
      </div>
    </section>
  );
}

export function LoadSegmentsSection({
  segments,
  loadOptions,
  loadsState,
  onRetryLoads,
  onSegmentChange,
}: {
  segments: SegmentInput[];
  loadOptions: DropdownOption[];
  loadsState: ResourceState;
  onRetryLoads: () => void;
  onSegmentChange: (index: number, patch: Partial<SegmentInput>) => void;
}) {
  return (
    <section className="overflow-hidden rounded-xl border border-gray-200 bg-white" aria-labelledby="segments-heading">
      <div className="flex items-center justify-between gap-3 bg-cream-dark px-4 py-3">
        <div className="flex items-center gap-2">
          <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-crx-green text-white"><Gauge className="h-5 w-5" aria-hidden="true" /></span>
          <h2 id="segments-heading" className="font-heading text-xl font-bold text-nav-dark">Tank</h2>
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          {loadsState === 'ready' && <Button variant="secondary" className="min-h-11" onClick={onRetryLoads}>Reload loads</Button>}
        </div>
      </div>
      {/* One tank per entry (Mason 2026-12-07), so every tank gets its own leftover reading. */}
      <p className="px-4 pt-3 text-sm text-secondary">One tank per entry. If you refilled from another tank, save that tank's acres as a new entry.</p>
      <div className="divide-y divide-gray-100">
        {segments.map((segment, index) => (
          <div key={`segment-${index + 1}`} className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-[1fr_8rem]">
            <Dropdown
              label={`Load and revision ${index + 1}`}
              value={segment.choiceKey || null}
              options={loadOptions}
              onChange={(value) => onSegmentChange(index, { choiceKey: value })}
              disabled={loadsState !== 'ready' || loadOptions.length === 0}
              placeholder={loadsState === 'ready' ? 'No loads available' : 'Load choices unavailable'}
              helper={helperFor(loadsState, 'Select the load revision used on this field.', 'Load choices are not connected yet.', 'Load choices could not be loaded.')}
            />
            <Input
              label={`Acres for load ${index + 1}`}
              type="number"
              inputMode="decimal"
              step="any"
              value={segment.acres}
              onChange={(event) => onSegmentChange(index, { acres: event.target.value })}
              disabled={loadsState !== 'ready' || loadOptions.length === 0}
              className="h-11 text-base tabular-nums"
            />
          </div>
        ))}
      </div>
      {loadsState !== 'ready' && (
        <div className="flex items-center justify-between gap-3 border-t border-amber-200 bg-amber-50 px-4 py-3">
          <p className="text-sm text-amber-800">{helperFor(loadsState, '', 'Load and revision choices are not available yet. Entries stay unsaved until they can be linked.', 'Load and revision choices could not be loaded. Retry after the connection is restored.')}</p>
          {loadsState === 'failed' && <Button variant="secondary" className="min-h-11 shrink-0" onClick={onRetryLoads}>Retry</Button>}
        </div>
      )}
    </section>
  );
}

export function CrewSection({ choices, selected, noCrew, onToggle, onNoCrewChange }: {
  choices: CrewMemberChoice[];
  selected: string[];
  noCrew: boolean;
  onToggle: (id: string) => void;
  onNoCrewChange: (checked: boolean) => void;
}) {
  return (
    <section className="rounded-xl border border-gray-200 bg-white p-4" aria-labelledby="crew-heading">
      <h2 id="crew-heading" className="mb-1 font-heading text-xl font-bold text-nav-dark">Crew on this pass</h2>
      <p className="mb-3 text-sm text-secondary">Check everyone who worked this pass with you. They are filed on the spray record.</p>
      {choices.length === 0 && <p className="text-sm text-secondary">No ground crew members are set up.</p>}
      <ul className="space-y-1">
        {choices.map((member) => (
          <li key={member.id}>
            <label className="flex min-h-11 cursor-pointer items-center gap-3">
              <input type="checkbox" checked={selected.includes(member.id)} onChange={() => onToggle(member.id)} className="h-6 w-6 shrink-0 accent-crx-green" />
              <span className="text-base text-nav-dark">{member.name}{member.detail && <span className="text-sm text-secondary"> · {member.detail}</span>}</span>
            </label>
          </li>
        ))}
        <li>
          <label className="flex min-h-11 cursor-pointer items-center gap-3">
            <input type="checkbox" checked={noCrew} onChange={(event) => onNoCrewChange(event.target.checked)} className="h-6 w-6 shrink-0 accent-crx-green" />
            <span className="text-base text-nav-dark">No ground crew on this pass</span>
          </label>
        </li>
      </ul>
    </section>
  );
}

export function EntryProblemNotice({ message }: { message: string | null }) {
  return message ? <p role="alert" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">{message}</p> : null;
}

export function WorkEntrySaveAction({ canSave, saving, hint, onSave }: {
  canSave: boolean;
  saving: boolean;
  /** The first answer still missing, top to bottom. */
  hint: string | null;
  onSave: () => void;
}) {
  return (
    <div className="fixed inset-x-0 bottom-14 z-20 border-t border-gray-200 bg-white p-3 md:static md:border-0 md:bg-transparent md:p-0">
      <Button
        className="h-14 w-full font-heading text-lg font-bold"
        icon={<Save className="h-5 w-5" aria-hidden="true" />}
        loading={saving}
        disabled={!canSave}
        onClick={onSave}
        aria-describedby={!canSave && !saving && hint ? 'save-hint' : undefined}
      >Save work entry</Button>
      {!canSave && !saving && hint && <p id="save-hint" className="mt-1 text-center text-sm text-secondary">{hint}</p>}
    </div>
  );
}

export function RestoredDraftNotice({ onDiscard }: { onDiscard: () => void }) {
  return (
    <div role="status" className="flex items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3">
      <p className="text-sm text-amber-800">Your unsaved entry for this field was kept. Check it, then save. Ticked confirmations need ticking again.</p>
      <Button variant="secondary" className="min-h-11 shrink-0" onClick={onDiscard}>Discard</Button>
    </div>
  );
}

/** What a kept entry could not bring back as it was, and why. */
export function KeptEntryChanges({ timesCleared, tankCorrected }: { timesCleared: boolean; tankCorrected: boolean }) {
  if (!timesCleared && !tankCorrected) return null;
  return (
    <div role="status" className="space-y-1 rounded-lg bg-amber-50 p-3 text-sm text-amber-800">
      {timesCleared && <p>This phone's time zone changed since the entry was kept, so the typed times were cleared. Enter them again.</p>}
      {tankCorrected && <p>The mixer corrected this tank since the entry was kept. Pick the tank and its finish again; the acres were kept.</p>}
    </div>
  );
}

export function EntryConfirmationNotice({ message, label, confirmed, onConfirmedChange }: {
  message: string | null;
  label: string;
  confirmed: boolean;
  onConfirmedChange: (checked: boolean) => void;
}) {
  if (!message) return null;
  return (
    <div role="alert" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">
      <p>{message}</p>
      <label className="mt-2 flex min-h-11 items-center gap-2 font-medium">
        <input type="checkbox" className="h-5 w-5" checked={confirmed} onChange={(event) => onConfirmedChange(event.target.checked)} />
        {label}
      </label>
    </div>
  );
}

function LookAlikeWarning() {
  return <p className="mt-1 text-sm font-medium text-amber-800">Looks the same as another field on this job. Check with the office which one you sprayed.</p>;
}

export function GaugeSection({
  gaugeOutcome, finishAlreadyRecorded, gallonsLeft, carrierRateGpa, plannedRateGpa, oneRateConfirmation,
  onGaugeOutcomeChange, onGallonsLeftChange, onCarrierRateChange, onOneRateConfirmedChange,
}: {
  gaugeOutcome: string;
  finishAlreadyRecorded: boolean;
  gallonsLeft: string;
  carrierRateGpa: string;
  plannedRateGpa: number | null;
  /** Whether the applicator confirmed the rate as sprayed (Mason 2026-12-06: the prefilled planned rate needs a tick). */
  oneRateConfirmation: boolean;
  onGaugeOutcomeChange: (value: string) => void;
  onGallonsLeftChange: (value: string) => void;
  onCarrierRateChange: (value: string) => void;
  onOneRateConfirmedChange: (confirmed: boolean) => void;
}) {
  return (
    <section className="rounded-xl border border-gray-200 bg-white p-4" aria-labelledby="gauge-heading">
      <h2 id="gauge-heading" className="mb-3 font-heading text-xl font-bold text-nav-dark">Gauge reading</h2>
      <Input
        label="Gallons per acre sprayed"
        type="number"
        inputMode="decimal"
        step="any"
        value={carrierRateGpa}
        onChange={(event) => onCarrierRateChange(event.target.value)}
        aria-describedby="carrier-rate-help"
        className="h-11 text-base tabular-nums"
      />
      <p id="carrier-rate-help" className="mb-3 mt-1 text-xs text-gray-500">
        {plannedRateGpa === null ? 'No planned rate on this job: enter the rate you sprayed.' : `Planned rate ${plannedRateGpa} gal/acre. Change it if you sprayed a different rate.`}
      </p>
      <label className="mb-3 flex min-h-11 cursor-pointer items-center gap-3">
        <input type="checkbox" checked={oneRateConfirmation} onChange={(event) => onOneRateConfirmedChange(event.target.checked)} className="h-6 w-6 shrink-0 accent-crx-green" />
        <span className="text-sm text-nav-dark">
          I sprayed at this rate.
        </span>
      </label>
      <Dropdown
        label="When this load finished"
        value={gaugeOutcome || null}
        options={[
          { value: 'not_finished', label: 'Load not finished yet' },
          { value: 'ran_dry', label: 'Ran dry', disabled: finishAlreadyRecorded },
          { value: 'carried', label: 'Gallons left, staying in the tank', disabled: finishAlreadyRecorded },
          { value: 'to_tote', label: 'Gallons left, moved to a tote', disabled: finishAlreadyRecorded },
        ]}
        onChange={onGaugeOutcomeChange}
        placeholder="Choose…"
        helper={finishAlreadyRecorded ? SAVED_TANK_FINISH_MESSAGE : 'Record this on the pass that finishes the last load you chose above.'}
      />
      {(gaugeOutcome === 'carried' || gaugeOutcome === 'to_tote') && (
        <Input label="Gallons left" type="number" inputMode="decimal" step="any" value={gallonsLeft} onChange={(event) => onGallonsLeftChange(event.target.value)} className="mt-3 h-11 text-base" />
      )}
    </section>
  );
}

export function WeatherSection({ weather, onWeatherChange }: {
  weather: WorkEntryWeatherDraft;
  onWeatherChange: (field: keyof WorkEntryWeatherDraft, value: string) => void;
}) {
  return (
    <section className="rounded-xl border border-gray-200 bg-white p-4" aria-labelledby="weather-heading">
      <h2 id="weather-heading" className="mb-3 font-heading text-xl font-bold text-nav-dark">Weather at start</h2>
      <div className="grid grid-cols-2 gap-3">
        <Input label="Wind speed (mph)" type="number" inputMode="decimal" step="any" value={weather.windSpeedMph} onChange={(event) => onWeatherChange('windSpeedMph', event.target.value)} className="h-11 text-base" />
        <Input label="Wind direction" value={weather.windDirection} onChange={(event) => onWeatherChange('windDirection', event.target.value)} className="h-11 text-base" />
        <Input label="Temperature (°F)" type="number" inputMode="decimal" step="any" value={weather.temperatureF} onChange={(event) => onWeatherChange('temperatureF', event.target.value)} className="h-11 text-base" />
        <Input label="Humidity (%)" type="number" inputMode="decimal" step="any" value={weather.humidityPercent} onChange={(event) => onWeatherChange('humidityPercent', event.target.value)} className="h-11 text-base" />
      </div>
      <p className="mt-2 text-xs text-gray-500">Enter what you read at the start. Leave it blank if you have no reading.</p>
    </section>
  );
}

export function RestrictedUseSection({ field, restrictedState, restrictedFields, values, onValueChange }: {
  field: ApplicatorPhoneField;
  restrictedState: ResourceState;
  restrictedFields: RestrictedUseFieldDefinition[];
  values: Record<string, string>;
  onValueChange: (key: string, value: string) => void;
}) {
  return (
    <section className="rounded-xl border border-gray-200 bg-white p-4" aria-labelledby="restricted-use-heading">
      <h2 id="restricted-use-heading" className="mb-2 font-heading text-xl font-bold text-nav-dark">Restricted-use details</h2>
      <p className="mb-3 text-sm text-secondary">{field.state ? `State: ${field.state}` : 'Field state is not available.'}</p>
      {restrictedState === 'ready' && !field.state && restrictedFields.length === 0 ? (
        // An unknown state is not a state with no questions (answers stay optional: Mason 2026-12-06).
        <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">This field has no state on file, so its restricted-use questions are unknown. Ask the office to set the field's state.</p>
      ) : restrictedState === 'ready' && restrictedFields.length > 0 ? (
        <div className="space-y-3">
          {restrictedFields.map((definition) => (
            <Input key={definition.promptId} label={definition.label} value={values[definition.promptId] ?? ''} onChange={(event) => onValueChange(definition.promptId, event.target.value)} className="h-11 text-base" />
          ))}
        </div>
      ) : (
        <p className={`rounded-lg p-3 text-sm ${restrictedState === 'ready' ? 'bg-gray-50 text-secondary' : 'bg-amber-50 text-amber-800'}`}>
          {helperFor(restrictedState, 'No extra restricted-use questions are set for this state.', "The restricted-use questions for this field's state could not be read, so this entry cannot be saved yet.", "The restricted-use questions for this field's state could not be read.")}
        </p>
      )}
    </section>
  );
}

export function NotesSection({ notes, onNotesChange }: { notes: string; onNotesChange: (value: string) => void }) {
  return (
    <section className="rounded-xl border border-gray-200 bg-white p-4" aria-labelledby="notes-heading">
      <h2 id="notes-heading" className="mb-2 font-heading text-xl font-bold text-nav-dark">Notes</h2>
      <textarea
        aria-label="Work entry notes"
        value={notes}
        onChange={(event) => onNotesChange(event.target.value)}
        rows={3}
        className="min-h-24 w-full rounded-lg border border-gray-300 px-3 py-2 text-base text-nav-dark placeholder:text-gray-500 focus:border-crx-green focus:outline-none focus:ring-2 focus:ring-crx-green/20"
        placeholder="Anything unusual to note"
      />
    </section>
  );
}

export function PauseFieldSection({ paused, acresLeft, resumeNote, onToggle, onAcresLeftChange, onResumeNoteChange }: {
  paused: boolean;
  acresLeft: string;
  resumeNote: string;
  onToggle: () => void;
  onAcresLeftChange: (value: string) => void;
  onResumeNoteChange: (value: string) => void;
}) {
  return (
    <section className="rounded-xl border border-gray-200 bg-white p-4" aria-labelledby="pause-heading">
      <div className="flex min-h-11 items-center justify-between gap-3">
        <div>
          <h2 id="pause-heading" className="font-heading text-xl font-bold text-nav-dark">Pause this field</h2>
          <p className="text-sm text-secondary">The job stays open for another day.</p>
        </div>
        <button
          type="button"
          aria-pressed={paused}
          onClick={onToggle}
          className={`min-h-11 rounded-lg border px-4 text-sm font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-crx-green ${paused ? 'border-crx-green bg-crx-green-light text-crx-green' : 'border-gray-300 bg-white text-nav-dark'}`}
        >{paused ? 'Paused' : 'Pause'}</button>
      </div>
      {paused && (
        <div className="mt-3 space-y-3">
          <Input label="Acres left" type="number" inputMode="decimal" step="any" value={acresLeft} onChange={(event) => onAcresLeftChange(event.target.value)} className="h-11 text-base" />
          <label className="block text-sm font-medium text-secondary" htmlFor="resume-note">Resume note</label>
          <textarea
            id="resume-note"
            value={resumeNote}
            onChange={(event) => onResumeNoteChange(event.target.value)}
            rows={2}
            className="min-h-20 w-full rounded-lg border border-gray-300 px-3 py-2 text-base text-nav-dark placeholder:text-gray-500 focus:border-crx-green focus:outline-none focus:ring-2 focus:ring-crx-green/20"
            placeholder="What should the next applicator know?"
          />
        </div>
      )}
    </section>
  );
}

export function NextLoadProposalSection({ proposalLabel, proposalNote }: {
  proposalLabel: string | null;
  proposalNote: string | null;
}) {
  return (
    <section className="rounded-xl border border-gray-200 bg-white p-4" aria-labelledby="next-load-heading">
      <h2 id="next-load-heading" className="font-heading text-xl font-bold text-nav-dark">Next load proposal</h2>
      {proposalLabel ? (
        <div className="mt-2 rounded-lg bg-crx-green-light p-3">
          <p className="font-semibold text-crx-green">{proposalLabel}</p>
          {proposalNote && <p className="mt-1 text-sm text-nav-dark">Resume note: {proposalNote}</p>}
        </div>
      ) : (
        <p className="mt-2 text-sm text-secondary">No acres are left on this field from earlier passes.</p>
      )}
    </section>
  );
}

export function SavedWorkEntriesSection({ entries, matchingEntries, sprayDate }: {
  entries: ApplicatorWorkEntrySummary[];
  matchingEntries: ApplicatorWorkEntrySummary[];
  sprayDate: string | null;
}) {
  return (
    <section className="overflow-hidden rounded-xl border border-gray-200 bg-white" aria-labelledby="saved-work-heading">
      <div className="bg-cream-dark px-4 py-3">
        <h2 id="saved-work-heading" className="font-heading text-xl font-bold text-nav-dark">Saved work entries</h2>
      </div>
      {entries.length > 0 ? (
        <ul className="divide-y divide-gray-100">
          {entries.map((entry) => (
            <li key={entry.id} className="px-4 py-3">
              <p className="font-semibold text-nav-dark">{formatDate(entry.sprayDateCentral)} · {entry.acresSprayed} acres</p>
              {entry.resumeNote && <p className="mt-1 text-sm text-secondary">Resume note: {entry.resumeNote}</p>}
            </li>
          ))}
        </ul>
      ) : (
        <p className="px-4 py-3 text-sm text-secondary">No saved work entries for this field yet.</p>
      )}
      {matchingEntries.length > 0 && (
        <p role="alert" className="border-t-4 border-amber-500 bg-amber-50 px-4 py-3 text-sm font-medium text-amber-800">
          A work entry already exists for this field on {sprayDate}. The office may need to review this as a second pass.
        </p>
      )}
    </section>
  );
}
