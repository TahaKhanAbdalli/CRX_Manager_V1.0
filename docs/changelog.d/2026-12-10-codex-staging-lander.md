## 2026-12-10 - Agent tooling: Codex can land PRs into staging

What changed: Codex's production guard (`.codex/hooks/production-action-guard.mjs`) no longer refuses every merge. A Codex `gh pr merge` now goes through the same checks as Claude's merge guard, plus two Codex-only refusals: the PR must be in the app repository and its base must be exactly `staging`. The owner-hold check (`[HOLD FOR MASON]` title, `pr-owner-hold-lib.mjs`) was added to Codex's gate, which had none, and that helper joined Codex's can't-edit list. A staging PR's missing-proof message now says `git fetch origin staging`. Live applies (dry runs too), deploys and Edge Function deploys stay refused for Codex. `AGENTS.md`, `ship.md`, the locked wording in `scripts/agent-guidance-locks.json`, the startup reminder, `OWNER_PLAYBOOK.md`, `AGENT_COLLABORATION.md` and `agent-guardrails.md` say the same (Mason, 2026-12-10).

Why: Mason wants Codex to be a second staging lander with the same checks as Claude, and production to stay off for Codex.

Proof: `node .codex/hooks/production-action-guard.test.mjs` covers an allowed staging merge, and refusals for a held title, a missing title, another repository, every other base (`main`, `Staging`, feature branches, `release/next`), `--admin`, live applies, deploys; plus real hook probes in the PR.
