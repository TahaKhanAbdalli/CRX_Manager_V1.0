**LOCAL CANDIDATE — NOT APPLIED.** `20270423150000_sales_report_distinct_total.sql` (SQL sha256: `cb3f4f9217bbe9b30fbe1d7ed6d7311bc057f24068c3e35dda8b021786f1bac3`) adds a read-only operation that returns grouped sales and an overall distinct order count from one payer-aware dataset. Existing reports and callers stay unchanged. Sales Reports page access, active admin or sales-rep membership, and admin-only cost visibility remain required.

The screen change is separate and must wait for this migration to be applied through the approved process. The generated RPC type is also deferred to that screen PR: there is no caller in this change, and the type file overlaps other open PRs.

Rollback requires a reviewed migration that drops the new function after all its callers have been removed. No live apply is authorized in this work.
Smoke chain: `scripts/smoke/smoke-sales-report-with-total.sql` (spec `get_sales_report_with_total`, read-only) runs live after the apply; the container prover `scripts/smoke/prove-sales-distinct-total-real-schema.mjs` runs it on its fixtures too.
