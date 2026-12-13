## 2026-12-13 — An earlier save may close a newer supplier PO edit

**Severity** MED. **Area** Supplier purchase orders and receiving. **Status** UNVERIFIED in the browser. **Owner** Unassigned.

Source review found that the edit form can close and reopen while an earlier save is pending. A late success can close the new form and discard work. Test delayed replies while editing or reopening the same order. Preserve any newer edits.

Found during review of #3613. The behavior predates that change.
