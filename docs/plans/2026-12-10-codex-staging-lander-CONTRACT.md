# Codex as a second staging lander: behavior contract (2026-12-10)

Read at `origin/staging` 32364838e1.

## Outcome and authority

**Business result (Mason, 2026-12-10, typed in chat).** Codex may merge PRs into `staging`, and so change the
staging database, with exactly the checks Claude's merges pass. Production stays off for Codex: no live
database applies (dry runs too), no merges into `main`, no `release/next` or `hotfix/` landing, no deploys,
no Edge Function deploys. Codex's ChatGPT connectors stay off (they reach production and cannot be scoped).

**Facts (from source).**
- Codex's guard (`.codex/hooks/production-action-guard.mjs`) already holds a full mirror of Claude's merge gate
  (`gatePullRequestMerge`): `master`/`production` refused, agents never into `main` or the back-merge
  (`agentMergeProblem`), main commits in a staging PR, release freeze, `.github/` changes, Taha's lanes and
  guard-file Approve (`tahaLaneGate`), CHANGES_REQUESTED, `--match-head-commit` pin, `--auto`, green
  pipeline, Sol proof where the Sol list needs one, Codex App/CodeRabbit/teammate comments (advisory step,
  fail-closed CodeRabbit), landing claims. A kill switch in front of it refuses every Codex merge
  (`codexMayMerge`, line 720-728), added 2026-12-01 (known-issues.d/2026-11-24-codex-delivery-automation.md).
- **Gap vs Claude:** Claude's gate refuses a `[HOLD FOR MASON]` title (`ownerHoldProblem`,
  `pr-merge-guard.mjs:531`); Codex's gate does not read the title at all.
- **Stricter than Claude (kept):** Codex looks for the Sol proof only in the checkout it merges from (Claude
  searches every worktree), and a proof carrying Mason's earlier skip is handed to Claude.
- **Staging database:** nothing applies to it by hand. The `Database` workflow (`.github/workflows/db-apply.yml`)
  applies new migrations on every push to `staging`, using a secret only the `staging` branch's environment
  can read; it refuses the live project. ship.md: "Never apply anything to the staging database by hand."
  So for both agents "apply to staging" = a gated merge into `staging`, plus re-running a failed `Database`
  run (`gh run rerun`, `gh workflow run db-apply.yml --ref staging`), which Codex's guard already allows
  (probed 2026-12-10). Main-dispatched `Database` runs only read.
- **Live applies stay denied for Codex:** MCP `apply_migration`/`deploy_edge_function`, `apply-migration-file`
  (dry run too), `supabase db push`/`migration up`/`functions deploy`, `vercel --prod`, `npm run deploy`.

**Smallest change.** Remove the kill switch; add the owner-hold check (one shared helper, `title` added to the
PR read); fix the proof hint so a staging PR is told `git fetch origin staging`, not `main`. Update the
locked wording and docs. No new mechanism.

Files: `.codex/hooks/production-action-guard.mjs` (+ test), `AGENTS.md`, `.claude/commands/ship.md`,
`scripts/agent-guidance-locks.json`, `scripts/check-agent-guidance.mjs`, `.claude/hooks/session-context-reminder.mjs`
(+ test), `docs/workflows/AGENT_COLLABORATION.md`, `docs/reference/agent-guardrails.md`,
`docs/manual/OWNER_PLAYBOOK.md`, the 2026-11-24 known-issue file, `scripts/agent-manifest-parity.mjs`
(comment only), a decision-log.d and a changelog.d entry, generated `.agents/` copies.

## State and failure

- **Two landers at once.** Claude and Codex share the landing claim file (`pr-claim-lib.mjs`): the second one
  to try the same PR is refused. GitHub's `--match-head-commit` refuses a moved head.
- **Hook time limit.** A Codex hook killed at its limit allows. The guard spends its GitHub calls on a hard
  budget that denies before the limit (`createHardGateBudget`), and denies on its own crash. Claude has an
  extra outer watchdog (`merge-guard-launcher.mjs`) Codex lacks: recorded follow-up (DECISION_LOG 2026-09-26),
  unchanged here.
- **Mason's spoken "hold".** Claude's hold latch reads Claude prompts; Codex obeys "stop/pause/hold on"
  literally (AGENTS.md). The `[HOLD FOR MASON]` title is enforced by both gates after this change.
- **Undo.** A bad Codex merge into staging is reverted by a revert PR, like a Claude one. Turning Codex
  landing off again = restore the kill switch (one revert).

## Proof cases (all on the real guard; network-free fixtures, plus live-hook probes)

1. When Codex runs `gh pr merge <n> --squash --match-head-commit <head>` on a green staging PR with no
   Sol-list files → allowed. Same with a valid Sol proof for a Sol-list PR → allowed.
2. Same PR into `main`, or a `release/next`/`hotfix/` head, or the back-merge → denied.
3. `[HOLD FOR MASON]` title → denied. CHANGES_REQUESTED, missing pin, `--auto`, `--admin`, red checks,
   Sol-list PR without a proof, Taha-lane or guard-file PR without Taha's Approve → denied.
