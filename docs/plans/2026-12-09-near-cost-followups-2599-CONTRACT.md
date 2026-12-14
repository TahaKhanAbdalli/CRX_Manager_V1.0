# Behavior contract: near-cost pricing follow-ups (#2599)

Read at `origin/staging` 0cb805edc9. Items 1-2 of #2599 (hint scope, never suggest 100%+) already shipped in PR #2611.

## 1. Outcome and authority

**A. Export margin exactness (Sol MED from #2540).** The pricing workbook export pre-fills `pricing_mode = margin_driven` only when re-uploading the row unchanged would store exactly today's margins and prices.

- Fact: the export writes each margin as `trim_scale(round(margin * 100, 8))` (`_format_pricing_margin_percent`, 20260717042803:323). The upload parses the text back as `text / 100` with no scale limit (`_parse_pricing_margin_percent`, :289). A stored margin with more than 10 decimals (as a fraction) is rounded in the sheet, so a `margin_driven` re-upload would store a slightly different margin.
- Fact: `margin_driven` and `legacy_margin` writes store the input margin unrounded (`_calculate_product_pricing`, :393); only `price_driven` rounds to 8 decimals. So the database does not rule out a long margin.
- Change: `create_pricing_workbook_export` (newest body 20260722091359:62) adds one output field per row, `current_margins_exact`: true when every non-null tier margin survives the export text exactly (`round(m * 100, 8) = m * 100`; see Challenge below). The screen's existing re-derivation check (`exportedPricingMode`, `src/lib/productPricingWorkbook.ts`) also requires `current_margins_exact === true`. Missing (an idempotent replay of a response cached before this change) counts as false, so the row is left blank, as before #2540.
- Authority unchanged: admin-only, actor-bound, idempotency key required; the new field is computed from the export's own snapshot rows (`pricing_workbook_export_rows`), never from screen input.
- No new table, column, lock or job. The function only gains an output field, so per the DB-first rule's exception (PR #1643) it ships with its one caller in one PR.

**B. Read-only near-cost report (Astra 38).** Reports › Operational gains an admin-only "Near-Cost Prices" tab listing every active product with any tier price at or below a 1% margin over its current cost, including prices below cost.

- Rule: a tier is listed when it has a price and the product has a cost, and `(price - cost) / price <= 1%`, computed exactly as `99 × price <= 100 × cost` on decimal values (a $0 price with a $0 cost counts: no margin).
- Cost stays admin-only, enforced in the database by what is already live: `products.current_cost` and the margin columns are unreadable through the Data API for every role (20261022101000), and admins read cost only through `get_admin_cost_fields` (`require_admin()`, newest body 20270117130000:632). The report reuses the Stale Costs path exactly: product columns from `products` (no cost), then `withAdminCosts('products', …)`. A rep never sees the tab (`ADMIN_ONLY_OPERATIONAL_TABS`), and if a rep called the RPC it refuses.
- No new RPC. Read only; it changes nothing.

**C. Tests.** `productPricing.test.ts:296` fixture ($0.01 at 0.5% → $0.02, a preview the database cannot produce) becomes a realistic one; `productPricingWorkbook.test.ts` "rounds half up" adds the exact tie $0.03 at 60% → $0.075 → $0.08.

Files: new migration + `docs/changelog.d/` record + migration record, `src/lib/productPricing.ts` (row type), `src/lib/productPricingWorkbook.ts`, `src/lib/nearCostReport.ts` (new), `src/pages/Reports.tsx`, the tests above, generated types if the RPC return type is listed.

## 2. State and failure

- Existing rows: unaffected. Old exports in flight keep their tokens; the upload path is unchanged.
- Timing: the export is idempotent per key; a replay of an old cached response lacks the field → blank mode (safe default).
- Rollout: the already-deployed app ignores the extra field. The new screen against the old database sees no field → blank mode (pre-#2540 behavior), never a wrong `margin_driven`.
- Report: one read per open; a failed page or cost read clears the list and marks the report failed, as Stale Costs does.
- Undo/history: none (read-only output).

## 3. Delivery

One PR into `staging` (function already live, gains an output field). Live apply needs Mason's yes; staging is frozen until v0.3.0 ships.

## 4. Proof cases

1. When a product's margins have at most 8 decimals as a percent (518 of 784 live products), the export returns `current_margins_exact = true`; the screen then pre-fills `margin_driven` exactly as today (it still also needs a positive cost, three margins and three matching prices). Proof: SQL test on the migrated local DB as an admin caller.
2. When a tier margin has 11 decimals (e.g. 0.12345678912), the export returns false and the screen leaves the mode blank. Proof: same SQL test + unit test.
3. When a margin is NULL on a tier, exactness ignores it (the screen already blanks rows with a missing margin).
4. When a non-admin calls the export, it still fails `ADMIN_REQUIRED`. Proof: SQL test.
5. When cost $6.40 and tier prices $6.46 / $6.47 / $5.00, the report lists tiers 1 and 3 (6.46: 0.93%; 6.47: 1.08% not listed; 5.00 below cost). Exactly 1%: cost $99.00, price $100.00 is listed. Proof: unit test of `nearCostReport.ts` + browser check on local Docker as an admin.
6. When a rep opens Reports, no Near-Cost tab shows, and `get_admin_cost_fields` refuses them. Proof: existing admin-only cost tests + browser check as a rep if a local rep login exists.
7. The two rewritten test fixtures pass and would fail on a half-down rounding.

## Open business decisions

None. Mason's earlier choices stand: "record of the tick" stays screen-only (Q3) and "tick all" stays one tick per product; both go to Follow-ups.

## Luna round 1 (2026-12-09)

- MED fixed: the report no longer skips amounts of $10,000,000 or more. It reads whole cents (the database's whole-cent CHECKs), and any value it cannot read exactly fails the report visibly instead of leaving a product out.

## Challenge (Astra `gpt-6.2-astra` high, 2026-12-09, 26 findings) and settlement

- **Exactness rule: strict, after one targeted re-check (2026-12-09).** A live read showed 266 of 784 active products store margins with float leftovers such as `0.35000000000000003` (178 at scale 17). A tolerant rule (agree to 12 decimals of a percent) kept all 784 pre-filled, but the Astra re-check showed a real money effect: at `0.19999999999999997`, a cost-only edit from $4.00 to $4.02 re-derives $5.02 from the stored margin but $5.03 from the sheet's `20`. So the rule stays strict, as #2599 asked. Live effect (read-only, same day): 583 active products are pre-filled `margin_driven` today; 317 stay pre-filled and 266 get a blank mode (the pre-#2540 behavior; the admin picks one). Follow-up: a one-time reviewed cleanup that rounds those leftover margins would restore their pre-fill.
- Refuted with evidence: #1 sub-cent prices/cost (live CHECKs `products_tier{1,2,3}_price_whole_cents_chk`, `products_current_cost_cent_scale_chk`); #2 snapshot narrowing (`pricing_workbook_export_rows.current_tier*_margin` is unconstrained `numeric`, live); #13 float compare (the report compares scale-8 BigInts after `toFixed(8)`, exact for whole-cent values; test pins $17.00 / $16.83).
- Fixed: #3 proof wording (the screen also needs three margins, a positive cost and matching prices); #12 tier prices selected; #15 a product the cost read misses fails the report; #18 role change clears the report; #20-22 one row per product naming its tiers, cents shown, "$0 price" labelled; #24 the two fixtures are proved separately (fraction hint at a DB-producible price; a real half-cent tie).
- Accepted limits (named, not built): #14 prices and cost are two reads a moment apart (`shortcut:` comment; refresh corrects it; advisory report); #16 paging, #19 lifecycle, #9-#11 export concurrency/rollout follow the existing Stale Costs and export paths unchanged. #8: a replay rebuilt from the same snapshot returns the same flag; a cached pre-change response has none, so the mode is blank. #4 real upload round trip: the change only narrows when the mode is pre-filled; #2540 proved the untouched round trip on 1215 rows.
- Declined: #26 a new report RPC (it would force a DB-first split and duplicate the admin-only cost read that is already enforced in the database).
