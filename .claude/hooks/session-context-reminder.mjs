#!/usr/bin/env node
// SessionStart hook: inject the project context reminders as additionalContext.
//
// Replaces two former `"type": "prompt"` hooks (the PreCompact money/RLS
// re-anchor and the SessionStart onboarding prompt). Prompt-type hooks only
// work in the interactive REPL — in the desktop app / SDK harness they fail
// with "Prompt stop hooks are not yet supported outside REPL", so both were
// silently dead there (observed live 2026-08-18; also the source of the
// hook_error noise on startup/resume in transcript telemetry). A command hook
// printing that text through SessionStart additionalContext works on Claude (verified
// on the desktop harness 2026-08-18). Codex runs this same file through .codex/hooks.json
// since 2026-10-30: its hook docs list source=compact and the same additionalContext
// shape, and the adapter sets CRX_AGENT_SURFACE=codex.
// Only the old PreCompact re-anchor's rules half was carried forward here (as
// COMPACT_REANCHOR, fired on source === "compact"), and not verbatim: the old
// prompt's "Always include these reminders:" connective became the "POST-COMPACT
// RULE RE-ANCHOR" header, .update/.delete gained parentheses, one semicolon became
// a period, and the "treat files changed before the compact as UNVERIFIED" rule is
// new here, with no ancestor in the old prompt. Otherwise the rules text is
// carried over byte-for-byte.
// The old prompt's other half — its opening summarizer instruction — was dropped
// with no replacement. Reasoning (not measured): additionalContext on a SessionStart
// source === "compact" fires after the compact has run, so it cannot shape the
// summary. The repo records no test of whether a PreCompact *command* hook could
// have carried that half.
//
// Branches on the SessionStart payload's `source`:
//   compact              → the money/idempotency/RLS re-anchor
//   startup/resume/clear → the onboarding reminder
//
// FAIL-OPEN: any error → emit nothing. A reminder must never brick a session.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

function emit(text) {
  if (text) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text },
    }));
  }
  process.exit(0);
}

let payload = {};
try { payload = JSON.parse(readFileSync(0, "utf8")); } catch { emit(null); }

const source = String(payload?.source || "");

const COMPACT_REANCHOR =
  "POST-COMPACT RULE RE-ANCHOR (these must survive summarization): " +
  "idempotency_keys columns are idempotency_key/operation/result (jsonb, no ::text); " +
  "money = exact whole cents — new storage uses bigint cents, documented legacy PostgreSQL " +
  "numeric-dollar columns keep exact numeric math and whole-cent constraints once clean, and " +
  "authoritative TypeScript rejects amounts with more than two fractional digits or applies one " +
  "approved exact decimal rounding rule before converting to integer cents; parseDollarsToCents() " +
  "REFUSES more than two decimals by returning null (since 2026-09-03) — callers must check for " +
  "null and show MONEY_PRECISION_MESSAGE, never coerce null to 0 on a saved or authoritative " +
  "path (persisted, sent to an RPC, or gating/computing a saved amount); a display-only preview " +
  "may coerce with ?? 0 ONLY when the value never reaches a save AND the same field's save path " +
  "already refuses null by name — both halves, or it is a BLOCKER; " +
  "binary-floating-point rounding is prohibited for money; .update()/.delete() need " +
  "checkMutationResult; RPC usage needs assertRpcResult; SECURITY DEFINER functions need " +
  "SET search_path = public, pg_temp. Treat files changed before the compact as UNVERIFIED " +
  "unless the summary says they were run and observed. Mason cannot read code or safely review a diff — " +
  "explain in plain English.";

// Only Claude (or the legacy unset entry) loads CLAUDE.md; Codex and any other marker must not be told it is in context.
const SURFACE = process.env.CRX_AGENT_SURFACE;
const CONTEXT_ALREADY_LOADED = !SURFACE || SURFACE === "claude"
  ? "AGENTS.md (the shared contract) and CLAUDE.md (Claude-only routing) are already in context; do not re-read AGENTS.md or CLAUDE.md. "
  : "AGENTS.md (the shared contract) is already in context; do not re-read it. ";

const SESSION_ONBOARDING =
  "You are starting a new session on the CRX Manager project. " + CONTEXT_ALREADY_LOADED +
  "Load only the workflow and reference documents that AGENTS.md routes for the current task. " +
  "CRITICAL CONTEXT: Mason cannot read code or safely review a diff. Own routine technical choices, " +
  "and explain outcomes and risk in plain English. Post a short plan, then continue routine implementation " +
  "without waiting for approval or repeated pauses (Mason, 2026-10-03). Every hard-gated live action listed in AGENTS.md—including each destructive migration, " +
  "Edge Function deployment, and data deletion—requires Mason's current approval immediately beforehand. " +
  "Landing follows AGENTS.md and .claude/commands/ship.md: Codex follows the pre-push reviews; " +
  "Claude and Codex both land guarded staging merges, and Codex never touches production. Mason's explicit holds apply to both roles. CodeRabbit is advisory. " +
  "A change touching no file on docs/reference/sol-required-paths.md needs no Sol proof; the merge gates check its file list. " +
  "Clearly identify the rare action or business decision only Mason can make.";

// A side session's hooks and skills can load from the folder its parent started in, not its own
// worktree. On 2026-11-01 that made a merge guard enforce a rule replaced two days earlier.
function staleGuardsWarning(cwd) {
  if (!cwd) return "";
  // One shared budget, not 1s per call: on a loaded PC a single git call took 1.3s and
  // silently dropped the warning (2026-11-26). Three calls still fit Codex's 5-second hook limit.
  // Tests raise it: under load one git call measured 3.2s, so a fixed budget cannot make them deterministic.
  const deadline = Date.now() + (Number(process.env.CRX_SESSION_REMINDER_GIT_BUDGET_MS) || 3_000);
  const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: Math.max(1, deadline - Date.now()),
  }).trim();
  try {
    const guardsRoot = git(fileURLToPath(new URL(".", import.meta.url)), "rev-parse", "--show-toplevel");
    if (guardsRoot.toLowerCase() === git(cwd, "rev-parse", "--show-toplevel").toLowerCase()) return "";
    if (!git(guardsRoot, "diff", "--name-only", "HEAD", "origin/main", "--", ".claude/hooks", ".claude/skills")) return "";
    return ` WARNING: this session's guards and skills run from ${guardsRoot}, not this worktree, and differ from ` +
      "origin/main. A refusal may quote a replaced rule and newer guards may not run. Follow the gate anyway, " +
      "and tell Mason.";
  } catch {
    return "";
  }
}

emit((source === "compact" ? COMPACT_REANCHOR : SESSION_ONBOARDING) + staleGuardsWarning(payload?.cwd));
