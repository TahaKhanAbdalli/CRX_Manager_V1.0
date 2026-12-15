import { formatExactCents } from './money';
import type {
  CmpComparison, CmpOptions, CmpProgram, CmpProgramName, CmpRatio, CmpRow, CmpSize, CmpSort, CmpSwap,
} from '../types';

/** Keep control identities available while pricing without retaining any old financial fields. */
export function cmpEditors(data: CmpComparison): CmpComparison {
  return {
    is_admin: data.is_admin, unknown_parent_ids: [], duplicate_parent_ids: [], dropped_rate_parent_ids: [], unknown_category: null,
    rows: data.rows.map(row => ({
      parent_id: row.parent_id, product_id: row.product_id, parent_name: row.parent_name, product_name: row.product_name,
      category: row.category, chemicals: row.chemicals, groups: row.groups, warnings: row.warnings, problems: [],
      base_unit: row.base_unit, approved_rate: row.approved_rate, rate: null,
      brand: { product: row.brand.product, price_per_acre: null, price_per_equivalent_unit: null,
        price_reason: null, price_date: null, savings: null, savings_percent: null },
      copy: null, build: null, copy_status: 'none', copy_problem: null, copy_candidates: [],
      components: row.components.map(part => ({
        acid_name: part.acid_name, acid_ingredient_id: part.acid_ingredient_id, product: null, target: null,
        target_basis: part.target_basis, target_calculated: false, strength: null, strength_basis: null,
        strength_calculated: null, strength_unit: null, quantity: null, quantity_unit: null, swapped: false,
        problem: null, forms: part.forms, reference_form: null, reference_formulation: null, reference_safener: null,
        price_per_acre: null, price_date: null, price_reason: null,
      })),
    })),
  };
}

const programLabel: Record<CmpProgramName, string> = {
  brand: 'Brand',
  build: 'Build',
  copy: 'Generic copy',
};

export function parseCmpRate(draft: string): string | null {
  const text = draft.trim();
  if (!/^(?:\d+|\d*\.\d{1,6})$/.test(text) || !/[1-9]/.test(text)) return null;
  const [wholeText, fraction] = text.split('.');
  const whole = wholeText.replace(/^0+/, '') || '0';
  if (whole.length > 9) return null;
  return fraction ? whole + '.' + fraction : whole;
}

function roundedInteger(ratio: CmpRatio, digits: number): bigint {
  const numerator = BigInt(ratio.numerator);
  const denominator = BigInt(ratio.denominator);
  const absolute = numerator < 0n ? -numerator : numerator;
  const scaled = absolute * (10n ** BigInt(digits));
  const quotient = scaled / denominator;
  const rounded = scaled % denominator * 2n >= denominator ? quotient + 1n : quotient;
  return numerator < 0n ? -rounded : rounded;
}

export function formatCmpMoney(ratio: CmpRatio | null | undefined): string {
  if (!ratio) return 'Unavailable';
  const cents = roundedInteger(ratio, 0);
  const result = formatExactCents(cents);
  return cents === 0n && BigInt(ratio.numerator) < 0n ? '-' + result : result;
}

export function formatCmpQuantity(ratio: CmpRatio | null | undefined, digits = 2): string {
  if (!ratio) return 'Unavailable';
  const rounded = roundedInteger(ratio, digits);
  if (rounded === 0n && BigInt(ratio.numerator) !== 0n) {
    const step = digits > 0 ? '0.' + '0'.repeat(digits - 1) + '1' : '1';
    return (BigInt(ratio.numerator) > 0n ? '<' : '>-') + step;
  }
  const absolute = rounded < 0n ? -rounded : rounded;
  const divisor = 10n ** BigInt(digits);
  const whole = (absolute / divisor).toLocaleString('en-US');
  const fraction = (absolute % divisor).toString().padStart(digits, '0').replace(/0+$/, '');
  return (BigInt(ratio.numerator) < 0n ? '-' : '') + whole + (fraction ? '.' + fraction : '');
}

export function formatCmpPercent(ratio: CmpRatio | null | undefined): string {
  return ratio ? formatCmpQuantity(ratio) + '%' : 'Unavailable';
}

export function cmpPriceVerdict(
  program: CmpProgram | null,
  option: Exclude<CmpProgramName, 'brand'> = 'build',
): { status: 'saving' | 'no-saving' | 'unavailable'; text: string } {
  const savings = program?.savings;
  if (!savings) return { status: 'unavailable', text: 'Selling comparison unavailable' };
  const difference = BigInt(savings.numerator);
  if (difference > 0n) {
    const percentage = program?.savings_percent;
    const details = percentage ? ' (' + formatCmpPercent(percentage) + ' off the brand price)' : '';
    return { status: 'saving', text: programLabel[option] + ' saves ' + formatCmpMoney(savings) + '/acre' + details };
  }
  const excess = { numerator: (-difference).toString(), denominator: savings.denominator };
  const verdict = option === 'build' ? 'Not a saving to build' : 'Generic copy offers no saving';
  return { status: 'no-saving', text: verdict + ' (' + formatCmpMoney(excess) + '/acre)' };
}

export function cmpProfitVerdict(row: CmpRow): string | null {
  if (!row.profit_winners || !row.profit_missing || (!row.build && !row.copy && row.copy_status !== 'ambiguous')) return null;
  if (!row.profit_winners.length && !row.profit_missing.length) return null;
  const winners = row.profit_winners.map((option) => programLabel[option]).join(', ');
  const missing = row.profit_missing.map((option) => programLabel[option]).join(', ');
  if (!winners) return 'Product profit unavailable for ' + missing;
  if (missing) return 'Highest available product profit: ' + winners + '. Missing profit for ' + missing + '.';
  return row.profit_winners.length > 1 ? 'Product profit tie: ' + winners : winners + ' earns more per acre';
}

