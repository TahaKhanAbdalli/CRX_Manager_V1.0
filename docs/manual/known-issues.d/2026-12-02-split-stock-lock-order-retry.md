## 2026-12-02 — Split stock can collide with a count finishing or a return cancel, and one must retry

**Severity:** MED. **Area:** Inventory, Split stock (#2835). **Status:** OPEN (deferred).
**Owner:** unassigned. **Tracked:** #2835 (Sol round 4 MED; RLS review L2).

Split stock locks the two products' Main Warehouse stock rows in product order. Finishing a
stock count locks the same rows in stock-row order, and cancelling a received return that
holds both sizes may lock them in another order. If an admin does one of those at the very
moment someone confirms a split between the same two products, PostgreSQL stops one of the
two with a "deadlock detected" error. Nothing is saved by the stopped action and no stock is
wrong; the person retries. A split would have been refused anyway while that count was open.

Two more paths can clash the same way (Taha's #2835 review, LOW 2): receiving a PO locks stock
rows in PO-line order, so a PO that lists the target size before the source size, received
during a split, can deadlock, or fail with a duplicate-row error if the split just created the
target's first stock row; and the shared stock-row locker used by field loads and job completion
(#2769) locks existing rows first and creates missing ones after, while a split creates the
target row first. Either way one side errors and the person retries; nothing is half-saved.
Follow-up: lock the stock rows in one shared order in all these paths (or have the split lock
existing rows first, then create and lock the new target row). Tracked on #2998.
