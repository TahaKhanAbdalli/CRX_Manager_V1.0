## 2026-12-09 — Claude hands build jobs to Terra itself

**Decision (Mason, 2026-12-09):** "Claude runs Terra itself" when he wants Codex to build something, and the hand-off must carry full context.

- The `terra-build` skill: Claude writes a full brief (goal, finish line, business rules or plan contract, files to read and change, repo rules, checks, out of scope, boundaries), runs `gpt-6.1-terra` headless in an isolated worktree through `scripts/codex-build.mjs`, then reads the whole diff, reruns the checks, commits, and has Luna review it adversarially before it ships.
- Terra 6.1 is the newest Terra on Mason's account; `gpt-6.2-terra` is refused (probed 2026-12-09).
- Terra never reviews work Terra built. Money, stock, data, permission or lifecycle jobs need a plan contract first; Mason gives Codex the easy jobs.

**What this implies:** Claude still owns every commit, push, PR and live action; the usual Luna, Sol-list and landing rules apply unchanged.
