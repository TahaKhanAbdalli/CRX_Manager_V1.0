// One pass on the office field-work review (FieldWorkReview): what was sprayed, from which tanks, and the details close
// copies into the legal record, with the actions the office may take on it.
import type { ReactNode } from 'react';
import Badge from '../ui/Badge';
import Button from '../ui/Button';
import { BUSINESS_TIMEZONE } from '../../lib/dateUtils';
import { acres, clock, day, passRecordFacts, rateText, type FieldWorkPass } from './fieldWorkReviewModel';
import type { TankInfo } from './fieldWorkDetails';

const tankLine = (tank: TankInfo | undefined) => (tank
  ? `Tank mixed ${new Date(tank.confirmedAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: BUSINESS_TIMEZONE })} by ${tank.mixedBy}, ${tank.gallons.toLocaleString('en-US')} gal: ${tank.contents}`
  : 'Tank details could not load');

export function PassActions({ pass, label, busy, canRemove, tanksKnown, historyTooLong, fieldKnown, onReview, onRemove, onLink }: {
  pass: FieldWorkPass; label: string; busy: boolean; canRemove: boolean; tanksKnown: boolean; historyTooLong: boolean; fieldKnown: boolean;
  onReview: (decision: 'kept' | 'clear', done: string) => void; onRemove: () => void; onLink: () => void;
}) {
  const removed = pass.review_decision === 'removed';
  if (historyTooLong) {
    return <p className="mt-2 text-sm text-nav-dark">A tank history exceeds the filing limit. Resolve it before keeping or removing these passes.</p>;
  }
  // Choosing between look-alike passes needs their tanks and rates on screen; without them, hold the choice.
  if (pass.duplicate && !tanksKnown) {
    return <p className="mt-2 text-sm text-nav-dark">Tank details, gallons per acre or crew could not load. Refresh before keeping or removing this pass.</p>;
  }
  // A pass on a field that shares its name with another cannot be acted on until the two can be told apart.
  if (!fieldKnown) {
    return <p className="mt-2 text-sm text-nav-dark">This field has the same name as another. Refresh to tell them apart before changing this pass.</p>;
  }
  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {pass.duplicate && (
        <Button size="sm" variant="secondary" disabled={busy} aria-label={`Keep pass ${label}`} onClick={() => onReview('kept', 'Pass kept.')}>Keep</Button>
      )}
      {!removed && canRemove && (
        <Button size="sm" variant="ghost" disabled={busy} aria-label={`Remove pass ${label}`} onClick={onRemove}>Remove</Button>
      )}
      {pass.review_decision !== null && (
        <Button size="sm" variant="ghost" disabled={busy} aria-label={`${removed ? 'Restore' : 'Undo keep on'} pass ${label}`}
          onClick={() => onReview('clear', removed ? 'Pass restored.' : 'Decision cleared.')}>
          {removed ? 'Restore' : 'Undo keep'}
        </Button>
      )}
      {!removed && !pass.field.field_id && (
        <Button size="sm" variant="secondary" disabled={busy} aria-label={`Link pass ${label} to a field`} onClick={onLink}>Link to field</Button>
      )}
    </div>
  );
}


function PassRecordLines({ record, differences }: { record: ReturnType<typeof passRecordFacts>; differences: string[] | null }) {
  return (
    <>
      {/* Close copies these into the legal record, so look-alike passes must show them to be told apart (#3446). */}
      <p className="mt-1 text-secondary">Weather: {record.weather}</p>
      <p className="text-secondary">Crew: {record.crew}</p>
      <p className="text-secondary">Restricted-use answers: {record.answers}</p>
      {differences?.map((line) => <p key={line} className="mt-1 font-medium text-nav-dark">{line}</p>)}
    </>
  );
}

export function PassCard({ pass, where, number, who, rig, tanks, rate, record, differences, actions }: {
  number: number;
  pass: FieldWorkPass; where: string; who: string; rig: string | null; tanks: Map<string, TankInfo> | null; rate: number | null | undefined;
  record: ReturnType<typeof passRecordFacts>; differences: string[] | null; actions: ReactNode;
}) {
  const removed = pass.review_decision === 'removed';
  const times = [clock(pass.start_at), clock(pass.end_at)].filter(Boolean).join('–');
  const tankCount = pass.segments.length === 1 ? '1 tank' : `${pass.segments.length} tanks`;
  return (
    <li className={`rounded-lg border p-3 text-sm ${pass.duplicate ? 'border-amber-200 bg-amber-50' : 'border-gray-200'}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-nav-dark">Pass {number}</span>
        <span className={`font-medium text-nav-dark ${removed ? 'line-through' : ''}`}>
          {where} · {day(pass.spray_date)}{times ? ` · ${times}` : ''} · {acres(pass.applied_acres)}
        </span>
        <span className="flex flex-wrap gap-1">
          {pass.field.extra_field && <Badge variant="sky">Extra field</Badge>}
          {pass.duplicate && <Badge variant="warning">Possible duplicate</Badge>}
          {pass.review_decision === 'kept' && <Badge variant="success">Kept</Badge>}
          {removed && <Badge variant="error">Removed</Badge>}
        </span>
      </div>
      <p className="mt-1 text-secondary">
        {who}{rig ? ` · ${rig}` : ''} · {pass.entry_source === 'office' ? 'typed by the office' : 'logged on the phone'} · {tankCount}
        {rateText(rate)}
        {pass.segments.some((s) => s.changed) ? ' (a tank was corrected since)' : ''}
      </p>
      {tanks && pass.segments.length > 0 && (
        <ul className="mt-1 text-secondary">
          {/* Acres per tank: two look-alike passes can share tanks but split the acres differently. */}
          {pass.segments.map((segment) => <li key={segment.segment_id}>{acres(segment.applied_acres)} from: {tankLine(tanks.get(segment.load_id))}</li>)}
        </ul>
      )}
      <PassRecordLines record={record} differences={differences} />
      {(pass.field.acres_left ?? 0) > 0 && (
        <p className="mt-1 text-nav-dark">Crew left {acres(pass.field.acres_left)}{pass.field.resume_note ? `: ${pass.field.resume_note}` : ''}</p>
      )}
      {pass.notes && <p className="mt-1 text-nav-dark">Note: {pass.notes}</p>}
      {removed && pass.review_reason && <p className="mt-1 text-red-700">Removed: {pass.review_reason}</p>}
      {actions}
    </li>
  );
}
