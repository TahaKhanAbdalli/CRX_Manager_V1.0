import { parseDollarsToCents } from './parseCents';

// Use only whole OCR tokens. A partial match can turn a pack size into the order
// quantity, or drop the last digits from a fractional-cent supplier price.
const purchaseOrderUnit = /^(?:PKG|GL|GALS?|GALLONS?|KG|L|CS|BX|BOX|PAILS?|LBS?|OZ|QT|QUART|PT|PINT|CASES?|EA|EACH|TON|BAGS?|JUGS?|DRUMS?|TOTE)$/i;
const decimal = /^(?:\d+|[1-9]\d{0,2}(?:,\d{3})+)(?:\.\d+)?$/;
const packLabel = /(?:\b(?:pack|pkg|size|pack of|package(?: of)?)\s*[:=-]?|\s-|\d\s*[x×])\s*$/i;
const date = /^\d{1,2}\/\d{1,2}\/\d{4}\s+/;

function supplierAmount(token: string) {
  const text = token.replace(/^\$/, '');
  return decimal.test(text) ? text.replaceAll(',', '') : null;
}

// Compare the supplier's own figures to the nearest cent without changing
// the unit price. Fractional-cent prices still need an explicit admin edit.
function matchesLineTotal(quantity: string, price: string, cents: number) {
  const places = (value: string) => value.split('.')[1]?.length ?? 0;
  const scale = 10n ** BigInt(places(quantity) + places(price));
  const product = BigInt(quantity.replace('.', '')) * BigInt(price.replace('.', '')) * 100n;
  return (product + scale / 2n) / scale === BigInt(cents);
}

function isValidExtendedAmount(rawQuantity: string, price: string, extended: string, repeatedUnit: boolean, markedPair: boolean) {
  // Without separate markers a single amount can split into a matching pair ($1 20.00).
  if (!markedPair && !repeatedUnit) return false;
  const total = parseDollarsToCents(extended);
  return total !== null && Number.isSafeInteger(total) && matchesLineTotal(rawQuantity, price, total);
}

function ambiguousDescription(description: string) {
  // Fragments of a number, detached signs and joined item rows are not product labels.
  return /(?:^|\s)(?:[\d,.]+|[+−–—-])$|\b\d[\d,.]*\s+\d[\d,.]*(?:\s|$)/.test(description)
    || /^(?:grand total|subtotal|total|sales tax|tax|amount due|balance due|discount|deposit|credit)\b/i.test(description)
    || /\b(?:freight|shipping|handling|surcharges?|charges?|fees?)\b/i.test(description)
    || packLabel.test(description) || description.includes('$');
}

function orderColumns(tokens: string[], at: number) {
  const rawQuantity = tokens[at - 1].replaceAll(',', '');
  const quantity = Number(rawQuantity);
  if (quantity <= 0 || !Number.isFinite(quantity) || quantity > Number.MAX_SAFE_INTEGER
    || String(quantity) !== rawQuantity.replace(/^0+(?=\d)/, '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')) return null;

  const name = tokens.slice(0, at - 1);
  const description = name.join(' ');
  if (ambiguousDescription(description)) return null;
  if (name.some(token => purchaseOrderUnit.test(token.replace(/^[+-]?[\d,.]+(?=[a-z])/i, '')) && /^[-+\d.]/.test(token))) return null;
  for (let i = 1; i < name.length; i++) {
    if (purchaseOrderUnit.test(name[i]) && /\d/.test(name[i - 1])
      && (!decimal.test(name[i - 1]) || !packLabel.test(name.slice(0, i - 1).join(' ')))) return null;
  }
  return { rawQuantity, quantity, description };
}

const streetAddress = /^\d+\s+(?:(?:[a-z.-]+|\d+(?:st|nd|rd|th))\s+){1,5}(?:ave|avenue|street|st|rd|road|lane|ln|drive|dr|hwy|blvd|boulevard)\.?(?:, [a-z .-]+,? [a-z]{2} \d{5}(?:-\d{4})?)?$/i;

function orderAmounts(tokens: string[], at: number, rawQuantity: string, dated: boolean) {
  const price = supplierAmount(tokens[at + 1]);
  // Bound the decimal scale before converting a noisy OCR token to BigInt.
  if (price === null || price.length > 40 || !Number.isFinite(Number(price))) return null;
  const rest = tokens.slice(at + 2);
  const repeatedUnit = dated && rest[0]?.toUpperCase() === tokens[at].toUpperCase();
  if (repeatedUnit) rest.shift();
  const street = streetAddress.test(rest.join(' '));
  const extended = (rest.length && !street) ? supplierAmount(rest[0]) : null;
  // Fractional package counts can describe pack size rather than ordered
  // quantity, so keep them in manual review even when a price is explicit.
  if (!Number.isInteger(Number(rawQuantity))) return null;
  if (extended === null && repeatedUnit) return null;
  const currencyPrice = tokens[at + 1].startsWith('$');
  if (!currencyPrice && !/\.\d{2,}$/.test(price)) return null;
  // A bare number after a volume or weight could be the missing pack count.
  if (!currencyPrice && extended === null && !/^(?:CS|CASE|CASES|EA|EACH|PKG)$/i.test(tokens[at])) return null;
  if (extended !== null) {
    const markedPair = currencyPrice && rest[0].startsWith('$');
    if (!isValidExtendedAmount(rawQuantity, price, extended, repeatedUnit, markedPair)) return null;
    rest.shift();
  }
  return { price, extended, rest };
}

export function recognizePurchaseOrderLine(line: string) {
  const originalDate = date.test(line.trim());
  if ((line.match(/\d{1,2}\/\d{1,2}\/\d{4}/g) ?? []).length > 1
    || line.includes('--- PAGE BREAK ---')) return null;
  const row = line.trim().replace(date, '').replace(/\$\s+(?=\d)/g, '$');
  const tokens = row.split(/\s+/);
  // A unit immediately followed by a price ends the quantity column.
  // "Sample Pack 4 EA 12 CASE $10.00" belongs to CASE, not EA.
  const at = tokens.findIndex((t, i) => i > 0 && purchaseOrderUnit.test(t)
    && decimal.test(tokens[i - 1]) && supplierAmount(tokens[i + 1] ?? '') !== null
    && (!purchaseOrderUnit.test(tokens[i + 2] ?? '') || (originalDate && t.toUpperCase() === 'GL' && tokens[i + 2].toUpperCase() === 'GL')));
  if (at < 2) return null;
  const columns = orderColumns(tokens, at);
  if (!columns) return null;
  const { rawQuantity, quantity, description } = columns;
  const amounts = orderAmounts(tokens, at, rawQuantity, originalDate);
  if (!amounts) return null;
  const { price, extended, rest } = amounts;

  // Only a recognizable address may follow the amounts, never another product.
  const suffix = rest.join(' ');
  if (suffix && !/^(?:ship here|ship to)$/i.test(suffix)) {
    const address = suffix.replace(/^ship to:?\s+/i, '');
    if (!streetAddress.test(address) || /[$]|\d+\.\d+/.test(address)) return null;
    const words = address.replace(/\bbox (?:rd|road)\b/i, '').split(/\s+/);
    if (words.some(word => purchaseOrderUnit.test(word))) return null;
  }

  return {
    product_name: description,
    quantity,
    unit_size: tokens[at],
    unit_cost_text: price,
    extended_total_text: extended,
    hasTotal: extended !== null,
  };
}
