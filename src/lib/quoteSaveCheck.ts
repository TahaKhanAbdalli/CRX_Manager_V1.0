/**
 * The quote page's plain form checks, all at once (Quote Page Upgrades PR 5, E4). Pure, so Save and
 * the coming auto-save (PR 6) use the same rules. Confirmations (acres check, "Grower agreed", price
 * tier) and load-state refusals are not here: they stay in the page, after these are clear.
 */
import { isWholeCentDollarInput, MONEY_PRECISION_MESSAGE } from './parseCents';
import { stockUnitOf, unitsForAcres, validateCommissionSplits } from './quoteCalc';
import type { Product, UnitConversion } from '../types';

export interface SaveCheckItem {
  _key: string;
  product_id: string;
  calc_mode: 'rate_acres' | 'units_direct';
  total_units_needed: number | null;
  actual_rate: number | null;
  rate_unit: string | null;
  acres: number | null;
  price_per_unit: number;
}

export interface SaveCheckSection<Item extends SaveCheckItem = SaveCheckItem> {
  _key: string;
  section_name: string;
  items: Item[];
}

export type SaveProblemTarget =
  | { kind: 'customer' }
  | { kind: 'commission' }
  | { kind: 'section'; sectionKey: string }
  | { kind: 'line'; sectionKey: string; itemKey: string; field: 'Quantity' | 'Actual rate' | 'Rate unit' | 'Acres' | 'Price per unit' | 'Select product' };

export interface SaveProblem {
  message: string;
  target: SaveProblemTarget;
}

type LineField = Extract<SaveProblemTarget, { kind: 'line' }>['field'];

/** What one product line is missing, each with the box to fix. */
function lineProblems(item: SaveCheckItem): [LineField, string][] {
  const found: [LineField, string][] = [];
  // The database stores whole cents and refuses 10.005, so refuse it here first (#3798).
  if (!isWholeCentDollarInput(String(Math.abs(item.price_per_unit)))) {
    found.push(['Price per unit', `has a price with more than two decimal places. ${MONEY_PRECISION_MESSAGE}`]);
  }
  // The other checks read the amounts as if the sign were fixed, so a negative hides nothing else.
  const unsigned = (n: number | null) => (n == null ? null : Math.abs(n));
  return [
    ...found,
    ...negativeProblems(item),
    ...amountProblems({ ...item, actual_rate: unsigned(item.actual_rate), acres: unsigned(item.acres) }),
  ];
}

/** The boxes say min 0, but Save is not a form submit, so nothing else stops a typed minus. Both at once (#3797). */
function negativeProblems(item: SaveCheckItem): [LineField, string][] {
  const found: [LineField, string][] = [];
  if ((item.actual_rate ?? 0) < 0) found.push(['Actual rate', 'has a negative rate.']);
  if ((item.acres ?? 0) < 0) found.push(['Acres', 'has negative acres.']);
  return found;
}

function amountProblems(item: SaveCheckItem): [LineField, string][] {
  // In units_direct mode, only total_units_needed is required.
  if (item.calc_mode === 'units_direct') {
    return (item.total_units_needed ?? 0) <= 0 ? [['Quantity', 'has no units needed set.']] : [];
  }
  // rate_acres mode: rate, unit and acres.
  const rate = item.actual_rate ?? 0;
  const acres = item.acres ?? 0;
  if (rate === 0 && acres === 0) return [['Actual rate', 'has no rate or acres set.']];
  const found: [LineField, string][] = [];
  if (rate > 0 && !item.rate_unit) found.push(['Rate unit', 'has a rate but no unit. Please select one.']);
  if (rate > 0 && !(acres > 0)) found.push(['Acres', 'has a rate but no acres. Both are required.']);
  if (acres > 0 && !(rate > 0)) found.push(['Actual rate', 'has acres but no rate. Both are required.']);
  return found;
}

