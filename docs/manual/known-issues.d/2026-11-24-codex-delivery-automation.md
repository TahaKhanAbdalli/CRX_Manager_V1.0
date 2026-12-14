## 2026-11-24 — Align automation with the Codex delivery policy

**Severity:** MED. **Area:** Agent delivery. **Status:** FIXED. **Owner:** unassigned.

Align the startup reminder and automated delivery checks with the written Codex policy in the ship guide. Add a staging-base scope to the Opus review wrapper. Claude handles the protected implementation when scheduled and retains its guarded staging merge role.

Progress 2026-12-01: Codex's production guard now refuses every merge route outright (so "Codex stops at PR readiness" is enforced, and the `[HOLD FOR MASON]` check there is moot because no Codex merge can pass), and `npm run pr-readiness` prints NOT READY for a `[HOLD FOR MASON]` title. Still open:

- No guard checks that the Luna xhigh and Opus 5.5 pre-push reviews ran on the exact head Codex pushes. Needs Mason's call before building: block every Codex push without a head-bound proof, or only warn? Neither review wrapper writes a proof for a staging-based branch today (the Opus `base-staging` scope is deliberately proof-ineligible), so a block also needs a new proof receipt from both wrappers.

Fixed 2026-12-04 as a warning (Mason, 2026-12-03: "A warn"): both wrappers now record each finished review by commit (`.claude/hooks/review-receipt-lib.mjs`), and Codex's production guard prints `CODEX PUSH WARNING` on a push whose commit lacks a Luna xhigh round or a clean Opus 5.5 review. The push still goes through.

Superseded 2026-12-10 (Mason): Codex now lands PRs into `staging` through the same merge gate as Claude, `[HOLD FOR MASON]` check included; it stays refused for every other base, live applies and deploys (`docs/manual/decision-log.d/2026-12-10-codex-staging-lander.md`).

**Re-checked 2026-12-02 (before the progress above landed):** all three original gaps (Codex could merge, no head-bound review check, no `[HOLD FOR MASON]` check in Codex's guard or `npm run pr-readiness`) still stood; the 2026-12-01 progress closes the first and third.
