import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const migrations = 'supabase/migrations';
const name = readdirSync(migrations).find(file => file.endsWith('_require_followup_scheduling_page.sql'));
if (!name) throw new Error('Follow-up scheduling page-access migration is missing');
const migration = readFileSync(join(migrations, name), 'utf8').replaceAll('\r\n', '\n');

describe('follow-up delivery scheduling page-access migration', () => {
  // Text checks only; scripts/smoke/prove-followup-scheduling-page-access-real-schema.mjs runs the cases on the real schema.
  it('allows active reps only when Deliveries or Remainders is enabled, before checking replays', () => {
    const gate = migration.indexOf("RAISE EXCEPTION 'PAGE_ACCESS_DENIED: deliveries, delivery-remainders' USING ERRCODE = '42501'");
    const replay = migration.indexOf("public.check_idempotency_intent(p_idempotency_key, 'create_followup_delivery'");
    const impl = migration.indexOf('v_result := public._create_followup_delivery_replay_impl_20261015(');

    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(replay);
    expect(replay).toBeLessThan(impl);
    expect(migration).toMatch(/FROM public\.profiles\s+WHERE id = v_actor AND is_active = true;/);
    expect(migration).toContain("IF v_role IS NULL OR v_role NOT IN ('admin', 'sales_rep') THEN");
    expect(migration).toContain("IF v_role = 'sales_rep' AND 'deliveries' = ANY(v_denied) AND 'delivery-remainders' = ANY(v_denied) THEN");
  });

  it('refuses to replace a wrapper or impl that drifted from the reviewed bodies', () => {
    expect(migration.indexOf('DO $preflight$')).toBeLessThan(migration.indexOf('CREATE OR REPLACE FUNCTION public.create_followup_delivery('));
    expect(migration).toContain("'bf02d979a206b76a48f71007fa9e2d29'");
    expect(migration).toContain("'f855d0af02d8e32438d28f100b565837'");
  });

  it('keeps the existing wrapper signature, security metadata, grants and idempotent delegate', () => {
    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.create_followup_delivery(');
    expect(migration).toContain('p_original_delivery_id uuid');
    expect(migration).toContain('p_scheduled_date date DEFAULT NULL::date');
    expect(migration).toContain('p_performed_by uuid DEFAULT NULL::uuid');
    expect(migration).toContain('p_idempotency_key text DEFAULT NULL::text');
    expect(migration).toContain('SET search_path = public, pg_temp');
    expect(migration).toContain('v_result := public._create_followup_delivery_replay_impl_20261015(');
    expect(migration).toContain('public._bind_replay_receipt_20261015(');
    expect(migration).toContain('TO authenticated, service_role');
    expect(migration).not.toContain('pg_get_functiondef');
  });
});
