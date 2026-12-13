#!/usr/bin/env node
// Read-only access to the STAGING database for review agents (the /review-workflow
// staging target). The project ref is fixed to staging in code; there is no flag
// that can point it anywhere else. Every SQL call is sent with read_only: true.
//
//   node scripts/staging-db-readonly.mjs ref
//   node scripts/staging-db-readonly.mjs sql "<SELECT ...>"
//   node scripts/staging-db-readonly.mjs advisors security|performance
//   node scripts/staging-db-readonly.mjs lock     # block Supabase MCP tools in this checkout (6h max)
//   node scripts/staging-db-readonly.mjs unlock
//
// sql and advisors also (re)lock, and print STAGING_QUERY_OK only after a successful
// read; lock prints STAGING_LOCK_ON. review-workflow.js requires both markers.
//
// The lock is read by .claude/hooks/staging-review-lock.mjs: while it exists, every
// Supabase MCP database tool is denied, because those tools reach production.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PROJECTS } from "./regenerate-schema-registry.mjs";
import { readCredentialToken } from "./lib/supabase-credential.mjs";

export const STAGING_REF = PROJECTS.staging;
const here = path.dirname(fileURLToPath(import.meta.url));
export const lockPath = (projectDir = path.join(here, "..")) =>
  path.join(projectDir, ".claude", "session-state", "staging-review.lock");

const api = `https://api.supabase.com/v1/projects/${STAGING_REF}`;

async function readJson(res, what) {
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { throw new Error(`${what}: HTTP ${res.status}, response is not JSON`); }
  if (!res.ok) throw new Error(`${what}: HTTP ${res.status}: ${text.slice(0, 300)}`);
  return body;
}

export async function stagingSql(query, { fetchImpl = fetch, token = readCredentialToken() } = {}) {
  if (typeof query !== "string" || !query.trim()) throw new Error("sql needs a query");
  const res = await fetchImpl(`${api}/database/query`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, read_only: true }),
    signal: AbortSignal.timeout(180_000),
  });
  return readJson(res, "sql");
}

export async function stagingAdvisors(kind, { fetchImpl = fetch, token = readCredentialToken() } = {}) {
  if (kind !== "security" && kind !== "performance") throw new Error("advisors needs security or performance");
  const res = await fetchImpl(`${api}/advisors/${kind}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(180_000),
  });
  return readJson(res, `advisors ${kind}`);
}

export const QUERY_OK = `STAGING_QUERY_OK ${STAGING_REF}`;
export const LOCK_ON = `STAGING_LOCK_ON ${STAGING_REF}`;

function lock(projectDir) {
  const file = lockPath(projectDir);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${new Date().toISOString()} staging review; Supabase MCP tools blocked\n`);
  return file;
}

export async function main([cmd, ...rest], { projectDir, log = console.log } = {}) {
  switch (cmd) {
    case "ref":
      log(`staging project ref: ${STAGING_REF}`);
      return;
    case "sql":
      lock(projectDir);
      log(JSON.stringify(await stagingSql(rest.join(" ")), null, 2));
      log(QUERY_OK);
      return;
    case "advisors":
      lock(projectDir);
      log(JSON.stringify(await stagingAdvisors(rest[0]), null, 2));
      log(QUERY_OK);
      return;
    case "lock":
      log(`${LOCK_ON}: Supabase MCP tools are blocked in this checkout until unlock (or 6 hours). ${lock(projectDir)}`);
      return;
    case "unlock":
      rmSync(lockPath(projectDir), { force: true });
      log("unlocked: Supabase MCP tools allowed again in this checkout.");
      return;
    default:
      throw new Error("usage: staging-db-readonly.mjs ref | sql \"<query>\" | advisors security|performance | lock | unlock");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
