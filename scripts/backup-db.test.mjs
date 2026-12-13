import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "./lib/test-temp-dir.mjs";

const tool = fileURLToPath(new URL("./backup-db.mjs", import.meta.url));
const run = (...args) => spawnSync(process.execPath, [tool, ...args], { encoding: "utf8" });

test("the local JSON backup plan and runbook exclude lender account numbers", () => {
  const result = run("--plan");
  assert.equal(result.status, 0);
  const query = result.stdout.split("\n").find(line => line.trimStart().startsWith("SELECT tablename"));
  assert.match(query ?? "", /tablename <> 'customer_financing_accounts'/);
  const command = readFileSync(new URL("../.claude/commands/backup-db.md", import.meta.url), "utf8");
  assert.ok(command.includes(query.trim()), "backup instructions use the planner's filtered query");
});

test("verification refuses a financing dump before parsing and still accepts ordinary customer rows", () => {
  const parent = tempDir("crx-json-backup-test-");
  const day = path.join(parent, "2026-12-12");
  mkdirSync(day);
  writeFileSync(path.join(day, "customer_financing_accounts.JSON"), "invalid synthetic fixture");
  const refused = run("--ingest", day, "--expected-tables", "1");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /encrypted backup only/);
  assert.match(refused.stderr, /Delete .*customer_financing_accounts\.JSON now/);
  assert.equal(existsSync(path.join(day, "manifest.json")), false);
  assert.equal(existsSync(path.join(parent, "LATEST-OK.json")), false);

  const renamed = path.join(parent, "2026-12-14");
  mkdirSync(renamed);
  writeFileSync(path.join(renamed, "customers.json"), '[{"customer_id":"x","dll_account_number":"INVENTED-1"}]');
  const renamedRefused = run("--ingest", renamed, "--expected-tables", "1");
  assert.equal(renamedRefused.status, 1);
  assert.match(renamedRefused.stderr, /customers\.json: holds lender account numbers/);
  assert.equal(existsSync(path.join(renamed, "manifest.json")), false);

  const safe = path.join(parent, "2026-12-13");
  mkdirSync(safe);
  writeFileSync(path.join(safe, "customers.json"), '[{"farm_name":"Invented Farm"}]');
  const accepted = run("--ingest", safe, "--expected-tables", "1");
  assert.equal(accepted.status, 0, accepted.stderr);
  const manifest = JSON.parse(readFileSync(path.join(safe, "manifest.json"), "utf8"));
  assert.equal(manifest.tables.customers.row_count, 1);
  assert.equal(existsSync(path.join(parent, "LATEST-OK.json")), true);
});
