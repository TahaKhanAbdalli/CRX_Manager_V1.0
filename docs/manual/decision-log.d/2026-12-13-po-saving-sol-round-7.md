## 2026-12-13 — Issue #3761 on `codex/po-saving` Sol round 7

**Decision (Mason, 2026-12-13):** Yes, fix these and run Sol round 7 on the supplier import recovery change.
**Sol rerun approved by Mason:** yes
**Why:** Retrying an unconfirmed order after a role change could submit a different cost payload. Returning from an order could also hide the other unconfirmed references.
**What this forbids/implies:** Recheck the role change and recovery fixes in the full seventh Sol review. This does not clear any other delivery check.
