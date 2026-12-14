#!/usr/bin/env node
// Regression tests for scripts/check-migration-hard-rules.mjs.
//
// Two layers: pure-function tests for the SQL matcher and the change
// classifier, then end-to-end runs of the CLI against throwaway git
// repositories so the merge-base, base-tree registry read, and exit codes are
// exercised for real. Every acceptance rule has a near-miss DENY canary beside
// it, so a widened matcher that can no longer fire is caught here rather than
// on a live PR.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './lib/test-temp-dir.mjs';

import {
  analyzeMigrationSql,
  classifyMigrationChanges,
  comparesStatementWithTransactionTimestamp,
  migrationVersion,
  normalizeRelationName,
  parseNameStatus,
  readHighWater,
  runDiffCheck,
} from './check-migration-hard-rules.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(__dirname, 'check-migration-hard-rules.mjs');

let assertions = 0;
const eq = (actual, expected, message) => {
  assert.deepEqual(actual, expected, message);
  assertions += 1;
};
const ok = (value, message) => {
  assert.ok(value, message);
  assertions += 1;
};

// ---------------------------------------------------------------------------
// Pure: SQL matcher
// ---------------------------------------------------------------------------

eq(normalizeRelationName('widgets'), 'public.widgets', 'unqualified name defaults to public');
eq(normalizeRelationName('"Public"."Widgets"'), 'public.widgets', 'quotes stripped, lowercased');
eq(normalizeRelationName('private.widgets'), 'private.widgets', 'explicit schema kept');

const GOOD = `
-- CREATE TABLE inside a comment must not count: fake_table
CREATE TABLE IF NOT EXISTS public.widgets (
  id uuid PRIMARY KEY,
  amount_cents bigint NOT NULL
);
ALTER TABLE public.widgets ENABLE ROW LEVEL SECURITY;
CREATE POLICY widgets_read ON public.widgets FOR SELECT USING (true);
`;
eq(analyzeMigrationSql(GOOD).violations, [], 'RLS + policy in the same file passes');
eq(analyzeMigrationSql(GOOD).tables, ['public.widgets'], 'comment-only CREATE TABLE is not a table');

const UNQUALIFIED = `
CREATE TABLE widgets (id uuid PRIMARY KEY);
ALTER TABLE widgets ENABLE ROW LEVEL SECURITY;
CREATE POLICY p ON widgets USING (true);
`;
eq(analyzeMigrationSql(UNQUALIFIED).violations, [], 'unqualified spellings match each other');

const MIXED_QUALIFICATION = `
CREATE TABLE widgets (id uuid PRIMARY KEY);
ALTER TABLE public.widgets ENABLE ROW LEVEL SECURITY;
CREATE POLICY "p" ON "public"."widgets" USING (true);
`;
eq(analyzeMigrationSql(MIXED_QUALIFICATION).violations, [], 'public. prefix and quotes are equivalent');

const NO_RLS = `CREATE TABLE public.widgets (id uuid PRIMARY KEY);`;
eq(analyzeMigrationSql(NO_RLS).violations.length, 1, 'DENY canary: table with nothing else fails');
eq(
  analyzeMigrationSql(NO_RLS).violations[0].missing,
  ['ALTER TABLE ... ENABLE ROW LEVEL SECURITY', 'CREATE POLICY ... ON <table>'],
  'both requirements named',
);

const RLS_NO_POLICY = `
CREATE TABLE public.widgets (id uuid PRIMARY KEY);
ALTER TABLE public.widgets ENABLE ROW LEVEL SECURITY;
`;
eq(analyzeMigrationSql(RLS_NO_POLICY).violations[0].missing, ['CREATE POLICY ... ON <table>'], 'DENY canary: RLS without a policy fails');

const POLICY_NO_RLS = `
CREATE TABLE public.widgets (id uuid PRIMARY KEY);
CREATE POLICY p ON public.widgets USING (true);
`;
eq(analyzeMigrationSql(POLICY_NO_RLS).violations[0].missing, ['ALTER TABLE ... ENABLE ROW LEVEL SECURITY'], 'DENY canary: policy without RLS fails');

const WRONG_TABLE = `
CREATE TABLE public.widgets (id uuid PRIMARY KEY);
ALTER TABLE public.gadgets ENABLE ROW LEVEL SECURITY;
CREATE POLICY p ON public.gadgets USING (true);
`;
eq(analyzeMigrationSql(WRONG_TABLE).violations.length, 1, 'DENY canary: RLS on a different table does not count');

const OTHER_SCHEMA = `
CREATE TABLE private.widgets (id uuid PRIMARY KEY);
ALTER TABLE public.widgets ENABLE ROW LEVEL SECURITY;
CREATE POLICY p ON public.widgets USING (true);
`;
eq(analyzeMigrationSql(OTHER_SCHEMA).violations[0].table, 'private.widgets', 'DENY canary: same name in another schema is a different table');

const TEMP = `
CREATE TEMP TABLE scratch (id int);
CREATE TEMPORARY TABLE scratch2 (id int);
`;
eq(analyzeMigrationSql(TEMP).tables, [], 'temporary tables are exempt');

