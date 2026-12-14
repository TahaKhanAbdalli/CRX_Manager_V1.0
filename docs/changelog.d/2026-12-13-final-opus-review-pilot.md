## 2026-12-13 - Final Opus review of Codex-written code (pilot)

When a Codex model wrote code in one of Mason's staging PRs, the lander now gets one fresh, read-only Claude Opus 5.5 High review of the whole finished diff before merging and records it in `## Proof` in a fixed one-line shape (`ship.md` › Final Opus review). Code only Claude wrote, pure documentation and Taha's own PRs are not covered.

`npm run pr-readiness` and both merge gates (Claude's and Codex's) now warn before a staging merge when that record is missing, unclear, incomplete or not for the current head. The warning reads data the checks already fetch, repeats none of the PR's text, and never refuses or allows anything by itself; every existing merge refusal is unchanged. Codex's protected harness list gains the new library. Evaluate on 2026-12-27.
