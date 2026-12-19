import Badge from '../ui/Badge';
import Button from '../ui/Button';
import Input from '../ui/Input';
import Dropdown from '../ui/Dropdown';
import {
  cmpNamedLabel, cmpPriceVerdict, cmpProductLabel, cmpProfitVerdict, cmpSizeOption, formatCmpMoney as money, formatCmpPercent as percent,
  formatCmpQuantity as quantity, parseCmpRate,
} from '../../lib/brandVsGeneric';
import type { CmpComponent, CmpMode, CmpOptions, CmpProgram, CmpRow, CmpSize, CmpSwap } from '../../types';

interface RowProps {
  row: CmpRow;
  options: CmpOptions;
  admin: boolean;
  mode: CmpMode;
  draft?: string;
  swaps: CmpSwap[];
  onRate: (draft: string | null) => void;
  onEditing: (editing: boolean) => void;
  onSwap: (acidId: string, productId: string | null) => void;
  pending: boolean;
  outside: boolean;
}

const sizeLabel = (size: CmpSize) => cmpProductLabel(size);

function CostVerdict({ program, copy, primary }: { program: CmpProgram; copy: boolean; primary: boolean }) {
  const difference = program.cost_savings;
  if (!difference) return <p>Cost difference unavailable</p>;
  const positive = BigInt(difference.numerator) > 0n;
  const extra = money({ ...difference, numerator: String(-BigInt(difference.numerator)) });
  const noSaving = copy ? 'Generic copy offers no saving' : 'Not a saving to build';
  const message = primary ? noSaving + ' (' + extra + '/acre)' : 'No cost saving · ' + extra + '/acre extra';
  const tone = positive ? 'text-emerald-800' : 'text-red-700';
  return (
    <p className={primary ? 'font-semibold ' + tone : 'text-secondary'}>
      Cost difference · {positive ? 'CRX saves ' + money(difference) + '/acre' : message}
      {!program.cost_savings_percent ? ' · Cost percentage unavailable' : positive && ' (' + percent(program.cost_savings_percent) + ' off brand cost)'}
    </p>
  );
}

function Verdict({ program, copy, admin, cost }: { program: CmpProgram; copy: boolean; admin: boolean; cost: boolean }) {
  const { status, text } = cmpPriceVerdict(program, copy ? 'copy' : 'build');
  const tone = status === 'saving' ? 'text-emerald-800' : status === 'no-saving' ? 'text-red-700' : 'text-secondary';
  const selling = (
    <p className={cost ? status === 'no-saving' ? 'font-semibold text-red-700' : 'text-secondary' : 'font-semibold ' + tone}>
      {admin && 'Selling price difference · '}{text}{program.savings && !program.savings_percent && ' · Percentage unavailable'}
    </p>
  );
  const catalog = admin && <CostVerdict program={program} copy={copy} primary={cost} />;
  return <>{cost ? catalog : selling}{cost ? selling : catalog}</>;
}

function AdminEconomics({ program, equivalent, cost, compare }: {
  program: CmpProgram; equivalent: string | null; cost: boolean; compare: boolean;
}) {
  return <>
    <p className={cost ? 'text-lg font-bold' : 'text-secondary'}>
      {money(program.cost_per_acre)} <span className="text-sm font-normal">catalog cost/acre</span>
    </p>
    {equivalent && program.cost_per_equivalent_unit && <p>{money(program.cost_per_equivalent_unit)} cost {equivalent}</p>}
    {program.cost_reason && <p className="text-amber-800">{program.cost_reason}</p>}
    <p className="font-medium">{money(program.profit_per_acre)} profit/acre · {percent(program.margin)} margin</p>
    {compare && <p className="text-xs text-secondary">
      Profit difference vs brand · {money(program.profit_difference)}/acre · {quantity(program.margin_gap)} margin points
    </p>}
  </>;
}

