#!/usr/bin/env node
// One path-aware PostToolUse process. Modules remain independent and keep their
// existing contracts; irrelevant modules are not loaded for the event.

import { readFileSync } from "node:fs";
import { runHookRouter } from "./hook-router-runtime.mjs";
import { isGitPush } from "./codex-push-lib.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function postToolModulesFor(payload, surface = process.env.CRX_AGENT_SURFACE || "claude") {
  const modules = [];
  const toolName = String(payload?.tool_name || "");

  if (/^(Write|Edit)$/i.test(toolName)) {
    modules.push("./posttooluse-migration.mjs", "./dollar-quote-warn.mjs", "./eslint-autofix.mjs");
  }
  // First screen-file edit of a session: remind the agent of the UI rules (Claude edits and Codex apply_patch).
  if (/^(Write|Edit|MultiEdit|apply_patch)$/.test(toolName)) modules.push("./ui-guidance-reminder.mjs");
  if (/apply_migration/i.test(toolName)) {
    modules.push("./registry-freshness.mjs", "./applied-snapshot-invalidate.mjs");
  }
  const command = payload?.tool_input?.command;
  if (isGitPush(command)) modules.push("./post-push-dirty-warning.mjs");
  // After a push or PR open/ready, label a Sol-clean lane PR for Taha (ship.md › Taha's PRs). Not imported: a cached module would not rerun.
  if (isGitPush(command) || /\bgh\s+pr\s+(?:create|ready)\b/.test(String(command || ""))) modules.push("./taha-ready-after-sol.mjs");
  // After an agent merge into staging, the staging proof is due (ship.md Step 8.7).
  if (/\bgh(?:\.exe)?\s+pr\s+merge\b/i.test(String(command || ""))) modules.push("./staging-proof-reminder.mjs");
  if (surface !== "codex") modules.push("./session-heartbeat.mjs");
  return modules;
}

export async function main() {
  let payload;
  try {
    payload = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    payload = null;
  }

  const output = await runHookRouter({
    eventName: "PostToolUse",
    modulePaths: postToolModulesFor(payload),
    payload,
  });
  if (output) process.stdout.write(JSON.stringify(output));
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  await main();
}
