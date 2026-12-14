import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { buildContainer, claims, removeContainer, psql, scalar, seedUsers, ROOT, USERS } from './undo-paths/harness.mjs';

const migration = '20270307220000_preserve_brand_document_reports.sql';
const read = (...pieces) => readFileSync(path.join(ROOT, ...pieces), 'utf8').replaceAll('\r\n', '\n');

try {
  buildContainer({ stopBefore: migration });
  psql(`BEGIN;\n${read('supabase', 'migrations', migration)}\nCOMMIT;`);
  seedUsers();
  const result = psql(read('scripts', 'smoke', 'smoke-brand-document-links.sql'), { allowFailure: true });
  assert.equal(result.status, 3, result.stderr + result.stdout);
  assert.match(result.stderr, /^ERROR:\s+SMOKE_PASS_ROLLBACK\r?$/m, result.stderr + result.stdout);

  const workspace = 'public.get_brand_document_workspace(boolean,uuid[])';
  assert.equal(scalar(`SELECT has_function_privilege('anon', '${workspace}', 'EXECUTE')
    OR has_function_privilege('service_role', '${workspace}', 'EXECUTE');`), 'f');
  const workspaceArgs = ['', 'false', 'true, ARRAY[]::uuid[]'];
  for (const args of workspaceArgs) {
    for (const actor of [null, USERS.rep, USERS.driver, USERS.applicator]) {
      const denied = psql(`BEGIN; ${actor ? claims(actor) : ''} SET LOCAL ROLE authenticated;
        SELECT public.get_brand_document_workspace(${args}); ROLLBACK;`, { allowFailure: true });
      assert.equal(denied.status, 3, denied.stderr);
      assert.match(denied.stderr, /^ERROR:\s+ADMIN_REQUIRED\r?$/m);
    }
  }
  assert.equal(scalar(`BEGIN; ${claims(USERS.admin)} SET LOCAL ROLE authenticated;
    SELECT public.get_brand_document_workspace(true, ARRAY[]::uuid[]); ROLLBACK;`), '[]');
  console.log('BRAND_DOCUMENT_LINKS_PROOF_PASS');
} finally {
  removeContainer();
}
