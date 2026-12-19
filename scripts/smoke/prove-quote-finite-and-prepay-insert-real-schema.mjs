#!/usr/bin/env node
/** 20270429100200 in disposable PostgreSQL: red before, refusals, green after, re-apply refusal, reverse, green again. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildContainer, psql, removeContainer, seedUsers } from './undo-paths/harness.mjs';

const migration = '20270429100200_quote_finite_and_prepay_insert.sql';
const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const chain = read('./smoke-quote-finite-and-prepay-insert.sql');
const apply = (before = '') => psql(`BEGIN;\n${before}\n${read('../../supabase/migrations/' + migration)}\nCOMMIT;`, { allowFailure: true });

function expectError(result, message) {
  assert.equal(result.status, 3, result.stderr + result.stdout);
  assert.ok(result.stderr.split(/\r?\n/).some((line) => /^ERROR:\s+/.test(line) && line.includes(message)), result.stderr);
  console.log(`ok: ${message}`);
}

try {
  buildContainer({ stopBefore: migration });
  seedUsers();
  expectError(psql(chain, { allowFailure: true }), 'SMOKE_FAIL: a NaN rate x acres line saved oz/acre NaN');

  // Refusals, each rolled back with its transaction.
  const anyLine = `INSERT INTO public.customers (id, farm_name) VALUES ('00000000-0000-4000-8000-00000000f1a1', '[PROOF] Bad Acre Farm');
    INSERT INTO public.quotes (id, quote_number, customer_id, status, created_by) SELECT '00000000-0000-4000-8000-00000000f1a2', '[PROOF] BAD-ACRE', '00000000-0000-4000-8000-00000000f1a1', 'draft', id FROM public.profiles WHERE role = 'admin' ORDER BY id LIMIT 1;
    INSERT INTO public.quote_sections (id, quote_id) VALUES ('00000000-0000-4000-8000-00000000f1a4', '00000000-0000-4000-8000-00000000f1a2');
    INSERT INTO public.products (id, product_name, unit_size, product_form, inventory_unit) VALUES ('00000000-0000-4000-8000-00000000f1a3', '[PROOF] Bad Acre Dry', 'Lb', 'dry', 'Lb');
    ALTER TABLE public.quote_items DISABLE TRIGGER USER; -- an old bad row, as left before 20270429020000's repair
    INSERT INTO public.quote_items (quote_id, section_id, product_id, calc_mode, actual_rate, rate_unit, oz_per_acre)
    VALUES ('00000000-0000-4000-8000-00000000f1a2', '00000000-0000-4000-8000-00000000f1a4', '00000000-0000-4000-8000-00000000f1a3', 'rate_acres', 'NaN', 'Lb', 'NaN');
    ALTER TABLE public.quote_items ENABLE TRIGGER USER;`;
  expectError(apply(anyLine), 'have a NaN or Infinity oz/acre or $/acre');
  expectError(apply('GRANT INSERT ON public.prepay_credits TO authenticated;'), 'an API role can insert into prepay_credits directly');
  expectError(apply('GRANT INSERT (notes) ON public.prepay_credits TO anon;'), 'an API role can insert into prepay_credits directly');
  expectError(psql(read('../../supabase/migrations/' + migration), { allowFailure: true }), 'quote_finite_and_prepay_insert_tx');

  assert.equal(apply().status, 0, 'migration applies');
  expectError(psql(chain, { allowFailure: true }), 'SMOKE_PASS_ROLLBACK');
  expectError(apply(), 'QUOTE_FINITE_PREPAY_INSERT_PREFLIGHT: already applied');
  for (const other of ['./smoke-quote-per-acre-finite-rate.sql', './smoke-release-apply-review-2.sql', './smoke-payment-method-required.sql']) {
    expectError(psql(read(other), { allowFailure: true }), 'SMOKE_PASS_ROLLBACK');
  }

  assert.equal(psql(`BEGIN;\n${read('./quote-finite-and-prepay-insert-reverse.sql')}\nCOMMIT;`, { allowFailure: true }).status, 0, 'reverse runs');
  expectError(psql(chain, { allowFailure: true }), 'SMOKE_FAIL: a NaN rate x acres line saved oz/acre NaN');
  assert.equal(apply().status, 0, 'migration re-applies after the reverse');
  expectError(psql(chain, { allowFailure: true }), 'SMOKE_PASS_ROLLBACK');
  console.log('QUOTE_FINITE_AND_PREPAY_INSERT_PROOF_PASS');
} finally {
  removeContainer();
}
