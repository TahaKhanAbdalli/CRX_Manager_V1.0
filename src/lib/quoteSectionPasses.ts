/**
 * Quote Page Upgrades PR 7 ("building passes fast"): pure helpers for the quote screen's
 * section (pass) controls. Contract: docs/plans/2026-12-11-quote-building-passes-CONTRACT.md.
 * Nothing here talks to the server: every change is local until the normal save_quote save.
 */
import type { Product, UnitConversion } from '../types';
import { computeQuoteTotals, exactRatePerAcreSum, rateUnitOf, stockUnitOf, type CalcItem } from './quoteCalc';

/** E3: the section-name suggestions (Mason, 2026-12-07). Free typing stays allowed. */
export const SECTION_NAME_SUGGESTIONS = [
  'Burndown',
  'Pre-emerge corn',
  'Post-emerge corn',
  'Pre-emerge soybean',
  'Post-emerge soybean',
  'Fungicide corn',
  'Fungicide soybean',
  'Side dress',
  'Seed treatment',
] as const;

type PassItem = {
  _key: string;
  id?: string;
  product_id: string;
  sort_order: number;
  price_override: number | null;
  quoted_cost?: unknown;
  use_todays_price?: boolean;
  grower_confirmed_cents?: number;
  rate_note?: string;
};

type PassSection<I extends PassItem> = {
  _key: string;
  id?: string;
  section_name: string;
  sort_order: number;
  confidence?: string | null;
  confidence_set_at_switch_on?: boolean;
  confidence_reviewed?: boolean;
  confidence_loaded?: string | null;
  items: I[];
};

type DroppedItemFields = 'id' | 'quoted_cost' | 'use_todays_price' | 'grower_confirmed_cents' | 'rate_note';
type DroppedSectionFields = 'id' | 'confidence_set_at_switch_on' | 'confidence_reviewed' | 'confidence_loaded' | 'items';
export type CopiedItem<I extends PassItem> = Omit<I, DroppedItemFields>;
export type CopiedSection<I extends PassItem, S extends PassSection<I>> = Omit<S, DroppedSectionFields> & { items: CopiedItem<I>[] };

/** E2: a copy's name: "<name> (copy)", or "Untitled section (copy)" for a blank name. */
export function sectionCopyName(name: string): string {
  return `${name.trim() || 'Untitled section'} (copy)`;
}

/**
 * E2 Duplicate: a clean, unsaved copy of a section at Just quoting. Fresh keys for it and each
 * line; no saved ids, level, switch-on tag or reviewed flag; lines with no product left out (they
 * are never saved). Each line keeps what the rep entered (rate, units, typed quantity, notes and
 * its acres state) and drops its manual price, "today's price" choice, grower tick and recorded
 * cost, so the caller's reprice gives today's tier price and cost. Appended last (sort_order
 * renumbered by appendSection); the caller reprices the lines.
 */
export function copySection<I extends PassItem, S extends PassSection<I>>(
  sec: S,
  newKey: () => string,
): CopiedSection<I, S> {
  const { id: _id, confidence_set_at_switch_on: _tag, confidence_reviewed: _reviewed, confidence_loaded: _loaded, items, ...rest } = sec;
  const copiedItems = items
    .filter((item) => !!item.product_id)
    .map((item, index): CopiedItem<I> => {
      // rate_note is the source line's product-switch hint (PR 8); a copy switched nothing.
      const { id: _itemId, quoted_cost: _cost, use_todays_price: _today, grower_confirmed_cents: _tick, rate_note: _note, ...kept } = item;
      return { ...kept, _key: newKey(), sort_order: index + 1, price_override: null };
    });
  return { ...rest, _key: newKey(), section_name: sectionCopyName(sec.section_name), confidence: null, items: copiedItems };
}

/**
 * Appends a section last, after the highest position. Existing positions never change: on a sent
 * quote two saved passes at the same position share it, and renumbering them would change which
 * sent price a draw that names no line uses (Sol, PR 7).
 */
