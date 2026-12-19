## 2026-12-15 - Feature PR migrations get the release's apply review before staging

`node scripts/write-apply-proofs.mjs --pre-staging <name>` runs the release's two live-apply reviewers on a feature PR's migration before it merges into `staging` (`ship.md` Step 5a). Review only: it writes `pre-staging-review-<name>.json`, which the apply gate never reads. `npm run pr-readiness` shows `pre-staging apply review: CLEAN` or `MISSING - NOT READY`. Why: release v0.5.0 was blocked twice by HIGH findings in money migrations whose per-PR review was clean.
