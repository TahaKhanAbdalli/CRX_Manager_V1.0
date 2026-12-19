// Office review and close of a batch field job (field application milestone 1). Every rule lives in the 2.2 database
// functions (20270417120000_field_work_entries, 20270418020000, 20270418030000): this panel only shows what
// get_field_job_work returns and sends the office's decisions. Contract: docs/plans/2026-12-09-field-office-close-screen-CONTRACT.md.
// shortcut: these RPCs are not in the generated Database types yet; switch to typed rpc calls once
// src/types/supabase.ts is regenerated from staging.
import { useCallback, useEffect, useRef, useState } from 'react';
import { ClipboardCheck } from 'lucide-react';
import Badge from '../ui/Badge';
import Button from '../ui/Button';
import ConfirmModal from '../ui/ConfirmModal';
import Input from '../ui/Input';
import Modal from '../ui/Modal';
import ReasonModal from '../ui/ReasonModal';
import Select from '../ui/Select';
import { useToast } from '../ui/Toast';
import { assertRpcResult, supabaseUntyped } from '../../lib/db';
import { PassActions, PassCard } from './FieldWorkPassCard';
import { acres, clock, day, fieldWorkErrorMessage, lookAlikeDifferences, passRecordFacts, suggestedClosureAcres, passWhere, type Names, type FieldJobWork, type FieldWorkField, type FieldWorkPass } from './fieldWorkReviewModel';
import { generateIdempotencyKey } from '../../lib/idempotency';
import { distinctLabels, readFieldTags, readFieldWorkDetails, type FieldWorkDetails } from './fieldWorkDetails';

interface Person { id: string; full_name?: string | null }
interface Rig { id: string; vehicle_name?: string | null }

interface FieldWorkReviewProps {
  jobId: string;
  actorId: string;
  applicators: Person[];
  vehicles: Rig[];
  /** The database lets an admin, the job's creator, or whoever entered a pass remove it; anyone else is refused. */
  isAdmin: boolean;
  /** The job form has unsaved edits: close works from saved data, so it waits until they are saved or discarded. */
  hasUnsavedEdits: boolean;
  /** The customer the page shows; close files the legal records under the saved customer, so they must match. */
  shownCustomerId: string;
  /** Called after the job is closed or ended unsprayed, so the page reloads its status. */
  onJobClosed: () => void;
}

type Pending =
  | { kind: 'remove'; pass: FieldWorkPass }
  | { kind: 'link'; pass: FieldWorkPass }
  | { kind: 'closure'; field: FieldWorkField }
  | { kind: 'close'; seen: string }
  | { kind: 'unsprayed' };

type Ok = { success?: boolean };
/** Sends one write: `call` runs the RPC with the retry key and returns its checked result. */
type Send = (rpc: string, call: (key: string) => Promise<Ok>, scope: unknown[], done: string) => Promise<boolean>;
/** Each call site checks its own reply (assertRpcResult) so the repo's RPC scan can match call and check. */
const replyOf = ({ error }: { error: { message: string } | null }) => { if (error) throw error; };

