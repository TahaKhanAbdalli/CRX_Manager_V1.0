#!/usr/bin/env node
/**
 * codex-build.mjs — run a headless, WRITE-ENABLED Codex (GPT-6 class) as the BUILDER
 * of the CRX Workflow-Waves loop. This is the INVERSE of scripts/codex-hunt.mjs:
 *
 *   codex-hunt.mjs  : Codex read-only  → FINDS bugs  → Claude fixes.
 *   codex-build.mjs : Codex WRITES code in the worktree → Claude reviews + gates.
 *
 * Role split for the loop (see docs/loops/workflow-waves-loop-2026-07.md):
 *   Claude (Opus) = orchestrator/advisor: grounds each unit, writes the build
 *     spec, reviews Codex's diff, runs the guard-equivalent checks + review
 *     subagents, and is the ONLY actor that commits / pushes / applies migrations.
 *   Codex (gpt-6-luna) = builder: edits the working tree per the spec, self-checks
 *     with typecheck/build/test. It never reaches the live DB / Vercel / GitHub.
 *     Build runs MAY control Mason's desktop (computer use), hidden browser first
 *     (Mason, 2026-12-10; replaces the 2026-12-07 ban). See DESKTOP CONTROL below.
 *
 * Usage:
 *   node scripts/codex-build.mjs <promptFile> [--timeout 1800] [--model gpt-6-luna]
 *                                [--effort xhigh] [--read-only]
 *
 * MODEL TIERS (Codex 6 family — model names verified live 2026-09-23 against
 * codex-cli 0.156.1; needs codex-cli >= 0.156, which is what taught the CLI these
 * names — on 0.153 every `gpt-6-*` name was refused as unsupported):
 *   gpt-6.2-sol   : frontier tier → money / DB / complex units
 *   gpt-6.1-terra : general builder → jobs handed over with the terra-build skill
 *                   (Mason, 2026-12-09; Codex's default model on his account)
 *   gpt-6-luna    : workhorse     → standard UI units and mechanical sweeps (DEFAULT)
 *   The mission doc or the terra-build brief pins the tier per unit; the default is Luna.
 *   `gpt-6-terra`, `gpt-6.2-terra` and `gpt-6-spark` are refused for this account
 *   (probed 2026-11-03 and 2026-12-09); `gpt-6.1-terra` is the Terra that answers.
 *
 * --read-only : run with `--sandbox read-only` instead of full access — for review
 *   glances / verdict passes (e.g. the codex-push-guard verdict), where Codex must
 *   judge a diff but never touch the tree.
 *
 * - <promptFile>: UTF-8 file with the FULL, self-contained build spec for ONE unit
 *   (or one fix-round). Piped to Codex on STDIN — no Windows argv length cap, and
 *   it sidesteps the known "codex exec hangs on an interactive stdin" issue because
 *   spawnSync feeds a fixed buffer and closes the pipe.
 *
 * HARDENED INVOCATION — `codex exec` with:
 *   --ignore-user-config : do NOT load ~/.codex/config.toml. This strips the
 *       Supabase / Vercel / GitHub / Sentry marketplace plugins off the builder so
 *       Codex can only touch the repo — every consequential live action stays on
 *       the Claude side. (Auth still resolves from CODEX_HOME, so the model works.)
 *       Because the user config is ignored, the model + reasoning effort are pinned
 *       explicitly below (the config normally sets model = "gpt-6.2-sol").
 *       It does NOT strip the ChatGPT "apps" connectors (codex_apps: Supabase, Vercel,
 *       GitHub, Gmail, Slack; 843 tools, probed 2026-12-10) or remote plugins.
 *   DESKTOP CONTROL (build runs only; scripts/lib/codex-computer-use.mjs):
 *       -c features.apps/plugins/remote_plugin=false removes those connectors, and
 *       -c mcp_servers.cua_repl.* adds back ONLY the computer-use server, copied from
 *       the Codex desktop app's cached unified-computer-use plugin. Codex startup log
 *       proof: mcp_servers="cua_repl" and nothing else. No plugin installed → the run
 *       goes ahead without desktop control. A note appended to the prompt says: hidden
 *       browser (walkthrough.mjs test) first, desktop control only when that can't.
 *       --read-only runs (reviews, verdicts) get the same features.*=false overrides
 *       but no computer use: startup log shows no MCP servers at all.
 *   --sandbox danger-full-access : REQUIRED on Windows. Codex has no OS-level
 *       sandbox on Windows, so `--sandbox workspace-write` silently degrades to
 *       READ-ONLY (Codex refuses to write). Full-access is the only mode that lets
 *       a headless Codex actually edit the tree here. It is acceptable because the
 *       run is bounded on other axes (see RESIDUAL): the isolated worktree, the
 *       stripped tools, and — the real gate — Claude reviewing every diff.
 *   -c approval_policy="never" : run fully autonomously (no interactive approval
 *       prompt to stall an unattended loop).
 *   -c model_reasoning_effort="xhigh" : match Mason's standing Codex config.
 *   --ephemeral : do not persist session files (each round gets a fresh, fully
 *       self-contained spec from Claude, so no cross-round session state is needed).
 *
 * RESIDUAL (be honest): under `danger-full-access` Codex's shell + built-in tools
 * (`web.run` / `tool_search`) are NOT network-sandboxed — it could reach the web or
 * run arbitrary local commands. We do NOT rely on Codex being sealed. The boundary is:
 *   (1) `--ignore-user-config` plus the build-run `features.*=false` overrides strip
 *       the Supabase / Vercel / GitHub / Sentry plugins and ChatGPT connectors, so a
 *       build run has no live-DB / deploy / push TOOLS — only a shell, the repo and
 *       desktop control. Desktop control can reach anything on screen (including a
 *       signed-in browser), so the appended note and Claude's review are the limit there;
 *   (2) it runs in an ISOLATED worktree the loop owns (no other tree is touched);
 *   (3) CLAUDE reviews every diff before commit, the pre-commit hook + migration-apply
 *       -guard fire on CLAUDE's commit/apply (NOT on Codex's raw writes), and CLAUDE is
 *       the only actor that pushes or touches the live DB.
 * Treat everything Codex writes as UNTRUSTED until Claude has read the diff + run gates.
 *
 * Exit codes: passthrough of codex's status; 124 on timeout (partial output kept).
 */
