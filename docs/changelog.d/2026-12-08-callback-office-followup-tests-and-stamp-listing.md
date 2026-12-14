## 2026-12-08 - Office callback follow-up tests; stamp tool reads very large PRs

- `next-migration-stamp` reads a large PR's files from the pull-request files API; `gh pr diff` refused the release PR (over 300 files), so no stamp could be picked.
- Callback outcomes: added creator-only and assignee-only button cases, smoke cases for a denied or inactive Office assignee, and clearer rollback wording in the contract. No app behavior or database change.
