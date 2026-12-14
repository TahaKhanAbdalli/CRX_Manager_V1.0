---
name: terra-build
description: Hand a bounded CRX build job to Codex Terra (gpt-6.1-terra) and run it from Claude, headless, in its own isolated worktree, with a full brief; then Claude reads the diff, runs the checks, has Luna (a different model) review it adversarially, and ships it the normal way. Use when Mason says "hand this to Terra", "have Terra build it", "give this to Codex to do", "let Terra do the easy one", or picks Terra as the builder. Not for plan review (astra-delegation), code review (codex-review), or money, stock, database or login changes that have no agreed plan contract yet (plan-contract first).
---

# Hand a build job to Terra

Terra (`gpt-6.1-terra`) is Codex's default model on Mason's account and the newest Terra it serves; `gpt-6.2-terra` is refused (probed 2026-12-09). Terra builds; it never reviews its own work. Claude owns the brief, the diff review, every commit and push, and anything live (`scripts/codex-build.mjs` header: the boundary).

## 1. Fit check

- One job Terra can finish alone in under ~30 minutes, with a clear finish line. Split anything bigger.
- Money, stock, stored data, permissions or a lifecycle change: `plan-contract` first, and the contract goes in the brief. Mason said Codex gets the easy jobs; say so in one line if the job is not one, and suggest Claude builds it instead.
- Nothing Terra runs may touch a live system. No database jobs: Claude writes and applies migrations itself (`ship.md`). Terra runs with full access to this computer (the residual the `codex-build.mjs` header documents), so the brief's boundaries and Claude's review are the limit; keep jobs where a slip cannot reach anything live.
- Build runs can control Mason's desktop (computer use) but get no live tools: the script turns off Codex's Supabase, Vercel, GitHub and ChatGPT connectors and adds only the computer-use server (Mason, 2026-12-10). Hidden browser first; desktop control only when that cannot do the check.

## 2. Worktree

A clean worktree from current `origin/staging` at `C:\CRX_wt\<name>` on branch `claude/<name>` (AGENTS.md › Start and Route). One writer: nobody else edits it while Terra runs. Link `node_modules` (`cmd /c mklink /J node_modules C:\CRX_Manager\node_modules`) so Terra can run the checks.

## 3. The brief

Write it to the session scratchpad, never inside the worktree (Terra would commit it). Lean, no contradictions (`docs/reference/codex-model-tuning.md` › Prompting GPT-6 well). Use these headings:

1. **Goal** – what Mason wants, in his words where you have them, and why.
2. **What must be true when done** – the behaviour, as checks a reader can verify.
3. **Business rules** – the plan contract's path and the rules that matter here, or the decisions Mason made in this conversation. Never private vault facts (names, money amounts, contacts).
4. **Where** – files to change, and the files to read first: callers, the RPC or table it uses, existing patterns to copy, the relevant `docs/reference/gotchas.md` sections.
5. **Repo rules** – follow `AGENTS.md` and `docs/reference/coding-guidelines.md`; the CRX Hard Rules apply. Name the ones this job touches (money in whole cents, `assertRpcResult`, `checkMutationResult`, `src/lib/db.ts` only).
6. **Checks to run** – the exact commands (`npm run typecheck`, the focused test file, `npm run lint` on changed files) and that new logic gets a test. For screens: check them in a hidden, headless browser first (`node scripts/local-app/walkthrough.mjs test <spec>`); use desktop control only when that cannot do it. (`codex-build.mjs` also appends this line to every build brief.)
7. **Out of scope** – what not to touch, including unrelated cleanups.
8. **Boundaries** – do not commit, push, open PRs, call `gh`, Supabase, Vercel or any network service, run a migration, or install, update or remove packages (`node_modules` is shared with the main checkout). Never use desktop control to click into, type into or change anything in a signed-in live site or app (the CRX admin app, Supabase, Vercel, GitHub); stop and say so instead. Stop and say so if the job needs any of those or the brief is wrong.
9. **Report** – end with: files changed, each command run with its result, anything unfinished or uncertain, and one line `TERRA_BUILD: DONE` or `TERRA_BUILD: STUCK <reason>`.

Builder reasons why the code is safe never go to a reviewer later; the brief is for Terra only.

## 4. Run Terra

From the worktree, in the background (Bash `run_in_background`, never the Terminal panel):

```bash
node scripts/codex-build.mjs "<brief file>" --model gpt-6.1-terra --timeout 1800 > "<scratchpad>/terra-build-<name>.log" 2>&1
```

Effort stays at the script's `xhigh`. Exit 124 is a timeout with partial edits kept: re-brief a smaller slice. Missing `TERRA_BUILD: DONE`, or `STUCK`: read why, fix the brief, rerun at most twice, then build it yourself and say so.

## 5. Claude checks the work

Treat every line Terra wrote as untrusted. Run `git status --short` and read every changed AND new file (`git add -N .` then `git diff` shows new files too; plain `git diff` hides them), check it against the brief's finish line and business rules, rerun the brief's checks yourself and see them pass, and for anything Mason can see, look at it running (AGENTS.md › Verification and Closeout). Fix small slips yourself. Then commit on the branch.

## 6. Independent review, then ship

Terra built it, so a Terra review would be self-review. Run the adversarial Luna review (`gpt-6-luna` at `xhigh`, a different model) on the committed head: `codex-review` Step 3A (`node scripts/luna-review.mjs`). Settle findings under `ship.md` Step 6. If the change is on the Sol list (`docs/reference/sol-required-paths.md`), the Sol-list rule applies as for any change: Luna at most two rounds, then Sol. Then push, open the PR and land it through `ship.md`. In `## Proof`, name the actual builder, Terra's contribution if retained, the brief and the reviews with their commits. When any Codex model's code stays in the final diff of one of Mason's PRs into `staging` (not pure documentation), the lander also gets the final Opus review before the merge and records `Builder:` and `Final Opus review:` lines; if you built it yourself and no Codex-written code remains, record `Builder: Claude only` with that evidence (`ship.md` › Final Opus review).
