# Sales-summary actor sweep disposition

## Outcome and evidence

For #3324, re-review the existing actor-forgery exception for `get_sales_summary_report`. Its `p_group_by` parameter selects a grouping and is not an actor identity. This changes only the sweep record, not report access, financial calculations, app behavior, migrations or live data.

Read-only live checks against project `rhyzpcqhnizqbxphqdkr` on 2026-12-10 and the sweep's captured contracts show that the report wrapper, private report implementation, identity source and role helpers match the existing reviewed contract. The only changed pin is `_require_page_access(text)`. Since the pinned `20270201100000` version, migration `20270228210000` added the Inventory page and `20270417091500` added Customers and active Office users there; the `sales-reports` rule still permits only active admins or sales reps with page access. The helper is owned by postgres, with direct EXECUTE for postgres and authenticated. The wrapper still masks cost, profit and margin for non-admins. The live report implementation is postgres-only and still requires an active admin or sales rep.

## Proposed change and proof

- Update only `_require_page_access` in the existing actor entry whose other pins match the live contracts. Remove the older wrapper entry after confirming that wrapper is no longer live; retain all other pins, the exact suspect parameter and the detector, and append the live review evidence and date.
- The captured live contracts must clear only this actor false positive, while a missing or changed wrapper, implementation, identity, role or page helper contract or changed suspect parameter must leave it visible. Run the existing matcher and disposable actor-forgery proofs, plus the real read-only sweep.
- The separate cost-exposure report finding and all other unreviewed entries remain visible; this partial work does not claim a clean sweep or close #3324. No business decision is assumed.
