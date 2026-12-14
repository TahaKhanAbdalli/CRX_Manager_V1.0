import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

describe('sales report payer calculation', () => {
  it('requires the fast path to be reviewed when its source helpers change', () => {
    const directory = join(process.cwd(), 'supabase/migrations')
    const migrations = readdirSync(directory).filter(name => name.endsWith('.sql')).sort()
      .map(file => ({ file, sql: readFileSync(join(directory, file), 'utf8') }))
    const expected: Record<string, string> = {
      _sales_line_payers: '20270117130000_standing_discount_in_order_profit.sql',
      _order_item_standing_discount_20270109: '20270117130000_standing_discount_in_order_profit.sql',
      // The report's split decision and the summary it must match (Astra #15, 2026-12-10).
      _order_has_bill_split: '20261215110000_chem_sale_bill_split_invoices.sql',
      _get_sales_summary_report_cost_impl_20261019: '20261229150000_sales_reports_per_payer.sql',
      // Its page-access and cost-masking wrapper, which get_sales_report_with_total copies.
      get_sales_summary_report: '20270201100000_page_access_locks_reports.sql',
      // The two other helpers the migration's STABLE preflight checks (Luna r1).
      _bill_split_line_shares: '20261215110000_chem_sale_bill_split_invoices.sql',
      _invoice_line_tax_shares_20270109: '20270109100400_sales_tax_not_revenue.sql',
    }
    for (const [name, migration] of Object.entries(expected)) {
      // A later CREATE, or an ALTER (volatility, rename), quoted or not, needs a parity review.
      const definition = new RegExp(`\\b(?:CREATE\\s+(?:OR\\s+REPLACE\\s+)?|ALTER\\s+)FUNCTION\\s+(?:IF\\s+EXISTS\\s+)?(?:"?public"?\\.)?"?${name}"?\\s*\\(`, 'i')
      const latest = migrations.filter(({ sql }) => definition.test(sql)).at(-1)?.file
      expect(latest, `${name} changed: recheck the report fast path against the payer calculation`).toBe(migration)
    }
  })
})
