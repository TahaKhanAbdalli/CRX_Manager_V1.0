import { ClipboardList } from 'lucide-react';
import SectionCard from '../ui/SectionCard';
import { planTotal, readable, tankUnit } from './mixerLoadDraft';
import type { MixableJob, RecipeLine } from './mixerTabletApi';

interface MixerRecipeProps {
  jobs: MixableJob[];
  /** null when the recipe could not be read; the tank rows then come from each job's last load. */
  recipe: RecipeLine[] | null;
}

/**
 * The office's plan for each ticked job, read only: product, rate, total for the acres left and source. No prices.
 * No water rate: the product lines' diluent field can disagree with the job's spray volume (Sol r1 HIGH).
 */
export default function MixerRecipe({ jobs, recipe }: MixerRecipeProps) {
  return (
    <SectionCard id="mixer-recipe" icon={<ClipboardList className="h-5 w-5" />} title="Job recipe">
      {recipe == null ? (
        <p role="status" className="p-4 text-base text-gray-600">
          The job recipe could not be loaded. The products below come from the last tank. Go back to jobs and try again to see the recipe.
        </p>
      ) : (
      <div className="divide-y divide-gray-100">
        {jobs.map((job) => {
          const lines = recipe.filter((line) => line.job_id === job.job_id);
          const headingId = `recipe-${job.job_id}`;
          return (
            <section key={job.job_id} aria-labelledby={headingId} className="space-y-3 p-4">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <h3 id={headingId} className="font-heading text-xl font-bold text-nav-dark">
                  {job.job_number} · {job.customer_name}
                </h3>
                <p className="text-sm tabular-nums text-gray-600">
                  {readable(job.acres_left)} ac left
                </p>
              </div>
              {job.rig_last_load && lines.length > 0 && (
                <p className="text-sm text-gray-600">The office's plan. Unless the note above says the office changed it, the products below start from the last tank, which may use a substitute.</p>
              )}
              {lines.length === 0 ? (
                <p className="text-base text-gray-600">No products planned on this job. Ask the office if this tank needs one.</p>
              ) : (
                <ul className="divide-y divide-gray-100 rounded-xl border border-gray-200">
                  {lines.map((line) => {
                    const total = planTotal(line.rate_per_acre, line.rate_unit, job.acres_left);
                    return (
                      <li key={line.id} className="grid gap-1 p-3 md:grid-cols-[minmax(0,1fr)_auto] md:items-baseline md:gap-x-6">
                        <span className="min-w-0 break-words text-base font-semibold text-nav-dark">{line.product_name}</span>
                        <span className="text-base tabular-nums text-nav-dark md:text-right">
                          {rateText(line)}
                          {total && <span className="text-gray-600"> · {total} for {readable(job.acres_left)} ac</span>}
                        </span>
                        <span className="text-sm text-gray-600 md:col-span-2">
                          {line.customer_supplied
                            ? 'Customer supplies it'
                            : `CRX stock${line.source_label ? ` · ${line.source_label}` : ''}${line.warehouse ? ` · ${line.warehouse}` : ''}`}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          );
        })}
      </div>
      )}
    </SectionCard>
  );
}

/** A rate is only shown with its unit: a bare number could be read as the wrong dose (Luna r1 MED). */
function rateText(line: RecipeLine): string {
  if (line.rate_per_acre == null) return 'No rate set';
  const unit = line.rate_unit?.trim();
  if (!unit) return `${line.rate_per_acre} (unit not set: ask the office)`;
  // The office often saves a bare unit ("Gal"); the rate is still per acre, so say so (Sol r1 LOW).
  return `${line.rate_per_acre} ${unit}${tankUnit(unit) === unit && !/^gpa$/i.test(unit) ? '/ac' : ''}`;
}
