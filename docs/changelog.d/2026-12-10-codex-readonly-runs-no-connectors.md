## 2026-12-10 - Agent tooling: Codex read-only runs lose the ChatGPT connectors too

What changed: every Claude-launched Codex run that passes `--ignore-user-config` now also passes `-c features.apps=false -c features.plugins=false -c features.remote_plugin=false` (`NO_LIVE_TOOL_ARGS` in `scripts/lib/codex-computer-use.mjs`): `scripts/codex-build.mjs --read-only`, `scripts/codex-hunt.mjs`, `scripts/overnight-codex-gate.mjs`, `scripts/luna-review.mjs` (Luna and Terra rounds), `scripts/write-codex-push-proof.mjs` (Sol proofs) and `scripts/write-apply-proofs-lib.mjs` (migration-apply reviewer). Their tests assert the overrides. Known issue `2026-12-10-codex-readonly-runs-load-connectors` is closed.

Why: `--ignore-user-config` alone still loaded Codex's ChatGPT "apps" connectors (Supabase, Vercel, GitHub, Gmail, Slack; 843 tools) and remote plugins, so read-only reviewers had live tools their headers said they lacked. Build runs were sealed earlier the same day.

Proof: each launcher's real argv run with a no-op prompt and `RUST_LOG=info,codex_core=debug,codex_mcp=debug`; the Codex startup log shows no `codex_apps` for any of them.
