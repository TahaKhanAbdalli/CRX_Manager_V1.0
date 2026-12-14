## 2026-12-13 - codex-review Step 0 and the build/hunt scripts stop picking a stale Codex copy

- The `codex-review` skill's Step 0 took the newest folder under `AppData\Local\OpenAI\Codex\bin\*`. Those folders hold old builds: on 2026-12-13 it picked 0.167.0-alpha, which refused `gpt-6.3-astra`, so an ad-hoc Astra review on PR 3656 failed. Step 0 now uses the `codex` on PATH (0.177.1), with the same existence check and `--version` line. The `.agents` copy is regenerated.
- `scripts/codex-build.mjs` and `scripts/codex-hunt.mjs` used the same newest-folder pick. They now call `codexExecutable()` from `scripts/write-codex-push-proof.mjs`, the finder the review gates already use (the Codex app's Store copy first, 0.177.4 today).
- Unchanged: `scripts/overnight-codex-gate.mjs` has the same pick but is a guard-protected file; it is listed as a follow-up.