/** Reads the job's work (and creator) and sends writes; every write reloads, so the panel shows the database's state. */
function useFieldWork(jobId: string, actorId: string) {
  const { toast } = useToast();
  const [work, setWork] = useState<FieldJobWork | null>(null);
  const [createdBy, setCreatedBy] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // null = the tank and field details could not load; the panel then refuses decisions that need them.
  const [details, setDetails] = useState<FieldWorkDetails | null>(null);
  const current = useRef<FieldJobWork | null>(null);

  // One retry key per operation and payload, kept until a confirmed success: a double click or a lost reply replays the
  // same request, and a changed payload (or a pass's new entry_version after a reload) is a new request.
  const keys = useRef(new Map<string, string>());

  // Only the newest read may set the panel, so a slow earlier reply cannot undo a later one.
  const latestLoad = useRef(0);
  const load = useCallback(async (): Promise<FieldJobWork | null> => {
    const mine = ++latestLoad.current;
    try {
      const creatorRead = supabaseUntyped.from('jobs').select('created_by').eq('id', jobId).maybeSingle();
      const { data, error } = await supabaseUntyped.rpc('get_field_job_work', { p_job_id: jobId });
      const creator = await creatorRead;
      if (mine !== latestLoad.current) return null;
      // Only batch jobs have field passes; the reader refuses every other job, which simply has no panel.
      if (error && /^FIELD_WORK_BATCH_ONLY(?::|$)/.test(String(error.message))) {
        setWork(null);
        setLoadError(null);
        return null;
      }
      if (error) throw error;
      const fresh = assertRpcResult<FieldJobWork>(data, 'get_field_job_work');
      let more: FieldWorkDetails | null = null;
      try { more = await readFieldWorkDetails(jobId, fresh); } catch { more = null; }
      if (mine !== latestLoad.current) return null;
      setDetails(more);
      current.current = fresh;
      // A failed creator read only hides Remove on other people's passes; the database decides on submit either way.
      setCreatedBy(creator.error ? null : (creator.data as { created_by: string | null } | null)?.created_by ?? null);
      setWork(fresh);
      setLoadError(null);
      return fresh;
    } catch (thrown) {
      // A failed read replaces the whole panel with the error, so no stale button stays clickable.
      if (mine === latestLoad.current) setLoadError(fieldWorkErrorMessage(thrown));
      return null;
    }
  }, [jobId]);

  useEffect(() => { void load(); }, [load]);

  const send: Send = async (rpc, call, scope, done) => {
    const id = JSON.stringify(scope);
    let key = keys.current.get(id);
    if (!key) {
      key = generateIdempotencyKey(String(scope[0]), actorId);
      keys.current.set(id, key);
    }
    setBusy(true);
    let succeeded = false;
    try {
      if ((await call(key)).success !== true) throw new Error(`The change was not recorded (${rpc}). Reload the job and try again.`);
      // A confirmed success moves the job on; a key kept from an earlier lost reply would now replay a stale request.
      keys.current.clear();
      succeeded = true;
      toast('success', done);
    } catch (error) {
      toast('error', fieldWorkErrorMessage(error));
    } finally {
      await load();
      setBusy(false);
    }
    return succeeded;
  };

  // Refresh holds the buttons until the new read lands, so nothing is sent with a version the screen is replacing.
  const refresh = async () => {
    setBusy(true);
    try { await load(); } finally { setBusy(false); }
  };

  return { work, details, current, createdBy, loadError, busy, setBusy, load, refresh, send };
}