function compareRatios(left: CmpRatio | null | undefined, right: CmpRatio | null | undefined, ascending: boolean): number {
  if (!left || !right) return left ? -1 : right ? 1 : 0;
  const lhs = BigInt(left.numerator) * BigInt(right.denominator);
  const rhs = BigInt(right.numerator) * BigInt(left.denominator);
  if (lhs === rhs) return 0;
  return (lhs < rhs) === ascending ? -1 : 1;
}

const tie = { numerator: '0', denominator: '1' };

// Non-savings tie behind real savings. An unavailable denominator still sorts last.
function savingPercent(percent?: CmpRatio | null) {
  return percent;
}

export function cmpSizeOption(size: CmpSize) {
  const pack = size.container_size && size.container_unit ? `${size.container_size} ${size.container_unit}` : size.unit;
  return {
    value: size.product_id,
    label: [pack, size.product_name].filter(Boolean).join(' · '),
    description: `Product ID ${size.product_id} · Family ID ${size.parent_id ?? 'unknown'} · ${size.parent_name ?? 'family name unavailable'}`,
  };
}

export function cmpProductLabel(size: CmpSize): string {
  const pack = size.container_size && size.container_unit ? `${size.container_size} ${size.container_unit}` : size.unit;
  return [`Product ID ${size.product_id}`, `Family ID ${size.parent_id ?? 'unknown'}`, pack,
    size.parent_name !== size.product_name && size.parent_name, size.product_name].filter(Boolean).join(' · ');
}

export function cmpNamedLabel(name: string, id: string) {
  return `ID ${id} · ${name}`;
}

export function cmpStaleSwapIdentities(
  swaps: Pick<CmpSwap, 'brand_product_id' | 'acid_ingredient_id' | 'product_id'>[],
  comparison: CmpComparison,
  options: CmpOptions,
) {
  const stale = new Set<string>();
  for (const swap of swaps) {
    const part = comparison.rows.find(row => row.product_id === swap.brand_product_id)
      ?.components.find(item => item.acid_ingredient_id === swap.acid_ingredient_id);
    const latest = part?.product;
    const listed = options.generics.find(item => item.acid_ingredient_id === swap.acid_ingredient_id
      && item.product.product_id === swap.product_id)?.product;
    const comparisonEligible = !!latest && !part?.problem;
    const pickerEligible = !!listed;
    if (comparisonEligible !== pickerEligible
      || (comparisonEligible && pickerEligible && JSON.stringify(latest) !== JSON.stringify(listed))) {
      stale.add(JSON.stringify([swap.acid_ingredient_id, swap.product_id]));
    }
  }
  return [...stale];
}

function completeness(difference?: CmpRatio | null) {
  return difference ? tie : null;
}

function sortValue(row: CmpRow, sort: CmpSort, option: 'build' | 'copy'): CmpRatio | null | undefined {
  if (row.problems.some(reason => /^(No chemistry entered|Ingredient list not confirmed)/.test(reason))) return null;
  if (sort === 'name') return null;
  const generic = row[option];
  if (sort === 'brand_price') return row.brand.price_per_acre;
  if (sort === 'brand_cost') return row.brand.cost_per_acre;
  if (sort === 'brand_profit') return row.brand.profit_per_acre;
  if (sort === 'brand_margin') return row.brand.margin;
  if (!generic) return null;
  switch (sort) {
    case 'price_savings': return generic.savings;
    case 'cost_savings': return generic.cost_savings;
    case 'profit_difference': return generic.profit_difference;
    case 'benchmark_price': return generic.price_per_acre;
    case 'benchmark_cost': return generic.cost_per_acre;
    case 'price_percent': return savingPercent(generic.savings_percent);
    case 'cost_percent': return savingPercent(generic.cost_savings_percent);
    case 'price_complete': return completeness(generic.savings);
    case 'cost_complete': return completeness(generic.cost_savings);
    case 'profit': return generic.profit_per_acre;
    case 'margin': return generic.margin;
  }
}

interface CmpFilters {
  search?: string;
  group?: string;
  sort?: CmpSort;
  option?: 'build' | 'copy';
  page?: number;
  pageSize?: number;
  invalidParentIds?: ReadonlySet<string>;
}

export function selectCmpRows(rows: CmpRow[], {
  search = '', group = '', sort = 'name', option = 'build', page = 1, pageSize = 25, invalidParentIds,
}: CmpFilters = {}) {
  const needle = search.trim().toLowerCase();
  const filtered = rows.filter((row) =>
    (!group || row.groups.includes(group))
    && (!needle || [row.product_name, row.parent_name, ...row.chemicals.map((chemical) => chemical.name)]
      .some((name) => name.toLowerCase().includes(needle))),
  );
  const ascending = ['brand_price', 'brand_cost', 'benchmark_price', 'benchmark_cost'].includes(sort);
  filtered.sort((left, right) => {
    const order = sort === 'name'
      ? left.product_name.localeCompare(right.product_name)
      : compareRatios(
        invalidParentIds?.has(left.parent_id) ? null : sortValue(left, sort, option),
        invalidParentIds?.has(right.parent_id) ? null : sortValue(right, sort, option),
        ascending,
      );
    return order || left.product_id.localeCompare(right.product_id);
  });
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const current = Math.max(1, Math.min(pageCount, page));
  return {
    rows: filtered.slice((current - 1) * pageSize, current * pageSize),
    total: rows.length,
    filtered: filtered.length,
    page: current,
    pageCount,
  };
}
