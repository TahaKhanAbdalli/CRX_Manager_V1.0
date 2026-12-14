## 2026-12-13 — Supplier order import can miss lines in mixed layouts

**Severity** HIGH. **Area** Supplier purchase orders and receiving. **Status** OPEN. **Owner** Unassigned.

An invented two-line document returned only its first line when the second needed a different format. Compare every line with the source. Account for unmatched lines during review and avoid counting the same line twice.

Found during review of #3613. The behavior predates that change.
