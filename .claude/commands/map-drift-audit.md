Use "has the workflow map drifted?" to compare the CRX workflow map with verified source and database evidence. Answer questions in chat.

Identify the target from the request and verified checkout. Only production uses the canonical live prompt below. For staging or local requests stop before that prompt. Compare the scoped source and map against verified evidence from the named environment only. Report omissions in chat and never claim the full live audit. For staging only, follow the target and lock procedure in `.claude/commands/review-workflow.md` in an isolated session rooted in the exact review checkout. Verify the staging ref. Use only the staging helper for authorized reads. Hold only your own lock through the last reviewer and always release it in a finally step, including after failure. If any prerequisite is missing, report incomplete coverage. Never fall back to production.

For a question alone, answer in chat from read-only checks. Do not generate a map, create a report file or launch a writing workflow. State what remains unverified and stop. The procedure below is for a requested full audit. Save a report only when requested.

Run the **map-drift audit** — a read-only reconciliation of the app-workflow-map's claims against the live Supabase database + the actual code. Use it to diagnose whether the app's wiring (pages ↔ RPCs ↔ lifecycles ↔ RLS) has drifted from what the map shows, or after a feature/migration changes RPCs, status enums, or tables.

Use one pinned source snapshot throughout. Keep the original checkout unchanged apart from an expressly requested report. Never edit code, apply migrations, deploy or commit.

## The single source of truth

The full, canonical instructions live in **`docs/audits/map-drift-audit-prompt.md`** — read that file and execute it exactly. Do NOT paraphrase or duplicate its steps here: a second copy would drift from the original, which is precisely the failure class this audit exists to catch.

In summary, that prompt makes you:

- **Step 0** — freshen the map only in an isolated disposable copy of the scoped source (`npm run generate-map`) and load its claims (the `NODES`/`EDGES` arrays in `docs/app-workflow-map.html` + the hardcoded `DATA_FLOW_EDGES` in `scripts/generate-workflow-map.mjs`).
- **Passes 0–6** — run the seven reconciliation passes against the live DB (project `rhyzpcqhnizqbxphqdkr`) + `src/`:
  0. harvest the map's own auto-checks · 1. asserted-flow verification · 2. RPC reality (missing / overloaded / `search_path`) · 3. lifecycle vs live CHECK constraints · 4. role / RLS coherence · 5. missing connections · 6. **map defects** (where the generator itself is stale).
- **Adversarial gate** — try to *refute* every BLOCKER/HIGH against live before it enters the report. A finding with no live-confirmed `file:line` / migration / constraint / RPC citation does not count.
- **Report** — report in chat. Only if requested write one dated file: `docs/audits/<YYYY-MM-DD>-map-drift-audit.md` (use a real clock for the date — `node -p "new Date().toLocaleDateString('en-CA',{timeZone:'America/Chicago'})"` — never fabricate it).

## Hard rules (from the prompt)

- **Read-only.** No `Edit`/`Write` except the one report file. No `apply_migration`, no deploy, no `git commit`.
- **A clean result is a valid, valuable result** — do not manufacture findings to look productive.
- **Cite or cut** — every finding carries a hard citation; unconfirmed leads go in a separate "needs human check" list, not the ranked findings.
- **Complements `/review-workflow`.** `/review-workflow` is the broad workflow sweep; this is the focused, repeatable "did the map drift from reality?" pass. Don't duplicate it.
- **Spend the run where nothing else looks.** Passes 1–5 overlap heavily with `/review-workflow` Layers A and B (orphan pages, broken navigation, dead RPCs, page→RPC wiring, role gating, and lifecycle-vs-live-CHECK are all covered there). The passes unique to this audit are **Pass 0** (harvest the map's own auto-checks) and **Pass 6** (map defects — where `scripts/generate-workflow-map.mjs` itself produces a stale or wrong map). If you only have budget for part of the audit, run those two.
- **A prior report is a lead list, not evidence.** You may read a recent `/review-workflow` report to skip re-deriving leads it already chased — but never carry its *results* into this report. This is a drift audit: certifying "no drift" from a document rather than from current source and live state is the exact failure it exists to catch. Anything you did not confirm against current state this run goes in the "needs human check" list with the report and date it came from, never in the ranked findings. If `origin/main` has moved since that report was written, treat it as history and re-derive.

## After the report

Give Mason a 5-line summary — verdict, counts by severity, the top finding (or "clean"), and the suggested next step — and remind him nothing was changed (read-only). If there are **map defects**, offer to fix `scripts/generate-workflow-map.mjs` so the next run starts from a more honest map.
