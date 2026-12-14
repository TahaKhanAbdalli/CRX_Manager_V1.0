import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function gitRoot(path) {
  return execFileSync('git', ['-C', path, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
}

const targetRoot = resolve(process.cwd());
assert.equal(resolve(gitRoot(targetRoot)), targetRoot, 'Run this wrapper from the pre-migration checkout root.');
const sourceArg = process.argv.slice(2);
assert.equal(sourceArg.length, 2, 'Usage: node <wrapper-path> --source <database-branch-checkout>');
assert.equal(sourceArg[0], '--source', 'Usage: node <wrapper-path> --source <database-branch-checkout>');
const sourceRoot = resolve(sourceArg[1]);
assert.equal(resolve(gitRoot(sourceRoot)), sourceRoot, '--source must be a Git checkout root.');

const lanePath = process.platform === 'win32' ? targetRoot.toLowerCase() : targetRoot;
process.env.CRX_LOCAL_APP_PROFILE = 'screen-walk';
process.env.CRX_LOCAL_APP_LANE = createHash('sha256').update(lanePath).digest('hex').slice(0, 8);
const target = await import(pathToFileURL(resolve(targetRoot, 'scripts/local-app/target.mjs')).href);
const { localSql } = await import(pathToFileURL(resolve(targetRoot, 'scripts/local-app/e2e/local-db.ts')).href);
target.assertCleanEnvironment();

const statePath = resolve(targetRoot, 'scripts/local-app', target.STATE_FOLDER, 'local.env');
const raw = readFileSync(statePath, 'utf8');
const state = Object.fromEntries(raw.split(/\r?\n/).filter(line => line.includes('=') && !line.startsWith('#')).map(line => {
  const equals = line.indexOf('=');
  return [line.slice(0, equals), line.slice(equals + 1)];
}));
target.assertLocalState(state);

const sqlPath = new URL('./prove-usable-po-receipts-local.sql', import.meta.url);
let sql = readFileSync(sqlPath, 'utf8').replace(/^\\set ON_ERROR_STOP on\s*$/m, '');
sql = sql.replace('BEGIN;', "BEGIN;\nSET LOCAL crx.local_receipts_proof = 'local-docker-verified';");
for (const file of ['20270424080000_require_usable_po_receipts.sql', '20270424090000_label_short_receiving_notice.sql']) {
  const include = `\\ir ../../supabase/migrations/${file}`;
  assert.ok(sql.includes(include), `Missing proof include for ${file}`);
  sql = sql.replace(include, () => readFileSync(resolve(sourceRoot, 'supabase/migrations', file), 'utf8'));
}

const output = localSql(sql);
assert.equal(output, 'USABLE_PO_RECEIPTS_PROOF_PASS');
process.stdout.write('USABLE_PO_RECEIPTS_PROOF_PASS\n');
