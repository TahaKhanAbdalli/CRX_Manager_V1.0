## 2026-12-13 — Issue #3761 on `codex/po-saving` Sol round 8

**Decision (Mason, 2026-12-13):** Yes, reconcile pricing and run Sol round 8 on the supplier import save change.
**Sol rerun approved by Mason:** yes
**Why:** The pricing change merged into staging while the retry change was in review. Both changed the same importer. The resolved code needs a new review.
**What this forbids/implies:** Review the whole combined change against staging. All other checks and staging requirements still apply.
