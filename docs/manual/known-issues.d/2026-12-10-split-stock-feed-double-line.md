## 2026-12-10 — A large split still shows two generic inventory lines next to its own split line

**Severity:** LOW. **Area:** Inventory, Split stock (#2835). **Status:** OPEN. **Owner:** unassigned.

Split stock now writes its own feed line (`20270423200000_split_stock_activity_feed.sql`). A split of more than 10
units, or more than 10% of a product's stock, also still triggers the old large-stock-change rule, so the feed shows
the split line plus two generic "inventory changed" lines. Nothing is wrong or missing; it is extra noise. Follow-up:
have the large-change rule skip changes made by a split (needs a change to `split_product_stock`, which the lock-order
fix in `2026-12-02-split-stock-lock-order-retry.md` also edits, so do it with that fix).
