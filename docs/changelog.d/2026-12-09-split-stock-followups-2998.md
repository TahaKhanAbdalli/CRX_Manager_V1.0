## 2026-12-09 - Split stock follow-ups (#2998): value estimate, exact cents, history access, "was it recorded?"

What changed:
- Migration `20270422210000_product_stock_split_followups.sql` (not applied live): the Split stock preview's admin
  value estimate is now the exact change in the Inventory Value total (stock below zero and products with no cost count
  nothing, as on Inventory), and its cents arrive as text; `caller_page_allowed` knows the `products` page; the split
  history table hides rows from Office whose Products page is turned off. Reverse:
  `scripts/smoke/product-stock-split-followups-reverse.sql`; the three Split stock reverse scripts now state their order.
- Split stock dialog: a "Check whether it was recorded" button reads the unanswered split's own database record by its
  key and shows the receipt; a second tab shows the receipt instead of staying locked; a split saved on another product
  names that product; exact cents formatting.
- Product stock card: "Open in Inventory" shows only to people who can open Inventory (not Office).
- E2E `split-stock.spec.ts` checks both stock cards' on-hand text after the split.

Why: follow-ups deferred from #2856 (issue #2998). Contract: `docs/plans/2026-12-09-split-stock-followups-2998-CONTRACT.md`.

Proof: `scripts/smoke/prove-product-stock-split-followups-real-schema.mjs` (real migrated schema, apply, smoke, reverse,
re-apply, earlier Split stock smoke on top); Vitest for the dialog and stock card.