function FieldAcresTable({ fields, names, untold, open, busy, onCloseAcres }: {
  fields: FieldWorkField[]; names: (id: string | null, name: string) => string; untold: (id: string) => boolean;
  open: boolean; busy: boolean; onCloseAcres: (field: FieldWorkField) => void;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="min-w-full text-sm">
        <caption className="sr-only">Acres by field</caption>
        <thead>
          <tr className="text-left text-secondary border-b border-gray-200">
            <th scope="col" className="py-2 pr-3 font-medium">Field</th>
            <th scope="col" className="py-2 pr-3 font-medium text-right">Planned</th>
            <th scope="col" className="py-2 pr-3 font-medium text-right">Sprayed</th>
            <th scope="col" className="py-2 pr-3 font-medium text-right">Closed</th>
            <th scope="col" className="py-2 pr-3 font-medium text-right">Left</th>
            <th scope="col" className="py-2 pr-3 font-medium text-right">Crew says left</th>
            {open && <th scope="col" className="py-2 font-medium"><span className="sr-only">Actions</span></th>}
          </tr>
        </thead>
        <tbody>
          {fields.map((field) => (
            <tr key={field.field_id} className="border-b border-gray-100">
              <th scope="row" className="py-2 pr-3 font-medium text-nav-dark text-left">{names(field.field_id, field.field_name)}</th>
              <td className="py-2 pr-3 text-right tabular-nums">{acres(field.planned_acres)}</td>
              <td className="py-2 pr-3 text-right tabular-nums">{acres(field.sprayed_acres)}</td>
              <td className="py-2 pr-3 text-right tabular-nums">{acres(field.closed_acres)}</td>
              <td className="py-2 pr-3 text-right tabular-nums">{acres(field.acres_left)}</td>
              <td className="py-2 pr-3 text-right tabular-nums">{field.reported_acres_left > 0 ? acres(field.reported_acres_left) : '-'}</td>
              {open && (
                <td className="py-2 text-right">
                  {untold(field.field_id) && <span className="text-nav-dark">Same name as another field: Refresh to tell them apart</span>}
                  {!untold(field.field_id) && (field.acres_left > 0 || field.reported_acres_left > 0 || field.closed_acres > 0) && (
                    <Button size="sm" variant="secondary" disabled={busy} aria-label={`Close remaining acres on ${names(field.field_id, field.field_name)}`} onClick={() => onCloseAcres(field)}>
                      {field.closed_acres > 0 ? 'Change closed acres' : 'Close acres'}
                    </Button>
                  )}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PanelHeader({ work, open, busy, onRefresh }: { work: FieldJobWork; open: boolean; busy: boolean; onRefresh: () => void }) {
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="field-work-review-heading" className="font-heading text-lg font-semibold text-nav-dark flex items-center gap-2">
          <ClipboardCheck className="w-5 h-5 text-crx-green" aria-hidden="true" />
          Field work review
        </h3>
        <span className="flex items-center gap-2">
          {!open
            ? <Badge variant={work.status === 'cancelled' ? 'default' : 'success'}>{closedLabel(work)}</Badge>
            : work.ready_for_review ? <Badge variant="info">Ready for review</Badge> : <Badge variant="default">Crew still working</Badge>}
          <Button size="sm" variant="ghost" disabled={busy} onClick={onRefresh}>Refresh</Button>
        </span>
      </div>
      <p className="text-sm text-secondary">
        Planned {acres(work.planned_acres)} · sprayed {acres(work.applied_acres)} (removed passes not counted).
      </p>
    </>
  );
}

function PassList({ passes, details, names, untold, open, busy, canRemove, who, rig, onReview, onPending }: {
  passes: FieldWorkPass[]; details: FieldWorkDetails | null; names: Names; untold: (id: string) => boolean; open: boolean; busy: boolean;
  canRemove: (pass: FieldWorkPass) => boolean; who: (pass: FieldWorkPass) => string; rig: (pass: FieldWorkPass) => string | null;
  onReview: (pass: FieldWorkPass, decision: 'kept' | 'clear', message: string) => void; onPending: (pending: Pending) => void;
}) {
  const record = (pass: FieldWorkPass) => passRecordFacts(pass, details?.crew?.get(pass.record_id), details?.productNames);
  // Everything a look-alike pass can differ in, under the words the card uses for it.
  const passFacts = (pass: FieldWorkPass): Record<string, string> => ({
    'times': [clock(pass.start_at), clock(pass.end_at)].join('–'),
    'acres': acres(pass.applied_acres),
    'entry': pass.entry_source ?? '',
    'tank corrections': pass.segments.some((s) => s.changed) ? 'corrected' : '',
    'acres left': `${pass.field.acres_left ?? 0}:${pass.field.resume_note ?? ''}`,
    'applicator': who(pass),
    'rig': rig(pass) ?? '',
    // The saved rate itself: the shown text rounds, and a rounded match can still file a different volume (Sol r3).
    'gallons per acre': String(details?.rates.get(pass.record_id)),
    'tanks': pass.segments.map((s) => `${s.load_id}:${s.applied_acres}`).sort().join(','),
    'weather': record(pass).weather,
    // The members filed and the names filed: same-named members of two crews (Sol r1), or one member renamed (Sol r3).
    'crew': `${[...(pass.crew_member_ids ?? [])].sort().join(',')}|${record(pass).crew}`,
    'restricted-use answers': record(pass).answers,
    'note': pass.notes ?? '',
  });
  const reviewStatus = (pass: FieldWorkPass) => {
    if (!details?.crew || !details.rates.has(pass.record_id)) return 'missing';
    const mixes = pass.segments.map((s) => details.tanks.get(s.load_id)?.mix ?? 'missing');
    if (mixes.includes('missing')) return 'missing';
    return mixes.includes('tooLong') ? 'tooLong' : 'complete';
  };
  const facts = (pass: FieldWorkPass) => {
    const status = reviewStatus(pass);
    return status === 'complete' ? passFacts(pass) : status;
  };
  return (
    <div className="space-y-2">
      <h4 className="font-medium text-nav-dark">Passes ({passes.length})</h4>
      {passes.length === 0 && <p className="text-sm text-secondary">No passes logged yet.</p>}
      <ul className="space-y-2">
        {passes.map((pass, index) => {
          const comparison = pass.duplicate ? lookAlikeDifferences(pass, passes, facts) : null;
          return (
            <PassCard key={pass.record_id} pass={pass} where={passWhere(pass, names)} number={index + 1} who={who(pass)} rig={rig(pass)}
              tanks={details?.tanks ?? null} rate={details?.rates.get(pass.record_id)}
              record={record(pass)} differences={Array.isArray(comparison) ? comparison : null}
              actions={open && (
                <PassActions pass={pass} label={`${passWhere(pass, names)}, ${day(pass.spray_date)}${pass.start_at ? ` ${clock(pass.start_at)}` : ''}, pass ${index + 1}`} busy={busy}
                  canRemove={canRemove(pass)} tanksKnown={Array.isArray(comparison)} historyTooLong={comparison === 'tooLong'}
                  fieldKnown={!pass.field.field_id || !untold(pass.field.field_id)}
                  onReview={(decision, message) => onReview(pass, decision, message)}
                  onRemove={() => onPending({ kind: 'remove', pass })}
                  onLink={() => onPending({ kind: 'link', pass })} />
              )} />
          );
        })}
      </ul>
    </div>
  );
}

function ClosureDialog({ jobId, field, busy, send, names, onClose }: {
  jobId: string; field: FieldWorkField | null; busy: boolean; send: Send; names: Names; onClose: () => void;
}) {
  const [value, setValue] = useState('');
  const [reason, setReason] = useState('');
  useEffect(() => {
    if (field) { setValue(String(suggestedClosureAcres(field))); setReason(''); }
  }, [field]);
  const amount = Number(value);
  const valid = value.trim() !== '' && Number.isFinite(amount) && amount >= 0 && reason.trim() !== '';
  const save = () => {
    if (!field) return;
    const why = reason.trim();
    void send('close_field_remaining_acres', async (key) => { const r = await supabaseUntyped.rpc('close_field_remaining_acres',
      { p_job_id: jobId, p_field_id: field.field_id, p_acres: amount, p_reason: why, p_idempotency_key: key }); replyOf(r); return assertRpcResult<Ok>(r.data, 'close_field_remaining_acres'); },
      ['close_field_remaining_acres', jobId, field.field_id, amount, why], 'Acres closed.').then((ok) => { if (ok) onClose(); });
  };
  return (
    <Modal open={field !== null} onClose={() => { if (!busy) onClose(); }} closeDisabled={busy}
      title={field ? `Close acres on ${names(field.field_id, field.field_name)}` : 'Close acres'}
      footer={(
        <div className="flex justify-end gap-2">
          <Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button disabled={busy || !valid} loading={busy} onClick={save}>Save</Button>
        </div>
      )}>
      <div className="space-y-3">
        <p className="text-sm text-secondary">
          Total acres on this field the crew will not spray on this job{field ? ` (now ${acres(field.closed_acres)} closed)` : ''}.
          {' '}What you enter replaces that total; 0 reopens them.
        </p>
        <Input label="Acres to close" type="number" inputMode="decimal" min={0} step="any" value={value} disabled={busy} onChange={(e) => setValue(e.target.value)} />
        <Input label="Reason" disabled={busy} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Required" />
      </div>
    </Modal>
  );
}

interface Choice { id: string; name: string; kind: string }

function LinkDialog({ jobId, pass, plannedFields, busy, hasUnsavedEdits, send, onClose }: {
  jobId: string; pass: FieldWorkPass | null; plannedFields: FieldWorkField[]; busy: boolean; hasUnsavedEdits: boolean; send: Send; onClose: () => void;
}) {
  const { toast } = useToast();
  const [fieldId, setFieldId] = useState('');
  const [extras, setExtras] = useState<Choice[]>([]);
  // Farm / FSA tags tell same-named fields apart; a field that still cannot be told apart is not offered.
  const [tags, setTags] = useState<Map<string, string>>(new Map());
  // Link waits for both reads: a provisional list can make a shared field name look unique.
  const [loaded, setLoaded] = useState(false);
  // A failed extra-field read keeps Link off: a missing same-named extra would make a planned name look unique.
  const [extrasFailed, setExtrasFailed] = useState(false);
  // A failed farm / FSA read keeps Link off too: without the tags no field's identity is proven (Luna r1).
  const [tagsFailed, setTagsFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // The ids only, so a reload of the same fields (after a refused save) keeps the chosen field.
  const plannedKey = plannedFields.map((f) => f.field_id).join(',');
  useEffect(() => {
    if (!pass) return;
    let cancelled = false;
    setFieldId('');
    setExtras([]);
    setTags(new Map());
    setLoaded(false);
    setExtrasFailed(false);
    setTagsFailed(false);
    const planned = plannedKey ? plannedKey.split(',') : [];
    void (async () => {
      let rows: { field_id: string; field_name: string; acres: number }[] = [];
      try {
        const { data, error } = await supabaseUntyped.rpc('get_field_extra_field_choices', { p_job_id: jobId });
        if (error) throw error;
        rows = assertRpcResult<{ field_id: string; field_name: string; acres: number }[] | null>(data, 'get_field_extra_field_choices') ?? [];
        if (!cancelled) setExtras(rows.map((f) => ({ id: f.field_id, name: f.field_name, kind: `extra, ${acres(f.acres)}` })));
      } catch (error) {
        if (!cancelled) {
          toast('error', `Extra fields could not load: ${fieldWorkErrorMessage(error)}.`);
          setExtrasFailed(true);
        }
        return;
      }
      try {
        const read = await readFieldTags([...planned, ...rows.map((f) => f.field_id)]);
        if (!cancelled) setTags(read);
      } catch {
        if (!cancelled) setTagsFailed(true);
        return;
      }
      if (!cancelled) setLoaded(true);
    })();
    return () => { cancelled = true; };
  }, [jobId, pass, plannedKey, toast, attempt]);
  const all: Choice[] = [
    ...plannedFields.filter((f) => f.planned_acres > 0).map((f) => ({ id: f.field_id, name: f.field_name, kind: `planned, ${acres(f.planned_acres)}` })),
    ...extras,
  ];
  // Same-named fields are told apart by farm, FSA number, county or the field's whole acres (#3430). Planned-or-extra and
  // a job's planned acres are not a field's identity, so fields alike in all of those stay withheld (Sol r1, r2).
  const told = distinctLabels(all, tags);
  // Every choice shows its farm / FSA tag: the field the crew sprayed may be missing from this list, so a unique name proves nothing.
  const choices = all.filter((c) => told.get(c.id)).map((c) => ({ value: c.id, label: `${[c.name, tags.get(c.id)].filter(Boolean).join(' · ')} (${c.kind})` }));
  const hidden = all.length - choices.length;
  const link = () => {
    if (!pass) return;
    void send('link_field_work_pass_field', async (key) => { const r = await supabaseUntyped.rpc('link_field_work_pass_field',
      { p_record_id: pass.record_id, p_field_id: fieldId, p_expected_version: pass.entry_version, p_idempotency_key: key }); replyOf(r); return assertRpcResult<Ok>(r.data, 'link_field_work_pass_field'); },
      ['link_field_work_pass_field', pass.record_id, pass.entry_version, fieldId], 'Pass linked.').then((ok) => { if (ok) onClose(); });
  };
  return (
    <Modal open={pass !== null} onClose={() => { if (!busy) onClose(); }} closeDisabled={busy} title="Link this pass to a field"
      footer={(
        <div className="flex justify-end gap-2">
          <Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button disabled={busy || hasUnsavedEdits || !loaded || !choices.some((c) => c.value === fieldId)} loading={busy || (!loaded && !extrasFailed && !tagsFailed)} onClick={link}>Link</Button>
        </div>
      )}>
      <div className="space-y-3">
        {pass && (
          <p className="text-sm text-secondary">
            Pass on {day(pass.spray_date)}, {acres(pass.applied_acres)}. Crew note: {pass.field.extra_field_note ?? 'none'}.
            {' '}Once linked, the pass cannot be moved to another field here. Only this job's planned fields and the extra fields the crew could pick are listed:
            {' '}check the farm and FSA numbers, and if the field the crew sprayed is not listed, do not link it.
          </p>
        )}
        {hidden > 0 && (
          <p className="text-sm text-nav-dark">
            {hidden} field{hidden === 1 ? '' : 's'} share a name and could not be told apart, so {hidden === 1 ? 'it is' : 'they are'} not listed. Close and try again.
          </p>
        )}
        {/* Linking an extra field picks its payer from the saved customer, so an unsaved customer change would be lost on it. */}
        {hasUnsavedEdits && <p className="text-sm text-nav-dark">Save or discard your job edits before linking: the link uses the saved job's customer.</p>}
        {(extrasFailed || tagsFailed) && (
          <p role="alert" className="text-sm text-red-700">
            {extrasFailed ? 'The extra fields' : 'The farm and FSA numbers'} could not load, so Link stays off until they do.{' '}
            <button type="button" className="underline" onClick={() => setAttempt((n) => n + 1)}>Try again</button>
          </p>
        )}
        <Select label="Field" disabled={busy} value={fieldId} onChange={(e) => setFieldId(e.target.value)} options={choices} placeholder="Choose a field" />
      </div>
    </Modal>
  );
}

function CloseActions({ work, busy, hasUnsavedEdits, jobHasLoad, onUnsprayed, onClose }: {
  work: FieldJobWork; busy: boolean; hasUnsavedEdits: boolean; jobHasLoad: boolean; onUnsprayed: () => void; onClose: () => void;
}) {
  return (
    <div className="space-y-3">
      {work.close_blockers.length > 0 && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm">
          <p className="font-medium text-nav-dark">Before this job can close:</p>
          <ul className="mt-1 list-disc pl-5 text-nav-dark">
            {work.close_blockers.map((blocker) => <li key={blocker}>{blocker}</li>)}
          </ul>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {/* The database refuses End unsprayed until a tank is confirmed for the job. */}
        {work.applied_acres <= 0 && jobHasLoad && (
          <Button variant="secondary" disabled={busy || hasUnsavedEdits} onClick={onUnsprayed}>End unsprayed</Button>
        )}
        <Button disabled={busy || hasUnsavedEdits || work.close_blockers.length > 0} onClick={onClose}>Close job</Button>
      </div>
      {hasUnsavedEdits && <p className="text-sm text-nav-dark">Save or discard your job edits before closing: close works from the saved job.</p>}
    </div>
  );
}

const closeMessage = (work: FieldJobWork) => {
  const filed = work.passes.filter((p) => p.review_decision !== 'removed' && Number(p.applied_acres) > 0).length;
  return `This writes the legal spray record for each active pass (${filed} passes, ${acres(work.applied_acres)} sprayed) and marks the job completed. `
    + `Passes cannot be changed after this. ${work.ready_for_review ? 'The crew marked this job done.' : 'The crew has not marked this job done.'} `
    + 'Stock was already taken when the tanks were mixed; closing takes none.';
};

/**
 * Distinct labels over every field on screen: the acreage rows plus fields named only by a pass (a removed pass on an
 * off-plan field drops out of the rows but still shows).
 */
function fieldLabelsFor(work: FieldJobWork, details: FieldWorkDetails | null) {
  const seen = new Map<string, string>();
  for (const f of work.fields) seen.set(f.field_id, f.field_name);
  for (const p of work.passes) if (p.field.field_id && p.field.field_name !== null && !seen.has(p.field.field_id)) seen.set(p.field.field_id, p.field.field_name);
  return distinctLabels([...seen].map(([id, name]) => ({ id, name })), details?.fieldTags ?? new Map());
}

/** What the close confirmation was shown for: a pass added, changed or decided since withdraws it. */
const workSeen = (work: FieldJobWork) => JSON.stringify([work.applied_acres, work.passes
  .map((p) => [p.record_id, p.entry_version, p.review_decision, p.segments.map((s) => [s.load_id, s.current_revision_id ?? null, s.applied_acres])])
  .sort((a, b) => String(a[0]).localeCompare(String(b[0])))]);

// Only completed means closed here; an ended-unsprayed job is completed with no sprayed acres.
function closedLabel(work: FieldJobWork): string {
  if (work.status === 'completed') return work.applied_acres > 0 ? 'Closed' : 'Closed · nothing sprayed';
  if (work.status === 'cancelled') return 'Cancelled';
  if (work.status === 'invoiced') return 'Invoiced';
  return work.status;
}

export default function FieldWorkReview({ jobId, actorId, applicators, vehicles, isAdmin, hasUnsavedEdits, shownCustomerId, onJobClosed }: FieldWorkReviewProps) {
  const { toast } = useToast();
  const { work, details, current, createdBy, loadError, busy, setBusy, load, refresh, send } = useFieldWork(jobId, actorId);
  const [pending, setPending] = useState<Pending | null>(null);
  const done = () => setPending(null);
  // A job edit withdraws an open Close or End unsprayed for good; it must not come back once the edit is saved.
  useEffect(() => {
    if (hasUnsavedEdits) setPending((p) => (p?.kind === 'close' || p?.kind === 'unsprayed' ? null : p));
  }, [hasUnsavedEdits]);
  // A pass that changed (or vanished) since its Remove or Link dialog opened withdraws it: resending the old version only fails.
  useEffect(() => {
    if (!work) return;
    setPending((p) => {
      if (p?.kind !== 'remove' && p?.kind !== 'link') return p;
      const now = work.passes.find((x) => x.record_id === p.pass.record_id);
      return now && now.entry_version === p.pass.entry_version ? p : null;
    });
  }, [work]);

  /** Close re-reads first, so the confirmation describes the work as it is now, not as the page first loaded it. */
  const openClose = async () => {
    setBusy(true);
    const fresh = await load();
    setBusy(false);
    if (fresh && fresh.close_blockers.length === 0 && (fresh.status === 'scheduled' || fresh.status === 'in_progress')) setPending({ kind: 'close', seen: workSeen(fresh) });
  };
  /** close_field_job takes no version, so re-read and refuse if the passes moved since the confirmation was shown. */
  // Busy stays on through the re-checks so Cancel cannot be pressed while the close still goes ahead.
  const confirmClose = async (seen: string) => {
    setBusy(true);
    const fresh = await load();
    if (!fresh || workSeen(fresh) !== seen || fresh.close_blockers.length > 0) {
      setBusy(false);
      done();
      if (fresh) toast('error', 'The passes changed while the confirmation was open. Review them and press Close job again.');
      return;
    }
    // close_field_job files under the job's saved customer: refuse if that is not the customer this page shows.
    const saved = await supabaseUntyped.from('jobs').select('customer_id').eq('id', jobId).maybeSingle();
    const savedCustomer = (saved.data as { customer_id: string | null } | null)?.customer_id ?? null;
    if (saved.error || savedCustomer !== shownCustomerId) {
      setBusy(false);
      done();
      toast('error', saved.error
        ? 'The job could not be re-checked before closing. Try again.'
        : "This job's customer was changed by someone else. The page is reloading; review it and press Close job again.");
      if (!saved.error) onJobClosed();
      return;
    }
    await finish('close_field_job', async (key) => { const r = await supabaseUntyped.rpc('close_field_job', { p_job_id: jobId, p_idempotency_key: key }); replyOf(r); return assertRpcResult<Ok>(r.data, 'close_field_job'); }, ['close_field_job', jobId], 'Job closed. Spray records written.');
  };
  const review = (pass: FieldWorkPass, decision: 'kept' | 'removed' | 'clear', reason: string | null, message: string) =>
    send('review_field_work_pass', async (key) => { const r = await supabaseUntyped.rpc('review_field_work_pass',
      { p_record_id: pass.record_id, p_decision: decision, p_reason: reason, p_expected_version: pass.entry_version, p_idempotency_key: key }); replyOf(r); return assertRpcResult<Ok>(r.data, 'review_field_work_pass'); },
      // A refused Remove keeps its dialog and the typed reason.
      ['review_field_work_pass', pass.record_id, pass.entry_version, decision, reason], message).then((ok) => { if (ok || decision !== 'removed') done(); });
  const finish = (rpc: string, call: (key: string) => Promise<Ok>, scope: unknown[], message: string) =>
    // A lost reply on a write that did commit still leaves the job closed: tell the page whenever the re-read says so.
    send(rpc, call, scope, message).then((ok) => {
      done();
      const now = current.current;
      if (ok || (now && now.status !== 'scheduled' && now.status !== 'in_progress')) onJobClosed();
    });

  if (loadError) {
    return (
      <div role="alert" className="text-sm text-red-700 py-2">
        Field work could not load: {loadError}{' '}
        <button type="button" className="underline" onClick={() => { void load(); }}>Try again</button>
      </div>
    );
  }
  if (!work) return null;

  const open = work.status === 'scheduled' || work.status === 'in_progress';
  const canRemoveAny = isAdmin || (createdBy !== null && createdBy === actorId);
  const personName = (id: string | null) => applicators.find((a) => a.id === id)?.full_name ?? 'Applicator not on the active list';
  const rigName = (id: string | null) => vehicles.find((v) => v.id === id)?.vehicle_name ?? null;
  const fieldLabels = fieldLabelsFor(work, details);
  const names = (id: string | null, name: string) => (id && fieldLabels.get(id)) || name;

  return (
    <section aria-labelledby="field-work-review-heading" className="space-y-4">
      <PanelHeader work={work} open={open} busy={busy} onRefresh={() => { void refresh(); }} />

      <FieldAcresTable fields={work.fields} names={names} untold={(id) => fieldLabels.get(id) === null} open={open} busy={busy} onCloseAcres={(field) => setPending({ kind: 'closure', field })} />

      <PassList passes={work.passes} details={details} names={names} untold={(id) => fieldLabels.get(id) === null} open={open} busy={busy}
        canRemove={(pass) => canRemoveAny || pass.created_by === actorId}
        who={(pass) => personName(pass.applicator_id)} rig={(pass) => rigName(pass.vehicle_id)}
        onReview={(pass, decision, message) => { void review(pass, decision, null, message); }}
        onPending={setPending} />

      {open && (
        <CloseActions work={work} busy={busy} hasUnsavedEdits={hasUnsavedEdits} jobHasLoad={details?.jobHasLoad ?? false}
          onUnsprayed={() => setPending({ kind: 'unsprayed' })} onClose={() => { void openClose(); }} />
      )}

      <ReasonModal
        open={pending?.kind === 'remove'}
        onClose={() => { if (!busy) done(); }}
        onConfirm={(reason) => { if (pending?.kind === 'remove') void review(pending.pass, 'removed', reason, 'Pass removed.'); }}
        title="Remove this pass?"
        message="Its acres stop counting toward the job. Nothing is deleted: Restore brings it back."
        confirmLabel="Remove pass"
        loading={busy}
      />
      {/* Unsaved job edits close these confirmations: both act on the saved job. */}
      <ReasonModal
        open={pending?.kind === 'unsprayed' && !hasUnsavedEdits}
        onClose={() => { if (!busy) done(); }}
        onConfirm={(reason) => { void finish('end_field_job_unsprayed', async (key) => { const r = await supabaseUntyped.rpc('end_field_job_unsprayed',
          { p_job_id: jobId, p_reason: reason, p_idempotency_key: key }); replyOf(r); return assertRpcResult<Ok>(r.data, 'end_field_job_unsprayed'); }, ['end_field_job_unsprayed', jobId, reason], 'Job ended unsprayed.'); }}
        title="End this job unsprayed?"
        message="The job is marked completed with no spray record. Loads, stock and leftovers stay as recorded. This cannot be undone here."
        confirmLabel="End unsprayed"
        variant="warning"
        loading={busy}
      />
      <ConfirmModal
        open={pending?.kind === 'close' && !hasUnsavedEdits}
        onClose={() => { if (!busy) done(); }}
        onConfirm={() => { if (pending?.kind === 'close') void confirmClose(pending.seen); }}
        title="Close this job?"
        message={closeMessage(work)}
        confirmLabel="Close job"
        variant="warning"
        loading={busy}
      />
      <ClosureDialog jobId={jobId} field={pending?.kind === 'closure' ? pending.field : null} busy={busy} send={send} names={names} onClose={done} />
      <LinkDialog jobId={jobId} pass={pending?.kind === 'link' ? pending.pass : null} plannedFields={work.fields} busy={busy} hasUnsavedEdits={hasUnsavedEdits} send={send} onClose={done} />
    </section>
  );
}
