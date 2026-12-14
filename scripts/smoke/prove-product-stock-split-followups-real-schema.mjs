/**
 * Real-schema proof for 20270422210000_product_stock_split_followups.sql (#2998;
 * contract docs/plans/2026-12-09-split-stock-followups-2998-CONTRACT.md).
 *
 * Builds the production baseline plus every earlier migration in a network-disabled container, applies the migration as
 * one transaction, runs smoke-product-stock-split-followups.sql (rolled back), proves the reverse restores the earlier
 * bodies and read policy, re-applies, and runs the earlier Split stock smoke on top as a regression check.
 * Nothing here connects to the live project.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildContainer, psql, removeContainer, scalar, seedUsers } from './undo-paths/harness.mjs';

const migration = '20270422210000_product_stock_split_followups.sql';
const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const sql = read('../../supabase/migrations/' + migration);
const reverse = read('./product-stock-split-followups-reverse.sql');
const md5 = (sig) => scalar(`SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = to_regprocedure('${sig}')`);
const policy = () => scalar(`SELECT qual FROM pg_policies WHERE schemaname = 'public' AND tablename = 'product_stock_splits'
  AND policyname = 'product_stock_splits_select'`);
const smokePasses = (file) => {
  const smoke = psql(read(file), { allowFailure: true });
  assert.equal(smoke.status, 3, smoke.stderr + smoke.stdout);
  assert.match(smoke.stderr, /^ERROR:\s+SMOKE_PASS_ROLLBACK\r?$/m);
};

try {
  buildContainer({ stopBefore: migration });
  seedUsers();
  assert.equal(md5('public._product_stock_split_preview(uuid,uuid,integer)'), '73b2eb58a38143f3bd0c45434bbc9eff');
  const oldPolicy = policy();

  psql('BEGIN;\n' + sql + '\nCOMMIT;');
  assert.match(policy(), /caller_page_allowed\('products'::text\)/);
  smokePasses('./smoke-product-stock-split-followups.sql');
  console.log('[split-followups] smoke cases pass');

  psql('BEGIN;\n' + reverse + '\nCOMMIT;');
  assert.equal(md5('public._product_stock_split_preview(uuid,uuid,integer)'), '73b2eb58a38143f3bd0c45434bbc9eff');
  assert.equal(md5('public.caller_page_allowed(text)'), '3fd9431dda048f550b9f15a6ff18e151');
  assert.equal(policy(), oldPolicy);
  // The reverse refuses to run twice (the bodies are no longer the 20270422210000 ones).
  const again = psql('BEGIN;\n' + reverse + '\nCOMMIT;', { allowFailure: true });
  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /REVERSE_SPLIT_FOLLOWUPS_DRIFT/);
  psql('BEGIN;\n' + sql + '\nCOMMIT;');
  console.log('[split-followups] reverse and re-apply pass');

  // The earlier Split stock proof cases still hold on top of this migration.
  smokePasses('./smoke-product-stock-split.sql');
  console.log('PRODUCT_STOCK_SPLIT_FOLLOWUPS_PROOF_PASS');
} finally {
  if (!process.env.KEEP_CONTAINER) removeContainer();
}
