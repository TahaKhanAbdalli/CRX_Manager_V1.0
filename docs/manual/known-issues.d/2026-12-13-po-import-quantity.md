## 2026-12-13 — Supplier PO import can silently omit an edited line

**Severity** HIGH. **Area** Supplier purchase orders and receiving. **Status** OPEN. **Owner** Unassigned.

The local browser saved only the remaining line after staff cleared one matched quantity. It reported both test orders as successful. Require staff to resolve incomplete lines or explicitly remove them. The test used simulated recognition and an isolated local database.

Found during review of #3613. The behavior predates that change.