export function appendSection<T extends { sort_order: number }>(sections: T[], added: T): T[] {
  const last = sections.reduce((max, sec) => Math.max(max, sec.sort_order), 0);
  return [...sections, { ...added, sort_order: last + 1 }];
}

/**
 * E2 Move: why a section cannot move one place up or down, or null when it can. A section with a
 * live job keeps its place, and no section may move past one (save_quote refuses
 * SECTION_HAS_JOB_LOCKED); swapping two neighbours without a live job changes no job section's
 * "sections above".
 */
export function moveBlockedReason<T extends { _key: string }>(
  sections: T[],
  key: string,
  direction: 'up' | 'down',
  hasLiveJob: (sec: T) => boolean,
  sentQuote = false,
): string | null {
  const index = sections.findIndex((sec) => sec._key === key);
  if (index < 0) return 'This section is not on the quote.';
  const target = direction === 'up' ? index - 1 : index + 1;
  if (sections.length === 1) return 'This is the only section.';
  if (target < 0) return 'Already the first section.';
  if (target >= sections.length) return 'Already the last section.';
  if (hasLiveJob(sections[index])) return 'A section with a scheduled job keeps its place.';
  if (hasLiveJob(sections[target])) return 'Cannot move past a section with a scheduled job.';
  // Draws that name no line take a product from its passes in section order, so on a sent quote any
  // reorder can change which sent price the next order uses (Sol, PR 7). Mason, 2026-12-12: block it.
  if (sentQuote) return 'Passes on a sent quote keep their order.';
  return null;
}

/** Why a product line cannot move inside its section, or null. moveSection() does the move: a line has the same key and place. */
export function lineMoveBlockedReason(
  lines: Array<{ _key: string }>,
  key: string,
  direction: 'up' | 'down',
  liveJob: boolean,
  sentQuote: boolean,
): string | null {
  const index = lines.findIndex((line) => line._key === key);
  if (index < 0) return 'This product is not in the section.';
  if (lines.length === 1) return 'This is the only product in the section.';
  if (direction === 'up' && index === 0) return 'Already the first product.';
  if (direction === 'down' && index === lines.length - 1) return 'Already the last product.';
  if (liveJob) return 'A section with a scheduled job keeps its order.';
  // Orders take a product from its lines in this order, so a move could change which sent price the next one uses.
  if (sentQuote) return 'Products on a sent quote keep their order.';
  return null;
}

/**
 * Swaps a section with its neighbour and swaps their two positions; every other section keeps its
 * own. A swap touching a shared position renumbers the quote 1..n (never sent, so no draws).
 */
export function moveSection<T extends { _key: string; sort_order: number }>(
  sections: T[],
  key: string,
  direction: 'up' | 'down',
): T[] {
  const index = sections.findIndex((sec) => sec._key === key);
  const target = direction === 'up' ? index - 1 : index + 1;
  if (index < 0 || target < 0 || target >= sections.length) return sections;
  const a = sections[index];
  const b = sections[target];
  const next = [...sections];
  // A swap that touches a shared position would leave the saved order unlike the screen, so renumber
  // (only reachable before the quote is sent: a sent quote never moves).
  const shared = (value: number) => sections.filter((sec) => sec.sort_order === value).length > 1;
  if (shared(a.sort_order) || shared(b.sort_order)) {
    [next[index], next[target]] = [b, a];
    return next.map((sec, i) => ({ ...sec, sort_order: i + 1 }));
  }
  next[index] = { ...b, sort_order: a.sort_order };
  next[target] = { ...a, sort_order: b.sort_order };
  return next;
}

/** E1: parses the section Acres box like a line's Acres box; null unless a number > 0. */
export function parseSectionAcres(value: string): number | null {
  const acres = parseFloat(value);
  return Number.isFinite(acres) && acres > 0 ? acres : null;
}

type AcresItem = {
  _key: string;
  product_id: string;
  acres: number | null;
  acres_source?: 'field' | 'typed';
  acres_prefill?: string;
  acres_confirmed?: boolean;
  calc_mode?: 'rate_acres' | 'units_direct';
};

