## 2026-12-10 - Agent tooling: Taha's review-tooling audit fixes

What changed: the Luna "next step" hint and Sol's printed follow-up list now treat `PRE-EXISTING FOLLOW-UPS` / `RELEASE FOLLOW-UPS` as a heading only at the start of its own line, and the first untagged finding line after it ends the list, so an empty heading or a quoted one no longer hides a later HIGH (`splitFollowUps` in `scripts/write-codex-push-proof.mjs`). Partial Luna rounds (one commit or uncommitted work) have no base snapshot, so their prompt no longer carries the pre-existing rule. The codex-review skill table now says Sol comes after at most two Luna rounds, and the guardrail doc and decision entry say the two-round cap covers Sol-list paths only, matching the code (Mason, 2026-12-10).

Why: Taha's audit of PRs #3341 and #3333 (1 MED, 4 LOW). None let a push through; they changed the advice agents read.

Proof: new cases in `scripts/luna-review.test.mjs` and `scripts/write-codex-push-proof.test.mjs` fail on the old code and pass now; whole-branch Luna prompts are byte-for-byte unchanged.