4. MCP `apply_migration`, `apply-migration-file` (also `--dry-run`), `supabase db push`, `supabase functions
   deploy`, `vercel --prod` → denied.
5. `gh run rerun <id>`, `gh workflow run db-apply.yml --ref staging` → allowed (unchanged).
6. The live hook (stdin entry point): an `--admin` merge is denied end to end; a plain merge is no longer
   refused by the kill switch.

## Open business decisions

None: Mason settled them 2026-12-10.

## Cold challenge (Astra, gpt-6.2-astra high, 2026-12-10: 50 findings) and how each settled

- **Corrected:** removing the kill switch alone would also have let Codex merge into feature branches and
  into a same-named branch of another repository (#1-#3). The gate now refuses unless the PR URL is the app
  repository and the base is exactly `staging` (case-exact), before any claim. Missing-title, wrong-repo and
  every-other-base cases, and the production refusals, are now proof cases (#15, #42, #43). The fetch hint
  names the PR's base (#24).
- **Disproved with evidence:** hook time limit (#11, #12): `.codex/hooks.json` gives the guard 255 s, the same
  as `CODEX_HOOK_TIMEOUT_MS`; every GitHub call runs on a hard budget that denies 2.5 s before it, and a crash
  denies. The outer watchdog Claude has is the existing 2026-09-26 follow-up. Workflow re-runs (#8): no
  workflow writes production today (the `Database` staging jobs run only on `refs/heads/staging` with the
  `staging-db` environment; its live half does not exist; `release-pr` only opens PRs); Claude has the same
  access. Becomes a follow-up for when a live database job exists.
- **Same as Claude today, now written for both landers (not hook-enforced for either):** Taha's 4-hour hold
  (#18), auto-merge state and merge method (#22), restamp and serial landing (#28-#30), queue ownership (#29,
  #31), post-merge proof, `Database` run checks, records and close-out (#32-#41): ship.md Step 8 now names
  "the authorized lander (Claude or Codex)". Spoken holds (#16): the `[HOLD FOR MASON]` title is the
  cross-agent hold, now enforced by both gates. Claims fail open (#26, #27): shared with Claude; GitHub
  merges once and the head pin backstops it.
- **Named exceptions to parity, both stricter (#13):** proof only from the merging checkout; carried-skip
  proofs go to Claude.
- **Settled by Mason's wording, not new decisions:** production reads (#7) unchanged and connectors stay off;
  staging deploys that follow a staging merge (#9) are part of landing in staging, as for Claude; "no
  deploys" is production.
- **Rollout (#44-#46, #50):** each checkout runs its own copy of the guard, so an old checkout still refuses
  (safe direction). This PR lands through Taha's exact-head Approve and a Claude lander. Stop: Mason says
  stop to the session, or a `[HOLD FOR MASON]` title on a PR; turning it off entirely is a revert PR.
- **Declined suggestion (#49):** one shared merge-decision function is a larger refactor; the two copies are
  kept in step by the parity tests and the named differences above.
- **Out of scope (#5, #10, #48):** GitHub branch rules, the workflow's secret bindings and the daily summary's
  wording are unchanged by this PR.

## Sol round 1 (2026-12-10)

- HIGH fixed: Codex could merge a green staging PR authored by Taha; agents only comment on his PRs. Codex's gate now refuses a PR whose author is Taha's GitHub account (and an unreadable author). Claude's gate has the same gap (pre-existing): follow-up issue.

## Sol round 2 (2026-12-10)

- HIGH fixed: a retarget in the same shell command could land the merge outside staging after the check. A merge may no longer share a command with a PR edit (widened in round 3 to: a merge must be alone in its command).
- HIGH fixed: removing the hold marker from the title erased the hold. Codex now reads the PR title history and hands any PR that ever carried the marker to Claude (unreadable history refuses).
- Pre-existing in Claude's gate (title-only hold, retarget race, full-URL repository): follow-up issue.

## Sol round 3 (2026-12-10)

- HIGH fixed: a REST retarget beside the merge (same mechanism as round 2). The round-2 text check is replaced by one structural rule: a command that merges must be exactly one merge, with nothing beside it, no second merge, no nested shell and no `;`, `&` or `|` even inside its body text.
- MED fixed: a full-URL merge now binds the repository to the PR's own; an armed auto-merge is refused; the invalid-proof hint names the PR's base.
- MED not fixed (accepted): a hold added after the check but before the merge runs. The window is the merge call itself; Claude's gate has the same window.
- LOW fixed: ship.md now says a held PR is landed by Claude; Codex never clears the marker.
- Pre-existing, outside this PR: GraphQL auto-merge and re-running an old Database run; follow-up issue.

## Sol round 4 (2026-12-10): CLEAN

- No BLOCKER or HIGH. LOW fixed (docs only): the owner playbook now names both staging landers.
- Deferred to a follow-up issue (all MED/LOW in the guard; each needs an unlikely combination or only blocks): a retarget race with an unchanged head, a head pin hidden in a shell comment, a command-local repository override, reuse of the old personal repository name, a hook event naming another checkout, the proof hint from another branch, a repeated identical merge, and the hold refusal's "clear the marker" wording.
- Pre-existing Claude-gate items repeat the round 1-3 follow-ups.