function Program({ name, program, row, admin, mode }: Pick<RowProps, 'row' | 'admin' | 'mode'> & {
  name: 'Brand' | 'Build' | 'Generic copy'; program: CmpProgram | null;
}) {
  const copy = name === 'Generic copy';
  const cost = admin && mode === 'cost';
  const equivalent = row.base_unit && 'per equivalent brand ' + row.base_unit;
  return (
    <section className="min-w-0 space-y-1 rounded-lg border border-gray-200 p-3 tabular-nums">
      <h4 className="font-semibold text-nav-dark">{name}</h4>
      {program ? <>
        {copy && program.product && <p>{sizeLabel(program.product)} · {row.copy_status}</p>}
        <p className={cost ? 'text-secondary' : 'text-lg font-bold'}>
          {money(program.price_per_acre)} <span className="text-sm font-normal">selling price/acre</span>
        </p>
        {program.price_reason && <p className="text-amber-800">{program.price_reason}</p>}
        {equivalent && program.price_per_equivalent_unit && <p>{money(program.price_per_equivalent_unit)} {equivalent}</p>}
        {admin && name !== 'Build' && <p className="text-xs text-secondary">Tier price · {program.price_date ?? 'date unknown'}</p>}
        {admin && <AdminEconomics program={program} equivalent={equivalent} cost={cost} compare={name !== 'Brand'} />}
        {name !== 'Brand' && <Verdict program={program} copy={copy} admin={admin} cost={cost} />}
      </> : !copy ? <p>No multi-ingredient build</p>
        : row.copy_status === 'ambiguous' ? <>
          <p>Several copies match, admin picks</p>
          <ul>{row.copy_candidates.map(size => <li key={size.product_id}>{sizeLabel(size)}</li>)}</ul>
        </> : <p>{row.copy_problem ?? (row.copy_status === 'suppressed' ? 'Matching turned off by an admin' : 'No verified copy')}</p>}
    </section>
  );
}

const unitName = (unit?: string | null) => unit?.replaceAll('_', ' ') ?? '';

function ComponentPrice({ part, admin }: { part: CmpComponent; admin: boolean }) {
  return (
    <>
      {part.quantity && <p>{quantity(part.quantity)} {unitName(part.quantity_unit)}/acre · {money(part.price_per_acre)} selling price/acre
        {admin && ' · ' + money(part.cost_per_acre) + ' cost/acre'}</p>}
      {admin && <p className="text-xs text-secondary">Tier price · {part.price_date ?? 'date unknown'}</p>}
      {part.price_reason && part.price_reason !== part.problem && <p>{part.price_reason}</p>}
      {admin && part.cost_reason && part.cost_reason !== part.problem && <p>{part.cost_reason}</p>}
    </>
  );
}

function ComponentDetails({ part, admin, busy }: { part: CmpComponent; admin: boolean; busy: boolean }) {
  return (
    <div>
      <p className="font-semibold">{part.product ? sizeLabel(part.product) : 'No reference'} {part.swapped && '· what-if'}</p>
      {part.problem && <p className="text-amber-800">{part.problem}</p>}
      {!busy && <ComponentPrice part={part} admin={admin} />}
      <p>Chemical {cmpNamedLabel(part.acid_name, part.acid_ingredient_id)} · Brand forms {part.forms.join(', ')} · Reference {part.reference_form ?? 'unknown'}</p>
      <p>Formulation {part.reference_formulation ?? 'unknown'} · Safener {part.reference_safener ?? 'unknown'}</p>
      {!busy && part.target && <p>Target {quantity(part.target, 6)} lb {unitName(part.target_basis)}/acre {part.target_calculated && '(calculated)'}</p>}
      {part.strength && <p>Strength {quantity(part.strength, 6)} {unitName(part.strength_unit)} {unitName(part.strength_basis)} {part.strength_calculated && '(calculated)'}</p>}
    </div>
  );
}

function GenericSwap({ row, part, options, swaps, pending, busy, admin, onSwap }: {
  row: CmpRow; part: CmpComponent; options: CmpOptions; swaps: CmpSwap[]; pending: boolean; busy: boolean; admin: boolean;
  onSwap: RowProps['onSwap'];
}) {
  const acid = part.acid_ingredient_id;
  const chosen = swaps.find(s => s.brand_product_id === row.product_id && s.acid_ingredient_id === acid);
  const products = options.generics.filter(g => g.acid_ingredient_id === acid).map(g => g.product);
  const selected = chosen && (part.product?.product_id === chosen.product_id
    ? part.product : products.find(product => product.product_id === chosen.product_id));
  const choices = products.map(product => cmpSizeOption(
    selected && selected.product_id === product.product_id ? selected : product,
  ));
  if (chosen && !choices.some(c => c.value === chosen.product_id)) {
    choices.push(selected ? cmpSizeOption(selected) : {
      value: chosen.product_id, label: 'Unavailable choice', description: `Product ID ${chosen.product_id}`,
    });
  }
  const label = part.acid_name + ' · try a generic';
  return <section className="grid gap-3 border-t border-gray-100 pt-3 md:grid-cols-2">
    <div>
      <Dropdown aria-label={label} label={label} value={chosen?.product_id ?? ''}
        helper={chosen && <span className="break-all">{selected ? sizeLabel(selected) : 'Product ID ' + chosen.product_id}</span>}
        onChange={value => onSwap(acid, value || null)} options={[{ value: '', label: 'Use saved reference' }, ...choices]} />
      {chosen && <Button size="sm" variant="ghost" onMouseDown={e => e.preventDefault()} onClick={() => onSwap(acid, null)}>Reset generic</Button>}
    </div>
    {pending ? <p>Checking the selected reference and its label details...</p> : <ComponentDetails part={part} admin={admin} busy={busy} />}
  </section>;
}

