# Field Profitability footer behavior for #2948

Mason chose option 1 on 2026-12-10. Exclude unassigned-field margin from the footer Margin / Acre. All report rows still contribute to the footer totals for revenue, cost, and margin.

- The report returns unassigned rows with a null field ID and zero acres. Use the field ID to identify these rows. Assigned-field rows keep their existing contribution, including any assigned rows whose acreage is zero.
- Divide assigned-field margin in cents by the existing acreage total and truncate toward zero. Show zero when the acreage total is zero.
- Change the calculation in `src/pages/FieldProfitability.tsx` and cover the rendered footer in `src/pages/FieldProfitability.test.tsx`. The report function, access rules, stored amounts, and CSV behavior stay the same. Record option 1 in `docs/manual/decision-log.d/2026-12-10-field-margin-2948.md`.

Staging base `c7fa172c1311cf85a06c04e2f477bbf55918e5a2`. Migration `20260722092928_field_profitability_report_rpc.sql` defines the assigned and unassigned rows. Migration `20261019010000_cost_margin_admin_only_rpc_leaks.sql` preserves that report behind its admin guard. The existing page and row type already use a null field ID for the unassigned bucket. The issue limits the change to that bucket, so the assigned-only test includes an assigned zero-acre row to preserve its current contribution.

## Proof

- With assigned and unassigned money, check that the rendered footer retains total revenue, cost, and margin and that Margin / Acre uses only the assigned margin.
- With assigned rows only, check the same totals and existing round-toward-zero behavior. Use a negative fractional cent to verify the rounding direction. The existing zero-acre page test covers division by zero.
- Call the unchanged report as the fixture admin in a local migrated database and check the deployed function's unassigned-row definition. The local database returned no report rows, so the populated cases use invented rows in the browser and page tests.
- Exercise the local page with invented report rows. Open one ready PR to staging after Luna and Sol review. The Claude merge captain owns the staging check after merge. Revert the application commit to roll back.