/**
 * E1: what "Fill blank lines" does to one line, for the action and its hint alike. 'blank': a
 * product line with blank or 0 acres (as the field fill). 'refill': a line this box filled since the
 * last save or reload (`boxFilled`: key -> the acres it set) whose acres still match, so a typo is
 * fixed by filling again. null: left alone.
 */
function fillKind(item: AcresItem, boxFilled: ReadonlyMap<string, number>): 'blank' | 'refill' | null {
  if (!item.product_id) return null;
  if ((item.acres ?? 0) === 0) return 'blank';
  // A later acres check (e.g. the product was changed) makes the line the rep's to review, not the box's.
  return boxFilled.get(item._key) === item.acres && !item.acres_prefill ? 'refill' : null;
}

/**
 * E1 "Fill blank lines": sets `acres` on the lines fillKind picks, marked typed, never "from
 * field", with no check hint. Other acres and typed quantities are never touched (a typed-quantity
 * line keeps calc_mode; the caller's reprice keeps its quantity). Returns the keys it changed.
 */
export function fillBlankAcres<I extends AcresItem>(
  items: I[],
  acres: number,
  boxFilled: ReadonlyMap<string, number>,
): { items: I[]; changed: string[] } {
  const changed: string[] = [];
  const next = items.map((item) => {
    if (!fillKind(item, boxFilled)) return item;
    changed.push(item._key);
    return { ...item, acres, acres_source: 'typed' as const, acres_prefill: undefined, acres_confirmed: undefined };
  });
  return { items: next, changed };
}

export type FillPreview = { blank: number; refill: number; acresOnly: number; unchanged: number };

/** E1: how many product lines Fill would fill, correct, or leave alone, from the current lines. */
export function fillPreview(items: AcresItem[], boxFilled: ReadonlyMap<string, number>): FillPreview {
  const out: FillPreview = { blank: 0, refill: 0, acresOnly: 0, unchanged: 0 };
  for (const item of items) {
    if (!item.product_id) continue;
    const kind = fillKind(item, boxFilled);
    if (!kind) out.unchanged += 1;
    else {
      out[kind] += 1;
      if (item.calc_mode === 'units_direct') out.acresOnly += 1;
    }
  }
  return out;
}

const lines = (n: number) => `${n} ${n === 1 ? 'line' : 'lines'}`;

/** E1: the hint under the section Acres box. */
export function fillHint({ blank, refill, acresOnly, unchanged }: FillPreview): string {
  const parts: string[] = [];
  if (blank > 0) parts.push(`${lines(blank)} with blank or 0 acres can be filled.`);
  if (refill > 0) parts.push(`${refill} previously filled ${refill === 1 ? 'line' : 'lines'} can be updated.`);
  if (blank + refill === 0) parts.push('No blank or 0 lines to fill.');
  if (acresOnly > 0) parts.push(`Acres only on ${acresOnly} typed-quantity ${acresOnly === 1 ? 'line' : 'lines'}: the quantity stays.`);
  if (unchanged > 0) parts.push(`${lines(unchanged)} ${unchanged === 1 ? 'stays' : 'stay'} unchanged.`);
  return parts.join(' ');
}

/** E1: the message after Fill. */
export function fillResult(filled: number, corrected: number): string {
  if (filled + corrected === 0) return 'No eligible lines to fill';
  if (corrected === 0) return `Filled ${lines(filled)}`;
  if (filled === 0) return `Corrected ${lines(corrected)}`;
  return `Filled ${lines(filled)}, corrected ${corrected}`;
}

/** E2: the message after Duplicate. Product lines only; omitted lines counted one by one. */
export function copyMessage(name: string, copied: number, changed: number, omitted: number): { tone: 'success' | 'warning'; text: string } {
  const parts = [`Added "${name}" as Just quoting with ${copied} product ${copied === 1 ? 'line' : 'lines'}.`];
  if (changed > 0) parts.push(`${changed} ${changed === 1 ? 'price' : 'prices'} changed to today's price.`);
  if (omitted > 0) parts.push(`${lines(omitted)} left out: the product is turned off.`);
  parts.push(copied === 0 ? 'Add a product to it before you save.' : changed > 0 ? 'Check the prices, then save.' : 'Save the quote to keep it.');
  return { tone: changed > 0 || omitted > 0 ? 'warning' : 'success', text: parts.join(' ') };
}

