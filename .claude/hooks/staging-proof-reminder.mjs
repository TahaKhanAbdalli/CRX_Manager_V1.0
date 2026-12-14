#!/usr/bin/env node
// Staging proof after an agent merge (ship.md Step 8.7, "Prove it on staging"). Agents kept merging into
// staging and stopping without the `Staging proof: <link>` line and `verified-on-staging` label; Mason had
// to ask every time (2026-12-10).
// PostToolUse (via posttool-router.mjs): after a `gh pr merge <n>` that merged into staging, tell the agent the
//   proof is due now and remember the PR for this session.
// Stop (settings.json): while a remembered PR is still neither verified nor held off (the release gate's own
//   prState), block the end of the turn once; `stop_hook_active` lets the second try end, so it never loops.
// Best-effort: a GitHub or file error stays silent rather than blocking anything.

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isBackMerge, prState } from "../../.github/scripts/release-flow.mjs";

const GH_TIMEOUT_MS = 8_000;
// Stop gives up checking after this, inside settings.json's 20 s limit; unchecked PRs stay due (Luna LOW 4).
const STOP_BUDGET_MS = 14_000;
// Only comments by people with repository access count, as at the release gate (release-flow.mjs humanComments; Luna LOW 2).
const TRUSTED = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/** The PR number a `gh pr merge <n|url>` names, or null (no number: the current branch's PR, read by gh itself). */
export function mergedPrNumber(command) {
  const m = /\bgh(?:\.exe)?\s+pr\s+merge\s+(?:[^\s;&|]*\/pull\/)?(\d+)\b/i.exec(String(command || ""));
  return m ? Number(m[1]) : null;
}

export const isPrMerge = (command) => /\bgh(?:\.exe)?\s+pr\s+merge\b/i.test(String(command || ""));

/** Release state of a PR as the release gate reads it, plus whether it merged into staging. */
export function stagingProofState(pr) {
  // A main -> staging back-merge is plumbing the release gate skips: no proof is due.
  if (!pr || pr.state !== "MERGED" || pr.baseRefName !== "staging" || isBackMerge(pr.headRefName)) return "not-staging";
  const comments = (pr.comments ?? [])
    .filter((c) => TRUSTED.has(c?.authorAssociation) && !/\[bot\]$|^app\//i.test(c?.author?.login ?? ""))
    .map((c) => c.body);
  return prState({ body: pr.body, comments, labels: (pr.labels ?? []).map((l) => l?.name) });
}

export function dueNote(numbers) {
  const list = numbers.map((n) => `#${n}`).join(", ");
  return `STAGING PROOF DUE for ${list} (merged into staging; ship.md Step 8.7). Do it now, before you end your turn:\n`
    + "1. Wait for the staging deploy (and the Database run if it has a migration), then try the change on staging with test data.\n"
    + "2. Post a comment with a line `Staging proof: <https link to the screenshot, recording or comment showing it working>` and add the `verified-on-staging` label.\n"
    + "   If it cannot ship this week instead: a line `Held off: <revert PR #, or flag <name>>` and the `held-off` label.\n"
    + "Docs- or .claude/-only merges build nothing: say so in the proof comment and link the merged PR's files tab.";
}

function readPr(n, cwd, timeout = GH_TIMEOUT_MS) {
  const args = ["pr", "view", ...(n ? [String(n)] : []), "--json", "number,state,baseRefName,headRefName,labels,body,comments"];
  const run = spawnSync("gh", args, { cwd, encoding: "utf8", timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  if (run.error || run.status !== 0) return null;
  try { return JSON.parse(run.stdout); } catch { return null; }
}

function pendingFile(cwd, sessionId) {
  const top = spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8", windowsHide: true }).stdout?.trim() || cwd;
  return path.join(top, ".claude", "session-state", `staging-proof-pending-${String(sessionId || "unknown").replace(/[^\w-]/g, "_")}.json`);
}
const readPending = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return []; } };
const writePending = (file, list) => { try { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(list)); } catch { /* best-effort */ } };

function payload() {
  if (globalThis.__CRX_ROUTED_HOOK_PAYLOAD) return globalThis.__CRX_ROUTED_HOOK_PAYLOAD;
  if (!process.argv[1] || path.resolve(process.argv[1]) !== fileURLToPath(import.meta.url)) return null;
  try { return JSON.parse(readFileSync(0, "utf8")); } catch { return null; }
}

const input = payload();
if (input) {
  const cwd = input.cwd || process.cwd();
  const file = pendingFile(cwd, input.session_id);
  const command = String(input.tool_input?.command || "");
  if (input.hook_event_name === "Stop") {
    const deadline = Date.now() + STOP_BUDGET_MS;
    // A failed lookup, or one past the deadline, keeps the PR due rather than dropping it (Luna LOW 1).
    const open = readPending(file).filter((n) => {
      // Each lookup gets only what is left of the budget, so a slow GitHub cannot run past the hook's limit.
      const left = Math.min(GH_TIMEOUT_MS, deadline - Date.now());
      const pr = left > 0 ? readPr(n, cwd, left) : null;
      return !pr || !["verified", "held", "not-staging"].includes(stagingProofState(pr));
    });
    writePending(file, open);
    if (open.length && !input.stop_hook_active) process.stdout.write(JSON.stringify({ decision: "block", reason: dueNote(open) }));
  } else if (isPrMerge(command)) {
    const pr = readPr(mergedPrNumber(command), cwd);
    const state = stagingProofState(pr);
    if (!pr) {
      // GitHub did not answer, or the merge named no PR and deleted the branch first: say so instead of staying silent.
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse",
        additionalContext: `Could not look up the PR this merge closed. If it merged into staging: ${dueNote(["<that PR>"])}` } }));
    } else if (state === "unverified" || state === "missing") {
      writePending(file, [...new Set([...readPending(file), pr.number])]);
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: dueNote([pr.number]) } }));
    }
  }
}