const UNLOGGED = `CREATE UNLOGGED TABLE public.cache (id int);`;
eq(analyzeMigrationSql(UNLOGGED).violations.length, 1, 'unlogged tables are still tables');

const BLOCK_COMMENT = `/* CREATE TABLE public.ghost (id int); */ SELECT 1;`;
eq(analyzeMigrationSql(BLOCK_COMMENT).tables, [], 'block comments are stripped');

const COMBINED_ALTER = `
CREATE TABLE public.widgets (id uuid PRIMARY KEY);
ALTER TABLE public.widgets
  ADD COLUMN note text,
  ENABLE ROW LEVEL SECURITY;
CREATE POLICY p ON public.widgets USING (true);
`;
eq(analyzeMigrationSql(COMBINED_ALTER).violations, [], 'ENABLE RLS inside a multi-action ALTER counts');

const TWO_TABLES = `
CREATE TABLE public.a (id int);
CREATE TABLE public.b (id int);
ALTER TABLE public.a ENABLE ROW LEVEL SECURITY;
CREATE POLICY pa ON public.a USING (true);
`;
eq(analyzeMigrationSql(TWO_TABLES).violations.map((v) => v.table), ['public.b'], 'each created table is checked on its own');

const EXEMPT = `
-- rls-check: exempt — system counter table reached only through a SECURITY DEFINER RPC
CREATE TABLE public.counters (id int);
`;
eq(analyzeMigrationSql(EXEMPT).violations, [], 'documented exemption marker passes');
eq(analyzeMigrationSql(EXEMPT).exempt, true, 'exemption is reported, not hidden');
eq(analyzeMigrationSql(EXEMPT).exemptViolations.length, 1, 'the would-be violation is still surfaced for the log');

const NEAR_MISS_MARKER = `
-- rls-check: exemption requested
CREATE TABLE public.counters (id int);
`;
eq(analyzeMigrationSql(NEAR_MISS_MARKER).violations.length, 1, 'DENY canary: a misspelled marker does not exempt');

const MARKER_OUTSIDE_COMMENT = `
CREATE TABLE public.counters (id int); rls-check: exempt
`;
eq(analyzeMigrationSql(MARKER_OUTSIDE_COMMENT).violations.length, 1, 'DENY canary: marker must be a -- comment');

