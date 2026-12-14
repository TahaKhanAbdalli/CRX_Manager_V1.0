import { localToday, parseLocalDate } from './dateUtils';

const FORMULA_LEADING_CHAR = /^[=+\-@\t\r\n]/;
// A plain negative number ("-4.8") cannot run as a formula, and the apostrophe would turn it into text in Excel and Sheets.
// A leading zero ("-00042", an account code) is not a plain number: it keeps the apostrophe so the zeros survive.
const PLAIN_NEGATIVE_NUMBER = /^-(0|[1-9]\d*)(\.\d+)?$/;

function quoteCsv(value: string): string {
  const safeValue = FORMULA_LEADING_CHAR.test(value) && !PLAIN_NEGATIVE_NUMBER.test(value) ? `'${value}` : value;
  return `"${safeValue.replace(/"/g, '""')}"`;
}

export function formatCSVCell(value: unknown): string {
  if (value === null || value === undefined) return '""';
  if (typeof value === 'number') return String(value);
  return quoteCsv(String(value));
}

/**
 * Export data to a CSV file and trigger a download.
 * Works entirely in the browser - no server needed.
 *
 * @param data - Array of objects to export
 * @param columns - Which columns to include and what to call them
 * @param filename - Name for the downloaded file (without .csv extension)
 */
export function exportToCSV<T extends Record<string, unknown>>(
  data: T[],
  columns: { key: string; header: string; format?: (value: unknown, row: T) => string; blankAsDash?: boolean }[],
  filename: string
) {
  if (data.length === 0) return;

  // Build header row
  const headers = columns.map((col) => `"${col.header}"`).join(',');

  // Build data rows
  const rows = data.map((row) => {
    return columns
      .map((col) => {
        const value = row[col.key];
        if (value == null && col.blankAsDash) return '"-"';
        if (col.format) {
          return quoteCsv(col.format(value, row));
        }
        return formatCSVCell(value);
      })
      .join(',');
  });

  const csvContent = [headers, ...rows].join('\n');

  // Create a download link and click it
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `${filename}_${localToday()}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(link.href);
}

/**
 * Format a number as USD currency string for CSV export.
 */
export function fmtCSV(n: unknown): string {
  const num = Number(n);
  if (isNaN(num)) return '$0.00';
  return `$${num.toFixed(2)}`;
}

/**
 * Whole cents as exact dollars ("1234.56", "-1000.00"): integer arithmetic only, never floating-point dollars. Takes a
 * bigint, a whole number a browser holds exactly, or a string of digits; empty (null or '') is 0.00. Anything else is refused
 * loudly rather than written as a wrong amount.
 */
export function fmtCentsCSV(cents: unknown): string {
  const n = toBigCents(cents);
  const abs = n < 0n ? -n : n;
  return `${n < 0n ? '-' : ''}${abs / 100n}.${(abs % 100n).toString().padStart(2, '0')}`;
}

function toBigCents(v: unknown): bigint {
  if (v == null || v === '') return 0n;
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === 'string' && /^-?\d+$/.test(v)) return BigInt(v);
  throw new Error(`CSV: ${String(v)} is not a whole number of cents`);
}

/** Like fmtCSV, but a missing price stays blank instead of a false $0.00. */
export function formatProductMoneyCSV(value: unknown): string {
  return value == null ? '' : fmtCSV(value);
}

/**
 * Format a date or timestamp for CSV export. PostgreSQL date-only values are
 * read as local calendar days, not UTC midnight (which shows the day before).
 */
export function fmtDateCSV(d: unknown): string {
  if (!d) return '';
  const text = String(d);
  return /^\d{4}-\d{2}-\d{2}$/.test(text)
    ? parseLocalDate(text).toLocaleDateString()
    : new Date(text).toLocaleDateString();
}
