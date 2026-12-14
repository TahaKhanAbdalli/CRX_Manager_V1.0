import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';
import { exportToCSV, fmtCSV, fmtDateCSV, formatCSVCell, formatProductMoneyCSV } from './csvExport';

describe('fmtCSV', () => {
  it('formats a positive number as USD', () => {
    expect(fmtCSV(123.456)).toBe('$123.46');
  });

  it('formats zero', () => {
    expect(fmtCSV(0)).toBe('$0.00');
  });

  it('formats negative numbers', () => {
    expect(fmtCSV(-50)).toBe('$-50.00');
  });

  it('formats string numbers', () => {
    expect(fmtCSV('99.9')).toBe('$99.90');
  });

  it('returns $0.00 for NaN input', () => {
    expect(fmtCSV('not a number')).toBe('$0.00');
  });

  it('returns $0.00 for null', () => {
    expect(fmtCSV(null)).toBe('$0.00');
  });

  it('returns $0.00 for undefined', () => {
    expect(fmtCSV(undefined)).toBe('$0.00');
  });
});

describe('formatProductMoneyCSV', () => {
  it('leaves a missing price blank instead of $0.00', () => {
    expect(formatProductMoneyCSV(null)).toBe('');
    expect(formatProductMoneyCSV(undefined)).toBe('');
  });

  it('keeps a real zero and real prices', () => {
    expect(formatProductMoneyCSV(0)).toBe('$0.00');
    expect(formatProductMoneyCSV('12.5')).toBe('$12.50');
  });
});

describe('fmtDateCSV', () => {
  it('formats a valid date string', () => {
    const result = fmtDateCSV('2026-01-15');
    // toLocaleDateString output varies by locale, just check it's non-empty
    expect(result).toBeTruthy();
    expect(result.length).toBeGreaterThan(0);
  });

  it('formats an ISO datetime string', () => {
    const result = fmtDateCSV('2026-06-15T10:30:00Z');
    expect(result).toBeTruthy();
  });

  it('returns empty string for null', () => {
    expect(fmtDateCSV(null)).toBe('');
  });

  it('returns empty string for undefined', () => {
    expect(fmtDateCSV(undefined)).toBe('');
  });

  it('returns empty string for empty string', () => {
    expect(fmtDateCSV('')).toBe('');
  });
});