eq(comparesStatementWithTransactionTimestamp('IF statement_timestamp() = transaction_timestamp() THEN NULL; END IF;'), true, 'timestamp comparison warns');
eq(comparesStatementWithTransactionTimestamp('IF transaction_timestamp() <> statement_timestamp() THEN NULL; END IF;'), true, 'either order warns');
eq(comparesStatementWithTransactionTimestamp('-- statement_timestamp() = transaction_timestamp()\nSELECT 1;'), false, 'DENY canary: comment does not warn');
eq(comparesStatementWithTransactionTimestamp('SELECT transaction_timestamp(), transaction_timestamp();'), false, 'DENY canary: one function alone does not warn');
eq(comparesStatementWithTransactionTimestamp('SELECT statement_timestamp(), statement_timestamp(); IF statement_timestamp() = transaction_timestamp() THEN NULL; END IF;'), true, 'an earlier same-function pair does not hide a later comparison');
eq(comparesStatementWithTransactionTimestamp('SELECT pg_current_xact_id()::text;'), false, 'marker pattern does not warn');
// #3235: the warning is scoped to one SQL or PL/pgSQL statement, not a 300-character window.
eq(comparesStatementWithTransactionTimestamp(`IF statement_timestamp() <> ${'coalesce(v_marker, 0) + '.repeat(20)}0 = 0 OR transaction_timestamp() IS NULL THEN NULL; END IF;`), true, 'a comparison longer than 300 characters in one statement warns (#3235)');
eq(comparesStatementWithTransactionTimestamp('SELECT statement_timestamp();\nSELECT transaction_timestamp();'), false, 'DENY canary: nearby calls in separate statements do not warn (#3235)');
eq(comparesStatementWithTransactionTimestamp('DO $$\nBEGIN\n  v_a := statement_timestamp();\n  v_b := transaction_timestamp();\nEND $$;'), false, 'DENY canary: separate PL/pgSQL statements in a DO block do not warn');
eq(comparesStatementWithTransactionTimestamp('DO $guard$\nBEGIN\n  -- statement_timestamp() = transaction_timestamp() would be wrong here\n  IF statement_timestamp() <> transaction_timestamp() THEN\n    RAISE EXCEPTION \'run in one transaction\';\n  END IF;\nEND $guard$;'), true, 'the original DO-block comparison still warns');
eq(comparesStatementWithTransactionTimestamp('SELECT statement_timestamp() AS "a;b", \';\' AS c, transaction_timestamp();'), true, 'semicolons inside a string or quoted identifier do not split the statement');
eq(comparesStatementWithTransactionTimestamp("IF statement_timestamp() -- don't; split\n  = transaction_timestamp() THEN NULL; END IF;"), true, 'a comment holding a semicolon and a quote does not split the statement');
eq(comparesStatementWithTransactionTimestamp("SELECT 'statement_timestamp() = transaction_timestamp()';"), false, 'DENY canary: the names inside a string literal do not warn');
// #3235 Luna round: dollar-quoted values are data, quoted AS/DO bodies are code, E'\'' escapes stay inside the string.
eq(comparesStatementWithTransactionTimestamp('SELECT statement_timestamp()::text = ($lit$; $lit$ || transaction_timestamp()::text);'), true, 'a dollar-quoted value holding a semicolon does not split its statement');
eq(comparesStatementWithTransactionTimestamp('SELECT $$statement_timestamp() = transaction_timestamp()$$;'), false, 'DENY canary: the names inside a dollar-quoted value do not warn');
eq(comparesStatementWithTransactionTimestamp("CREATE FUNCTION fixture() RETURNS void LANGUAGE plpgsql AS 'BEGIN IF statement_timestamp() = transaction_timestamp() THEN NULL; END IF; END;';"), true, 'a single-quoted AS function body is code and warns');
eq(comparesStatementWithTransactionTimestamp("SELECT E'it\\'s; statement_timestamp() = transaction_timestamp()' AS note;"), false, "DENY canary: an E-string \\' escape does not expose its text as code");
eq(comparesStatementWithTransactionTimestamp("CREATE FUNCTION fixture() RETURNS void LANGUAGE plpgsql AS 'BEGIN RAISE NOTICE ''statement_timestamp() = transaction_timestamp()''; END;';"), false, "DENY canary: a doubled-apostrophe string inside a single-quoted body stays data");
eq(comparesStatementWithTransactionTimestamp('DO LANGUAGE plpgsql $body$ BEGIN IF statement_timestamp() = transaction_timestamp() THEN NULL; END IF; END $body$;'), true, 'DO with LANGUAGE first still treats its body as code');
eq(comparesStatementWithTransactionTimestamp('DO $outer$ BEGIN PERFORM $x$statement_timestamp() = transaction_timestamp()$x$; END $outer$;'), false, 'DENY canary: a dollar-quoted value inside a DO body is data, tags matched as pairs');
eq(comparesStatementWithTransactionTimestamp(`CREATE FUNCTION fixture() RETURNS void LANGUAGE plpgsql AS${' '.repeat(90)}$body$ BEGIN IF statement_timestamp() = transaction_timestamp() THEN NULL; END IF; END $body$;`), true, 'more than 80 spaces between AS and its quoted body still treat the body as code');
eq(comparesStatementWithTransactionTimestamp('SELECT a$b$ FROM t WHERE statement_timestamp() = transaction_timestamp();'), true, 'a $ inside an identifier is not a dollar quote');
// #3235 Luna round 2: quoted DO language, U&'...' bodies, non-ASCII identifiers, newline-continued body strings.
eq(comparesStatementWithTransactionTimestamp('DO LANGUAGE "plpgsql" $body$ BEGIN IF statement_timestamp() = transaction_timestamp() THEN NULL; END IF; END $body$;'), true, 'DO with a quoted LANGUAGE name still treats its body as code');
eq(comparesStatementWithTransactionTimestamp("CREATE FUNCTION fixture() RETURNS void LANGUAGE plpgsql AS U&'BEGIN IF statement_timestamp() = transaction_timestamp() THEN NULL; END IF; END;';"), true, "a U&'...' AS body that spells the names literally warns");
eq(comparesStatementWithTransactionTimestamp('SELECT café$tag$part FROM t WHERE statement_timestamp() = transaction_timestamp();'), true, 'a $ after a non-ASCII identifier character is not a dollar quote');
eq(comparesStatementWithTransactionTimestamp("CREATE FUNCTION fixture() RETURNS void LANGUAGE plpgsql AS 'BEGIN IF statement_timestamp() '\n  '= transaction_timestamp() THEN NULL; END IF; END;';"), true, 'a single-quoted AS body split over newline-separated strings is joined before scanning');
eq(comparesStatementWithTransactionTimestamp("CREATE FUNCTION fixture() RETURNS void LANGUAGE plpgsql AS 'BEGIN v_a := statement_timestamp(); '\n  'v_b := transaction_timestamp(); END;';"), false, 'DENY canary: a joined body still splits its own PL/pgSQL statements');
eq(comparesStatementWithTransactionTimestamp("SELECT 'statement_timestamp() '\n'= transaction_timestamp()';"), false, 'DENY canary: newline-joined data strings stay data');
// #3235 Terra round: exact quoted lower-case function names are code; E-string \n, \r, \t escapes are whitespace.
eq(comparesStatementWithTransactionTimestamp('SELECT "statement_timestamp"() = pg_catalog."transaction_timestamp"();'), true, 'exact quoted lower-case function names are executable identifiers');
eq(comparesStatementWithTransactionTimestamp('SELECT "Statement_Timestamp"() = "transaction_timestamp ()";'), false, 'DENY canary: other quoted identifiers stay masked');
eq(comparesStatementWithTransactionTimestamp("CREATE FUNCTION fixture() RETURNS void LANGUAGE plpgsql AS E'BEGIN IF statement_timestamp\\n() =\\ttransaction_timestamp() THEN NULL; END IF; END;';"), true, 'E-string \\n and \\t escapes in an AS body become whitespace');
eq(comparesStatementWithTransactionTimestamp("CREATE FUNCTION fixture() RETURNS void LANGUAGE plpgsql AS E'BEGIN v_a := statement_timestamp();\\r\\nv_b := transaction_timestamp(); END;';"), false, 'DENY canary: an E-string \\r\\n escape does not join separate PL/pgSQL statements');

