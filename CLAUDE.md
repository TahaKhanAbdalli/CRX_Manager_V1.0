@AGENTS.md

# Claude Code Routing

`AGENTS.md` is the canonical shared contract. This file holds only Claude-specific routing and never weakens shared policy.

- Follow the `AGENTS.md` routing table; load nothing extra at session start.
- Refresh `.claude/schema-registry.json` after schema changes with `regen-schema-registry`.
- Read `docs/reference/claude-model-tuning.md` only when choosing models or effort, delegating, or writing reviewer prompts.
- Cloud sessions may lack `node_modules`, `gh`, Codex, Graphify, or the Supabase MCP: say early which gates cannot run, finish what can, and deliver a draft PR. Never report an unrun gate as passed.
- **Taha's billing work (Mason, 2026-11-06):** when Mason starts money, billing or invoice work, check Taha's open PRs (`gh pr list --author TahaKhanAbdalli`) and warn Mason in one line if it may overlap Taha's billing plan or his other items, then carry on: a warning, never a block. Field application invoices are Mason's own work. Never push to Taha's PRs (`.claude/commands/ship.md` › Taha's PRs).

## Workflows

Route Mason's plain-English requests; he should not need workflow names.

| Need | Workflow |
|---|---|
| Plan a money, stock, data, permission or lifecycle change before code | `plan-contract` |
| Read-only second-model review | `codex-review` from Claude; `claude-review` from Codex |
| Hand a build job to Codex Terra, run from Claude, then Luna review | `terra-build` |
| Claude + Codex reconciliation | `agent-pair-review` |
| Adversarial review | `codex-gauntlet` or `codex-review` |
| Durable handoff | `codex-to-claude-handoff` |
| PR review comment | `agent-pr-comment` (dry-run by default) |
| Agent/tooling health | `agent-health` |
| Local Docker screen walkthrough or acknowledged Claude handoff for any staging PR | `screen-walkthrough` |
| Work through the logged known-issue follow-ups with worker subagents, handing clean PRs to the merge captain | `run-loop docs/loops/known-issues-orchestrator.md` |
| Pre-ship verification and delivery | `preflight` or `ship` |
| Migration work | `migration-review`, `create-migration`, or `explain-migration` |

## Hooks and Maintenance

- `.claude/settings.json` is the permission and hook manifest; `.claude/hooks/` is the source of truth for guard logic, which `.codex/hooks.json` runs through the portable adapter; never copy hook implementations into `.codex/`. Behavior: `docs/reference/agent-guardrails.md`. Declare any Claude/Codex hook difference in `scripts/agent-manifest-parity.mjs`.
- After changing Claude commands, skills, hooks, permissions, agents, or helpers, run `node scripts/sync-agent-workflows.mjs --write`, `npm run test:agent-workflows`, and `npm run agent-health`.

## User-Level Plugins

Mason's own Claude install adds three plugins. They are not in this repo, so Taha, Codex, and cloud sessions may lack them; never rely on one for a gate.

- **Context7** fetches current library docs; prefer it to memory for library or API questions.
- **Ponytail** pushes smallest-complete changes. `AGENTS.md`, hooks, and every gate win; never drop validation, tests, or review for brevity.
- **Impeccable** reviews UI work. CRX is an operational tool: follow `docs/workflows/UI_PATTERNS.md`, no restyles unless asked. Shared settings: `.impeccable/config.json`; `config.local.json` stays gitignored.
