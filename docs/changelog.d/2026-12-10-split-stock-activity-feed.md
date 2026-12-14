## 2026-12-10 - Split stock gets its own activity feed line

What changed:
- Migration `20270423200000_split_stock_activity_feed.sql` (not applied live): every Split stock now writes one feed line
  naming both products, the quantity moved and the container count, attributed to who did it. The lot and reason stay
  in the split history only (the feed is readable by roles that cannot open that history).
  Before, a small split left no line and a big one showed as two generic inventory changes. The split itself is
  unchanged. The generic large-change lines still appear for big splits, as for any stock change (logged as a follow-up).
  Reverse: `scripts/smoke/product-stock-split-activity-feed-reverse.sql`.
- The known-issues entry `2026-12-01-split-stock-activity-feed-generic.md` is deleted (fixed), with the double-line leftover
  logged as `2026-12-10-split-stock-feed-double-line.md`.

Proof: `scripts/smoke/prove-product-stock-split-activity-feed-real-schema.mjs` (real migrated schema, apply, smoke, earlier
Split stock smoke on top, reverse, re-apply).
