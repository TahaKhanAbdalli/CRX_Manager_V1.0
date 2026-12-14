# Agent Collaboration Workflow

Read this when Claude and Codex work together, a task uses subagents, or agent tooling changes. Mason describes the business outcome; the coordinating agent owns the technical coordination.

## Owner Experience

- Never make Mason coordinate agents, worktrees, branches, or Git.
- Give him one consolidated plain-English status with one recommended next step.
- The coordinator owns task breakdown, risk classification, worker selection, integration, verification, and closeout.

## When to Delegate

Delegate only a significant, independent, bounded task when parallel work or a separate context will save time or improve review quality.

Keep work with the coordinator when it is small, tightly sequential, shares an unsettled interface, or can be completed in a handful of tool calls. Use no more than three ad-hoc workers unless a tested workflow defines a different cap.

Before delegating, give the worker a contract containing:

- the objective and minimum relevant context;
- files, worktree, and systems it owns;
- files and live systems it must not change;
- observable acceptance criteria and required checks; and
- the evidence, findings, and unresolved risks it must return.

Workers return distilled results, not raw logs or a bare “Done.”

Pick the worker's model and effort from `docs/reference/claude-model-tuning.md` (Claude) or `docs/reference/codex-model-tuning.md` (Codex).

## Worktree and Writer Rules

- Use exactly one writer per checkout. Concurrent writers require separate worktrees and disjoint file ownership. Start features from current `origin/staging` and hotfixes from current `origin/main` per `ship.md` Step 0.
- Every Codex brief must say "Work ONLY in <worktree path>; never create another worktree or clone." (2026-11-29: a brief saying only "base on current staging" left a branch uncommitted in a second worktree.)
- Preserve unrelated changes and active worktrees. Never clean up, reset, move, or delete another agent’s work.
- Keep dependent database, API, UI, and test work sequential until the coordinator fixes the shared interface.
- A worker does not merge, deploy, apply a live migration, mutate live data, or widen scope independently. The coordinator applies the authority and hard gates in `AGENTS.md`.
- Claude and Codex are both staging landers (Mason, 2026-12-10): either may merge a PR into `staging` through the same merge gate, one lander per PR (the landing claim refuses a second). Production stays with Claude, Taha and Mason: Codex never applies live, deploys or merges into another branch.

## Review and Integration

Codex loads the project reviewers from `.codex/agents/`. Each reads the corresponding `.claude/agents/` instructions in the assigned checkout. After a role change or local import, verify discovery in a fresh session and confirm the reviewer can cite its source. Missing required evidence leaves that review incomplete.

For Codex specialist reviews, dispatch from a read-only parent session with no write-capable connectors. A builder with write access starts a separate read-only review session for this step. Verify the parent's restrictions before dispatch and check that the reviewed revision and worktree stayed unchanged afterward. If isolation or the input cannot be verified, the review is incomplete. [Custom agent settings](https://learn.chatgpt.com/docs/agent-configuration/subagents) inherit the parent sandbox even when the role file specifies a different one.

- Worker tests are supporting evidence. The coordinator reviews every accepted diff and runs the real-path verification required by `AGENTS.md`.
- Money, inventory, auth, RLS, migration, permission, and other business-critical changes keep the exact-SHA independent-review gate.
- Review prompts are blind first: give the reviewer the scope, goal and rules, never the builder's conclusions or suspected bugs. Ask for every finding with severity, file:line and a failure scenario. Share the other side's position only after the reviewer has written its own findings (2026-11-03).
- Do not add a custom queue, server, container layer, or permanent role merely to coordinate one task. Use the native Claude or Codex orchestration tools and existing workflows.

## Choose from the request

Use Mason's words and the current task. Never require a skill name. Respect explicit limits before selecting a route. A review, audit, status check or plan stays read-only. A packet alone never grants authority. When two meanings have different business consequences and the context cannot settle them, ask one short question. Keep working on the safe parts.

