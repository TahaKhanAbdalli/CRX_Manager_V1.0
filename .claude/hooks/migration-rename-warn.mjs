#!/usr/bin/env node
// PreToolUse(Bash|PowerShell): WARN (never block) when a command renames or moves a file
// under supabase/migrations/ on a branch that already has an open PR. Renumbering a
// migration by hand cost PR #3145 a Sol round, a stamp collision and about an hour; the
// merge captain renumbers, the red stamp check is left alone (retro R13, Mason 2026-12-06).
// Fails silent when gh is missing, slow, or finds no open PR: the lookup runs only after a
// migration rename is spotted, so every other command pays nothing.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { shellSegments } from "./codex-push-lib.mjs";

const run = promisify(execFile);
const GH_TIMEOUT_MS = 6_000;
export const WARNING = "Renumbering is the merge captain's job. Leave the red stamp check.";

// shortcut: spots `git mv`, `mv`, `Move-Item`, `Rename-Item`, `ren` by name only; a rename
// hidden behind a script or `git rm` + `git add` gets no warning; widen if that ever happens.
const RENAME_RE = /^\s*(?:git\s+(?:(?:-C|-c)\s+(?:"[^"]*"|'[^']*'|\S+)\s+|--?[\w-]+\s+)*mv|mv|move-item|rename-item|ren|move)\s/i;
const MIGRATIONS_RE = /supabase[\\/]+migrations[\\/]/i;

const unquote = (word) => word.replace(/^(["'])(.*)\1$/, "$2");
const CD_RE = /^\s*(cd|chdir|pushd|push-location|set-location|sl)\s+(?:-(?:literalpath|path)\s+)?("[^"]*"|'[^']*'|\S+)\s*$/i;
const POP_RE = /^\s*(?:popd|pop-location)\s*$/i;
const GIT_C_RE = /(?:^|\s)-C\s+("[^"]*"|'[^']*'|\S+)/g;
const GIT_MV_RE = /^\s*git((?:\s+(?:-C|-c)\s+(?:"[^"]*"|'[^']*'|\S+)|\s+--?[\w-]+)*)\s+mv\s/i;
const WORD_RE = /"[^"]*"|'[^']*'|\S+/g;

// Walks the segments from the tool's cwd (Codex P2 on #3228, #3255): `cd`/`Set-Location`/
// `pushd` segments move the folder; a rename's own `git -C <dir>` options apply to that
// segment only. Each rename operand resolves against that folder, so `cd supabase/migrations
// && git mv a.sql b.sql` warns and `../` operands that leave the folder do not. `dir` is the
// first migration rename's folder, which the PR lookup reuses. `pushd`/`Push-Location` save
// the folder on a small stack and `popd`/`Pop-Location` restore it (Luna on #3255).
// shortcut: literal paths only; `$VAR`, `~` and `%VAR%` are never expanded because this
// warning must not evaluate a shell string, so such a folder resolves as plain text.
function scan(command, cwd) {
  let dir = cwd || process.cwd();
  const pushed = [];
  for (const segment of shellSegments(String(command || ""))) {
    if (RENAME_RE.test(segment)) {
      const git = GIT_MV_RE.exec(segment);
      let here = dir;
      for (const m of (git?.[1] || "").matchAll(GIT_C_RE)) here = path.resolve(here, unquote(m[1]));
      const words = segment.slice(git ? git[0].length : 0).match(WORD_RE) || [];
      const operands = (git ? words : words.slice(1)).filter((w) => !w.startsWith("-"));
      if (operands.some((w) => MIGRATIONS_RE.test(path.resolve(here, unquote(w)) + path.sep))) return { hit: true, dir: here };
      continue;
    }
    const cd = CD_RE.exec(segment);
    if (cd) {
      if (/^push/i.test(cd[1])) pushed.push(dir);
      dir = path.resolve(dir, unquote(cd[2]));
    } else if (POP_RE.test(segment) && pushed.length) dir = pushed.pop();
  }
  return { hit: false, dir };
}

export const renamesMigration = (command, cwd) => scan(command, cwd).hit;
export const renameDir = (command, cwd) => scan(command, cwd).dir;

async function ghOpenPr(dir) {
  const { stdout } = await run("gh", ["pr", "view", "--json", "number,state"], { cwd: dir, timeout: GH_TIMEOUT_MS, windowsHide: true });
  return JSON.parse(stdout);
}

// Returns the warning text, or "" (no migration rename, no open PR, or gh unavailable).
export async function renameWarning(command, dir, { view = ghOpenPr } = {}) {
  const found = scan(command, dir);
  if (!found.hit) return "";
  try {
    const pr = await view(found.dir);
    return pr?.state === "OPEN" ? `⚠️ PR #${pr.number} is open. ${WARNING}` : "";
  } catch {
    return "";
  }
}

function payload() {
  if (globalThis.__CRX_ROUTED_HOOK_PAYLOAD) return globalThis.__CRX_ROUTED_HOOK_PAYLOAD;
  if (!process.argv[1] || path.resolve(process.argv[1]) !== fileURLToPath(import.meta.url)) return null;
  try { return JSON.parse(readFileSync(0, "utf8")); } catch { return null; }
}

const input = payload();
const command = input?.tool_input?.command;
if (command) {
  const warning = await renameWarning(command, input?.cwd || input?.tool_input?.cwd || process.cwd());
  if (warning) process.stdout.write(JSON.stringify({ systemMessage: warning, hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: warning } }));
}
