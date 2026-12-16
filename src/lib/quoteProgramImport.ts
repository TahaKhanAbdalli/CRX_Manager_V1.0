import type { Product, UnitConversion } from '../types';
import { getConversionFactor, isTierPriceMissing, recalcItem, type CalcItem } from './quoteCalc';
import { assignQuoteProduct } from './quoteProductLine';
import { FORM_UNIT_RULES, isWholeItemUnit, rateUnitOptionsForProduct } from './units';

type SavedRow = {
  number: number;
  productId: string | null;
  readable: boolean;
  savedName: string;
  rate: unknown;
  rateUnit: string | undefined;
  pass: string;
  staffNote: string;
};

type SavedProgram = {
  position: number;
  name: string;
  crop: string;
  season: string;
  rows: SavedRow[];
};

type ParsedPrograms =
  | { kind: 'unreadable' }
  | { kind: 'parsed'; programs: SavedProgram[]; skippedProgramRows: number[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function readRow(value: unknown, index: number): SavedRow {
  const row = isRecord(value) ? value : {};
  const { product_id: id, rate_unit: unit } = row;
  return {
    number: index + 1,
    productId: typeof id === 'string' ? id : null,
    readable: typeof id === 'string' && (unit === undefined || typeof unit === 'string'),
    savedName: typeof row.product_name === 'string' ? row.product_name.trim() : '',
    rate: row.rate,
    rateUnit: typeof unit === 'string' ? unit : undefined,
    pass: (typeof row.section_name === 'string' && row.section_name.trim()) || 'Program pass',
    staffNote: typeof row.notes === 'string' ? row.notes.trim() : '',
  };
}

function isProgram(value: unknown): value is {
  name: string; crop_type: string; season: string; items: unknown[]; is_active: boolean;
} {
  return isRecord(value)
    && typeof value.name === 'string' && !!value.name.trim()
    && typeof value.crop_type === 'string'
    && typeof value.season === 'string'
    && typeof value.is_active === 'boolean'
    && Array.isArray(value.items);
}

/** A missing settings row (including an RLS-filtered read) is an empty list. */
export function parseQuotePrograms(settingValue: string | null): ParsedPrograms {
  let stored: unknown;
  try {
    stored = settingValue === null ? [] : JSON.parse(settingValue);
  } catch {
    return { kind: 'unreadable' };
  }
  if (!Array.isArray(stored)) return { kind: 'unreadable' };

  const programs: SavedProgram[] = [];
  const skippedProgramRows: number[] = [];
  stored.forEach((value: unknown, position) => {
    if (!isProgram(value)) {
      skippedProgramRows.push(position + 1);
    } else if (value.is_active === true) {
      // Position is the identity. Stored IDs may be missing or duplicated.
      programs.push({
        position, name: value.name, crop: value.crop_type, season: value.season, rows: value.items.map(readRow),
      });
    }
  });
  return { kind: 'parsed', programs, skippedProgramRows };
}

const ACRES_ERROR = 'Enter acres as a number of 0 or more.';

// quoteCalc and the save payload use String(number). Compare decimal values without expanding exponents.
function decimalKey(text: string) {
  const [mantissa, exponent = '0'] = text.split(/e/i);
  const [whole, fraction = ''] = mantissa.replace(/^-/, '').split('.');
  const digits = (whole + fraction).replace(/^0+/, '');
  if (!digits) return '0';
  const significant = digits.match(/^\d*[1-9]/)?.[0];
  return `${significant}e${digits.length - fraction.length + Number(exponent)}`;
}

export function parseQuoteProgramAcres(value: string): { acres: number | null; error?: string; incomplete?: true } {
  if (value === '') return { acres: null };
  if (value === '.') return { acres: null, incomplete: true };
  // Accept number-input values and keep a trailing decimal point valid while typing.
  const acres = Number(value);
  if (!/^-?(?:\d*\.\d+|\d+\.?)(?:e[+-]?\d+)?$/i.test(value) || !Number.isFinite(acres) || acres < 0) {
    return { acres: null, error: ACRES_ERROR };
  }
  if (decimalKey(value) !== decimalKey(String(acres))) {
    return { acres: null, error: 'Enter acres with fewer significant digits.' };
  }
  return { acres };
}

function findConversion(unit: string, conversions: UnitConversion[]) {
  return conversions.find((row) => row.unit.toLowerCase() === unit.toLowerCase());
}

function hasPositiveFactor(row: UnitConversion | undefined): row is UnitConversion {
  return row != null && Number.isFinite(row.factor_oz) && row.factor_oz > 0;
}

function isCountUnit(unit: string) {
  return ['ea', 'unit'].includes(unit.toLowerCase());
}

function validStockUnit(product: Product, conversions: UnitConversion[]) {
  const form = product.product_form;
  const isCountForm = form === 'seed' || form === 'each';
  const unit = isCountForm ? product.inventory_unit : product.inventory_unit || product.unit_size;
  const conversion = unit ? findConversion(unit, conversions) : undefined;
  if (!unit || !hasPositiveFactor(conversion)) return null;
  if (isCountForm) {
    return FORM_UNIT_RULES[form].some((allowed) => allowed.toLowerCase() === unit.toLowerCase()) ? unit : null;
  }
  return !isCountUnit(unit) && conversion.unit_type === form ? unit : null;
}

function readRateUnit(row: SavedRow, product: Product, stockUnit: string, conversions: UnitConversion[]) {
  const form = product.product_form;
  const savedUnit = row.rateUnit ?? '';
  if (form === 'seed' || form === 'each') {
    if (!savedUnit.trim() || savedUnit.toLowerCase() === stockUnit.toLowerCase()) return { unit: stockUnit };
  } else {
    if (!savedUnit.trim()) return { reason: 'No rate unit in the program' };
    if (isCountUnit(savedUnit)) return { reason: 'Count units must be entered by hand' };
    const options = rateUnitOptionsForProduct(conversions, form, stockUnit);
    const option = options.find((candidate) => savedUnit === candidate.unit) ?? findConversion(savedUnit, options);
    if (option && hasPositiveFactor(findConversion(option.unit, conversions))) return { unit: option.unit };
  }
  return { reason: `Program unit '${savedUnit}' doesn't fit this product` };
}

function buildLine(product: Product, tier: number, rate: number, unit: string, acres: number | null) {
  const empty: CalcItem & { calc_mode: 'rate_acres'; price_override: null; price_unit: string | null } = {
    product_id: '', sort_order: 1, notes: null, price_per_unit: 0, price_override: null,
    current_cost: 0, suggested_rate: null, actual_rate: null, rate_unit: null, oz_per_acre: null,
    price_per_acre: null, acres: null, total_units_needed: null, unit_size: null,
    profit: 0, total_price: 0, net_margin: 0, calc_mode: 'rate_acres', price_unit: null,
  };
  return {
    ...assignQuoteProduct(empty, { ...product }, tier),
    actual_rate: rate,
    rate_unit: unit,
    acres,
    ...(acres === null ? {} : { acres_source: 'typed' as const }),
  };
}

type ProgramLine = ReturnType<typeof buildLine>;
type AcceptedRow = {
  number: number; line: ProgramLine; stockUnit: string; staffNote: string; wholeItemWarning: string | null;
  rateFactor: number; stockFactor: number;
};
type SkippedRow = { number: number; productId: string | null; productName: string; reason: string };
type ProgramPass = { name: string; rows: (AcceptedRow | SkippedRow)[] };

export type QuoteProgramPreview = {
  customerId: string;
  tier: number;
  acres: number | null;
  passes: ProgramPass[];
  acceptedCount: number;
};

type PreviewInputs = {
  customerId: string;
  tier: number;
  products: readonly Product[];
  conversions: UnitConversion[];
  acres: number | null;
};

// quote_items uses unconstrained numeric columns. Keep the hundredths used by the
// quote calculator within the browser's safe-integer range, and acres within its safe whole numbers.
const MAX_QUOTE_HUNDREDTHS_AMOUNT = Number.MAX_SAFE_INTEGER / 100;
const AMOUNT_TOO_LARGE = 'Amount too large; check the rate and acres';

function checkRow(row: SavedRow, product: Product | undefined, inputs: PreviewInputs): AcceptedRow | SkippedRow {
  const skip = (reason: string): SkippedRow => ({
    number: row.number, productId: row.productId, productName: row.savedName, reason,
  });
  if (!row.readable) return skip('Could not be read');
  if (!product) return skip('Product no longer active or not found');
  if (!product.product_form || !['liquid', 'dry', 'seed', 'each'].includes(product.product_form)) {
    return skip("Product's form is not set or not supported; fix it on the product page");
  }
  const stockUnit = validStockUnit(product, inputs.conversions);
  if (!stockUnit) return skip("Product's stock unit can't be used for rates; fix it on the product page");
  if (row.rate == null) return skip('No rate in the program');
  if (typeof row.rate !== 'number' || !Number.isFinite(row.rate) || row.rate <= 0) {
    return skip('Program rate is not a positive number');
  }
  const rateUnit = readRateUnit(row, product, stockUnit, inputs.conversions);
  if (rateUnit.unit === undefined) return skip(rateUnit.reason);
  if (isTierPriceMissing(product, inputs.tier)) return skip("No price for this customer's tier");
  // The hand picker has no additional product eligibility rule after the active catalog filter.
  if (inputs.acres !== null && inputs.acres < 0) return skip(ACRES_ERROR);
  if (inputs.acres !== null && !(inputs.acres <= Number.MAX_SAFE_INTEGER)) {
    return skip(AMOUNT_TOO_LARGE);
  }
  const draft = buildLine(product, inputs.tier, row.rate, rateUnit.unit, inputs.acres);
  const line = recalcItem<ProgramLine>(draft, product, inputs.tier, inputs.conversions);
  if (![line.total_units_needed, line.price_per_unit, line.total_price, line.oz_per_acre, line.price_per_acre].every(
    (amount) => amount !== null && Math.abs(amount) <= MAX_QUOTE_HUNDREDTHS_AMOUNT,
  )) {
    return skip(AMOUNT_TOO_LARGE);
  }
  const quantity = line.total_units_needed;
  const wholeItemWarning = quantity !== null && isWholeItemUnit(stockUnit) && !Number.isInteger(quantity)
    ? `${product.product_name} is sold by the whole item, so ${quantity} can't be saved. Change the acres or rate after adding.`
    : null;
  return {
    number: row.number, line, stockUnit, staffNote: row.staffNote, wholeItemWarning,
    rateFactor: getConversionFactor(rateUnit.unit, inputs.conversions),
    stockFactor: getConversionFactor(stockUnit, inputs.conversions),
  };
}

export function previewQuoteProgram(program: SavedProgram, inputs: PreviewInputs): QuoteProgramPreview {
  const products = new Map(inputs.products.filter((product) => product.is_active === true).map((product) => [product.id, product]));
  const passes = new Map<string, ProgramPass>();
  let acceptedCount = 0;
  for (const row of program.rows) {
    const key = row.pass.toLowerCase();
    const pass = passes.get(key) ?? { name: row.pass, rows: [] };
    const checked = checkRow(row, row.productId === null ? undefined : products.get(row.productId), inputs);
    pass.rows.push(checked);
    passes.set(key, pass);
    if ('line' in checked) acceptedCount++;
  }
  return { customerId: inputs.customerId, tier: inputs.tier, acres: inputs.acres, passes: [...passes.values()], acceptedCount };
}

function reviewValues(row: AcceptedRow | SkippedRow) {
  if ('reason' in row) return [row.number, row.productId, row.productName, row.reason];
  const { line, stockUnit, staffNote } = row;
  const { product } = line;
  // Compare the recorded package fields in the same precedence as the quote's package label.
  const container = product.container_size != null && product.container_unit
    ? [product.container_size, product.container_unit] : null;
  const packageValue = product.packaging_variant || product.unit_size || container;
  return [
    row.number, line.product_id, product.product_name, packageValue, line.actual_rate, line.rate_unit,
    stockUnit, row.rateFactor, row.stockFactor, line.total_units_needed, line.price_per_unit,
    line.price_unit, line.price_per_acre, line.total_price, staffNote,
  ];
}

export function quoteProgramPreviewRowsChanged(before: QuoteProgramPreview, after: QuoteProgramPreview): boolean {
  const compared = (preview: QuoteProgramPreview) => preview.passes.map((pass) => [pass.name, pass.rows.map(reviewValues)]);
  return JSON.stringify(compared(before)) !== JSON.stringify(compared(after));
}

export function quoteProgramPreviewChanged(before: QuoteProgramPreview, after: QuoteProgramPreview): boolean {
  return before.customerId !== after.customerId || before.tier !== after.tier
    || before.acres !== after.acres || quoteProgramPreviewRowsChanged(before, after);
}

type SectionContext = {
  _key: string;
  sort_order: number;
  items: readonly { _key: string }[];
};

type StarterSection = SectionContext & {
  id?: string;
  section_name: string;
  section_notes?: string | null;
  section_header_notes?: string | null;
  field_id?: string | null;
  needed_by_date?: string | null;
  timing?: string | null;
  confidence?: string | null;
  confidence_set_at_switch_on?: boolean;
  confidence_reviewed?: boolean;
};

export function canReplaceQuoteStarter(sections: readonly StarterSection[], starterKey: string | null): boolean {
  const [section] = sections;
  return sections.length === 1 && section._key === starterKey
    && section.id == null && section.items.length === 0 && section.section_name === 'Section 1'
    && !section.section_notes && !section.section_header_notes && !section.field_id && !section.needed_by_date
    && section.timing == null && section.confidence == null
    && !section.confidence_set_at_switch_on && !section.confidence_reviewed;
}

type ProgramSectionDraft = {
  _key: string;
  section_name: string;
  section_notes: null;
  section_header_notes: null;
  needed_by_date: null;
  field_id: null;
  confidence: null;
  items: (ProgramLine & { _key: string })[];
};

export function buildQuoteProgramSections(
  preview: QuoteProgramPreview, currentSections: readonly SectionContext[], keyPrefix: string,
): ProgramSectionDraft[] {
  const usedKeys = new Set(currentSections.flatMap((section) => [section._key, ...section.items.map((item) => item._key)]));
  let keyIndex = 0;
  const nextKey = () => {
    let key: string;
    do {
      key = `${keyPrefix}-${++keyIndex}`;
    } while (usedKeys.has(key));
    return key;
  };
  return preview.passes.flatMap((pass) => {
    const lines = pass.rows.flatMap((row) => 'line' in row ? [row.line] : []);
    if (!lines.length) return [];
    return [{
      _key: nextKey(), section_name: pass.name, confidence: null,
      section_notes: null, section_header_notes: null, needed_by_date: null, field_id: null,
      items: lines.map((line, index) => ({ ...line, _key: nextKey(), sort_order: index + 1 })),
    }];
  });
}

export type QuoteProgramImportResult = {
  quoteId: string;
  customerId: string;
  tier: number;
  programName: string;
  sections: ProgramSectionDraft[];
};

/** Call inside the quote's functional state update, using the latest sections. */
export function appendQuoteProgramSections<T extends StarterSection>(
  current: T[], added: readonly ProgramSectionDraft[], starterKey: string | null,
): (T | (ProgramSectionDraft & { sort_order: number }))[] {
  if (!added.length) return current;
  const kept = canReplaceQuoteStarter(current, starterKey) ? [] : current;
  const lastOrder = kept.reduce((highest, section) => Math.max(highest, section.sort_order), -Infinity);
  const nextOrder = kept.length ? lastOrder + 1 : 1;
  return [...kept, ...added.map((section, index) => ({ ...section, sort_order: nextOrder + index }))];
}
