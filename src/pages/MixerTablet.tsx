import { useRef, useState } from 'react';
import PageHeader from '../components/ui/PageHeader';
import PinnedAction from '../components/ui/PinnedAction';
import { LoadFailedState } from '../components/ui/EmptyState';
import { SkeletonCard } from '../components/ui/Skeleton';
import { useToast } from '../components/ui/Toast';
import { useAuth } from '../contexts/AuthContext';
import { useIdempotencyKey } from '../hooks/useIdempotencyKey';
import MixerJobList from '../components/field-app/MixerJobList';
import MixerLoadForm from '../components/field-app/MixerLoadForm';
import MixerLoadView from '../components/field-app/MixerLoadView';
import { needsPlan, planFingerprint, proposeRows, type DraftInput } from '../components/field-app/mixerLoadDraft';
import MixerJobLoadsModal from '../components/field-app/MixerJobLoadsModal';
import { tankConfirmKey, useUnsettledLoadId } from '../components/field-app/useUnsettledLoadId';
import { useMixerJobs } from '../components/field-app/useMixerJobs';
import {
  confirmLoad, correctLoad, loadFieldLoad, loadJobLoads, loadMixableJobs, loadRecipe,
  mixerErrorMessage, recordLeftover,
  type Choice, type ConfirmLoadRequest, type FieldLoad, type JobLoadSummary, type LeftoverDisposition, type LoadInputRequest, type MixableJob, type RecipeLine,
} from '../components/field-app/mixerTabletApi';

type View =
  | { kind: 'list' }
  | { kind: 'mix'; loadId: string; jobs: MixableJob[]; rows: DraftInput[]; recipe: RecipeLine[] | null; note: string | null }
  | { kind: 'load'; load: FieldLoad };

/**
 * Mixer tablet (field app slice 2): pick open jobs, confirm what went into the tank (stock leaves once, here),
 * correct a load with a reason, and record its leftover. The office uses the same screen to enter a load for a
 * job mixed without the tablet. Every rule is enforced by the field-load database functions; this screen only
 * shows their refusals in plain words. Hidden from the menus until field loading is switched on.
 */
