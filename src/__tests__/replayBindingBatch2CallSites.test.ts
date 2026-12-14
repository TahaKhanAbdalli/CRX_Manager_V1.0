/**
 * Replay-binding batch 2 (migration 20261016140000): the screens that call the thirteen wrapped
 * stock RPCs retire a refused retry key ONLY when the refusal proves nothing committed under it
 * ('intent' = the key belongs to a different request, 'actor' = to another user). A 'receipt'
 * refusal (IDEMPOTENCY_RESULT_INVALID / IDEMPOTENCY_RECEIPT_MISSING) must keep the key: an earlier
 * attempt may have committed, and the key is the only way to replay it instead of repeating the
 * stock action. Same rule and form as batch 1 (replayBindingBatch1CallSites.test.ts).
 *
 * reconcile_negative_inventory (IntegrityCleanupPanel) is deliberately left without the reset: its
 * key is already scoped to the exact row, quantity and reason, so a binding refusal is unreachable
 * there, and its unresolved-intent guard must keep a refused scope frozen rather than mint a fresh
 * key for an absolute stock write.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isDefinitiveRpcRejection } from '../lib/idempotency';

// File -> number of batch-2 call sites in it.
const SITES: Record<string, number> = {
  'src/pages/InventoryPage.tsx': 3, // release_inventory_hold, manual_inventory_add, retire_inventory_item
  'src/pages/BlendTicketDetail.tsx': 2, // create_application_record_from_blend_ticket, reverse_application_record (Undo Filing)
  // NewOrder (#2826) keeps its key in the saved-request hook instead: pinned below.
  'src/pages/QuoteBuilder.tsx': 3, // create_planned_holds, close_quote_as_applied, close_quote_as_short
  'src/pages/Deliveries.tsx': 1, // batch_cancel_deliveries
  'src/pages/CycleCounts.tsx': 1, // reverse_completed_cycle_count
};

const INTENT_OR_ACTOR_RESET =
  /const bindingRejection = getIdempotencyBindingRejection\(\w+\);\s*\n\s*if \(bindingRejection === 'intent' \|\| bindingRejection === 'actor'\) \S*reset\S*\(/g;
// Any reset guarded by the bare helper result (truthy for 'receipt' too). The delivery and job
// completion keys (completeIdem, completeJobIdem) are exempt: batch 3a (20261019200000) resets them on
// any binding refusal on purpose, pinned by replayBindingBatch3aCallSites.test.ts.
const BARE_HELPER_RESET = /if\s*\(\s*getIdempotencyBindingRejection\([^)]*\)\s*\)\s*\{?\s*(?!complete(?:Job)?Idem\.)\S*reset\S*\(/;

const read = (file: string) => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');

describe('replay-binding batch 2 call sites keep the key on a receipt refusal', () => {
  for (const [file, count] of Object.entries(SITES)) {
    it(`${file}: ${count} site(s) retire the key only for intent or actor`, () => {
      const source = read(file);
      expect(source.match(INTENT_OR_ACTOR_RESET)?.length ?? 0).toBe(count);
      expect(BARE_HELPER_RESET.test(source)).toBe(false);
    });
  }

  // After 20261016140000 twelve of the thirteen refuse a keyless call (IDEMPOTENCY_KEY_REQUIRED);
  // the generated types still mark the key optional, so pin that every app call sends one.
  const KEYED_CALLS: Array<[string, string]> = [
    ['src/pages/InventoryPage.tsx', 'release_inventory_hold'],
    ['src/pages/InventoryPage.tsx', 'manual_inventory_add'],
    ['src/pages/InventoryPage.tsx', 'retire_inventory_item'],
    ['src/components/integrity/IntegrityCleanupPanel.tsx', 'reconcile_negative_inventory'],
    ['src/pages/BlendTicketDetail.tsx', 'create_application_record_from_blend_ticket'],
    ['src/pages/NewOrder.tsx', 'create_rush_order'],
    ['src/pages/NewOrder.tsx', 'create_direct_order_with_credit_notice'],
    ['src/pages/QuoteBuilder.tsx', 'create_planned_holds'],
    ['src/pages/QuoteBuilder.tsx', 'close_quote_as_applied'],
    ['src/pages/QuoteBuilder.tsx', 'close_quote_as_short'],
    ['src/pages/Deliveries.tsx', 'batch_cancel_deliveries'],
    ['src/pages/CycleCounts.tsx', 'reverse_completed_cycle_count'],
  ];
  for (const [file, rpc] of KEYED_CALLS) {
    it(`${file}: every ${rpc} call sends p_idempotency_key`, () => {
      const source = read(file);
      // Each call's argument object runs to its closing line: '})' or, under the below-cost
      // wrapper, '}, reason)'.
      const calls = [...source.matchAll(new RegExp(`\\.rpc\\('${rpc}',([\\s\\S]*?)\\n\\s*\\}(?:, reason)?\\)`, 'g'))];
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        // A real key expression, never undefined/null or an `|| undefined` fallback.
        expect(call[1]).toMatch(/p_idempotency_key:\s*\S/);
        expect(call[1]).not.toMatch(/p_idempotency_key:[^,\n]*\b(?:undefined|null)\b/);
      }
    });
  }

  // An edited retry under a key whose first attempt already created an order is refused as
  // 'intent' with that order's receipt; the order screens open it rather than let the next click,
  // with a fresh key, create a second order (Codex P1 on PR #951).
  // NewOrder no longer runs inside runCriticalAction (#2826): it reports its own outcome, so no generic
  // success toast can follow the recovery. The recovery goes through the same finish path as a success.
  const ORDER_RECOVERY: Array<[string, string, string]> = [
    ['create_rush_order', 'rush', 'create_rush_order'],
    ['create_direct_order', 'direct', 'create_direct_order_with_credit_notice'],
  ];
  for (const [rpc, mode, called] of ORDER_RECOVERY) {
    it(`src/pages/NewOrder.tsx: a ${rpc} intent refusal opens the order already created`, () => {
      const source = read('src/pages/NewOrder.tsx');
      expect(source).not.toContain('runCriticalAction');
      // The refusal is read under the RPC's own receipt name, which the saved request carries per mode.
      expect(source).toContain(`mode: '${mode}', operation: '${rpc}', rpc: '${called}'`);
      expect(source).toMatch(/const committedOrderId = getCommittedOrderIdFromMismatch\(reply\.error, request\.operation\);\s*\n\s*if \(committedOrderId\) \{\s*\n\s*await finishAfterCreate\(request, hook, \{ order_id: committedOrderId \}, \{ startSignature, idemKey, viaMismatch: true \}\);\s*\n\s*return;/);
      // finishAfterCreate -> completeOrder, which opens the order (Direct with a future delivery date: its delivery page).
      const complete = source.slice(source.indexOf('const completeOrder = async'), source.indexOf('// The order exists once the reply is in'));
      expect(complete).toContain('navigate(`/orders/${orderId}`);');
      expect(complete).toContain("toast('warning', 'An earlier attempt with this request already created an order. Nothing new was created — opening that order now.');");
    });
  }

  // The recovery must never lose edits that are in no order (Sol, 2026-10-18). NewOrder (#2826) sends the
  // SAVED request, not the form, and the recovery shares the success path: the draft is cleared only when the
  // stored draft is this request's and the latest form (not the click-time snapshot) is exactly what was sent;
  // anything else is kept as a new draft. The draft is written before the first send (CodeRabbit).
  it('NewOrder: the order recovery keeps the edited form as a draft', () => {
    const source = read('src/pages/NewOrder.tsx');
    const recovery = source.match(/if \(committedOrderId\) \{[\s\S]*?\n\s*\}/g) ?? [];
    expect(recovery).toHaveLength(1);
    expect(recovery[0]).not.toContain('clearDraft');
    const settle = source.slice(source.indexOf('const settleSale = async'), source.indexOf('const runCreatedEffects = async'));
    expect(settle).toContain('const live = liveFormRef.current;');
    expect(settle).toContain('const liveSignature = newOrderFormSignature(live);');
    expect(settle.match(/clearDraft\(\)/g)).toHaveLength(1);
    // Only the exact sold form is cleared, and only when this request's own stored draft is that form too; it is never
    // re-saved under a new id, where the finished check could not see it (Sol r2 HIGH). Other edits saved under the
    // sale are kept under a new id (Sol r3).
    expect(settle).toMatch(/if \(liveSignature === request\.formSignature\) \{[^}]*?if \(storedDraftId === request\.draftId && readStoredDraftSignature\(\) === request\.formSignature\) \{\s*\n\s*clearDraft\(\);/);
    expect(settle).toMatch(/\} else if \(storedDraftId === request\.draftId\) \{\s*\n\s*rekeyStoredDraft\(crypto\.randomUUID\(\)\);/);
    expect(settle).toMatch(/\} else \{\s*\n\s*keepAsNewSale\(request\);/);
    const keep = source.slice(source.indexOf('const keepAsNewSale = '), source.indexOf('const settleSale = async'));
    expect(keep).toContain('flushDraftNow({ ...liveFormRef.current, draftId: nextDraftId });');
    // An edit typed during the post-save work is kept the same way before any navigation (Sol r3).
    const complete = source.slice(source.indexOf('const completeOrder = async'), source.indexOf('// The order exists once the reply is in'));
    expect(complete).toMatch(/if \(newOrderFormSignature\(liveFormRef\.current\) !== sent\.startSignature\) \{\s*\n\s*keepAsNewSale\(request\);[\s\S]*?return;[\s\S]*navigate\(/);
    expect(source).toMatch(/flushLatestDraft\(\);\s*\n\s*await sendRequest\(claimed, hook, 'first', pressSignature\);/);
  });

  // Each key belongs to exactly one saved request, and the call sends exactly that request's arguments: the
  // key never changes because the form changed (KI-11) and a retry never sends different arguments (#2826).
  // The direct order goes through its credit-notice wrapper; the key's receipt name stays create_direct_order's.
  const ORDER_INTENT: Array<[string, string, string]> = [
    ['create_direct_order', 'buildDirectArgs', 'create_direct_order_with_credit_notice'],
    ['create_rush_order', 'buildRushArgs', 'create_rush_order'],
  ];
  for (const [rpc, builder, called] of ORDER_INTENT) {
    it(`NewOrder: ${rpc} sends exactly the arguments its key's intent hashes`, () => {
      const source = read('src/pages/NewOrder.tsx');
      // No form-scoped key that could be retired or re-minted on the page.
      expect(source).not.toMatch(/useIdempotencyKey|getKeyFor|resetKey|getIdempotencyBindingRejection/);
      expect(source).toMatch(new RegExp(`useUncertainMutationIntent<NewOrderRequest>\\(\\{\\s*operation: '${rpc}',\\s*userId: profile\\?\\.id \\|\\| '',\\s*surface: 'new-order',\\s*getIntentIdentity: \\(intent\\) => intent\\.draftId,\\s*\\}\\)`));
      expect(source).toContain(`args: ${builder}(form, profileId) }`);
      // The key is the saved request's own, read just before the send; only it is added to the saved arguments.
      expect(source).toContain('const idemKey = hook.getIdempotencyKey();');
      expect(source).toMatch(new RegExp(`supabase\\.rpc\\('${called}', withBelowCostReason\\('${rpc}', \\{\\s*\\.\\.\\.request\\.args,\\s*p_idempotency_key: idemKey,\\s*\\}, belowCostReasonFor\\(idemKey, reason\\)\\)`));
      // A retry claims and sends the saved request, never the edited form.
      expect(source).toMatch(/if \(phase === 'retry'\) request = await hook\.beginIntent\(saved, hook\.reviewedRequest\);\s*\n\s*await submitFrozen\(request, hook, startSignature\);/);
      const builders = read('src/lib/newOrderIntent.ts');
      const body = builders.slice(builders.indexOf(`export function ${builder}(`));
      expect(body.slice(0, body.indexOf('\n}'))).toContain('p_performed_by: performedBy,');
    });
  }

  // NewOrder (#2826) never retires a key itself: every refusal goes to the saved-request hook, which deletes the
  // request only on a definitive refusal. A receipt refusal (and an intent refusal with no order in it) is not
  // definitive, so the key is kept for an exact replay; an actor refusal on a first send retires it. A refusal on a
  // RETRY is never taken as proof the first send failed, so it keeps the request too.
  it('NewOrder: the saved-request hook keeps the key on a receipt refusal and retires it on an actor refusal', () => {
    const source = read('src/pages/NewOrder.tsx');
    expect(BARE_HELPER_RESET.test(source)).toBe(false);
    expect(source).toMatch(/if \(phase === 'retry' && isDefinitiveRpcRejection\(error\)\) \{[\s\S]{0,400}?return;\s*\n\s*\}\s*\n\s*const disposition = await hook\.classifyFailure\(error\);/);
    const hook = read('src/hooks/useUncertainMutationIntent.ts');
    const classify = hook.slice(hook.indexOf('const classifyFailure = useCallback('));
    expect(classify).toMatch(/^[\s\S]{0,700}?if \(isDefinitiveRpcRejection\(error\)\) \{/);
    for (const message of ['IDEMPOTENCY_RESULT_INVALID', 'IDEMPOTENCY_RECEIPT_MISSING', 'IDEMPOTENCY_INTENT_MISMATCH']) {
      expect(isDefinitiveRpcRejection({ code: 'P0001', message })).toBe(false);
    }
    expect(isDefinitiveRpcRejection({ code: 'P0001', message: 'IDEMPOTENCY_ACTOR_MISMATCH' })).toBe(true);
  });

  it('the reconcile screen keeps its exact-intent key on any refusal', () => {
    const source = read('src/components/integrity/IntegrityCleanupPanel.tsx');
    expect(source).toContain('const scope = `reconcile:${row.id}:${row.quantity_available}:${newQuantity}:${input.reason.trim()}`;');
    expect(source).not.toMatch(/getIdempotencyBindingRejection\([^)]*\)[\s\S]{0,120}reconcileIdem\.reset/);
  });

  it('the patterns tell the two forms apart', () => {
    const good = "const bindingRejection = getIdempotencyBindingRejection(holdError);\n    if (bindingRejection === 'intent' || bindingRejection === 'actor') idem.resetKey();";
    const bad = 'if (getIdempotencyBindingRejection(error)) idem.resetKeyFor(scope);';
    expect(good.match(INTENT_OR_ACTOR_RESET)?.length).toBe(1);
    expect(BARE_HELPER_RESET.test(good)).toBe(false);
    expect(BARE_HELPER_RESET.test(bad)).toBe(true);
    expect(BARE_HELPER_RESET.test('if (getIdempotencyBindingRejection(error)) completeIdem.resetKey();')).toBe(false);
    expect(BARE_HELPER_RESET.test('if (getIdempotencyBindingRejection(error)) batchCancelIdem.resetKey();')).toBe(true);
  });
});

// KI-93 (owner decision 2026-11-04): blend tickets are recorded through application records and billed
// with a direct invoice, so the three ticket-to-order RPCs are refused by the database and have no caller.
describe('the blend-ticket order RPCs have no frontend caller', () => {
  it('no source file under src/ calls them (the generated types keep the definitions)', () => {
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(`${dir}/${e.name}`) : /\.(ts|tsx)$/.test(e.name) ? [`${dir}/${e.name}`] : []);
    const callers = walk('src').filter((f) =>
      !/(\.test\.tsx?|types\/supabase\.ts)$/.test(f) && /create_order_from_blend_ticket|link_blend_ticket_to_order|unlink_blend_ticket_from_order/.test(read(f)));
    expect(callers).toEqual([]);
  });
});

// The thirteen refuse a keyless call, so a browser test that leaves the key out fails once the
// migration is live (Codex, PR #951). Every e2e call to one of them must send a key.
describe('replay-binding batch 2 e2e callers send a retry key', () => {
  const WRAPPED = [
    'release_inventory_hold', 'retire_inventory_item', 'reconcile_negative_inventory', 'manual_inventory_add',
    'create_order_from_blend_ticket', 'create_direct_order', 'create_rush_order', 'close_quote_as_applied',
    'close_quote_as_short', 'create_application_record_from_blend_ticket', 'batch_cancel_deliveries',
    'reverse_completed_cycle_count', 'create_planned_holds',
  ];
  const CALL = new RegExp(`(?:supabaseRpc|rpc)\\(\\s*page,\\s*'(${WRAPPED.join('|')})',\\s*\\{`, 'g');
  const argsOf = (source: string, open: number) => {
    let depth = 1;
    let i = open;
    while (depth > 0 && i < source.length) {
      if (source[i] === '{') depth++;
      else if (source[i] === '}') depth--;
      i++;
    }
    return source.slice(open, i);
  };
  const keylessCalls = (source: string) =>
    [...source.matchAll(CALL)].filter((m) => !/p_idempotency_key/.test(argsOf(source, m.index + m[0].length)));

  it('no e2e spec calls a wrapped RPC without p_idempotency_key', () => {
    const specs = readdirSync('tests/e2e').filter((f) => f.endsWith('.ts'));
    let calls = 0;
    for (const spec of specs) {
      const source = read(`tests/e2e/${spec}`);
      calls += [...source.matchAll(CALL)].length;
      expect(keylessCalls(source).map((m) => `${spec}: ${m[1]}`)).toEqual([]);
    }
    expect(calls).toBeGreaterThanOrEqual(19);
  });

  it('the check tells a keyless call from a keyed one', () => {
    expect(keylessCalls("await supabaseRpc(page, 'create_direct_order', { p_customer_id: c, p_items: [{ a: 1 }] });")).toHaveLength(1);
    expect(keylessCalls("await supabaseRpc(page, 'create_direct_order', { p_items: [{ a: 1 }], p_idempotency_key: k });")).toHaveLength(0);
  });
});
