---
# Read-only report: faster model at low effort (docs/reference/claude-model-tuning.md).
model: sonnet
effort: low
---

Use "does it build?" or "what changed here?" for a read-only summary of this one checkout. For progress across all work use fleet.

Show a quick project status dashboard for CRX Manager. Gather this info and present it cleanly:

1. **Git status**: current branch, uncommitted changes, last 3 commits (one-line each)
2. **Codebase counts**: pages (grep lazy in src/appPages.tsx + src/App.tsx), migrations (ls count), edge functions (ls count)
3. **Health**: for status or "does it build?" read existing build evidence for the exact revision. If the evidence is missing or stale, or does not cover local edits, say unverified. Never start a build just to answer a status question. Only a separate explicit request to run a build authorizes generating local build output.
4. **Recent activity**: `git log --oneline --since="24 hours ago"` — what changed today?

Present it as a compact dashboard, not a wall of text. The `<count from ls>` placeholders below mean: use the REAL numbers you just gathered in step 2 — never hardcode counts in this file (hardcoded examples rot). Example format:

```
Branch: main (clean)
Last commit: abc1234 fix: invoice balance calculation

Pages: <count from ls> | Migrations: <count from ls> | Edge Functions: <count from ls>
Build: <verified result and revision, or unverified> | Tests: <existing result or not run>

Today's activity:
  abc1234 fix: invoice balance calculation
  def5678 feat: add tote tracking page
```