function RowWarnings({ row, pending }: { row: CmpRow; pending: boolean }) {
  const warnings = [...new Set(row.warnings.filter(warning => !warning.startsWith('Manual strength differs from EPA')))];
  return <ul className="space-y-1 rounded-lg bg-amber-50 p-3 text-amber-900">
    {pending && <li>Previous label warnings are being rechecked.</li>}
    {!pending && warnings.length > 0 && row.chemicals.length > 0 && <li>Chemical identities in this row · {row.chemicals.map(chemical => cmpNamedLabel(chemical.name, chemical.id)).join(', ')}</li>}
    {!pending && warnings.map(warning => <li key={warning}>{warning}</li>)}
  </ul>;
}

function ManualStrengthWarnings({ warnings }: { warnings: string[] }) {
  const unique = [...new Set(warnings.filter(warning => warning.startsWith('Manual strength differs from EPA')))];
  if (!unique.length) return null;
  return <section role="alert" aria-label="Manual strength warnings" className="space-y-2 break-words rounded-lg border-2 border-amber-500 bg-amber-50 p-4 text-amber-950">
    <p className="font-bold">Provisional manual strength differs from EPA. Check the product label before relying on these calculations.</p>
    <ul className="list-disc space-y-1 pl-5">{unique.map(warning => <li key={warning}>{warning}</li>)}</ul>
  </section>;
}

export default function ComparisonRow({ row, options, admin, mode, draft, swaps, onRate, onEditing, onSwap, pending, outside }: RowProps) {
  const approved = row.approved_rate;
  const invalid = draft != null && !parseCmpRate(draft);
  const busy = pending || invalid;
  const scenario = draft != null || swaps.some(s => s.brand_product_id === row.product_id);
  const programProps = { row, admin, mode };
  return (
    <article role={outside ? 'region' : undefined} aria-label={outside ? 'Editing outside this page' : undefined} className="space-y-4 break-words rounded-xl border border-gray-200 bg-white p-4 text-sm shadow-sm"
      onFocus={event => { if (!event.currentTarget.contains(event.relatedTarget)) onEditing(true); }}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) onEditing(false); }}>
      {outside && <p className="font-semibold text-amber-800">Editing outside this page. Finish editing to return to the ranked list.</p>}
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-lg font-bold text-nav-dark">{cmpNamedLabel(row.parent_name, row.parent_id)}</h3>
          <p>{row.brand.product ? sizeLabel(row.brand.product) : `Product ID ${row.product_id} · ${row.product_name}`}</p>
          {row.groups.length > 0 && <p className="text-secondary">Groups {row.groups.join(', ')}</p>}
          {scenario && <Badge variant="warning">Unsaved what-if</Badge>}
        </div>
        {approved && <div className="max-w-full">
          <div className="flex items-end gap-2">
            <Input label={(draft == null ? 'Rate (' : 'What-if rate (') + unitName(approved.unit) + '/acre)'} id={'rate-' + row.product_id}
              inputMode="decimal" value={draft ?? approved.value} aria-invalid={invalid}
              onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
              onChange={event => onRate(event.target.value)} />
            <Button size="sm" variant="secondary" onMouseDown={e => e.preventDefault()} onClick={() => onRate(null)}>Reset</Button>
          </div>
          <p className="mt-1 text-xs text-secondary">Approved comparison default {approved.value} {unitName(approved.unit)}/acre · all sizes</p>
          {invalid && <p role="alert" className="text-red-700">Comparison rate required. Enter a positive number below one billion with up to six decimal places.</p>}
        </div>}
      </header>
      {!pending && <ManualStrengthWarnings warnings={row.warnings} />}
      {busy ? <p role="status">{invalid ? 'Comparison paused' : 'Updating comparison…'}</p> : <>
        {row.problems.length > 0 && <p className="font-medium text-amber-800">{row.problems.join(' · ')}</p>}
        <div className="grid gap-3 lg:grid-cols-3">
          <Program {...programProps} name="Brand" program={row.brand} />
          <Program {...programProps} name="Build" program={row.build} />
          <Program {...programProps} name="Generic copy" program={row.copy} />
        </div>
        {admin && <p className="font-semibold text-nav-dark">{cmpProfitVerdict(row)}</p>}
      </>}
      {row.components.map(part => <GenericSwap key={part.acid_ingredient_id} row={row} part={part} options={options}
        swaps={swaps} pending={pending} busy={busy} admin={admin} onSwap={onSwap} />)}
      <RowWarnings row={row} pending={pending} />
    </article>
  );
}