/** Every plain form problem, in page order (the first is where the page jumps). */
export function findQuoteSaveProblems<Item extends SaveCheckItem>(input: {
  customerId: string | null | undefined;
  customerLoadError?: string | null;
  commissionSplits: Parameters<typeof validateCommissionSplits>[0];
  sections: SaveCheckSection<Item>[];
  productName: (item: Item) => string | null | undefined;
  /** Whether a line has values the rep typed (a save leaves out a line with no product, so those would be lost). */
  hasTypedValues: (item: Item) => boolean;
}): SaveProblem[] {
  const problems: SaveProblem[] = [];
  if (!input.customerId) {
    problems.push({ message: input.customerLoadError ?? 'Please select a customer', target: { kind: 'customer' } });
  }
  // A new quote's blank starter split is filled by picking the customer: don't ask for it before then.
  const starterSplit = !input.customerId && input.commissionSplits.length === 1 && !input.commissionSplits[0].recipient;
  const splitError = starterSplit ? null : validateCommissionSplits(input.commissionSplits);
  if (splitError) problems.push({ message: splitError, target: { kind: 'commission' } });

  for (const sec of input.sections) {
    if (sec.items.every((item) => !item.product_id)) {
      problems.push({
        message: `Section "${sec.section_name}" has no products. Add items or remove the section.`,
        target: { kind: 'section', sectionKey: sec._key },
      });
      continue;
    }
    for (const item of sec.items) {
      if (!item.product_id) {
        // Mason, 2026-12-13 (#3815): list it rather than drop what was typed; a blank extra line is still skipped.
        if (input.hasTypedValues(item)) {
          problems.push({
            message: `A line in "${sec.section_name}" has no product. Pick a product or remove the line.`,
            target: { kind: 'line', sectionKey: sec._key, itemKey: item._key, field: 'Select product' },
          });
        }
        continue;
      }
      for (const [field, what] of lineProblems(item)) {
        problems.push({
          message: `"${input.productName(item) || 'An item'}" in "${sec.section_name}" ${what}`,
          target: { kind: 'line', sectionKey: sec._key, itemKey: item._key, field },
        });
      }
    }
  }
  return problems;
}

export const notSavedMessage = (count: number) => `Not saved: fix ${count} ${count === 1 ? 'item' : 'items'}.`;

/**
 * Schedule job copies a typed quantity as it is, and a corrected rate no longer moves it, so the job can take more (or
 * less) than rate × acres. One sentence per typed line, unless it equals rate × acres: a line that cannot be compared,
 * with no rate or no acres too, is always asked about (Sol HIGH). The job is planned on the most acres in the section, as
 * the database does, not on each line's own (Sol round 7 HIGH).
 */
export function typedQuantityNotes<Item extends Pick<SaveCheckItem, 'product_id' | 'calc_mode' | 'total_units_needed' | 'actual_rate' | 'rate_unit' | 'acres'> & { unit_size: string | null }>(
  items: Item[], productOf: (item: Item) => Product | undefined, conversions: UnitConversion[],
): string[] {
  const jobAcres = Math.max(0, ...items.map((item) => (item.product_id && item.acres) || 0));
  return items.flatMap((item) => {
    if (!item.product_id || item.calc_mode !== 'units_direct') return [];
    const product = productOf(item);
    const needed = product && jobAcres > 0 ? unitsForAcres(jobAcres, item, product, conversions) : null;
    if (needed != null && needed === item.total_units_needed) return [];
    const unit = item.unit_size?.trim() || (product && stockUnitOf(product)) || 'units';
    const has = `"${product?.product_name ?? 'A product'}" has ${item.total_units_needed ?? 0} ${unit} entered by hand`;
    if (!(jobAcres > 0)) return [`${has} and the section has no acres, so the job is planned on 0 acres.`];
    if (!((item.actual_rate ?? 0) > 0)) return [`${has} and no rate, so it can't be checked against the job's ${jobAcres} acres.`];
    const rule = item.acres === jobAcres ? 'rate × acres' : `rate × the job's ${jobAcres} acres`;
    return [needed == null ? `${has}; it can't be compared with ${rule}.` : `${has}; ${rule} needs ${needed} ${unit}.`];
  });
}
