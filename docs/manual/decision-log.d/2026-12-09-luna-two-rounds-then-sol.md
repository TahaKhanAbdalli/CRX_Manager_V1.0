## 2026-12-09 — Sol-list changes: two Luna rounds, then Sol up to five

**Decision (Mason, 2026-12-09):** "set the cap on luna reviews to 2 before going to sol on money database etc that stuff capped at 5."

- A change that touches a Sol-list path (`docs/reference/sol-required-paths.md`) gets at most two whole-branch Luna rounds. The author fixes what the second round found, then runs Sol. If Sol blocks, the author fixes and reruns Sol on the new head until it is clean.
- Sol rounds 1 to 5 run freely; round 6 needs a dated decision entry from Mason naming the PR (before this, round 5 did).
- Corrected 2026-12-10 (Mason, after Taha's audit): the cap follows the Sol-list paths only, as the code does; SQL or money-named files off that list keep the six-round Luna cap.
- Code off the Sol list is unchanged: Terra final review, and the six-round Luna cap where Luna runs.
- `scripts/luna-review.mjs` enforces the two-round cap (`SOL_LIST_LUNA_ROUND_LIMIT`); `scripts/write-codex-push-proof.mjs` enforces the Sol stop (`SOL_ROUND_HARD_STOP = 6`).
- This replaces "Luna until clean, then Sol once" for these changes and closes the 2026-12-03 trial-10 experiment.

**Why:** Sol blocked about as often after a clean Luna loop (57%) as with no Luna at all (60%), while Luna averaged 2.6 rounds per branch and sometimes ran past ten. Luna sees only the diff, so most of what Sol catches (code outside the diff) was never visible to it.

**What this implies:** the `AGENTS.md` stop rule, the Sol gate, its 24-hour life, CI and Taha's Approve are unchanged. Every BLOCKER/HIGH is still fixed before the PR opens.
