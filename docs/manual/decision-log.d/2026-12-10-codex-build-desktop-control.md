## 2026-12-10 — Codex build runs may control Mason's desktop, with no live tools

**Decision (Mason, 2026-12-10):** Codex may use and control his desktop so it can do anything Opus can if Claude tokens run out: "always use hidden browser when it can but if it has to control computer it can." This replaces the 2026-12-07 ban. Mason chose desktop control only: Codex still gets no live tools.

- `scripts/codex-build.mjs` build runs turn off Codex's ChatGPT connectors and remote plugins (`features.apps`, `features.plugins`, `features.remote_plugin` = false) and add only the computer-use server (`cua_repl`) from the Codex desktop app's cached plugin. Codex's own startup log shows `cua_repl` as the only server.
- Every build brief says: check screens in the hidden, headless browser (`scripts/local-app/walkthrough.mjs test`) first; use desktop control only when that cannot do it.
- Read-only runs (`--read-only` reviews and verdicts) are launched exactly as before.

**What this implies:** Codex still never merges and Claude still does every commit, push and live apply. Desktop control can reach whatever is on screen, so the brief's boundaries and Claude's diff review remain the limit there.

**Accepted risk (Mason, 2026-12-10, on Taha's review of PR #3428):** nothing in code stops desktop control from clicking into an open, signed-in live site (the CRX admin app, Supabase, Vercel, GitHub); only the brief and Claude's review limit it. Mason chose "accept the risk" over a guard that turns desktop control off whenever a browser is open. A separate Windows account with no signed-in browsers for build runs (Taha's idea) is a named follow-up.