// ---------------------------------------------------------------------------
// Pure: change classification
// ---------------------------------------------------------------------------

eq(migrationVersion('supabase/migrations/20260901184530_x.sql'), '20260901184530', 'version is the 14-digit prefix');
eq(migrationVersion('supabase/migrations/README.md'), null, 'non-migration has no version');
eq(readHighWater('{"_meta":{"migrations_high_water":"20260901184530"}}'), '20260901184530', 'registry high water read');
eq(readHighWater('{"_meta":{}}'), null, 'missing high water is null');
eq(readHighWater('not json'), null, 'unparseable registry is null');
eq(parseNameStatus('M\0supabase/migrations/a.sql\0A\0supabase/migrations/b.sql\0'), [
  { status: 'M', path: 'supabase/migrations/a.sql' },
  { status: 'A', path: 'supabase/migrations/b.sql' },
], '-z name-status parses');

const HW = '20260901184530';
const classified = classifyMigrationChanges([
  { status: 'M', path: 'supabase/migrations/20260801000000_old.sql' },
  { status: 'D', path: 'supabase/migrations/20260802000000_old2.sql' },
  { status: 'M', path: 'supabase/migrations/20260902000000_pending.sql' },
  { status: 'A', path: 'supabase/migrations/20260903000000_new.sql' },
  { status: 'M', path: 'supabase/migrations/README.md' },
  { status: 'M', path: 'supabase/baselines/manifest.json' },
], HW);
eq(classified.protectedChanges.map((c) => c.path), [
  'supabase/migrations/20260801000000_old.sql',
  'supabase/migrations/20260802000000_old2.sql',
], 'older-than-high-water modifications and deletions are protected');
eq(classified.pendingChanges.map((c) => c.path), ['supabase/migrations/20260902000000_pending.sql'], 'newer-than-high-water is the pending band');
eq(classified.added, ['supabase/migrations/20260903000000_new.sql'], 'added files are collected');
eq(classified.ignored.length, 2, 'non-sql and non-migration paths are ignored');

const failClosed = classifyMigrationChanges([
  { status: 'M', path: 'supabase/migrations/20260902000000_pending.sql' },
], null);
eq(failClosed.protectedChanges.length, 1, 'DENY canary: unreadable registry closes the pending band');
eq(failClosed.pendingChanges.length, 0, 'no pending band without a high water');

const equalToHighWater = classifyMigrationChanges([
  { status: 'M', path: `supabase/migrations/${HW}_exact.sql` },
], HW);
eq(equalToHighWater.protectedChanges.length, 1, 'DENY canary: the high-water migration itself is applied');

// ---------------------------------------------------------------------------
// Bound to the COMMITTED registry, not to a fixture
//
// This is the regression test for the hole the 2026-09-17 refresh closes.
// 20260908120000_close_pr535_live_gaps ran on the live database on 2026-09-08
// (ledger version 20260909023300), but the registry's newest applied stamp was
// still 20260904180000, so the guard classified an edit to that file as a
// revisable PENDING migration. Reading the real committed file is the point: if
// a later change rolls the registry back or drops those names, the band
// re-opens, and that must fail here rather than on a live pull request.
// ---------------------------------------------------------------------------
const REPO_ROOT = path.join(__dirname, '..');
const COMMITTED_REGISTRY = readFileSync(path.join(REPO_ROOT, '.claude', 'schema-registry.json'), 'utf8');
const COMMITTED_BOUNDARY = readHighWater(COMMITTED_REGISTRY);
const APPLIED_ON_LIVE = 'supabase/migrations/20260908120000_close_pr535_live_gaps.sql';
const PRE_REFRESH_BOUNDARY = '20260904180000';

ok(/^\d{14}$/.test(COMMITTED_BOUNDARY ?? ''), 'the committed registry yields a 14-digit applied boundary');
ok(
  COMMITTED_BOUNDARY >= '20260908130000',
  `committed boundary ${COMMITTED_BOUNDARY} must cover 20260908130000, applied live 2026-09-15`,
);

const committedClassification = classifyMigrationChanges(
  [{ status: 'M', path: APPLIED_ON_LIVE }],
  COMMITTED_BOUNDARY,
);
eq(
  committedClassification.protectedChanges.map((c) => c.path),
  [APPLIED_ON_LIVE],
  'modifying the live-applied 20260908120000 is protected under the committed registry',
);
eq(committedClassification.pendingChanges.length, 0, 'and is not in the revisable pending band');

// The contrast, so the assertion above cannot pass vacuously: under the
// pre-refresh boundary the very same edit read as revisable.
const preRefreshClassification = classifyMigrationChanges(
  [{ status: 'M', path: APPLIED_ON_LIVE }],
  PRE_REFRESH_BOUNDARY,
);
eq(preRefreshClassification.pendingChanges.length, 1, 'DENY canary: the pre-refresh boundary read the same edit as pending');
eq(preRefreshClassification.protectedChanges.length, 0, 'which is exactly the hole the refresh closes');

