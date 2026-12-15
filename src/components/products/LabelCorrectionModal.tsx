import { useEffect, useRef, useState } from 'react';
import Button from '../ui/Button';
import Input from '../ui/Input';
import Select from '../ui/Select';
import Modal from '../ui/Modal';
import { LoadFailedState } from '../ui/EmptyState';
import { useToast } from '../ui/Toast';
import { sanitizeError } from '../../lib/db';
import { Sentry } from '../../lib/sentry';
import {
  SOURCE_LABEL, epaNumbersOf, fetchParentChemistry, ingredientLine, pendingSaves, previewLabelCorrection, startChemistrySave,
  strengthText, type LabelCorrection,
} from '../../lib/productChemistry';
import { IngredientSearch } from './IngredientPicker';
import { ChemistryLists, PendingSavesNotice } from './ChemistryParts';
import { ReasonField } from './ProductParentPanel';
import { BASIS_OPTIONS, amountOf, errorOf, ingredientIdentity, previewRefusalText, reportSaveError, unitOptions, type SaveOutcome } from './chemistryFormHelpers';
import type {
  ActiveIngredientSummary, ChemistryStrengthBasis, ChemistryStrengthUnit, LabelCorrectionPreview, ParentChemistry, ParentChemistryIngredientRow,
} from '../../types';

interface RowDraft { on: boolean; form: ActiveIngredientSummary | null; amount: string; unit: ChemistryStrengthUnit; basis: ChemistryStrengthBasis }

const draftFrom = (row: ParentChemistryIngredientRow): RowDraft => ({
  on: false, form: null, amount: '', unit: row.strength_unit, basis: row.strength_basis,
});
// The chemical a record belongs to: its acid, or itself (the server makes the final check).
const chemicalOf = (id: string, canonical: string | null) => canonical ?? id;

function buildCorrections(rows: ParentChemistryIngredientRow[], drafts: Record<string, RowDraft>): { corrections: LabelCorrection[]; problem: string | null } {
  const corrections: LabelCorrection[] = [];
  for (const row of rows) {
    const draft = drafts[row.row_id];
    if (!draft?.on) continue;
    const printed = draft.amount.trim();
    if (!/^(?:[0-9]+|[0-9]*[.][0-9]{1,10})$/.test(printed)) {
      return { corrections, problem: `Enter the printed strength of ${row.name} with up to 10 decimal places.` };
    }
    const value = amountOf(printed, false, draft.unit === 'pct_ww' ? 100 : 20, `strength of ${row.name}`);
    if (typeof value === 'string' || value === null) return { corrections, problem: value ?? `Enter the strength of ${row.name}.` };
    corrections.push({ row_id: row.row_id, ingredient_id: draft.form?.id ?? row.ingredient_id, strength_value: value,
      printed_strength: printed, strength_unit: draft.unit, strength_basis: draft.basis });
  }
  return { corrections, problem: corrections.length === 0 ? 'Tick the rows to verify or correct from the label.' : null };
}

