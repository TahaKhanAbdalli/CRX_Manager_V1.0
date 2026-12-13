## 2026-12-13 — The first printed receipt can show the time of printing

**Severity** MED. **Area** Supplier purchase orders and receiving. **Status** UNVERIFIED in the browser. **Owner** Unassigned.

Quick Receive generates the timestamp after waiting for a notification. PO Detail also generates a timestamp during printing. A slow reply around midnight could change the printed date. Compare the initial slip with the stored receipt and a reprint. Use the recorded time on each.

Found during review of #3623. The behavior predates that change.
