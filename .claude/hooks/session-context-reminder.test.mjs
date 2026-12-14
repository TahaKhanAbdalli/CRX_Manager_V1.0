#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scratchHookEnvironment } from "./git-test-env.mjs";
import { tempDir } from "../../scripts/lib/test-temp-dir.mjs";

const hookPath = fileURLToPath(new URL("./session-context-reminder.mjs", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const adapterPath = fileURLToPath(new URL("../../.codex/hooks/codex-hook-adapter.mjs", import.meta.url));

// Claude runs the hook with no surface marker; drop any the calling shell carries.
const { CRX_AGENT_SURFACE: _inheritedSurface, ...claudeEnv } = process.env;

function runRaw(input) {
  const result = spawnSync(process.execPath, [hookPath], {
    env: claudeEnv,
    input,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "", "session reminder must not emit hidden errors");
  return result.stdout;
}

function run(source) {
  const output = runRaw(JSON.stringify({ source }));
  return JSON.parse(output).hookSpecificOutput.additionalContext;
}

const startup = run("startup");
assert.match(startup, /do not re-read AGENTS\.md or CLAUDE\.md/);
assert.doesNotMatch(startup, /Silently read AGENTS\.md/);
assert.match(startup, /Load only the workflow and reference documents/);
assert.match(startup, /Mason cannot read code or safely review a diff/);
assert.match(startup, /Post a short plan, then continue routine implementation without waiting for approval or repeated pauses/);
assert.doesNotMatch(startup, /get his approval after a short plan/);
assert.match(startup, /Every hard-gated live action listed in AGENTS\.md/);
assert.match(startup, /each destructive migration.*current approval immediately beforehand/);
// Landing is attributed per role: both agents land guarded staging merges; Codex never touches production.
assert.match(startup, /Landing follows AGENTS\.md and \.claude\/commands\/ship\.md/);
assert.match(startup, /Claude and Codex both land guarded staging merges, and Codex never touches production/);
assert.match(startup, /and Codex never touches production\. Mason's explicit holds apply to both roles/);
assert.doesNotMatch(startup, /need no ask/);
assert.match(startup, /CodeRabbit is advisory/);
// The documentation-only exception (Mason, 2026-10-07) travels with it.
assert.match(startup, /A change touching no file on docs\/reference\/sol-required-paths\.md needs no Sol proof/);
assert.doesNotMatch(startup, /armed hands-free migration path waives/);
// Keep the full rulebook task-routed instead of injecting it into every session.
assert.doesNotMatch(startup, /SAFE_DEVELOPMENT_RULES/);
// Leave room for precise gate wording while keeping procedures out of startup context.
assert.ok(startup.length < 1_200, `startup reminder grew to ${startup.length} characters`);
assert.equal(run("resume"), startup);
assert.equal(run("clear"), startup);
assert.equal(run(), startup);

const compact = run("compact");
assert.match(compact, /POST-COMPACT RULE RE-ANCHOR/);
assert.match(compact, /money = exact whole cents/);
assert.match(compact, /parseDollarsToCents\(\) REFUSES more than two decimals/);
assert.match(compact, /never coerce null to 0 on a saved or authoritative path/);
assert.match(compact, /Mason cannot read code or safely review a diff/);

assert.equal(runRaw("{"), "");

// Guards loaded from another folder: warn only when that folder's guards differ from origin/main.
const scratch = tempDir("session-reminder-");
try {
  const guardsRepo = path.join(scratch, "old-checkout");
  const sessionRepo = path.join(scratch, "worktree");
  const scratchHook = path.join(guardsRepo, ".claude", "hooks", "session-context-reminder.mjs");
  // A generous git budget: this checks the warning's logic, not how fast a loaded PC runs git.
  const env = { ...scratchHookEnvironment(scratch), CRX_SESSION_REMINDER_GIT_BUDGET_MS: "60000" };
  const git = (cwd, ...args) => {
    const result = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  mkdirSync(path.dirname(scratchHook), { recursive: true });
  mkdirSync(sessionRepo);
  cpSync(hookPath, scratchHook);
  git(guardsRepo, "init", "-q");
  git(sessionRepo, "init", "-q");
  git(guardsRepo, "add", ".");
  git(guardsRepo, "commit", "-qm", "old guards");
  const oldCommit = git(guardsRepo, "rev-parse", "HEAD");
  writeFileSync(path.join(guardsRepo, ".claude", "hooks", "newer-guard.mjs"), "// newer\n");
  git(guardsRepo, "add", ".");
  git(guardsRepo, "commit", "-qm", "newer guard");
  git(guardsRepo, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(guardsRepo, "reset", "-q", "--hard", oldCommit);

  const reminder = (cwd) => {
    const result = spawnSync(process.execPath, [scratchHook], { env, input: JSON.stringify({ source: "startup", cwd }), encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "", "the warning check must not emit hidden errors");
    return JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
  };

  // One output for both phrases: the warning is all-or-nothing, so two spawns only doubled the timing exposure.
  const staleWarning = reminder(sessionRepo);
  assert.match(staleWarning, /WARNING: this session's guards and skills run from .*old-checkout, not this worktree/);
  assert.match(staleWarning, /Follow the gate anyway/);
  assert.doesNotMatch(reminder(guardsRepo), /WARNING/, "guards loaded from the session's own folder are not this problem");
  assert.doesNotMatch(reminder(path.join(scratch, "missing")), /WARNING/, "a bad cwd stays silent");

  git(guardsRepo, "update-ref", "refs/remotes/origin/main", oldCommit);
  assert.doesNotMatch(reminder(sessionRepo), /WARNING/, "another folder with current guards is fine");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

// Codex path: the real manifest entry, through the real adapter, from the repo root.
const codexHooks = JSON.parse(readFileSync(new URL("../../.codex/hooks.json", import.meta.url), "utf8")).hooks;
const startGroup = codexHooks.SessionStart.find((group) => JSON.stringify(group).includes("session-context-reminder.mjs"));
assert.ok(startGroup, "Codex SessionStart must wire the reminder");
// A matcher here would filter on source, and compact is the reason this hook is wired.
assert.equal(startGroup.matcher, undefined, "the reminder must fire for every SessionStart source");

function runCodexRaw(input) {
  const result = spawnSync(process.execPath, [adapterPath, ".claude/hooks/session-context-reminder.mjs"], {
    cwd: repoRoot,
    env: scratchHookEnvironment(repoRoot),
    input,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "", "session reminder must not emit hidden errors through the adapter");
  return result.stdout;
}

function runCodex(source) {
  const parsed = JSON.parse(runCodexRaw(JSON.stringify({ source })));
  assert.equal(parsed.hookSpecificOutput.hookEventName, "SessionStart");
  return parsed.hookSpecificOutput.additionalContext;
}

const codexStartup = runCodex("startup");
assert.match(codexStartup, /AGENTS\.md \(the shared contract\) is already in context/);
assert.doesNotMatch(codexStartup, /CLAUDE\.md/, "Codex does not load CLAUDE.md");
assert.match(codexStartup, /Load only the workflow and reference documents/);
assert.match(codexStartup, /Every hard-gated live action listed in AGENTS\.md/);
assert.match(codexStartup, /Claude and Codex both land guarded staging merges, and Codex never touches production/);
assert.match(codexStartup, /and Codex never touches production\. Mason's explicit holds apply to both roles/);
assert.doesNotMatch(codexStartup, /need no ask/);
assert.ok(codexStartup.length < 1_200, `Codex startup reminder grew to ${codexStartup.length} characters`);
assert.equal(runCodex("resume"), codexStartup);
assert.equal(runCodex("fork"), codexStartup);
assert.equal(runCodex("compact"), compact, "both harnesses get the same re-anchor");
assert.equal(runCodexRaw("{"), "", "malformed input stays silent through the adapter");

// An unknown nonempty surface marker must not be told CLAUDE.md is loaded.
const unknownRun = spawnSync(process.execPath, [hookPath], {
  env: { ...process.env, CRX_AGENT_SURFACE: "other-tool" },
  input: JSON.stringify({ source: "startup" }),
  encoding: "utf8",
});
assert.equal(unknownRun.status, 0, unknownRun.stderr);
const unknownStartup = JSON.parse(unknownRun.stdout).hookSpecificOutput.additionalContext;
assert.match(unknownStartup, /AGENTS\.md \(the shared contract\) is already in context/);
assert.doesNotMatch(unknownStartup, /CLAUDE\.md/, "unknown surface must not imply CLAUDE.md is loaded");
assert.match(unknownStartup, /Mason's explicit holds apply to both roles/);

console.log("session-context-reminder: startup routing and compact re-anchor passed on Claude and Codex");
