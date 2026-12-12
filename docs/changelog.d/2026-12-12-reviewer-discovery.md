## 2026-12-12 - Agent health and review routing

Fresh Codex worktrees now carry the five specialist roles and use the existing reviewer instructions. Agent health checks reviewer paths on disk and reports staging freshness alongside main for feature work. Whole-branch Astra gets the same review material as Luna. Only the configured Luna model can leave a Luna review receipt. Review requirements and business behavior are unchanged.

The health check warns about unreadable reviewer directories, missing definitions and empty instructions, including a shared file containing only its metadata header.

It checks the five required names even when both files for a role disappear, and verifies each role points to its own shared instructions.

Dispatch specialist reviews from a separate read-only parent when the builder has write access. Codex role files inherit the parent sandbox.
