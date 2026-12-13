// Pure logic for the hook-manifest parity check (2026-07-16 scaffolding review,
// sync-adapter finding). Both the Claude side (.claude/settings.json) and the
// Codex side (.codex/hooks.json) wire the SAME shared implementations under
// .claude/hooks/. Nothing enforced that the two wirings stay in step, so a NEW
// Claude-side guard could be added to settings.json and silently never fire for
// Codex — the designated builder. This diffs the two hook-script sets and FAILS
// on any asymmetry that isn't an explicitly-declared, deliberate one-sided hook.
//
// Adding a new guard therefore forces a conscious choice: wire it on BOTH sides,
// or add it to CLAUDE_ONLY_HOOKS / CODEX_ONLY_HOOKS below with the reason. The
// check can't be satisfied by accident.

// Deliberately Claude-only hooks (NOT wired for Codex), each with why:
export const CLAUDE_ONLY_HOOKS = new Set([
  // Codex has its OWN production guard (.codex/hooks/production-action-guard.mjs)
  // that covers pushes AND PR merges (Codex lands into staging only, Mason
  // 2026-12-10, with pr-merge-guard's checks), so Codex doesn't wire Claude's push/merge
  // guards. That guard runs the same landing claim (pr-claim-lib.mjs) for pushes
  // and merges (#1948); only Claude's push guard also claims a Sol run.
  "codex-push-guard.mjs",
  "pr-merge-guard.mjs",
  // Runs pr-merge-guard.mjs as a child and denies a possible merge when the guard
  // crashes or runs out of time (Sol, 2026-09-27). It launches only that
  // Claude-only guard. The Codex production guard denies on a runtime crash itself;
  // a watchdog for a kill at its timeout is a recorded follow-up
  // (docs/manual/DECISION_LOG.md, 2026-09-26 entry).
  "merge-guard-launcher.mjs",
  // Autopilot enforcement (the armed hands-free-run concept) is a Claude-session
  // mechanism; prompt-router.mjs keeps its intent reminder Claude-only internally.
  "unattended-autopilot.mjs",
  // Worktree lifecycle: Claude manages .claude/worktrees/; Codex worktrees live
  // elsewhere and are never swept, so cleanup and its liveness heartbeat are
  // Claude-only. posttool-router.mjs also owns the PostToolUse heartbeat dispatch;
  // the direct manifest reference below remains for Claude SessionStart.
  "worktree-cleanup.mjs",
  "session-heartbeat.mjs",
  // READY-with-claim warning: it fires on Claude's cross-session message tools
  // (SendMessage, the app's send_message), which Codex does not have. Codex
  // sessions take no Sol claim, only merge claims, and never merge.
  "ready-claim-warning.mjs",
  // Staging review lock: only Claude runs the /review-workflow Workflow it protects.
  "staging-review-lock.mjs",
  // Staging-proof Stop check: it only re-checks PRs this session merged into staging, and Codex never
  // merges (AGENTS.md › Autonomous landing). Its PostToolUse half runs for both through posttool-router.mjs.
  "staging-proof-reminder.mjs",
]);

// Deliberately Codex-only shared hooks (in .codex/hooks.json but NOT settings.json).
export const CODEX_ONLY_HOOKS = new Set([
  // The "done = ran and proven" Stop check. Claude sessions get it from the
  // owner's global verify-before-stop hook, so Claude's wiring was dropped
  // (2026-10-27). Mason's Codex install has a global Stop hook too, but the two are
  // complementary: that one reminds once per change set and reads no proof, this one
  // checks the transcript for proof, and other machines may not have the global hook.
  // Both can prompt on the same stop.
  "stop-verify.mjs",
]);

// Extract the set of .claude/hooks/<name>.mjs referenced in a manifest's hook
// wiring (settings.json or .codex/hooks.json). Text-based on purpose: it catches
// the hook wherever it appears (command string, commandWindows, etc.) without
// depending on the exact shape of each hook entry.
//
// Scoped to the manifest's `hooks` block when the text parses as JSON with one
// (2026-09-26): settings.json's `permissions.ask` names hook files and LIBRARIES
// such as codex-push-lib.mjs so Mason is asked before a production gate is
// edited, and a permission rule is not hook wiring. Anything that does not
// parse, or has no `hooks` key, is scanned whole, exactly as before.
export function extractClaudeHookRefs(manifestText) {
  let text = String(manifestText || "");
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && parsed.hooks) text = JSON.stringify(parsed.hooks);
  } catch { /* not JSON: scan the raw text */ }
  const refs = [...text.matchAll(/\.claude[\\/]hooks[\\/]([\w.-]+\.mjs)/g)].map((m) => m[1]);
  return new Set(refs);
}

// Compare the two hook sets against the deliberate one-sided allowlists.
//   { ok, claudeOnlyUnexpected, codexOnlyUnexpected }
// ok is false iff a hook is one-sided WITHOUT being declared in the matching
// allowlist — i.e. a NEW, undeclared asymmetry.
export function hookManifestParity({ claudeHooks, codexHooks, claudeOnly = CLAUDE_ONLY_HOOKS, codexOnly = CODEX_ONLY_HOOKS } = {}) {
  const claude = claudeHooks instanceof Set ? claudeHooks : new Set(claudeHooks || []);
  const codex = codexHooks instanceof Set ? codexHooks : new Set(codexHooks || []);
  // In Claude but not Codex, and not declared Claude-only → unexpected.
  const claudeOnlyUnexpected = [...claude].filter((h) => !codex.has(h) && !claudeOnly.has(h)).sort();
  // In Codex but not Claude, and not declared Codex-only → unexpected.
  const codexOnlyUnexpected = [...codex].filter((h) => !claude.has(h) && !codexOnly.has(h)).sort();
  return {
    ok: claudeOnlyUnexpected.length === 0 && codexOnlyUnexpected.length === 0,
    claudeOnlyUnexpected,
    codexOnlyUnexpected,
  };
}