export default function MixerTablet() {
  const { profile } = useAuth();
  const { toast } = useToast();
  const actor = profile?.id ?? 'signed-out';
  const correctKeys = useIdempotencyKey('correct_field_load', actor);
  const leftoverKeys = useIdempotencyKey('record_field_load_leftover', actor);
  const { jobs, choices, loading, loadFailed, selected, setSelected, refresh } = useMixerJobs();
  const [view, setView] = useState<View>({ kind: 'list' });
  const [saving, setSaving] = useState(false);
  const [jobLoads, setJobLoads] = useState<{ job: MixableJob; loads: JobLoadSummary[] } | null>(null);
  const [unsettledLoadId, setUnsettledLoadId] = useUnsettledLoadId(profile?.id);
  // Tanks whose confirm was already sent: a retry on a changed plan first asks whether that tank was saved (Luna MED, HIGH).
  const sentTanks = useRef(new Set<string>());

  function toggle(jobId: string) {
    setSelected((current) => (current.has(jobId)
      ? new Set([...current].filter((id) => id !== jobId))
      : new Set([...current, jobId])));
  }

  async function startMix() {
    if (!choices || saving) return;
    const ticked = jobs.filter((job) => selected.has(job.job_id));
    if (ticked.length === 0) return;
    setSaving(true);
    try {
      const picked = await readTicked(ticked);
      if (!picked) {
        toast('error', 'A ticked job is no longer open to mix. The list was refreshed; tick the jobs again.');
        void refresh();
        return;
      }
      const earlier = unsettledLoadId ? await showIfSaved(unsettledLoadId) : 'free';
      if (earlier === 'shown') return;
      const { rows, noPlan, changedPlan, recipe } = await proposeTank(picked, choices.warehouses);
      // A first load needs the plan (Luna r3 MED); every mixer can now read it, so an empty plan is the office's to fill.
      if (noPlan.length > 0) {
        toast('error', `${noPlan.join(', ')} ${noPlan.length === 1 ? 'has' : 'have'} no products planned yet. Ask the office to add them to the job before its first load.`);
        return;
      }
      const note = 'Enter what really went in the tank. The plan for the acres left is shown under each product.'
        + (changedPlan.length > 0 ? ` The office changed the plan for ${changedPlan.join(', ')} since the last tank, so this tank starts from the current plan: pick again any product you swapped last time, and check each warehouse.` : '');
      // The tank's id is kept on the tablet from now until the database confirms it (mt-b).
      // A saved tank that can no longer be opened is retired, so this tank gets a fresh id (Codex App P2).
      const tankId = earlier === 'free' && unsettledLoadId ? unsettledLoadId : crypto.randomUUID();
      setUnsettledLoadId(tankId);
      setView({ kind: 'mix', loadId: tankId, jobs: picked, rows, recipe, note });
    } catch (error) {
      toast('error', mixerErrorMessage(error, 'Could not load the job plans. Try again.'));
      // A ticked job the office closed drops off the list, so the other jobs can be mixed (Sol r1 MED).
      if (isJobNotMixable(error)) void refresh();
    } finally {
      setSaving(false);
    }
  }

  /** 'shown': saved and now on screen; 'free': never saved, so its id may be reused; 'retired': saved but not openable. Throws when unknown. */
  async function showIfSaved(loadId: string): Promise<'shown' | 'free' | 'retired'> {
    try {
      const load = await loadFieldLoad(loadId);
      setUnsettledLoadId(null);
      toast('info', 'Your earlier load was saved. Here it is; nothing was taken twice.');
      setView({ kind: 'load', load });
      void refresh();
      return 'shown';
    } catch (error) {
      const message = ((error as { message?: string } | null)?.message ?? '').trim();
      if (message.startsWith('FIELD_LOAD_NOT_FOUND')) return 'free';
      // Another field-load refusal means the tank exists but this login can no longer open it (for example, billed):
      // it was saved, so start a fresh tank instead of blocking every later one (Sol r2 MED).
      if (message.startsWith('FIELD_LOAD_') || message.startsWith('FIELD_JOB_')) {
        setUnsettledLoadId(null);
        toast('info', 'Your earlier tank was saved, but it can no longer be opened here. Ask the office to check it.');
        return 'retired';
      }
      throw error;
    }
  }

  async function openLoad(loadId: string) {
    setSaving(true);
    try {
      const load = await loadFieldLoad(loadId);
      setJobLoads(null);
      setView({ kind: 'load', load });
    } catch (error) {
      toast('error', mixerErrorMessage(error, 'Could not open that load.'));
    } finally {
      setSaving(false);
    }
  }

  async function listLoads(job: MixableJob) {
    setSaving(true);
    try {
      setJobLoads({ job, loads: await loadJobLoads(job.job_id) });
    } catch (error) {
      toast('error', mixerErrorMessage(error, 'Could not list the loads for this job.'));
    } finally {
      setSaving(false);
    }
  }

  async function confirm(request: ConfirmLoadRequest) {
    setSaving(true);
    try {
      if (await planChangedWhileOpen()) {
        // A retry may follow a lost reply: if the tank was saved, show it instead of saying nothing was saved.
        if (sentTanks.current.has(request.loadId) && await showIfSaved(request.loadId) !== 'free') return;
        toast('error', 'The office changed the plan for this job while this tank was open, or it could not be checked. Go back to jobs and start this tank again: it will show the current plan. Nothing was saved.');
        void refresh(); // the restart also gets the job's current acres (Sol r5 MED)
        return;
      }
      sentTanks.current.add(request.loadId);
      const load = await confirmLoad(request, tankConfirmKey(request.loadId));
      setUnsettledLoadId(null);
      toast('success', 'Load confirmed. CRX stock was taken from the confirmed amounts.');
      setSelected(new Set());
      setView({ kind: 'load', load });
      void refresh();
    } catch (error) {
      toast('error', mixerErrorMessage(error, 'The load may not have been confirmed. Tap Confirm load again; it will not be saved twice.'));
    } finally {
      setSaving(false);
    }
  }

  // The plan is read again at Confirm. A form opened on a read plan is refused if that read fails or differs (Luna HIGH);
  // one opened on an unreadable plan is refused once the plan can be read, so the tank starts from it (Sol r5 MED), and
  // otherwise left to the database's own checks.
  async function planChangedWhileOpen(): Promise<boolean> {
    if (view.kind !== 'mix') return false;
    const now = await loadRecipe(view.jobs.map((job) => job.job_id)).catch(() => null);
    if (!view.recipe) return now != null;
    return now == null || planFingerprint(now) !== planFingerprint(view.recipe);
  }

  async function afterLoadChange(loadId: string, fallback: FieldLoad | null, message: string) {
    toast('success', message);
    try {
      setView({ kind: 'load', load: await loadFieldLoad(loadId) });
    } catch {
      if (fallback) setView({ kind: 'load', load: fallback }); else setView({ kind: 'list' });
    }
    void refresh();
  }

  // Who may correct is the database's rule from the approved contract (CONTRACT-batch-stock.md, Who may act): admin,
  // sales reps with Jobs and applicators while no work entry links the load, then admin only. The screen adds no rule.
  async function correct(load: FieldLoad, reason: string, inputs: LoadInputRequest[]) {
    const scope = `${load.load_id}:${load.current_revision_id}`;
    setSaving(true);
    try {
      const result = await correctLoad(load.load_id, load.current_revision_id, reason, inputs, correctKeys.getKeyFor(scope));
      correctKeys.resetKeyFor(scope);
      await afterLoadChange(load.load_id, isLoad(result) ? result : null, 'Load corrected. Stock was adjusted to match.');
    } catch (error) {
      toast('error', mixerErrorMessage(error, 'The correction was not saved.'));
    } finally {
      setSaving(false);
    }
  }

  async function leftover(load: FieldLoad, disposition: LeftoverDisposition, gallons: number) {
    const scope = `${load.load_id}:${load.current_revision_id}`;
    setSaving(true);
    try {
      await recordLeftover(load.load_id, load.current_revision_id, gallons, disposition, leftoverKeys.getKeyFor(scope));
      leftoverKeys.resetKeyFor(scope);
      await afterLoadChange(load.load_id, null, 'Leftover saved.');
    } catch (error) {
      toast('error', mixerErrorMessage(error, 'The leftover was not saved.'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mx-auto max-w-5xl space-y-6 pb-4">
      <PageHeader title="Mixer" accent="Tablet" subtitle="Pick the jobs, confirm what went in the tank, then record the leftover." large />
      {loading && !choices && <div className="space-y-3" aria-busy="true"><SkeletonCard /><SkeletonCard /></div>}
      {loadFailed && !choices && <LoadFailedState onRetry={() => void refresh()} />}
      {choices && view.kind === 'list' && (
        <>
          <MixerJobList jobs={jobs} selected={selected} onToggle={toggle} onOpenLoad={(id) => void openLoad(id)} onListLoads={(job) => void listLoads(job)} busy={saving || loading} />
          {jobs.length > 0 && (
            <PinnedAction onClick={() => void startMix()} disabled={selected.size === 0 || loading} loading={saving}>{mixLabel(selected.size)}</PinnedAction>
          )}
        </>
      )}
      {choices && view.kind === 'mix' && (
        <MixerLoadForm
          key={view.loadId}
          loadId={view.loadId}
          jobs={view.jobs}
          allJobs={jobs}
          initialRows={view.rows}
          recipe={view.recipe}
          proposalNote={view.note}
          rigs={choices.rigs}
          mixerNames={choices.mixerNames}
          products={choices.products}
          warehouses={choices.warehouses}
          saving={saving}
          onCancel={() => setView({ kind: 'list' })}
          onConfirm={(request) => void confirm(request)}
        />
      )}
      {choices && view.kind === 'load' && (
        <MixerLoadView
          key={`${view.load.load_id}:${view.load.current_revision_id}:${view.load.leftover_disposition ?? ''}`}
          load={view.load}
          products={choices.products}
          warehouses={choices.warehouses}
          saving={saving}
          onBack={() => setView({ kind: 'list' })}
          onCorrect={(reason, inputs) => void correct(view.load, reason, inputs)}
          onLeftover={(disposition, gallons) => void leftover(view.load, disposition, gallons)}
        />
      )}
      <MixerJobLoadsModal value={jobLoads} busy={saving} onClose={() => setJobLoads(null)} onOpen={(id) => void openLoad(id)} />
    </div>
  );
}

/** The ticked jobs as they are now, so the plan's acres are today's, not from when the list loaded (mr-a); null if one has closed. */
async function readTicked(ticked: MixableJob[]): Promise<MixableJob[] | null> {
  const fresh = await loadMixableJobs();
  const picked = ticked.flatMap((job) => fresh.find((f) => f.job_id === job.job_id) ?? []);
  return picked.length === ticked.length ? picked : null;
}

const isJobNotMixable = (error: unknown) => String((error as { message?: unknown } | null)?.message ?? '').startsWith('JOB_NOT_MIXABLE');

/**
 * The proposed tank rows and the recipe panel's lines. A repeat load still opens when the recipe cannot be read, its
 * rows coming from the last tank (Sol r1 MED); never for a closed job (Sol r3 MED), a first load, or a substitute that
 * lost its planned product (Codex App P2). Then the read's error is thrown for the caller to show.
 */
async function proposeTank(picked: MixableJob[], warehouses: Choice[]) {
  // Every job's answer is read before deciding, so one job's timeout never hides another's "closed" (mr-g).
  // A "closed" answer ends the wait at once, so one job that never answers cannot hold the screen (Luna MED).
  const reads = await new Promise<PromiseSettledResult<RecipeLine[]>[]>((resolve) => {
    const settled: PromiseSettledResult<RecipeLine[]>[] = [];
    let waiting = picked.length;
    picked.forEach((job, index) => {
      loadRecipe([job.job_id]).then(
        (value): PromiseSettledResult<RecipeLine[]> => ({ status: 'fulfilled', value }),
        (reason: unknown): PromiseSettledResult<RecipeLine[]> => ({ status: 'rejected', reason }),
      ).then((result) => {
        settled[index] = result;
        waiting -= 1;
        if (waiting === 0 || (result.status === 'rejected' && isJobNotMixable(result.reason))) resolve(settled);
      });
    });
  });
  const errors = reads.flatMap((read) => (read.status === 'rejected' ? [read.reason as unknown] : []));
  const recipeError = errors.find(isJobNotMixable) ?? errors[0] ?? null;
  const recipe = errors.length > 0 ? null : reads.flatMap((read) => (read.status === 'fulfilled' ? read.value : []));
  const proposal = proposeRows(picked, recipe, warehouses);
  if (recipeError && (isJobNotMixable(recipeError) || proposal.noPlan.length > 0 || needsPlan(proposal.rows))) throw recipeError;
  return { ...proposal, recipe };
}

function mixLabel(count: number): string {
  if (count === 0) return 'Tick the jobs for this tank';
  return `Mix a load for ${count} job${count === 1 ? '' : 's'}`;
}

function isLoad(value: unknown): value is FieldLoad {
  return typeof value === 'object' && value != null && 'load_id' in value && 'revisions' in value;
}
