import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { editedPaths, touchesScreenFile, uiGuidanceOutput, UI_GUIDANCE_TEXT } from "./ui-guidance-reminder.mjs";

// Which edits count as screen work.
assert.equal(touchesScreenFile(["/repo/src/pages/Customers.tsx"]), true);
assert.equal(touchesScreenFile(["src/components/ui/Button.tsx"]), true);
assert.equal(touchesScreenFile(["C:\\CRX\\src\\components\\fields\\BulkFieldImport.tsx"]), true);
assert.equal(touchesScreenFile(["src/pages/Customers.test.tsx"]), false);
assert.equal(touchesScreenFile(["src/lib/db.ts", "supabase/migrations/1_x.sql", "DESIGN.md"]), false);

// Claude's tools and Codex's native patch both yield their paths.
assert.deepEqual(editedPaths({ tool_name: "Edit", tool_input: { file_path: "src/pages/A.tsx" } }), ["src/pages/A.tsx"]);
assert.deepEqual(editedPaths({ tool_name: "MultiEdit", tool_input: { file_path: "src/pages/B.tsx" } }), ["src/pages/B.tsx"]);
const patch = "*** Begin Patch\n*** Update File: src/pages/Compliance.tsx\n@@\n-a\n+b\n*** End Patch\n";
assert.ok(editedPaths({ tool_name: "apply_patch", tool_input: { command: patch } }).some((p) => p.endsWith("src/pages/Compliance.tsx")));
assert.deepEqual(editedPaths({ tool_name: "Bash", tool_input: { command: "echo hi" } }), []);

// Once per session; again for a new session; every time with no usable id.
const markers = mkdtempSync(path.join(tmpdir(), "ui-guidance-"));
try {
  const edit = (session_id) => uiGuidanceOutput({ tool_name: "Write", session_id, tool_input: { file_path: "src/pages/A.tsx" } }, markers);
  assert.equal(edit("session-one")?.hookSpecificOutput?.additionalContext, UI_GUIDANCE_TEXT);
  assert.equal(edit("session-one"), null);
  assert.ok(edit("session-two"));
  assert.ok(edit(undefined));
  assert.ok(edit(undefined));
  assert.equal(uiGuidanceOutput({ tool_name: "Write", session_id: "session-three", tool_input: { file_path: "src/lib/x.ts" } }, markers), null);

  // Through the real router, on both surfaces; never a block.
  const router = fileURLToPath(new URL("./posttool-router.mjs", import.meta.url));
  const route = (surface, payload) => {
    const run = spawnSync(process.execPath, [router], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: { ...process.env, CRX_AGENT_SURFACE: surface, CRX_UI_GUIDANCE_MARKER_DIR: markers },
    });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout ? JSON.parse(run.stdout) : {};
  };
  const claude = route("claude", { tool_name: "Edit", session_id: "router-claude", cwd: process.cwd(), tool_input: { file_path: "src/pages/Deliveries.tsx" } });
  assert.match(claude.hookSpecificOutput?.additionalContext || "", /UI reminder/);
  assert.notEqual(claude.decision, "block");
  const codex = route("codex", { tool_name: "apply_patch", session_id: "router-codex", cwd: process.cwd(), tool_input: { command: patch } });
  assert.match(codex.hookSpecificOutput?.additionalContext || "", /UI reminder/);
  const again = route("codex", { tool_name: "apply_patch", session_id: "router-codex", cwd: process.cwd(), tool_input: { command: patch } });
  assert.doesNotMatch(again.hookSpecificOutput?.additionalContext || "", /UI reminder/);
} finally {
  rmSync(markers, { recursive: true, force: true });
}
console.log("ui-guidance-reminder tests passed");