// ---------------------------------------------------------------------------
// End to end against throwaway git repositories
// ---------------------------------------------------------------------------

function sh(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function makeRepo() {
  const dir = tempDir('crx-mig-rules-');
  sh(dir, ['init', '-q', '-b', 'main']);
  sh(dir, ['config', 'user.email', 'test@example.com']);
  sh(dir, ['config', 'user.name', 'test']);
  sh(dir, ['config', 'commit.gpgsign', 'false']);
  mkdirSync(path.join(dir, 'supabase', 'migrations'), { recursive: true });
  mkdirSync(path.join(dir, '.claude'), { recursive: true });
  return dir;
}

function write(dir, rel, content) {
  const abs = path.join(dir, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

function commitAll(dir, message) {
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', message]);
  return sh(dir, ['rev-parse', 'HEAD']);
}

const APPLIED = 'supabase/migrations/20260801000000_applied.sql';
const PENDING = 'supabase/migrations/20260902000000_pending.sql';
const REGISTRY = JSON.stringify({ _meta: { migrations_high_water: HW } });

function seedBase(dir, { registry = REGISTRY } = {}) {
  write(dir, APPLIED, GOOD);
  write(dir, PENDING, GOOD);
  if (registry !== null) write(dir, '.claude/schema-registry.json', registry);
  write(dir, 'README.md', 'base\n');
  return commitAll(dir, 'base');
}

function runCli(dir, base, head) {
  return spawnSync(process.execPath, [SCRIPT, '--repo-root', dir, '--base', base, '--head', head], {
    encoding: 'utf8',
  });
}

const scenarios = [];

scenarios.push(['modifying an applied migration fails', (dir) => {
  const base = seedBase(dir);
  write(dir, APPLIED, `${GOOD}\n-- tweak\n`);
  const head = commitAll(dir, 'tweak applied');
  const result = runCli(dir, base, head);
  eq(result.status, 1, 'exit 1');
  ok(result.stdout.includes('MODIFIES an applied migration'), 'names the violation');
}]);

scenarios.push(['deleting an applied migration fails', (dir) => {
  const base = seedBase(dir);
  rmSync(path.join(dir, APPLIED));
  const head = commitAll(dir, 'delete applied');
  const result = runCli(dir, base, head);
  eq(result.status, 1, 'exit 1');
  ok(result.stdout.includes('DELETES an applied migration'), 'names the deletion');
}]);

scenarios.push(['renaming (renumbering) an applied migration fails as a deletion', (dir) => {
  const base = seedBase(dir);
  sh(dir, ['mv', APPLIED, 'supabase/migrations/20260904000000_applied.sql']);
  const head = commitAll(dir, 'renumber applied');
  const result = runCli(dir, base, head);
  eq(result.status, 1, 'exit 1');
  ok(result.stdout.includes(`DELETES an applied migration: ${APPLIED}`), 'rename is caught as delete + add');
}]);

// Restamp of a migration not on main (#1868): exempt only as an exact pair, only when origin/main lacks the file.
const RESTAMPED = 'supabase/migrations/20260904000000_applied.sql';
const restampScenario = (dir, { onMain, bytes = GOOD, to = RESTAMPED }) => {
  const base = seedBase(dir);
  sh(dir, ['update-ref', 'refs/remotes/origin/main', onMain ? base : sh(dir, ['commit-tree', sh(dir, ['hash-object', '-t', 'tree', '-w', '--stdin']), '-m', 'empty main'])]);
  rmSync(path.join(dir, APPLIED));
  write(dir, to, bytes);
  const head = commitAll(dir, 'restamp');
  return runCli(dir, base, head);
};
scenarios.push(['a byte-identical restamp of a file not on main passes, and says so', (dir) => {
  const result = restampScenario(dir, { onMain: false });
  eq(result.status, 0, 'exit 0');
  ok(result.stdout.includes(`restamp of a migration not on main`) && result.stdout.includes(`${APPLIED} -> ${RESTAMPED}`), 'exemption printed');
}]);
scenarios.push(['a restamp of a file that is on main still fails', (dir) => {
  const result = restampScenario(dir, { onMain: true });
  eq(result.status, 1, 'exit 1');
  ok(result.stdout.includes(`DELETES an applied migration: ${APPLIED}`), 'still a deletion');
}]);
scenarios.push(['a restamp of a file that was once on main (later removed) still fails', (dir) => {
  const base = seedBase(dir);
  rmSync(path.join(dir, APPLIED));
  const removed = commitAll(dir, 'main removes it');
  sh(dir, ['update-ref', 'refs/remotes/origin/main', removed]);
  sh(dir, ['checkout', '-q', base]);
  rmSync(path.join(dir, APPLIED));
  write(dir, RESTAMPED, GOOD);
  const head = commitAll(dir, 'restamp');
  const result = runCli(dir, base, head);
  eq(result.status, 1, 'exit 1');
  ok(result.stdout.includes(`DELETES an applied migration: ${APPLIED}`), 'in main history counts as on main');
}]);
scenarios.push(['a file merged into main from a side branch, then dropped by the merge, still counts as on main', (dir) => {
  write(dir, 'README.md', 'root\n');
  const root = commitAll(dir, 'root');
  const base = seedBase(dir); // side branch: adds APPLIED
  sh(dir, ['checkout', '-q', '-b', 'mainline', root]);
  sh(dir, ['merge', '-q', '-s', 'ours', '--no-edit', base]); // main takes its own tree: the file is gone again
  sh(dir, ['update-ref', 'refs/remotes/origin/main', sh(dir, ['rev-parse', 'HEAD'])]);
  sh(dir, ['checkout', '-q', base]);
  sh(dir, ['mv', APPLIED, RESTAMPED]);
  const head = commitAll(dir, 'restamp');
  eq(runCli(dir, base, head).status, 1, 'exit 1 (default history simplification would hide the side commit)');
}]);
scenarios.push(['a shallow clone: a restamp is not exempt (fail closed)', (dir) => {
  const base = seedBase(dir);
  sh(dir, ['update-ref', 'refs/remotes/origin/main', sh(dir, ['commit-tree', sh(dir, ['hash-object', '-t', 'tree', '-w', '--stdin']), '-m', 'empty main'])]);
  sh(dir, ['mv', APPLIED, RESTAMPED]);
  const head = commitAll(dir, 'restamp');
  writeFileSync(path.join(dir, '.git', 'shallow'), `${base}\n`);
  eq(runCli(dir, base, head).status, 1, 'exit 1');
}]);
scenarios.push(['no origin/main: a restamp is not exempt (fail closed)', (dir) => {
  const base = seedBase(dir);
  sh(dir, ['mv', APPLIED, RESTAMPED]);
  const head = commitAll(dir, 'restamp');
  eq(runCli(dir, base, head).status, 1, 'exit 1');
}]);
scenarios.push(['a restamp with changed bytes, another name or an older stamp still fails', (dir) => {
  eq(restampScenario(dir, { onMain: false, bytes: `${GOOD}\n-- changed\n` }).status, 1, 'changed bytes');
}]);
scenarios.push(['a restamp under another name after the stamp still fails', (dir) => {
  eq(restampScenario(dir, { onMain: false, to: 'supabase/migrations/20260904000000_other.sql' }).status, 1, 'another name');
}]);
scenarios.push(['a restamp to an older stamp still fails', (dir) => {
  eq(restampScenario(dir, { onMain: false, to: 'supabase/migrations/20260701000000_applied.sql' }).status, 1, 'older stamp');
}]);

scenarios.push(['revising a pending migration passes with a notice', (dir) => {
  const base = seedBase(dir);
  write(dir, PENDING, `${GOOD}\n-- revised before apply\n`);
  const head = commitAll(dir, 'revise pending');
  const result = runCli(dir, base, head);
  eq(result.status, 0, 'exit 0');
  ok(result.stdout.includes('revises a pending migration'), 'notice printed');
  ok(result.stdout.includes('1 new table(s) carry RLS + policy'), 'revised pending migration is analyzed for RLS');
}]);

scenarios.push(['revising a pending migration whose table lacks RLS fails', (dir) => {
  const base = seedBase(dir);
  write(dir, PENDING, NO_RLS);
  const head = commitAll(dir, 'revise pending without RLS');
  const result = runCli(dir, base, head);
  eq(result.status, 1, 'DENY canary: revised pending migration is analyzed');
  ok(result.stdout.includes('new table public.widgets is missing'), 'names the pending migration table');
}]);

scenarios.push(['revising an exempt pending migration passes with a loud notice', (dir) => {
  const base = seedBase(dir);
  write(dir, PENDING, EXEMPT);
  const head = commitAll(dir, 'revise exempt pending');
  const result = runCli(dir, base, head);
  eq(result.status, 0, 'exit 0');
  ok(result.stdout.includes('rls-check: exempt'), 'pending exemption remains visible');
  ok(result.stdout.includes('⚠'), 'pending exemption is reported as a warning');
}]);

scenarios.push(['deleting a pending migration remains a warning', (dir) => {
  const base = seedBase(dir);
  rmSync(path.join(dir, PENDING));
  const head = commitAll(dir, 'delete pending');
  const result = runCli(dir, base, head);
  eq(result.status, 0, 'pending deletion remains allowed before apply');
  ok(result.stdout.includes('revises a pending migration'), 'pending deletion notice printed');
}]);

scenarios.push(['renaming a pending migration preserves the warning and analyzes the destination', (dir) => {
  const base = seedBase(dir);
  const renamed = 'supabase/migrations/20260903000000_pending_renamed.sql';
  sh(dir, ['mv', PENDING, renamed]);
  const head = commitAll(dir, 'rename pending');
  const result = runCli(dir, base, head);
  eq(result.status, 0, 'pending rename with RLS remains allowed');
  ok(result.stdout.includes(`revises a pending migration`), 'deleted pending source remains a warning');
  ok(result.stdout.includes(`${renamed}: 1 new table(s) carry RLS + policy`), 'renamed destination is analyzed');
}]);

scenarios.push(['renaming a pending migration to an unsafe destination fails', (dir) => {
  const base = seedBase(dir);
  const renamed = 'supabase/migrations/20260903000000_pending_renamed.sql';
  sh(dir, ['mv', PENDING, renamed]);
  write(dir, renamed, NO_RLS);
  const head = commitAll(dir, 'rename pending without RLS');
  const result = runCli(dir, base, head);
  eq(result.status, 1, 'DENY canary: renamed pending destination is analyzed');
  ok(result.stdout.includes(`${renamed}: new table public.widgets is missing`), 'unsafe renamed destination is named');
}]);

scenarios.push(['head cannot widen the pending band by editing the registry', (dir) => {
  const base = seedBase(dir);
  write(dir, '.claude/schema-registry.json', JSON.stringify({ _meta: { migrations_high_water: '20260101000000' } }));
  write(dir, APPLIED, `${GOOD}\n-- tweak\n`);
  const head = commitAll(dir, 'lower high water and tweak');
  const result = runCli(dir, base, head);
  eq(result.status, 1, 'DENY canary: base registry governs');
  ok(result.stdout.includes(`high-water mark (from base registry): ${HW}`), 'base high water used');
}]);

scenarios.push(['unreadable base registry fails closed', (dir) => {
  const base = seedBase(dir, { registry: null });
  write(dir, PENDING, `${GOOD}\n-- tweak\n`);
  const head = commitAll(dir, 'tweak pending without registry');
  const result = runCli(dir, base, head);
  eq(result.status, 1, 'DENY canary: no registry means no pending band');
  ok(result.stdout.includes('UNREADABLE'), 'says why');
}]);

scenarios.push(['adding a migration with RLS + policy passes', (dir) => {
  const base = seedBase(dir);
  write(dir, 'supabase/migrations/20260905000000_new.sql', GOOD);
  const head = commitAll(dir, 'add good');
  const result = runCli(dir, base, head);
  eq(result.status, 0, 'exit 0');
  ok(result.stdout.includes('1 new table(s) carry RLS + policy'), 'reports the table');
}]);

scenarios.push(['adding a migration whose table lacks RLS fails', (dir) => {
  const base = seedBase(dir);
  write(dir, 'supabase/migrations/20260905000000_bad.sql', NO_RLS);
  const head = commitAll(dir, 'add bad');
  const result = runCli(dir, base, head);
  eq(result.status, 1, 'exit 1');
  ok(result.stdout.includes('new table public.widgets is missing'), 'names the table');
}]);

scenarios.push(['adding an exempt-marked migration passes with a loud notice', (dir) => {
  const base = seedBase(dir);
  write(dir, 'supabase/migrations/20260905000000_exempt.sql', EXEMPT);
  const head = commitAll(dir, 'add exempt');
  const result = runCli(dir, base, head);
  eq(result.status, 0, 'exit 0');
  ok(result.stdout.includes('rls-check: exempt'), 'notice names the marker');
  ok(result.stdout.includes('⚠'), 'reported as a warning line');
}]);

scenarios.push(['adding a migration with no CREATE TABLE passes', (dir) => {
  const base = seedBase(dir);
  write(dir, 'supabase/migrations/20260905000000_fn.sql', 'CREATE OR REPLACE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;');
  const head = commitAll(dir, 'add fn');
  const result = runCli(dir, base, head);
  eq(result.status, 0, 'exit 0');
}]);

scenarios.push(['non-migration changes are ignored', (dir) => {
  const base = seedBase(dir);
  write(dir, 'README.md', 'changed\n');
  write(dir, 'supabase/migrations/README.md', 'notes\n');
  const head = commitAll(dir, 'docs');
  const result = runCli(dir, base, head);
  eq(result.status, 0, 'exit 0');
  ok(result.stdout.includes('applied-and-changed: 0'), 'nothing counted');
}]);

scenarios.push(['a branch behind main is compared at the merge-base, not the base tip', (dir) => {
  const base = seedBase(dir);
  // main moves on: a new applied migration lands after the branch point.
  sh(dir, ['checkout', '-q', '-b', 'feature']);
  sh(dir, ['checkout', '-q', 'main']);
  write(dir, 'supabase/migrations/20260803000000_later_on_main.sql', GOOD);
  const mainTip = commitAll(dir, 'main moves');
  sh(dir, ['checkout', '-q', 'feature']);
  write(dir, 'supabase/migrations/20260905000000_new.sql', GOOD);
  const head = commitAll(dir, 'feature adds');
  const result = runCli(dir, mainTip, head);
  eq(result.status, 0, 'main-only migration is not reported as deleted by the branch');
  ok(result.stdout.includes(`(merge-base) -> ${head.slice(0, 12)}`), 'merge-base used');
  ok(result.stdout.includes(`comparing ${base.slice(0, 12)}`), 'merge-base is the branch point');
}]);

// A migration body with no CREATE TABLE, so these scenarios turn on the applied
// boundary alone and never on the RLS rule.
const FUNCTION_ONLY = 'CREATE OR REPLACE FUNCTION public.f() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;';

scenarios.push(['the committed registry refuses an edit to the live-applied 20260908120000', (dir) => {
  // End to end, with the real committed registry in the MERGE-BASE tree — the
  // only place runDiffCheck reads it from.
  write(dir, APPLIED_ON_LIVE, FUNCTION_ONLY);
  write(dir, '.claude/schema-registry.json', COMMITTED_REGISTRY);
  write(dir, 'README.md', 'base\n');
  const base = commitAll(dir, 'base carrying the refreshed registry');
  write(dir, APPLIED_ON_LIVE, `${FUNCTION_ONLY}\n-- edited after it ran on live\n`);
  const head = commitAll(dir, 'edit the applied migration');
  const result = runCli(dir, base, head);
  eq(result.status, 1, 'exit 1');
  ok(
    result.stdout.includes(`MODIFIES an applied migration: ${APPLIED_ON_LIVE}`),
    'names the live-applied migration',
  );
}]);

scenarios.push(['a refreshed registry at the --base TIP does not move the boundary; only the merge-base does', (dir) => {
  // The trap this pins: swapping the refreshed registry into a synthetic --base
  // commit and watching the check PASS looks like a disproof of the refresh and
  // is not one. runDiffCheck reads the registry from `git merge-base base head`
  // (check-migration-hard-rules.mjs:279-280), so a registry that lands on main
  // AFTER the branch point is invisible to that branch. The script header's
  // phrase "the BASE tree's registry" reads as the --base argument and is what
  // makes this easy to get backwards.
  const STALE_REGISTRY = JSON.stringify({
    _meta: { applied_migration_names: [`${PRE_REFRESH_BOUNDARY}_invoice_season_follows_invoice_date`] },
  });
  write(dir, APPLIED_ON_LIVE, FUNCTION_ONLY);
  write(dir, '.claude/schema-registry.json', STALE_REGISTRY);
  write(dir, 'README.md', 'base\n');
  const branchPoint = commitAll(dir, 'branch point carrying the stale registry');

  sh(dir, ['checkout', '-q', '-b', 'feature']);
  write(dir, APPLIED_ON_LIVE, `${FUNCTION_ONLY}\n-- edited on the branch\n`);
  const head = commitAll(dir, 'edit the applied migration');

  sh(dir, ['checkout', '-q', 'main']);
  write(dir, '.claude/schema-registry.json', COMMITTED_REGISTRY);
  const mainTip = commitAll(dir, 'refresh the registry on main, after the branch point');

  const result = runCli(dir, mainTip, head);
  eq(result.status, 0, 'PASSES, because the merge-base still carries the stale registry');
  ok(result.stdout.includes('revises a pending migration'), 'the same edit reads as pending, not protected');
  ok(
    result.stdout.includes(`comparing ${branchPoint.slice(0, 12)}`),
    'the boundary came from the merge-base, not from --base',
  );
}]);

scenarios.push(['zero base sha skips with a notice', (dir) => {
  const head = seedBase(dir);
  const result = runCli(dir, '0000000000000000000000000000000000000000', head);
  eq(result.status, 0, 'exit 0');
  ok(result.stdout.includes('no comparison base available'), 'says so');
}]);

scenarios.push(['unknown head is a hard error', (dir) => {
  const base = seedBase(dir);
  const result = runCli(dir, base, 'f'.repeat(40));
  eq(result.status, 2, 'exit 2: the check could not run');
}]);

// 2026-11-07: `--head HEAD` was refused, and any --base that was not a raw
// SHA (origin/main, a branch, a typo) printed "nothing to compare" and exited
// 0 having checked nothing. Ref names now resolve; anything else is exit 2.
scenarios.push(['ref names resolve like SHAs', (dir) => {
  seedBase(dir);
  sh(dir, ['checkout', '-q', '-b', 'feature']);
  write(dir, APPLIED, `${GOOD}\n-- tweak\n`);
  commitAll(dir, 'tweak applied');
  const result = runCli(dir, 'main', 'HEAD');
  eq(result.status, 1, 'exit 1: the edited applied migration is caught via ref names');
  ok(result.stdout.includes('MODIFIES an applied migration'), 'the real check ran');
}]);

scenarios.push(['unresolvable base is a hard error, not a skip', (dir) => {
  const head = seedBase(dir);
  for (const base of ['no-such-branch', 'e'.repeat(40)]) {
    const result = runCli(dir, base, head);
    eq(result.status, 2, `exit 2 for base ${base}`);
    ok(!result.stdout.includes('nothing to compare'), `no silent skip for base ${base}`);
  }
}]);

scenarios.push(['runDiffCheck is callable in-process', (dir) => {
  const base = seedBase(dir);
  write(dir, APPLIED, `${GOOD}\n-- tweak\n`);
  const head = commitAll(dir, 'tweak');
  const lines = [];
  const result = runDiffCheck({ repoRoot: dir, base, head, log: (line) => lines.push(line) });
  eq(result.ok, false, 'reports failure');
  eq(result.protectedChanges.length, 1, 'one protected change');
}]);

for (const [name, run] of scenarios) {
  const dir = makeRepo();
  try {
    run(dir);
  } catch (error) {
    error.message = `[${name}] ${error.message}`;
    throw error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log(`check-migration-hard-rules: ${assertions} assertions across ${scenarios.length} repository scenarios passed`);
