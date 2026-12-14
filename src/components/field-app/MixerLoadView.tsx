import { useRef, useState } from 'react';
import { ClipboardList, PencilLine } from 'lucide-react';
import Badge from '../ui/Badge';
import Button from '../ui/Button';
import SectionCard from '../ui/SectionCard';
import MixerInputRows from './MixerInputRows';
import MixerLeftoverFields from './MixerLeftoverFields';
import { LEFTOVER_LABELS, currentInputs, draftFromInputs, needsPlan, draftProblems, leftoverGallons, leftoverProblem, toRequest, withPlannedProduct, type DraftInput } from './mixerLoadDraft';
import { loadRecipe, type Choice, type RecipeLine, type FieldLoad, type LeftoverDisposition, type LoadInputRequest } from './mixerTabletApi';
import { tankCode } from './tankCode';

interface MixerLoadViewProps {
  load: FieldLoad;
  products: Choice[];
  warehouses: Choice[];
  saving: boolean;
  onBack: () => void;
  onCorrect: (reason: string, inputs: LoadInputRequest[]) => void;
  onLeftover: (disposition: LeftoverDisposition, gallons: number) => void;
}

const FLAG_TEXT: Record<string, string> = {
  MIX_DIFFERS_FROM_RECIPE: 'Mix differs from the job recipe',
  SUBSTITUTE_REQUIRES_OFFICE_PRICE: 'Substitute needs an office price',
  SHORT_STOCK: 'Stock went short (below zero)',
  VENDOR_USED_FOR_ANOTHER_CUSTOMER: "Customer-supplied product used on another customer's job",
  UNIT_CONVERSION_MISSING: 'No unit conversion: no stock taken for a product',
  LEFTOVER_EXCEEDS_TANK: 'Leftover is more than the tank held',
  CARRIED_IN_PENDING: 'Took the carried leftover',
  CARRIED_IN_ALREADY_TAKEN: 'Carried leftover was already used by another load',
};

const flagText = (flag: string) => FLAG_TEXT[flag] ?? flag.toLowerCase().replaceAll('_', ' ');

