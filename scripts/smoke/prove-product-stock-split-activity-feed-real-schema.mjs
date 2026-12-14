/**
 * Real-schema proof for 20270423200000_split_stock_activity_feed.sql (known issue 2026-12-01).
 * Builds the production baseline plus every earlier migration in a network-disabled container, applies the migration,
 * runs smoke-product-stock-split-activity-feed.sql (rolled back), runs the earlier Split stock smoke on top (a real
 * split through the RPC must still succeed with the trigger on), proves the reverse removes the trigger, and re-applies.
 * Nothing here connects to the live project.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildContainer, psql, removeContainer, scalar, seedUsers } from './undo-paths/harness.mjs';

const migration = '20270423200000_split_stock_activity_feed.sql';
const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const sql = read('../../supabase/migrations/' + migration);
const reverse = read('./product-stock-split-activity-feed-reverse.sql');
const hasTrigger = () => scalar(`SELECT count(*) FROM pg_trigger WHERE tgname = 'trg_product_stock_split_activity_feed' AND NOT tgisinternal`);
const smokePasses = (file) => {
  const smoke = psql(read(file), { allowFailure: true });
  assert.equal(smoke.status, 3, smoke.stderr + smoke.stdout);
  assert.match(smoke.stderr, /^ERROR:\s+SMOKE_PASS_ROLLBACK\r?$/m);
};

try {
  buildContainer({ stopBefore: migration });
  seedUsers();
  assert.equal(hasTrigger(), '0');
  psql('BEGIN;\n' + sql + '\nCOMMIT;');
  assert.equal(hasTrigger(), '1');
  smokePasses('./smoke-product-stock-split-activity-feed.sql');
  console.log('[split-feed] smoke cases pass');
  smokePasses('./smoke-product-stock-split.sql');
  console.log('[split-feed] earlier Split stock smoke still passes');
  psql('BEGIN;\n' + reverse + '\nCOMMIT;');
  assert.equal(hasTrigger(), '0');
  psql('BEGIN;\n' + sql + '\nCOMMIT;');
  assert.equal(hasTrigger(), '1');
  console.log('PRODUCT_STOCK_SPLIT_ACTIVITY_FEED_PROOF_PASS');
} finally {
  if (!process.env.KEEP_CONTAINER) removeContainer();
}
