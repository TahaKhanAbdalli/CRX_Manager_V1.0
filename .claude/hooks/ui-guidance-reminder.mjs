#!/usr/bin/env node
// PostToolUse, via posttool-router: the first time a session edits a screen file
// (src/pages or src/components, .tsx, not a test), remind the agent of the UI rules.
// A reminder only, never a block. Claude edits arrive as Write/Edit/MultiEdit; Codex
// edits arrive as its native apply_patch, read with the same parser the push guard uses.
// Once per session: a marker named by the session id sits in the OS temp folder, so the
// repo is never written. With no usable session id it reminds every time (short text).
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { extractPatchDestinations, nativePatchEnvelope } from "./codex-push-lib.mjs";

export const UI_FILE_RE = /(?:^|\/)src\/(?:pages|components)\/(?:[^/]+\/)*[^/]+\.tsx$/;
const TEST_FILE_RE = /\.(?:test|spec)\.tsx$/;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{6,128}$/;

export const UI_GUIDANCE_TEXT =
  "UI reminder (once per session): screen work follows `docs/workflows/UI_PATTERNS.md` " +
  "(Taha's UI rulebook at the top, Style D, Controls and feedback) and `DESIGN.md` " +
  "(tokens, the shared kit in `src/components/ui/` including \"More shared pieces (reuse before building)\", " +
  "and \"Looks generated: avoid\"). A new page starts from a Style D starter in the `new-page` skill. " +
  "`npm run check:code-health` blocks new native <select>/date inputs, emoji or symbol icons, and gradients.";

/** Every file path this tool call writes, as given (absolute or relative). */
export function editedPaths(payload) {
  const toolName = String(payload?.tool_name || "");
  const input = payload?.tool_input;
  if (/^(?:Write|Edit|MultiEdit)$/.test(toolName)) {
    const file = input?.file_path || payload?.tool_response?.filePath;
    return file ? [String(file)] : [];
  }
  if (toolName === "apply_patch") {
    const envelope = nativePatchEnvelope(toolName, input);
    if (envelope?.paths) return envelope.paths.map(String);
    const text = typeof input === "string" ? input : input?.patch ?? input?.input ?? "";
    return extractPatchDestinations(text);
  }
  return [];
}

export function touchesScreenFile(paths) {
  return paths.some((p) => {
    const file = String(p).replace(/\\/g, "/");
    return UI_FILE_RE.test(file) && !TEST_FILE_RE.test(file);
  });
}

/** true when this session should be reminded now (and marks it reminded). */
export function firstTimeThisSession(sessionId, dir = path.join(tmpdir(), "crx-ui-guidance")) {
  const id = String(sessionId || "");
  if (!SESSION_ID_RE.test(id)) return true;
  const marker = path.join(dir, id);
  if (existsSync(marker)) return false;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(marker, new Date().toISOString());
  } catch {
    // Cannot remember: reminding again later is harmless.
  }
  return true;
}

export function uiGuidanceOutput(payload, markerDir) {
  if (!touchesScreenFile(editedPaths(payload))) return null;
  if (!firstTimeThisSession(payload?.session_id, markerDir)) return null;
  return { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: UI_GUIDANCE_TEXT } };
}

const payload = globalThis.__CRX_ROUTED_HOOK_PAYLOAD;
if (payload) {
  const out = uiGuidanceOutput(payload, process.env.CRX_UI_GUIDANCE_MARKER_DIR || undefined);
  if (out) process.stdout.write(JSON.stringify(out));
}
