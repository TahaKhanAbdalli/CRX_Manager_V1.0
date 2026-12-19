Check whether the CRX Claude/Codex collaboration setup is healthy.

Use this when Mason asks whether the agents, hooks, handoff workflow, direct review workflow, or connector setup is ready.

## What This Checks

- Claude workflow files exist.
- Codex-facing skills are synced from `.claude`.
- Codex hooks are tracked, worktree-aware, and invoke the shared `.claude/hooks/` source.
- Report freshness against the local `origin/main` ref and, for features and staging, `origin/staging` too. A missing comparison is a warning. Refresh remote refs before relying on this result.
- Check installed Codex reviewer paths on disk, including locally excluded copies. File checks alone cannot prove runtime discovery.
- Direct Claude review helper exists.
- Pair review helper exists.
- PR comment helper exists.
- Claude CLI is reachable, and its auth status (a logged-out Claude CLI is a WARN).
- Codex CLI and login checks prefer the same Store install as reviews. Missing installation or login fails. Health skips linked AppData version folders. On fallback it may report a different or outdated copy. Check the review runner separately before relying on that result.
- Every project hook in `.codex/hooks.json` is listed by the live Codex app server for its event and matcher, enabled and trusted (read-only, no model call; a hook new on an unmerged branch reads as missing until it lands).
- GitHub auth is reachable when the GitHub CLI is available.
- Optional CLI warnings for Vercel and Supabase.
- Schema/doc/session staleness warnings.

## Run

```powershell
npm run test:agent-workflows
node scripts/agent-health-check.mjs
```

## Interpret

- `PASS` means the required collaboration wiring is healthy.
- `PASS with warnings` means the workflow is usable, but Mason should know about stale schema/docs, missing optional CLIs, or auth warnings.
- `FAIL` means do not rely on the collaboration workflow until the listed required check is fixed.

## Safety

This is read-only except for normal test temp files. Do not push, deploy, apply live migrations, delete data, or commit as part of a health check.
