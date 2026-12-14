// Desktop control (computer use) for Claude-launched Codex BUILD runs, with no live tools
// (Mason, 2026-12-10). `--ignore-user-config` drops ~/.codex/config.toml, but Codex still
// loads the ChatGPT "apps" connectors (codex_apps: Supabase, Vercel, GitHub, Gmail, Slack...)
// and remote plugins. These overrides turn those off and add back ONLY the computer-use
// server (`cua_repl`), copied from the Codex desktop app's cached unified-computer-use plugin.
// Proof 2026-12-10 (codex-cli 0.167, RUST_LOG debug): before `mcp_servers="creative_production_mcp,
// codex_apps, data"` (843 codex_apps tools); after `mcp_servers="cua_repl"` only.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const NO_LIVE_TOOL_OVERRIDES = ['features.apps=false', 'features.plugins=false', 'features.remote_plugin=false']
// Same overrides as argv, for every Codex launcher that passes `--ignore-user-config` (read-only runs too).
export const NO_LIVE_TOOL_ARGS = NO_LIVE_TOOL_OVERRIDES.flatMap((o) => ['-c', o])

const tomlKey = (k) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k))

// Flatten a JSON object into `-c key.path=<toml value>` strings (JSON strings/arrays are valid TOML).
export function flattenOverrides(prefix, value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.entries(value).flatMap(([k, v]) => flattenOverrides(`${prefix}.${tomlKey(k)}`, v))
  }
  return [`${prefix}=${JSON.stringify(value)}`]
}

// Newest cached plugin's cua_repl server, or null when the Codex desktop app's plugin is absent.
export function loadCuaServer(codexHome = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  const root = join(codexHome, 'plugins', 'cache', 'openai-bundled', 'unified-computer-use')
  if (!existsSync(root)) return null
  const files = readdirSync(root)
    .map((d) => join(root, d, '.mcp.json'))
    .filter((p) => existsSync(p))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  for (const f of files) {
    let server
    try {
      server = JSON.parse(readFileSync(f, 'utf8'))?.mcpServers?.cua_repl
    } catch {
      continue // a broken cached file must not stop the build; try the next one
    }
    if (server?.command) return { server, source: f }
  }
  return null
}

// `-c` values for a build run: live tools off, computer use on when available.
export function buildRunOverrides(codexHome) {
  const found = loadCuaServer(codexHome)
  const cua = found ? flattenOverrides('mcp_servers.cua_repl', { ...found.server, enabled: true }) : []
  return { overrides: [...NO_LIVE_TOOL_OVERRIDES, ...cua], cuaSource: found?.source ?? null }
}

export const DESKTOP_CONTROL_NOTE = `

---
Screen checks (added by scripts/codex-build.mjs): check screens in a hidden, headless browser first
(\`node scripts/local-app/walkthrough.mjs test <spec>\`). Use desktop control (cua_repl) only when that
cannot do it. Never click into, type into or change anything in a signed-in live site or app
(the CRX admin app, Supabase, Vercel, GitHub); if a needed window is one of those, stop and say so.
`
