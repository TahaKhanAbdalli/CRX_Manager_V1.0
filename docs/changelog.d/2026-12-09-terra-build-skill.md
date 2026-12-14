## 2026-12-09 - Agent tooling: terra-build skill hands build jobs to Codex Terra

What changed: new `.claude/skills/terra-build/SKILL.md` (synced to `.agents/`). Claude writes a full brief, runs `node scripts/codex-build.mjs <brief> --model gpt-6.1-terra` in an isolated worktree, checks and commits the result, then runs the adversarial Luna review before shipping. `scripts/codex-build.mjs`'s header and `docs/reference/codex-model-tuning.md` now list Terra 6.1 as a builder; `CLAUDE.md` routes "hand this to Terra".

Why: Mason, 2026-12-09: Claude runs Terra itself, with full context, and a different model reviews Terra's work.

Proof: a real `gpt-6.1-terra` build run through `codex-build.mjs` on a throwaway job (see the PR), plus `npm run check:agent-guidance` and `npm run test:agent-workflows`.