type CountedLine = { product_id: string; acres: number | null };

/** The lines Save sends (those with a product); empty rows are never counted. */
function productLines<I extends CountedLine>(items: I[]): I[] {
  return items.filter((item) => !!item.product_id);
}

/** Item 1: product lines in a pass; a product picked twice counts twice. */
export function passLineCount(items: CountedLine[]): number {
  return productLines(items).length;
}

export type PassAcres = { kind: 'common'; acres: number } | { kind: 'mixed' } | null;

/**
 * F2: the pass's acres: common when every product line (typed quantity included) has the same
 * acres > 0; mixed when all are > 0 but differ; otherwise (none, blank, 0) null.
 */
export function passAcres(items: CountedLine[]): PassAcres {
  const counted = productLines(items);
  if (counted.length === 0) return null;
  if (counted.some((item) => item.acres == null || !Number.isFinite(item.acres) || item.acres <= 0)) return null;
  const acres = counted[0].acres as number;
  return counted.every((item) => item.acres === acres) ? { kind: 'common', acres } : { kind: 'mixed' };
}

/** Item 4: the pass's selling total, product lines only, summed in exact cents (the page's rule). */
export function passTotal<I extends CalcItem>(items: I[]): number {
  return computeQuoteTotals(productLines(items)).totalPrice;
}

/**
 * Item 4: a line the pass price can count. A typed quantity needs a quantity > 0. A rate line needs
 * a rate > 0 and a known stock and rate unit (the stock unit quoteCalc prices with; a blank seed or
 * each rate unit is the stock unit). Units match regardless of case; otherwise both must be in the
 * conversion list with a factor > 0: an unknown unit never borrows quoteCalc's fallback factor 1.
 */
export function lineIsComplete(item: CalcItem, product: Product | undefined, conversions: UnitConversion[]): boolean {
  if (item.calc_mode === 'units_direct') return (item.total_units_needed ?? 0) > 0;
  if (!product || !((item.actual_rate ?? 0) > 0)) return false;
  const stock = stockUnitOf(product)?.trim().toLowerCase();
  const rate = rateUnitOf(item.rate_unit, product)?.trim().toLowerCase();
  if (!stock || !rate) return false;
  const known = (unit: string) => conversions.some((c) => c.unit.toLowerCase() === unit && c.factor_oz > 0);
  // Seed and each count in their own unit; any other unit, even when both match, must be a known one.
  if (stock === rate) return product.product_form === 'seed' || product.product_form === 'each' || known(stock);
  return known(stock) && known(rate);
}

export type PassPerAcre = { kind: 'per_acre'; dollars: number } | { kind: 'incomplete' } | null;

/**
 * F2: a pass's selling price per acre: the sum of every line's exact price × rate, rounded once
 * (exactRatePerAcreSum). Never the total ÷ acres: a bought quantity (50 gal for 47.9 needed) or a
 * rounded billed quantity must not move it (Mason, 2026-12-14).
 * Acres never matter: unequal or blank acres still get a figure (Mason, 2026-12-15: "always offer a
 * price per acre ... strictly off the price per unit and entered rate"). "incomplete" for a line
 * `incomplete` flags (not countable, or missing its tier price) or with no usable rate; nothing for no
 * lines. Never uses cost.
 */
export function passPerAcre<I extends CalcItem>(
  items: I[],
  incomplete: (item: I) => boolean,
  productOf: (item: I) => Product | undefined,
  conversions: UnitConversion[],
): PassPerAcre {
  const lines = productLines(items);
  if (lines.length === 0) return null;
  if (lines.some(incomplete)) return { kind: 'incomplete' };
  const dollars = exactRatePerAcreSum(lines.map((item) => ({ item, product: productOf(item) })), conversions);
  return dollars == null ? { kind: 'incomplete' } : { kind: 'per_acre', dollars };
}