/** One confirmed load: what is in it, its flags, and the two changes a mixer may make (correct, leftover). */
export default function MixerLoadView({ load, products, warehouses, saving, onBack, onCorrect, onLeftover }: MixerLoadViewProps) {
  const inputs = currentInputs(load);
  const [correcting, setCorrecting] = useState(false);
  const [rows, setRows] = useState<DraftInput[]>([]);
  const [reason, setReason] = useState('');
  const [leftover, setLeftover] = useState<LeftoverDisposition | ''>('');
  const [leftoverText, setLeftoverText] = useState('');
  const [tried, setTried] = useState<'correct' | 'leftover' | null>(null);
  // Rows wait for the plan, so a product picked meanwhile keeps its planned source (Sol r1 MED).
  const [planLoading, setPlanLoading] = useState(false);
  // A plan read that failed while a substitute row still needs it: saving waits for a read that works (mr-c).
  const [planReadFailed, setPlanReadFailed] = useState(false);
  // Only the newest opening of the correction may use its plan read (mr-b).
  const openSeq = useRef(0);
  const jobLabel = (jobId: string | null) => {
    const job = load.jobs.find((j) => j.job_id === jobId);
    return job ? `${job.job_number} · ${job.customer_name}` : 'Job';
  };
  const correctionProblems = [...(reason.trim() ? [] : ['Enter why the load is being corrected.']), ...draftProblems(rows, true)];
  const planFailed = planReadFailed && needsPlan(rows);
  const leftoverError = leftoverProblem(leftover, leftoverText);

  function readPlan() {
    const seq = ++openSeq.current;
    setPlanLoading(true);
    setPlanReadFailed(false);
    // A substitute's own line is not in the saved input; the plan names it, so picking the planned product again
    // restores the line and its source (Codex App P2). One job at a time: a load's job that has closed since is refused
    // (JOB_NOT_MIXABLE) without hiding the others' plans.
    Promise.all(load.jobs.map((job) => loadRecipe([job.job_id]).then((lines) => ({ lines, failed: false }), () => ({ lines: [] as RecipeLine[], failed: true }))))
      .then((perJob) => {
        if (seq !== openSeq.current) return;
        const lines = perJob.flatMap((job) => job.lines);
        setRows((current) => current.map((row) => withPlannedProduct(row, lines, warehouses)));
        setPlanReadFailed(perJob.some((job) => job.failed));
      })
      .finally(() => { if (seq === openSeq.current) setPlanLoading(false); });
  }

  function startCorrection() {
    setRows(draftFromInputs(inputs, warehouses));
    setReason('');
    setTried(null);
    setCorrecting(true);
    readPlan();
  }

  function cancelCorrection() {
    openSeq.current += 1;
    setPlanLoading(false);
    setPlanReadFailed(false);
    setCorrecting(false);
  }

  return (
    <div className="space-y-6">
      <SectionCard id="mixer-load-view" icon={<ClipboardList className="h-5 w-5" />} title={`${tankCode(load.load_id)} on ${load.vehicle_name}`}>
        <div className="space-y-3 p-4 text-base">
          <p className="font-semibold">Mark the tank “{tankCode(load.load_id)}” so the applicator picks this load.</p>
          <p>
            Mixed by {load.mixed_by_name} · {new Date(load.confirmed_at).toLocaleString()} · {load.finished_gallons} gal finished,{' '}
            {load.water_gallons} gal water{load.carried_in_gallons > 0 ? ` · ${load.carried_in_gallons} gal carried in` : ''}
          </p>
          <p>For {load.jobs.map((j) => `${j.job_number} (${j.customer_name}; ${j.field_names.join(', ') || 'no fields'})`).join('; ')}</p>
          <p>
            Leftover:{' '}
            {load.leftover_disposition
              ? `${LEFTOVER_LABELS[load.leftover_disposition]}${load.leftover_gallons ? `, ${load.leftover_gallons} gal` : ''}`
              : 'not recorded yet'}
          </p>
          {load.review_flags.length > 0 && (
            <div className="flex flex-wrap gap-2" aria-label="Flags for the office">
              {load.review_flags.map((flag) => <Badge key={flag} variant="warning" normalCase>{flagText(flag)}</Badge>)}
            </div>
          )}
          <ul className="divide-y divide-gray-100 rounded-xl border border-gray-200 bg-white">
            {inputs.map((input, index) => (
              <li key={`${input.product_id}-${index}`} className="flex flex-wrap justify-between gap-2 p-3">
                <span className="font-medium">
                  {input.product_name}
                  {input.substitute_for ? ' (substitute)' : ''}
                </span>
                <span className="tabular-nums">{input.amount} {input.unit} · {input.warehouse ?? 'warehouse not set'} · {input.source_label ?? 'CRX stock'}</span>
              </li>
            ))}
          </ul>
          {load.carried_in_mix.length > 0 && (
            <p className="text-sm text-gray-600">
              Carried-in mix (estimate): {load.carried_in_mix.map((m) => `${m.product_name} ${Math.round(m.amount * 100) / 100} ${m.unit}`).join(', ')}
            </p>
          )}
        </div>
      </SectionCard>

      {/* Shown until a leftover is recorded; the database takes one leftover per load revision. */}
      {!correcting && !load.leftover_disposition && (
        <section aria-labelledby="leftover-heading" className="space-y-3 rounded-xl border border-gray-200 bg-white p-4">
          <h2 id="leftover-heading" className="font-heading text-xl font-bold">Record leftover</h2>
          <MixerLeftoverFields legend="What happened to what was left in the tank?" disposition={leftover} gallons={leftoverText}
            onDisposition={setLeftover} onGallons={setLeftoverText} disabled={saving} />
          {tried === 'leftover' && leftoverError && <p role="alert" className="text-sm text-red-700">{leftoverError}</p>}
          <Button size="lg" loading={saving} onClick={() => {
            setTried('leftover');
            if (!leftover || leftoverError) return;
            onLeftover(leftover, leftoverGallons(leftover, leftoverText));
          }}>
            Save leftover
          </Button>
        </section>
      )}

      {correcting ? (
        <section aria-labelledby="correct-heading" className="space-y-4">
          <h2 id="correct-heading" className="font-heading text-xl font-bold">Correct this load</h2>
          <p className="text-sm text-gray-600">Fix what really went in. Set a product to 0 if it was never added. Stock is put back or taken to match.</p>
          <MixerInputRows rows={rows} onChange={setRows} products={products} warehouses={warehouses} jobLabel={jobLabel} disabled={saving || planLoading} allowAdd={false} />
          {planFailed && (
            <p role="alert" className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">
              The job plan could not be read, and a substitute below needs it. Try again before saving.{' '}
              <button type="button" className="font-semibold underline" onClick={readPlan}>Try again</button>
            </p>
          )}
          <label className="block text-sm font-medium text-secondary">
            Reason for the correction
            <textarea value={reason} onChange={(e) => setReason(e.target.value)} disabled={saving} rows={2}
              className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-base focus:border-crx-green focus:outline-none focus:ring-2 focus:ring-crx-green/20" />
          </label>
          {tried === 'correct' && correctionProblems.length > 0 && (
            <ul role="alert" className="list-disc space-y-1 rounded-lg border border-red-200 bg-red-50 p-3 pl-8 text-sm text-red-700">
              {correctionProblems.map((p) => <li key={p}>{p}</li>)}
            </ul>
          )}
          <div className="flex flex-wrap gap-3">
            <Button variant="secondary" size="lg" onClick={cancelCorrection} disabled={saving}>Cancel correction</Button>
            <Button size="lg" loading={saving} disabled={planLoading || planFailed} onClick={() => {
              setTried('correct');
              if (correctionProblems.length === 0) onCorrect(reason.trim(), toRequest(rows));
            }}>
              Save correction
            </Button>
          </div>
        </section>
      ) : (
        <div className="flex flex-wrap gap-3">
          <Button variant="secondary" size="lg" onClick={onBack} disabled={saving}>Back to jobs</Button>
          <Button variant="secondary" size="lg" icon={<PencilLine className="h-5 w-5" />} onClick={startCorrection} disabled={saving}>Correct load</Button>
        </div>
      )}
    </div>
  );
}
