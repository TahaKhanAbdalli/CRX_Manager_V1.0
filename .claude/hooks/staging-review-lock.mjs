#!/usr/bin/env node
// PreToolUse guard for staging-only reviews. While
// .claude/session-state/staging-review.lock exists (written by
// `node scripts/staging-db-readonly.mjs lock`, less than 6 hours old), every
// Supabase MCP database tool is denied: those servers are bound to production,
// and a staging review must not reach it. Review agents use
// scripts/staging-db-readonly.mjs instead. No lock: silent passthrough.

import { readFileSync, statSync } from "node:fs";
import path from "node:path";

const LOCK_MAX_AGE_MS = 6 * 60 * 60 * 1000;
// Server names like supabase / crx-db-readonly, plus the Supabase tool names for
// connectors that carry a UUID server name. Keep in step with the settings.json matcher.
const SUPABASE_TOOL_RE =
  /^mcp__(?:[\w-]*(?:supabase|crx-db)[\w-]*__\w+|[\w-]+__(?:execute_sql|list_tables|list_migrations|list_extensions|get_advisors|get_logs|query_logs|apply_migration|generate_typescript_types|run_notebook|get_project_url|get_project|list_projects|get_organization|list_organizations|get_publishable_keys|get_anon_key|list_edge_functions|get_edge_function|deploy_edge_function|list_branches|create_branch|delete_branch|merge_branch|reset_branch|rebase_branch))$/i;

let payload;
try {
  payload = JSON.parse(readFileSync(0, "utf8"));
} catch {
  process.exit(0);
}

const toolName = String(payload?.tool_name || "");
if (!SUPABASE_TOOL_RE.test(toolName)) process.exit(0);

const projectDir = process.env.CLAUDE_PROJECT_DIR || payload?.cwd || process.cwd();
const lock = path.join(projectDir, ".claude", "session-state", "staging-review.lock");
let age;
try {
  age = Date.now() - statSync(lock).mtimeMs;
} catch {
  process.exit(0); // no lock
}
if (age > LOCK_MAX_AGE_MS) process.exit(0);

process.stdout.write(JSON.stringify({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason:
      `STAGING REVIEW LOCK: ${toolName} reaches the production database and a staging-only review is running in this checkout. ` +
      "Use `node scripts/staging-db-readonly.mjs sql \"<query>\"` or `... advisors security|performance` instead. " +
      "When the review is finished: `node scripts/staging-db-readonly.mjs unlock`.",
  },
}));
process.exit(0);
