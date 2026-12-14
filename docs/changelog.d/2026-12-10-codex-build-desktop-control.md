## 2026-12-10 - Agent tooling: Codex build runs get desktop control and lose leftover connectors

What changed: `scripts/codex-build.mjs` build runs now pass `-c` overrides from the new `scripts/lib/codex-computer-use.mjs`: the ChatGPT connectors and remote plugins are off, and only the computer-use server is added. A note on screen checks (hidden browser first) is appended to every build brief; `terra-build` says the same. `--read-only` runs are unchanged. New test `scripts/lib/codex-computer-use.test.mjs` runs in `test:agent-workflows`.

Why: Mason, 2026-12-10: Codex may control the desktop, hidden browser first, with no live tools. Probing showed `--ignore-user-config` alone still loaded the ChatGPT connectors (Supabase, Vercel, GitHub and others), so build runs had more live reach than the script's header said.

Proof: Codex debug startup logs through the real script: build run `mcp_servers="cua_repl"` only; read-only run unchanged. One read-only computer-use call (an app inventory, nothing clicked) succeeded.
