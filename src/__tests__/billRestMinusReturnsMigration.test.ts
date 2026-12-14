/**
 * Contract for 20270409120000_bill_rest_minus_returns (X9). The behaviour is proven on the real schema by
 * scripts/smoke/prove-bill-rest-minus-returns-real-schema.mjs; this pins the shape the proof relies on.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const MIGRATION = readFileSync('supabase/migrations/20270409120000_bill_rest_minus_returns.sql', 'utf8').replaceAll('\r\n', '\n');
const A2 = readFileSync('supabase/migrations/20270409110000_return_credit_invoice_line.sql', 'utf8').replaceAll('\r\n', '\n');
const M8 = readFileSync('supabase/migrations/20270405130000_m8_office_role.sql', 'utf8').replaceAll('\r\n', '\n');
const CAP = readFileSync('supabase/migrations/20261029160000_cap_order_invoices_at_delivered.sql', 'utf8').replaceAll('\r\n', '\n');

function body(sql: string, name: string): string {
  const start = sql.indexOf(`FUNCTION public.${name}(`);
  expect(start).toBeGreaterThan(0);
  const open = sql.indexOf('AS $function$', start);
  return sql.slice(open, sql.indexOf('$function$;', open + 13));
}

describe('20270409120000 a return comes off the unbilled units first; Bill the rest subtracts it', () => {
  it('runs as one transaction after A2 and #2763, and pins the bodies it re-emits', () => {
    expect(MIGRATION).toContain('BILL_REST_MINUS_RETURNS_NOT_IN_TRANSACTION');
    expect(MIGRATION).toContain("'7f5c5cc4fe83876a30fb37b8f0acb113'");
    for (const md5 of ['f0e315c9b6ef753537cb73fa29293e8d', '12243b9e99278f14a9732a101e1e07e2', '719979267b8de23a4c7f4fb2a276cff0']) {
      expect(MIGRATION).toContain(`'${md5}'`);
    }
    expect(MIGRATION.match(/CREATE OR REPLACE FUNCTION/g)).toHaveLength(5);
    // only Create Invoice's implementation: the wrappers and the idempotency layer are unchanged
    expect(MIGRATION).not.toMatch(/FUNCTION public\._create_invoice_for_unbilled_delivery_idem_impl/);
    expect(MIGRATION).not.toMatch(/FUNCTION public\.create_invoice_for_unbilled_delivery\(/);
  });

  it('the allocator takes the units on no invoice first, then A2\'s posted lines; a pick then is refused', () => {
    const b = body(MIGRATION, '_return_store_lot_allocation_20270315');
    const first = b.indexOf('_return_unbilled_first_20270317(');
    const alloc = b.indexOf('_return_line_lot_allocation_20270315(');
    expect(first).toBeGreaterThan(0);
    expect(alloc).toBeGreaterThan(first);
    expect(b).toContain('IF p_pick IS NOT NULL AND v_unbilled_first > 0 THEN');
    expect(b).toContain('v_ri.quantity - v_unbilled_first, p_pick');
    expect(b).toContain('IF v_billed + v_unbilled_first < v_ri.quantity THEN');
  });

  it('a rep\'s limit is what the posted lines billed, counting other returns\' units on no invoice', () => {
    const b = body(MIGRATION, '_create_return_intent_impl_20260812');
    expect(b).toContain('_return_units_on_no_invoice_20270317(v_order_id, v_order_item.id, v_return_id)');
    // (Sol r1 H2) the whole line's limit, picked or not
    expect(b).toContain('v_qty + v_held, NULL) a), 0) < v_qty + v_held');
  });

  it('a live or settled return holds its units: off Bill the rest and out of every bill (Taha 30 Nov)', () => {
    const v = MIGRATION.slice(MIGRATION.indexOf('CREATE OR REPLACE VIEW public.delivery_billing_remainders'));
    expect(v).toContain("rr.deleted_at IS NULL AND rr.status NOT IN ('rejected', 'cancelled')");
    // the one choke point every invoice line and every post goes through
    const cap = body(MIGRATION, '_order_invoice_overbilling');
    expect(cap).toContain('public._return_units_on_no_invoice_20270317(p_order_id, oi.id, NULL) AS qty');
    expect(cap.match(/FROM held h/g)).toHaveLength(2);
    // a cancelled, rejected or deleted return re-prices the other open returns of its lines at once (Sol r2 #3)
    expect(MIGRATION).toContain('CREATE TRIGGER zz_return_frees_units_reprice_peers');
    expect(body(MIGRATION, '_return_frees_units_reprice_peers_20270317')).toContain('_return_price_from_invoice_lines_20270315(v_peer');
    expect(v).toContain('LEFT JOIN pinned p ON p.delivery_id = b.delivery_id');
    expect(body(MIGRATION, '_return_units_on_no_invoice_20270317')).toContain("rr.status NOT IN ('rejected', 'cancelled')");
  });

  it('a split payer, or a caller who cannot read every invoice of the sale, takes nothing off unbilled', () => {
    const b = body(MIGRATION, '_return_unbilled_first_20270317');
    expect(b).toContain('NOT public._return_share_only_20270317(p_order_id, p_customer_id)');
    expect(b).toContain("hidden.status IN ('draft', 'unposted', 'posted', 'overdue', 'paid')");
  });

  it('every re-emitted body is A2\'s plus only the (X9) hunks: exactly these A2 lines are replaced', () => {
    const replaced: Record<string, [string, string[]]> = {
      _create_return_intent_impl_20260812: [A2, [
        "    IF NOT public.is_admin() AND coalesce((SELECT sum(s.quantity) FROM public.return_item_sources s",
        "                                            WHERE s.return_item_id = v_return_item_id), 0) < v_qty THEN",
      ]],
      _return_store_lot_allocation_20270315: [A2, [
        '  v_share_only := v_ri.customer_id IS DISTINCT FROM v_ri.order_customer_id',
        '    OR EXISTS (SELECT 1 FROM public.orders so WHERE so.id = v_ri.order_id AND COALESCE(so.needs_split_billing, false))',
        '    OR EXISTS (SELECT 1 FROM public.order_item_field_allocations oifa',
        '                 JOIN public.order_items alloc_oi ON alloc_oi.id = oifa.order_item_id',
        '                WHERE alloc_oi.order_id = v_ri.order_id)',
        '    OR EXISTS (SELECT 1 FROM public.split_invoice_provenance sp WHERE sp.order_id = v_ri.order_id);',
        '                                                      v_ri.quantity, p_pick) a;',
        '  IF v_billed < v_ri.quantity THEN',
        '        JOIN public.order_items oi ON oi.id = di.order_item_id',
        '       WHERE di.order_item_id = v_ri.order_item_id AND di.quantity > 0',
        '         -- (Sol r1 M12) only a draft line of this product in this unit can ever back the credit',
        "         AND di.product_id = oi.product_id AND di.unit_size IS NOT DISTINCT FROM coalesce(oi.unit_size, 'ea')",
        '    -- Units on no invoice of this sale get no credit (Taha, 27 Nov): Bill the rest takes them off what is still owed (X9).',
      ]],
      get_return_line_sources: [A2, [
        '         CASE WHEN v_memos_hidden THEN 0 ELSE coalesce(n.cents, 0) END::bigint',
      ]],
      _return_price_from_invoice_lines_20270315: [A2, [
        "          AND (ri.priced_from = 'order_price'",
        "               OR (ri.priced_from = 'invoice_lines'",
        "                   AND coalesce((SELECT sum(s.quantity) FROM public.return_item_sources s WHERE s.return_item_id = ri.id), 0)",
        "                       < ri.quantity)))",
        "       AND (ri.priced_from = 'order_price'",
        "            OR (ri.priced_from = 'invoice_lines'",
        "                AND coalesce((SELECT sum(s.quantity) FROM public.return_item_sources s WHERE s.return_item_id = ri.id), 0)",
        "                    < ri.quantity))",
        "       AND (ri.priced_from = 'order_price'",
        "            OR (ri.priced_from = 'invoice_lines'",
        "                AND coalesce((SELECT sum(s.quantity) FROM public.return_item_sources s WHERE s.return_item_id = ri.id), 0)",
        "                    < ri.quantity))",
        '  -- the whole line is priced again, oldest first, from live lines only.',
      ]],
      _order_invoice_overbilling: [CAP, [
        'DECLARE v_bad record;',
        '             WHERE a.order_item_id = b.order_item_id AND a.product_id = b.product_id) AS allowed_qty',
        '             WHERE a.product_id = b.product_id) AS allowed_qty',
        "    RETURN format('Product billing totals %s units; completed deliveries allow %s. Refresh the invoice and bill only delivered goods.',",
      ]],
      _create_invoice_for_unbilled_delivery_impl_20260718: [M8, [
        '      oi.price_per_unit, oi.cost_per_unit, oi.product_name AS oi_product_name, p.product_name AS p_name',
        "  IF NOT public.is_billing_staff() THEN RAISE EXCEPTION 'Admin access required to create an invoice for a delivery'; END IF;",
      ]],
    };
    for (const [fn, [source, lines]] of Object.entries(replaced)) {
      const ours = new Set(body(MIGRATION, fn).split('\n'));
      const missing = body(source, fn).split('\n').filter((line) => line.trim() && !ours.has(line));
      expect([...missing].sort(), fn).toEqual([...lines].sort());
    }
  });

  it('a first invoice of a delivery leaves out units returned before they were billed (Sol r1 H1)', () => {
    const b = body(MIGRATION, '_create_invoice_for_unbilled_delivery_impl_20260718');
    expect(b).toContain('UNBILLED_ALL_RETURNED');
    // built on M8's body: Office bills the rest too
    expect(b).toContain('IF NOT public.is_billing_staff() THEN');
    expect(MIGRATION).toContain("'c86386e01f586d4873b5c5de193a169d'");
    expect(b.indexOf('UNBILLED_ALL_RETURNED')).toBeLessThan(b.indexOf("next_invoice_number('chemical_sale')"));
    expect(b).toContain('sum(r.delivered_qty - r.billed_qty - r.unbilled_qty) AS returned');
  });

  it('after Sol r3: holds are pinned to their delivery, and the refused cases fail closed (Taha 30 Nov)', () => {
    expect(MIGRATION).toContain('CREATE TABLE public.return_item_holds');
    expect(MIGRATION).toContain('ALTER TABLE public.return_item_holds ENABLE ROW LEVEL SECURITY');
    expect(MIGRATION).toContain('CREATE POLICY return_item_holds_select ON public.return_item_holds FOR SELECT TO authenticated');
    // M8: Office cannot read returns, so a hold is read with its delivery alone, and a return that ends drops its holds
    expect(MIGRATION).toContain('USING (EXISTS (SELECT 1 FROM public.deliveries d WHERE d.id = return_item_holds.delivery_id));');
    expect(body(MIGRATION, '_return_frees_units_reprice_peers_20270317')).toContain('DELETE FROM public.return_item_holds h USING public.return_items ri');
    // (Sol on the M8 rebuild) HIGH #2: readers get totals only, through a definer function; HIGH #3: a restore re-pins
    expect(MIGRATION).toContain('REVOKE ALL ON public.return_item_holds FROM PUBLIC, anon, authenticated, service_role;');
    expect(MIGRATION).not.toMatch(/GRANT SELECT ON public\.return_item_holds/);
    expect(MIGRATION).toContain('FROM public._return_held_units_20270317() h');
    expect(MIGRATION).toContain('CREATE TRIGGER zz_return_restored_repin');
    expect(body(MIGRATION, '_return_restored_repin_20270317')).toContain('RETURN_RESTORE_UNITS_BILLED');
    const store = body(MIGRATION, '_return_store_lot_allocation_20270315');
    expect(store.match(/RETURN_CREDIT_BY_HAND/g)).toHaveLength(3);
    expect(store).toContain('public._return_pin_holds_20270317(p_return_item_id');
    expect(body(MIGRATION, '_order_invoice_overbilling')).toContain('r.billed_qty + hp.qty > r.delivered_qty');
    expect(MIGRATION).toContain('BILL_REST_MINUS_RETURNS_RECONCILE');
  });

  it('the helpers are private: no Data API role may call them', () => {
    for (const fn of ['_return_pin_holds_20270317(uuid, numeric)', '_return_line_to_price_20270317(uuid)', '_return_share_only_20270317(uuid, uuid)', '_return_units_on_no_invoice_20270317(uuid, uuid, uuid)',
      '_return_unbilled_first_20270317(uuid, uuid, uuid)']) {
      expect(MIGRATION).toContain(`REVOKE ALL ON FUNCTION public.${fn} FROM PUBLIC, anon, authenticated, service_role;`);
    }
    // the one exception: the totals a reader of the Bill the rest view sees (its own deliveries only)
    expect(MIGRATION.match(/GRANT EXECUTE ON FUNCTION public\._return_[a-z_0-9]+/g)).toEqual(['GRANT EXECUTE ON FUNCTION public._return_held_units_20270317']);
  });
});