| What Mason means | Route |
|---|---|
| “Get a second opinion”, “have Claude look” or “send this to Opus for review” | Direct independent review by the other model or named reviewer. Use the requested model and verify which one answered. A named plan challenge follows the plan workflow. |
| “Both review”, “compare notes” | Pair review. Pin the same target and scope, collect independent findings, then reconcile. |
| “Give this to Codex” or “send this to Claude” | With review intent, run direct review. With an explicit bounded Terra build, use terra-build. With continuation intent, transfer the job. For context alone, prepare a packet. Never infer editing or posting authority from a recipient's name. |
| “Let Claude finish”, “have Codex take over”, “I'm starting a new chat” | Follow the project handoff in either direction or to the same host. A new chat request alone prepares context. Follow ship for every PR. Only Claude-bound staging transfers use screen-walkthrough. For Codex use the named session and verify acceptance of the exact PR and head. |
| “Pick up where we left off” | Use the receiving steps in the project handoff. Locate and verify the matching task, preserve holds, then resume only authorized work. |
| “Where are we on everything?” or “make sure nothing falls through the cracks” | Fleet for parallel work, status for one checkout, parked for pending migrations. Identify owner, next action and blockers. |
| “Safe to close?” or “are we done?” | Use wrap-session for read-only closeout. Verify proof against the requested finish line and distinguish local, PR, staging and production status. Never expand a staging task into a release. |

Reuse proof only where the applicable workflow permits it and the inputs, revision, environment, reviewer, scope and freshness still qualify. Recheck mutable facts and rerun affected checks. Routine routing needs no full test run. Keep every required delivery check.

## Same review scope

1. Record the actual PR base, merge base, full head, checkout and requested files before either review. For an unsubmitted feature use `origin/staging`, for a release or hotfix `origin/main`. Verify the ref against the remote. If missing, stale or inconsistent, resolve it before reviewing. Never silently substitute main. Keep an explicit single commit, document or working-tree request limited to that input.
2. For a branch with pending edits, cover both parts without changing it. Use a separate clean checkout of the identical head for the committed range and the original checkout for the working-tree review (staged, unstaged and relevant new files). Check the combined behavior. For unrelated changes, sensitive files, a restricted checkout or an unsupported scope, give both reviewers the same sanitized, frozen evidence in a private packet. Record omissions. If the whole requested input is unavailable, mark incomplete. Packet reviews never count as gate proof.
3. When a wrapper is used, keep the per-run capture, scope and actual model. Check that both reviewers saw the same files and revisions and that the inputs, including uncommitted content, still match before reconciling. Changed or incomplete inputs require fresh review of the affected scope. Never commit, stash, switch, clean, or apply fixes to make a review-only request pass.

### Scoped database evidence

For a staging review use only the target controls in `.claude/commands/review-workflow.md`, never start its full audit, regenerate the map or write a report for a second opinion. Verify the authorized staging ref with `node scripts/staging-db-readonly.mjs ref`. In a dedicated checkout acquire the staging lock, use the helper's `sql` mode only for relevant read-only predicates, verify the staging ref in each result and release your own lock even on failure. Never disturb another session's lock. Match existing sweep and RPC smoke results to the target and revision, including the staging Database run where applicable. Do not run write-based smoke tests during a read-only review. If the target or required evidence cannot be verified, report the affected checks as incomplete. Keep all delivery gates, including required live checks on the authorized path.

## Available Paths

| Need | Use |
|---|---|
| Agree a risky change's behavior before code (pilot) | `plan-contract` |
| Claude reviews current Codex work | `claude-review` |
| Codex reviews current Claude work | `codex-review` |
| Both agents review and reconcile | `agent-pair-review` |
| Continuation, incoming or outgoing, Claude or Codex | `codex-to-claude-handoff` |
| Agent/tooling health | `agent-health` |
| Screen work from either app, local Docker walkthrough and acknowledged Claude staging handoff | `screen-walkthrough` |
| PR comment preview or post | `agent-pr-comment` |

Direct reviews are read-only. PR comments default to dry-run. Production and delivery authority comes from `AGENTS.md` and the selected workflow.

## Required Verification

After changing agent commands, skills, hooks, permissions, agents, or helpers:

```powershell
git status --short --branch
# The next command updates tracked adapters; inspect the status above first.
node scripts/sync-agent-workflows.mjs --write
npm run test:agent-workflows
npm run agent-health
```

`.claude/commands/`, `.claude/skills/`, and `.claude/hooks/` are the sources of truth. `.agents/` contains generated Codex adapters; `.codex/hooks.json` invokes shared hook implementations through the portable adapter.
