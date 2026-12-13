## 2026-12-13 — Supplier order import can take a package count as the order quantity

**Severity** HIGH. **Area** Supplier purchase orders and receiving. **Status** OPEN. **Owner** Unassigned.

The local document parser returned 4 each for an invented line ordering 12 cases because the description included a pack count of 4 each. Check the supplier document before submitting. The importer should flag ambiguous lines and use the actual quantity and unit columns.

Found during review of #3613. The behavior predates that change.