describe('fmtDateCSV date-only values', () => {
  it('preserves the calendar day of a PostgreSQL date-only value in Chicago time', async () => {
    vi.stubEnv('TZ', 'America/Chicago');
    try {
      const { fmtDateCSV: fmtDateInChicago } = await import('./csvExport');
      // This proves the host is exercising the negative-offset failure mode:
      // the former `new Date(dateOnly)` implementation returns 8/19 here.
      expect(new Date('2026-08-20').toLocaleDateString()).toBe('8/19/2026');
      expect(fmtDateInChicago('2026-08-20')).toBe('8/20/2026');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('formatCSVCell', () => {
  it('neutralizes formula-leading text values', () => {
    expect(formatCSVCell('=SUM(A1:A2)')).toBe('"\'=SUM(A1:A2)"');
    expect(formatCSVCell('+cmd')).toBe('"\'+cmd"');
    expect(formatCSVCell('-cmd')).toBe('"\'-cmd"');
    expect(formatCSVCell('@cmd')).toBe('"\'@cmd"');
  });

  it('leaves a plain negative number as a number, but still neutralizes a minus that starts anything else', () => {
    expect(formatCSVCell('-4.8')).toBe('"-4.8"');
    expect(formatCSVCell('-22.50')).toBe('"-22.50"');
    expect(formatCSVCell('-4.8+1')).toBe('"\'-4.8+1"');
    expect(formatCSVCell('-1,2')).toBe('"\'-1,2"');
    expect(formatCSVCell('-')).toBe('"\'-"');
    expect(formatCSVCell('-00042')).toBe('"\'-00042"');
    expect(formatCSVCell('-0.5')).toBe('"-0.5"');
  });

  it('neutralizes tab, carriage-return, and line-feed leading values', () => {
    expect(formatCSVCell('\t=SUM(A1:A2)')).toBe('"\'\t=SUM(A1:A2)"');
    expect(formatCSVCell('\r=SUM(A1:A2)')).toBe('"\'\r=SUM(A1:A2)"');
    expect(formatCSVCell('\n=SUM(A1:A2)')).toBe('"\'\n=SUM(A1:A2)"');
  });

  it('escapes quotes after neutralizing values', () => {
    expect(formatCSVCell('="hello"')).toBe('"\'=""hello"""');
  });

  it('keeps a product name with a comma and quote safe when it starts like a formula', () => {
    expect(formatCSVCell('=Grower, "Special"')).toBe('"\'=Grower, ""Special"""');
  });
});

describe('exportToCSV', () => {
  let createElementSpy: MockInstance<typeof document.createElement>;
  let createObjectURLSpy: MockInstance<typeof URL.createObjectURL>;
  let revokeObjectURLSpy: MockInstance<typeof URL.revokeObjectURL>;
  let mockLink: { href: string; download: string; click: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    mockLink = { href: '', download: '', click: vi.fn() };
    createElementSpy = vi.spyOn(document, 'createElement').mockReturnValue(mockLink as unknown as HTMLElement);
    vi.spyOn(document.body, 'appendChild').mockImplementation(() => mockLink as unknown as HTMLElement);
    vi.spyOn(document.body, 'removeChild').mockImplementation(() => mockLink as unknown as HTMLElement);
    createObjectURLSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fake-url');
    revokeObjectURLSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  });

  it('does nothing when data is empty', () => {
    exportToCSV([], [{ key: 'name', header: 'Name' }], 'test');
    expect(createElementSpy).not.toHaveBeenCalled();
  });

  it('creates a download link and clicks it', () => {
    const data = [{ name: 'Alice', age: 30 }];
    const columns = [
      { key: 'name', header: 'Name' },
      { key: 'age', header: 'Age' },
    ];
    exportToCSV(data, columns, 'users');

    expect(createElementSpy).toHaveBeenCalledWith('a');
    expect(mockLink.click).toHaveBeenCalled();
    expect(mockLink.download).toContain('users_');
    expect(mockLink.download).toContain('.csv');
    expect(revokeObjectURLSpy).toHaveBeenCalled();
  });

  it('uses custom format function when provided', () => {
    const data = [{ price: 10.5 }];
    const columns = [
      { key: 'price', header: 'Price', format: (v: unknown) => `$${Number(v).toFixed(2)}` },
    ];
    exportToCSV(data, columns, 'prices');

    // Verify the blob was created (we can't easily inspect blob content in jsdom,
    // but we verify the flow executed)
    expect(createObjectURLSpy).toHaveBeenCalled();
  });

  it('writes a formatted negative number with no apostrophe in front', async () => {
    const columns = [{ key: 'm', header: 'Margin %', format: (v: unknown) => Number(v).toFixed(1) }];
    exportToCSV([{ m: -4.8 }, { m: 12 }], columns, 'margins');
    const blob = createObjectURLSpy.mock.calls[0][0] as Blob;
    expect(await blob.text()).toBe('"Margin %"\n"-4.8"\n"12.0"');
  });

  it('handles null/undefined values in data', () => {
    const data = [{ name: null, desc: undefined }] as Array<Record<string, unknown>>;
    const columns = [
      { key: 'name', header: 'Name' },
      { key: 'desc', header: 'Description' },
    ];
    // Should not throw
    expect(() => exportToCSV(data, columns, 'test')).not.toThrow();
  });

  it('escapes double quotes in values', () => {
    const data = [{ name: 'He said "hello"' }];
    const columns = [{ key: 'name', header: 'Name' }];
    // Should not throw — quotes are escaped to ""
    expect(() => exportToCSV(data, columns, 'test')).not.toThrow();
  });
});