/** The draft's corrections, its first problem, and the key a preview must match (the draft, number and link). */
function draftOf(chem: ParentChemistry, drafts: Record<string, RowDraft>, registration: string, labelUrl: string) {
  const { corrections, problem: rowProblem } = buildCorrections(chem.chemistry.ingredients, drafts);
  const url = labelUrl.trim();
  const reg = registration.trim();
  const problem = rowProblem ?? (reg === '' ? 'Enter the EPA number this label is for.'
    : !/^https?:\/\/[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+(:\d+)?([/?#]\S*)?$/.test(url) ? 'Paste the link to this product’s label (http or https).' : null);
  return { corrections, problem, url, reg, draftKey: JSON.stringify([corrections, reg, url]) };
}

const saveAllowed = (shown: LabelCorrectionPreview | null): shown is LabelCorrectionPreview =>
  shown !== null && shown.refusal === null && shown.preview_fingerprint !== null;

function RowCard({ row, draft, form, busy, patch }: {
  row: ParentChemistryIngredientRow; draft: RowDraft; form: string; busy: boolean; patch: (patch: Partial<RowDraft>) => void;
}) {
  const { toast } = useToast();
  return (
    <div className="space-y-2 rounded-lg border border-gray-200 p-3">
      <label className="flex min-h-11 items-center gap-2 text-sm font-medium text-nav-dark">
        <input type="checkbox" checked={draft.on} disabled={busy} onChange={(event) => patch({ on: event.target.checked })} />
        {ingredientIdentity(row)}
      </label>
      <div className="text-sm text-secondary">Now: {strengthText(row.strength_value, row.strength_unit, row.strength_basis, row.label_decimal_places)} · from {SOURCE_LABEL[row.source]}
        {row.label_decimal_places == null && ' · printed precision unverified'}
        {row.label_decimal_places != null && row.label_precision_current === false && ' · Recheck the current label before using these digits for close matches.'}
      </div>
      {draft.on && (
        <>
          {draft.form ? (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span>Form on the label: {ingredientLine(draft.form)}</span>
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => patch({ form: null })}>Keep {row.name}</Button>
            </div>
          ) : (
            <IngredientSearch id={`label-form-${row.row_id}`} label={`Form on the label (leave empty to keep ${row.name})`} excludeIds={[row.ingredient_id]}
              disabled={busy}
              onPick={(pick) => {
                if (chemicalOf(pick.id, pick.canonical_ingredient_id) !== chemicalOf(row.ingredient_id, row.canonical_ingredient_id)) {
                  toast('error', `${pick.name} is not a form of the same chemical as ${row.name}. Only the EPA lookup changes which chemicals a product has.`);
                } else patch({ form: pick });
              }} />
          )}
          <div className="grid gap-2 sm:grid-cols-3">
            <Input id={`label-amount-${row.row_id}`} label="Strength on the label" inputMode="decimal" maxLength={20} value={draft.amount} disabled={busy}
              onChange={(event) => patch({ amount: event.target.value })} />
            <Select id={`label-unit-${row.row_id}`} label="Unit" value={draft.unit} disabled={busy} options={unitOptions(form)}
              onChange={(event) => patch({ unit: event.target.value as ChemistryStrengthUnit })} />
            <Select id={`label-basis-${row.row_id}`} label="Basis" value={draft.basis} disabled={busy} options={BASIS_OPTIONS}
              onChange={(event) => patch({ basis: event.target.value as ChemistryStrengthBasis })} />
          </div>
        </>
      )}
    </div>
  );
}

function LabelPreview({ shown }: { shown: LabelCorrectionPreview }) {
  return (
    <section className="space-y-2 rounded-lg border border-gray-200 p-3" aria-live="polite">
      <h4 className="font-medium text-nav-dark">Preview</h4>
      {shown.refusal ? (
        <p className="text-sm text-red-700" role="alert">This correction would be refused. {previewRefusalText(shown.refusal)}</p>
      ) : (
        <>
          <div className="grid gap-3 md:grid-cols-2">
            <div><p className="mb-1 text-sm font-medium">Now</p><ChemistryLists showPrecision values={shown.before} /></div>
            <div><p className="mb-1 text-sm font-medium">After</p>{shown.after && <ChemistryLists showPrecision values={shown.after} />}</div>
          </div>
          <p className="text-sm text-secondary">
            Every size changes — check each is this same formulation:{' '}
            {shown.sizes.map((size) => `${size.product_name}${size.epa_registration ? ` (EPA ${size.epa_registration})` : ''}${size.is_active ? '' : ' (inactive)'}`).join(', ') || 'no sizes'}.
          </p>
        </>
      )}
    </section>
  );
}

interface LabelCorrectionProps {
  parentId: string; profileId: string; onClose: () => void; onFinished: (outcome: SaveOutcome) => void;
}

/**
 * CMP2-10: on a product whose chemistry comes from EPA, an admin corrects ingredient rows from the product's own label
 * (form, basis, strength incl. lb/gal). The label link and a reason are required; a later EPA lookup shows the
 * difference and never overwrites it.
 */
export default function LabelCorrectionModal(props: LabelCorrectionProps) {
  return <LabelCorrectionForm key={props.parentId} {...props} />;
}

function LabelCorrectionForm({ parentId, profileId, onClose, onFinished }: LabelCorrectionProps) {
  const { toast } = useToast();
  const [chem, setChem] = useState<ParentChemistry | 'loading' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, RowDraft>>({});
  const [registration, setRegistration] = useState('');
  const [labelUrl, setLabelUrl] = useState('');
  const [reason, setReason] = useState('');
  const [preview, setPreview] = useState<{ forDraft: string; result: LabelCorrectionPreview } | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pendingTick, setPendingTick] = useState(0);
  const previewSeq = useRef(0);
  useEffect(() => () => { previewSeq.current += 1; }, []);

  useEffect(() => {
    let cancelled = false;
    previewSeq.current += 1;
    setPreviewing(false);
    fetchParentChemistry(parentId).then((loaded) => {
      if (cancelled) return;
      setChem(loaded);
      setDrafts(Object.fromEntries(loaded.chemistry.ingredients.map((row) => [row.row_id, draftFrom(row)])));
      const numbers = epaNumbersOf(loaded.epa_refusal);
      setRegistration((current) => (numbers.includes(current) ? current : numbers.length === 1 ? numbers[0] : ''));
      setPreview(null);
    }).catch((error: unknown) => {
      Sentry.captureException(errorOf(error), { extra: { context: 'get_parent_chemistry_label_correction' } });
      if (!cancelled) setChem('failed');
    });
    return () => { cancelled = true; };
  }, [parentId, attempt]);

  if (chem === 'loading' || chem === 'failed') {
    return (
      <Modal open onClose={onClose} title="Correct from label">
        {chem === 'loading' ? <p className="text-sm text-secondary" role="status">Loading chemistry…</p>
          : <LoadFailedState title="Chemistry could not be loaded" onRetry={() => setAttempt((n) => n + 1)} />}
      </Modal>
    );
  }

  void pendingTick;
  const pending = pendingSaves(profileId, chem.parent_id);
  const numbers = epaNumbersOf(chem.epa_refusal);
  const { corrections, problem, url, reg, draftKey } = draftOf(chem, drafts, registration, labelUrl);
  const shown = !problem && preview?.forDraft === draftKey ? preview.result : null;
  const ready = !problem && pending.length === 0 && saveAllowed(shown) && reason.trim() !== '';
  const busy = saving || previewing;

  const runPreview = async () => {
    if (problem) return;
    const mine = ++previewSeq.current;
    setPreview(null);
    setPreviewing(true);
    try {
      const result = await previewLabelCorrection(chem.parent_id, corrections, reg, url);
      if (mine !== previewSeq.current) return;
      if (result.chemistry_version !== chem.chemistry_version) {
        toast('warning', 'This product’s chemistry changed since this form opened. It was reloaded; enter the correction again.');
        setAttempt((n) => n + 1);
        return;
      }
      setPreview({ forDraft: draftKey, result });
    } catch (error) {
      if (mine === previewSeq.current) toast('error', sanitizeError(error));
    } finally {
      if (mine === previewSeq.current) setPreviewing(false);
    }
  };

  const save = async () => {
    if (!ready || !shown || saving) return;
    setSaving(true);
    try {
      await startChemistrySave(profileId, chem.parent_id, 'correct_parent_chemistry_from_label', {
        p_parent_id: chem.parent_id, p_expected_chemistry_version: chem.chemistry_version, p_expected_preview_fingerprint: shown.preview_fingerprint,
        p_corrections: corrections, p_epa_registration: reg, p_label_url: url, p_reason: reason.trim(),
      }, `Label correction on ${chem.parent_name}`);
      toast('success', 'Label correction saved');
      onFinished('saved');
    } catch (error) {
      const outcome = reportSaveError(error, toast);
      if (outcome !== 'refused') onFinished(outcome);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open onClose={onClose} closeDisabled={saving} title={`Correct from label: ${chem.parent_name}`} size="large"
      footer={(
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button variant="secondary" onClick={() => void runPreview()} loading={previewing} disabled={problem !== null || saving}>Preview</Button>
          <Button onClick={() => void save()} loading={saving} disabled={!ready || previewing}>Save correction</Button>
        </>
      )}>
      <div className="space-y-4">
        <PendingSavesNotice records={pending} onSettled={(outcome) => { setPendingTick((n) => n + 1); if (outcome !== 'uncertain') setAttempt((n) => n + 1); }} />
        <p className="rounded-lg bg-gray-50 px-3 py-2 text-sm text-secondary">
          Re-enter each strength exactly as printed, including trailing zeros, even if the value is unchanged.
          A later EPA lookup shows any difference for review and never changes these rows.
        </p>
        <fieldset disabled={busy} className="grid gap-2 sm:grid-cols-2">
          <Input id="label-registration" label="EPA number on this label" maxLength={40} value={registration}
            onChange={(event) => setRegistration(event.target.value)} />
          <Input id="label-url" label="Label link (required)" inputMode="url" maxLength={1000} value={labelUrl} onChange={(event) => setLabelUrl(event.target.value)} />
        </fieldset>
        {numbers.length > 0 && <p className="text-xs text-secondary">This product’s EPA numbers include {numbers.join(', ')}.</p>}
        <div className="space-y-3">
          {chem.chemistry.ingredients.map((row) => drafts[row.row_id] && (
            <RowCard key={row.row_id} row={row} draft={drafts[row.row_id]} form={chem.product_form} busy={busy}
              patch={(patch) => setDrafts((current) => ({ ...current, [row.row_id]: { ...current[row.row_id], ...patch } }))} />
          ))}
          {chem.chemistry.ingredients.length === 0 && <p className="text-sm text-secondary">No ingredients are recorded to correct.</p>}
        </div>
        {problem && corrections.length + Number(reg !== '') + Number(url !== '') > 0 && <p className="text-sm text-amber-800" role="status">{problem}</p>}
        {shown && <LabelPreview shown={shown} />}
        {preview !== null && !shown && <p className="text-sm text-secondary">The correction changed since the preview. Preview again.</p>}
        <fieldset disabled={saving}>
          <ReasonField id="label-fix-reason" label="Reason" value={reason} onChange={setReason} />
        </fieldset>
      </div>
    </Modal>
  );
}
