## 2026-12-14 - Sol pre-flight runs the typecheck

`scripts/write-codex-push-proof.mjs` now runs the same typecheck as pre-push (`tsc --noEmit -p tsconfig.app.json`, test files included) before spending Sol tokens, when the branch changed a `.ts`/`.tsx` file. On PR #3943 a test-only type error surfaced only at push, after a clean Sol round, and its fix cost another round. Mason approved this in that session's retro. Docs: `docs/reference/sol-proof-mechanics.md`.
