import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildRunOverrides, flattenOverrides, NO_LIVE_TOOL_ARGS, NO_LIVE_TOOL_OVERRIDES } from './codex-computer-use.mjs'
import { tempDir, removeTree } from './test-temp-dir.mjs'

assert.deepEqual(flattenOverrides('mcp_servers.x', { command: 'C:\\a b\\n.exe', args: ['--y'], env: { K: 'v"q', 'a.b': 1 }, enabled: true }), [
  'mcp_servers.x.command="C:\\\\a b\\\\n.exe"',
  'mcp_servers.x.args=["--y"]',
  'mcp_servers.x.env.K="v\\"q"',
  'mcp_servers.x.env."a.b"=1',
  'mcp_servers.x.enabled=true',
])

assert.deepEqual(NO_LIVE_TOOL_ARGS, ['-c', 'features.apps=false', '-c', 'features.plugins=false', '-c', 'features.remote_plugin=false'])

const home = tempDir('codex-cu-')
try {
  // No plugin installed: live tools still off, no computer use.
  let r = buildRunOverrides(home)
  assert.equal(r.cuaSource, null)
  assert.deepEqual(r.overrides, NO_LIVE_TOOL_OVERRIDES)

  // A malformed cached file is skipped, not thrown.
  const bad = join(home, 'plugins', 'cache', 'openai-bundled', 'unified-computer-use', '0.9')
  mkdirSync(bad, { recursive: true })
  writeFileSync(join(bad, '.mcp.json'), '{not json')
  assert.deepEqual(buildRunOverrides(home).overrides, NO_LIVE_TOOL_OVERRIDES)

  const dir = join(home, 'plugins', 'cache', 'openai-bundled', 'unified-computer-use', '1.0')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { cua_repl: { command: 'node_repl.exe', enabled: false }, other: { command: 'x' } } }))
  r = buildRunOverrides(home)
  assert.ok(r.cuaSource.endsWith('.mcp.json'))
  assert.deepEqual(r.overrides, [...NO_LIVE_TOOL_OVERRIDES, 'mcp_servers.cua_repl.command="node_repl.exe"', 'mcp_servers.cua_repl.enabled=true'])
  assert.ok(!r.overrides.some((o) => o.includes('other')), 'only cua_repl is copied')
} finally {
  removeTree(home)
}
console.log('codex-computer-use: ok')
