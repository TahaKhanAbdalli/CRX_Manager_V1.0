#!/usr/bin/env node
// Tests for staging-review-lock.mjs and the lock/unlock commands of
// scripts/staging-db-readonly.mjs. Spawns the real hook with crafted payloads.
// Run: node .claude/hooks/staging-review-lock.test.mjs

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, utimesSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "../../scripts/lib/test-temp-dir.mjs";
import { main, lockPath, STAGING_REF } from "../../scripts/staging-db-readonly.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = tempDir("staging-lock-");
const quiet = () => {};

function run(toolName) {
  return spawnSync(process.execPath, [path.join(here, "staging-review-lock.mjs")], {
    input: JSON.stringify({ tool_name: toolName, tool_input: { query: "select 1" } }),
    encoding: "utf8",
    env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
  });
}
const denied = (r) => r.status === 0 && r.stdout.includes('"permissionDecision":"deny"');
const silent = (r) => r.status === 0 && r.stdout.trim() === "";

const SUPABASE_TOOLS = [
  "mcp__crx-db-readonly__execute_sql",
  "mcp__supabase__list_tables",
  "mcp__supabase__apply_migration",
  "mcp__50e15046-cf2c-49da-b8df-ceef27768f63__execute_sql",
  "mcp__50e15046-cf2c-49da-b8df-ceef27768f63__get_advisors",
  "mcp__50e15046-cf2c-49da-b8df-ceef27768f63__get_project",
  "mcp__50e15046-cf2c-49da-b8df-ceef27768f63__list_edge_functions",
];
const OTHER_TOOLS = ["mcp__github__list_issues", "Bash", "mcp__Claude_Preview__preview_start"];

assert.equal(STAGING_REF, "fsnjredpmakbmhwowjjt", "the script is fixed to the staging project");

// The settings.json matcher must send every Supabase tool to this hook.
const settings = JSON.parse(readFileSync(path.join(here, "..", "settings.json"), "utf8"));
const entry = settings.hooks.PreToolUse.find((e) => e.hooks.some((h) => h.command.includes("staging-review-lock.mjs")));
assert.ok(entry, "settings.json wires staging-review-lock.mjs");
const matcher = new RegExp(`^(?:${entry.matcher})$`);
for (const t of SUPABASE_TOOLS) assert.ok(matcher.test(t), `matcher covers ${t}`);
for (const t of OTHER_TOOLS) assert.ok(!matcher.test(t), `matcher leaves ${t} alone`);

// No lock: everything passes silently.
for (const t of SUPABASE_TOOLS) assert.ok(silent(run(t)), `no lock: ${t} allowed`);

// Lock: every Supabase tool is denied; other tools still pass.
await main(["lock"], { projectDir: dir, log: quiet });
for (const t of SUPABASE_TOOLS) assert.ok(denied(run(t)), `locked: ${t} denied`);
for (const t of OTHER_TOOLS) assert.ok(silent(run(t)), `locked: ${t} allowed`);

// A lock older than 6 hours (a crashed review) stops blocking.
const old = new Date(Date.now() - 7 * 60 * 60 * 1000);
utimesSync(lockPath(dir), old, old);
assert.ok(silent(run(SUPABASE_TOOLS[0])), "stale lock is ignored");

// Unlock clears it.
await main(["lock"], { projectDir: dir, log: quiet });
assert.ok(denied(run(SUPABASE_TOOLS[0])), "relocked");
await main(["unlock"], { projectDir: dir, log: quiet });
assert.ok(silent(run(SUPABASE_TOOLS[0])), "unlock allows again");

// Bad input never blocks.
const bad = spawnSync(process.execPath, [path.join(here, "staging-review-lock.mjs")], { input: "not json", encoding: "utf8" });
assert.ok(silent(bad), "unreadable payload passes through");

console.log("PASS staging-review-lock tests");