import { spawnSync, execSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { buildRunOverrides, DESKTOP_CONTROL_NOTE, NO_LIVE_TOOL_ARGS } from './lib/codex-computer-use.mjs'
import { codexExecutable } from './write-codex-push-proof.mjs'

function fail(msg, code = 2) {
  console.error(`[codex-build] ${msg}`)
  process.exit(code)
}

const promptFile = process.argv[2]
if (!promptFile) fail('missing <promptFile> argument')
if (!existsSync(promptFile)) fail(`prompt file not found: ${promptFile}`)

const tIdx = process.argv.indexOf('--timeout')
const timeoutSec = tIdx > -1 ? Number(process.argv[tIdx + 1]) || 1800 : 1800
const mIdx = process.argv.indexOf('--model')
const model = mIdx > -1 ? String(process.argv[mIdx + 1] || 'gpt-6-luna') : 'gpt-6-luna'
const eIdx = process.argv.indexOf('--effort')
const effort = eIdx > -1 ? String(process.argv[eIdx + 1] || 'xhigh') : 'xhigh'
const readOnly = process.argv.includes('--read-only')

const brief = readFileSync(promptFile, 'utf8')
if (!brief.trim()) fail('prompt file is empty')
const prompt = readOnly ? brief : brief + DESKTOP_CONTROL_NOTE

const buildRun = readOnly ? null : buildRunOverrides()
if (buildRun && !buildRun.cuaSource) {
  console.error('[codex-build] Codex desktop computer-use plugin not found: running without desktop control')
}

// repo root = the worktree this loop owns (script lives in <root>/scripts/)
let repoRoot
try {
  repoRoot = execSync('git rev-parse --show-toplevel', { encoding: 'utf8' }).trim()
} catch {
  repoRoot = process.cwd()
}

// Same binary the review gates use (Store app copy first); the AppData bin folders hold stale builds.
let codex
try { codex = codexExecutable() } catch { codex = 'codex' } // no app install: keep the old PATH fallback

// Prompt on STDIN (codex reads instructions from stdin when no positional prompt is
// given), so there is no argv length limit however large the file list grows.
const args = [
  'exec',
  '--ignore-user-config',
  '-m', model,
  '-c', `model_reasoning_effort="${effort}"`,
  '-c', 'approval_policy="never"',
  // Read-only runs get the same live-tool switch-offs, without computer use.
  ...(buildRun ? buildRun.overrides.flatMap((o) => ['-c', o]) : NO_LIVE_TOOL_ARGS),
  // Windows has no OS sandbox; workspace-write degrades to read-only. Build runs
  // need danger-full-access to write; --read-only pins review/verdict passes down.
  '--sandbox', readOnly ? 'read-only' : 'danger-full-access',
  '--ephemeral',
  '-C', repoRoot,
]

const res = spawnSync(codex, args, {
  input: prompt,                          // prompt via stdin — no argv length cap
  encoding: 'utf8',
  stdio: ['pipe', 'pipe', 'pipe'],
  timeout: timeoutSec * 1000,
  maxBuffer: 96 * 1024 * 1024,
  windowsHide: true,
})

// Preserve whatever we got — even on timeout — so a partial build is never silently
// taken for "clean". Codex's summary is on stdout; its reasoning trace on stderr.
if (res.stdout) process.stdout.write(res.stdout)
if (res.stderr) process.stderr.write(res.stderr)

if (res.error) {
  if (res.error.code === 'ETIMEDOUT') {
    fail(`codex timed out after ${timeoutSec}s (partial edits + output preserved) — ` +
      `review the working tree, then re-spec a smaller slice`, 124)
  }
  fail(`failed to launch codex (${codex}): ${res.error.message}`)
}
process.exit(res.status == null ? 1 : res.status)
