-- ROLLBACK for 20270423233000_office_reads_customer_prep_card.sql: puts the two Prep-card reads back to their
-- M14 (20270420180000) bodies (Office is refused again; the summary's total_qty sums across units again). Not a migration (it is not
-- in supabase/migrations/); apply it only to undo that file. Same shape as the forward file: one `DO` statement, all or nothing in
-- any apply mode; it locks, then refuses unless both functions are exactly the forward file's definitions (preflight pins are the
-- forward POSTFLIGHT pins; it does not depend on is_office() or the role list, so an unrelated role change cannot block it), replaces them, and refuses unless they are exactly the M14 (20270420180000) definitions again.
--
-- Proof: node scripts/smoke/prove-office-prep-card-real-schema.mjs (applies this file after the forward one).

-- One md5 per function over its body (CR stripped) and every catalog property listed above; its own search_path and
-- qualified catalog names keep the text the same in any session.
DROP FUNCTION IF EXISTS pg_temp.office_prep_card_fingerprint(text);
CREATE OR REPLACE FUNCTION pg_temp.office_prep_card_fingerprint(p_sig text) RETURNS text LANGUAGE sql STABLE
SET search_path = public, pg_temp AS $fp$
  SELECT md5(replace(p.prosrc, chr(13), '') || '|' || p.prokind::text
    || '|' || (SELECT l.lanname::text FROM pg_catalog.pg_language l WHERE l.oid = p.prolang)
    || '|' || p.prorettype::regtype::text || '|' || p.proretset::text || '|' || p.prosupport::text
    || '|' || p.prosecdef::text || '|' || p.proisstrict::text || '|' || p.provolatile::text
    || '|' || p.proleakproof::text || '|' || p.procost::text || '|' || p.proparallel::text || '|' || p.proowner::regrole::text
    || '|' || COALESCE((SELECT string_agg(c, chr(31) ORDER BY c) FROM pg_catalog.unnest(p.proconfig) AS u(c)), '<none>')
    || '|' || pg_catalog.pg_get_function_arguments(p.oid)
    || '|' || CASE WHEN p.proacl IS NULL THEN '<default>' ELSE COALESCE((SELECT string_agg(g, chr(31) ORDER BY g) FROM (
         SELECT CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END || ':' || a.privilege_type || ':'
           || a.is_grantable::text || ':' || a.grantor::regrole::text AS g FROM pg_catalog.aclexplode(p.proacl) a) x), '<empty>') END)
    FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure(p_sig)
$fp$;

DO $apply$
DECLARE
  v_lock_timeout text := current_setting('lock_timeout');
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
  -- Each check below reads the catalog afresh, after the lock: only READ COMMITTED does that.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'OFFICE_PREP_CARD_REVERSE_PREFLIGHT: run at READ COMMITTED (the checks must see every committed definition)';
  END IF;

  -- Lock all three definitions (a no-op: see PINS above).
  REVOKE GRANT OPTION FOR EXECUTE ON FUNCTION public.get_customer_prep_card(uuid) FROM postgres;
  REVOKE GRANT OPTION FOR EXECUTE ON FUNCTION public.get_customer_purchase_summary(uuid,text) FROM postgres;

  IF pg_temp.office_prep_card_fingerprint('public.get_customer_prep_card(uuid)') IS DISTINCT FROM '918fa5be208e4d5797ab865563723556' THEN
    RAISE EXCEPTION 'OFFICE_PREP_CARD_REVERSE_PREFLIGHT: get_customer_prep_card is not the reviewed definition of this change (missing, drifted or already replaced)';
  END IF;
  IF pg_temp.office_prep_card_fingerprint('public.get_customer_purchase_summary(uuid,text)') IS DISTINCT FROM '55edf471cebe50c5f6cf3ba30e95e99c' THEN
    RAISE EXCEPTION 'OFFICE_PREP_CARD_REVERSE_PREFLIGHT: get_customer_purchase_summary is not the reviewed definition of this change (missing, drifted or already replaced)';
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_proc WHERE pronamespace = 'public'::pg_catalog.regnamespace AND proname = 'get_customer_prep_card') <> 1
     OR (SELECT count(*) FROM pg_catalog.pg_proc WHERE pronamespace = 'public'::pg_catalog.regnamespace AND proname = 'get_customer_purchase_summary') <> 1 THEN
    RAISE EXCEPTION 'OFFICE_PREP_CARD_REVERSE_PREFLIGHT: an extra overload of get_customer_prep_card, get_customer_purchase_summary or is_office exists in public (the reads would be ambiguous or bypassed)';
  END IF;
  EXECUTE $create_card$
CREATE OR REPLACE FUNCTION public.get_customer_prep_card(p_customer_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS
$function$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = auth.uid() AND p.is_active
      AND (public.is_admin() OR (public.is_sales_rep() AND EXISTS (
        SELECT 1 FROM public.customers c
        WHERE c.id = p_customer_id
      )))
  ) THEN
    RAISE EXCEPTION 'PURCHASE_INTELLIGENCE_ACCESS_DENIED';
  END IF;

  RETURN (
    SELECT jsonb_build_object(
      'customer_id', c.id,
      'farm_name', c.farm_name,
      'contacts', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'id', cc.id, 'name', cc.name, 'role', cc.role,
          'phone_display', cc.phone_display, 'phone_e164', cc.phone_e164,
          'preferred_contact_method', cc.preferred_contact_method
        ) ORDER BY cc.is_primary DESC, cc.name)
        FROM public.customer_contacts cc
        WHERE cc.customer_id = c.id AND (cc.is_primary OR cc.is_active)
      ), '[]'::jsonb),
      'balance_credit', jsonb_build_object(
        'credit_limit_cents', COALESCE(c.credit_limit_cents, 0),
        'prepay_balance_cents', COALESCE(c.prepay_balance_cents, 0),
        -- M14 (Mason, #51 Q9): a sales rep sees amount owed only on an own customer (a recipient in its commission
        -- split, the X8 rule); null for another's. Prepay stays open to every rep (29 Nov rule).
        'open_ar_cents', CASE
          WHEN EXISTS (SELECT 1 FROM public.profiles pr WHERE pr.id = auth.uid() AND pr.role = 'sales_rep')
           AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(
                                   CASE WHEN jsonb_typeof(c.default_commission_split -> 'splits') = 'array'
                                        THEN c.default_commission_split -> 'splits' ELSE '[]'::jsonb END) AS sp(elem)
                            WHERE jsonb_typeof(sp.elem) = 'object'
                              AND lower(btrim(sp.elem ->> 'recipient_user_id')) = auth.uid()::text) THEN NULL
          ELSE COALESCE((
            SELECT SUM(i.balance_cents)::bigint FROM public.invoices i
            WHERE i.customer_id = c.id AND i.deleted_at IS NULL
              AND i.status IN ('posted', 'overdue')
          ), 0) END
      ),
      'last_invoice', (
        SELECT jsonb_build_object('date', i.invoice_date, 'total_cents', i.total_amount_cents)
        FROM public.invoices i
        WHERE i.customer_id = c.id AND i.deleted_at IS NULL
          AND COALESCE(i.invoice_type, 'invoice') NOT IN ('credit_memo', 'opening_balance')
          AND i.status IN ('posted', 'paid', 'overdue')
        ORDER BY i.invoice_date DESC, i.created_at DESC LIMIT 1
      ),
      'last_interaction', (
        SELECT jsonb_build_object(
          'occurred_at', ci.occurred_at, 'type', ci.interaction_type,
          'outcome', ci.outcome, 'summary', ci.summary, 'contact_name', cc.name
        )
        FROM public.customer_interactions ci
        LEFT JOIN public.customer_contacts cc ON cc.id = ci.contact_id
        WHERE ci.customer_id = c.id
        ORDER BY ci.occurred_at DESC LIMIT 1
      ),
      'open_follow_ups_count', (
        SELECT COUNT(*) FROM public.team_notes tn
        WHERE tn.linked_entity_type = 'customer' AND tn.linked_entity_id = c.id
          AND tn.note_type = 'todo' AND NOT tn.is_completed AND tn.deleted_at IS NULL
      ),
      -- Open workflow counts (Sol amendment 8): what is in flight right now.
      'open_workflow_counts', jsonb_build_object(
        'quotes', (
          SELECT COUNT(*) FROM public.quotes q
          WHERE q.customer_id = c.id AND q.deleted_at IS NULL
            AND q.status IN ('draft', 'sent', 'revised')
        ),
        'orders', (
          SELECT COUNT(*) FROM public.orders o
          WHERE o.customer_id = c.id AND o.deleted_at IS NULL
            AND o.status IN ('confirmed', 'partially_fulfilled')
        ),
        'deliveries', (
          SELECT COUNT(*) FROM public.deliveries d
          WHERE d.customer_id = c.id AND d.deleted_at IS NULL
            AND d.status IN ('scheduled', 'in_progress')
        )
      ),
      'top_verified_facts', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'category', facts.category, 'fact_key', facts.fact_key,
          'value_text', facts.value_text, 'value_json', facts.value_json
        ) ORDER BY facts.reviewed_at DESC)
        FROM (
          SELECT cf.category, cf.fact_key, cf.value_text, cf.value_json, cf.reviewed_at
          FROM public.customer_facts cf
          WHERE cf.customer_id = c.id AND cf.status = 'verified'
            AND cf.superseded_at IS NULL AND (cf.expires_at IS NULL OR cf.expires_at > now())
          ORDER BY cf.reviewed_at DESC LIMIT 6
        ) facts
      ), '[]'::jsonb),
      -- ONLY addition vs the live 20260716182318 body: top products ranked by
      -- QUANTITY. Grouped per (product, unit) so a sum NEVER mixes units: a
      -- product invoiced in two units appears as two separate lines, each
      -- labeled with its own unit ("unit" is NULL when the invoice lines carry
      -- none -- the UI renders the quantity bare in that case). Units still
      -- differ ACROSS products (gal vs lb vs AC), so line magnitudes are not
      -- directly comparable -- the UI displays the unit on every line. Same
      -- invoice scope/filters/period as
      -- get_customer_purchase_summary.top_products (current season,
      -- posted|paid|overdue, non-credit, not-deleted, product lines only) and
      -- the same LIMIT 10.
      'top_products_by_quantity', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'product_id', ranked_qty.product_id,
          'product_name', ranked_qty.product_name,
          'total_quantity', ranked_qty.total_quantity,
          'unit', ranked_qty.unit
        ) ORDER BY ranked_qty.total_quantity DESC, ranked_qty.product_name, ranked_qty.unit, ranked_qty.product_id)
        FROM (
          SELECT
            ii.product_id AS product_id,
            p.product_name AS product_name,
            SUM(ii.quantity) AS total_quantity,
            -- Unit shown next to quantity on the invoice PDF line:
            -- invoice_items.unit_size, falling back to invoice_items.rate_unit.
            -- Part of the GROUP BY, so each output row is single-unit.
            COALESCE(NULLIF(ii.unit_size, ''), NULLIF(ii.rate_unit, '')) AS unit
          FROM public.invoices i
          JOIN public.invoice_items ii ON ii.invoice_id = i.id
          JOIN public.products p ON p.id = ii.product_id
          WHERE i.customer_id = c.id
            AND i.season = public.current_season()
            AND i.deleted_at IS NULL
            AND COALESCE(i.invoice_type, 'invoice') NOT IN ('credit_memo', 'opening_balance')
            AND i.status IN ('posted', 'paid', 'overdue')
            -- Products only: service-fee / misc lines have no product_id and
            -- must not rank in "top products".
            AND ii.product_id IS NOT NULL
          GROUP BY ii.product_id, p.product_name,
            COALESCE(NULLIF(ii.unit_size, ''), NULLIF(ii.rate_unit, ''))
          ORDER BY SUM(ii.quantity) DESC, p.product_name,
            COALESCE(NULLIF(ii.unit_size, ''), NULLIF(ii.rate_unit, '')),
            ii.product_id
          LIMIT 10
        ) ranked_qty
      ), '[]'::jsonb),
      'acres_tier', jsonb_build_object(
        'total_acres', c.total_acres, 'corn_acres', c.corn_acres,
        'soybean_acres', c.soybean_acres, 'other_acres', c.other_acres,
        'assigned_tier', c.assigned_tier
      )
    )
    FROM public.customers c WHERE c.id = p_customer_id
  );
END;
$function$;
$create_card$;

  EXECUTE $create_summary$
CREATE OR REPLACE FUNCTION public.get_customer_purchase_summary(p_customer_id uuid, p_season text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS
$function$
DECLARE
  v_season integer := COALESCE(p_season::integer, public.current_season());
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = auth.uid()
      AND p.is_active
      AND (
        public.is_admin()
        OR (
          public.is_sales_rep()
          AND EXISTS (
            SELECT 1 FROM public.customers c
            WHERE c.id = p_customer_id
          )
        )
      )
  ) THEN
    RAISE EXCEPTION 'PURCHASE_INTELLIGENCE_ACCESS_DENIED';
  END IF;

  RETURN jsonb_build_object(
    'season', v_season::text,
    'total_invoiced_cents', COALESCE((
      SELECT SUM(i.total_amount_cents)::bigint
      FROM public.invoices i
      WHERE i.customer_id = p_customer_id
        AND i.season = v_season
        AND i.deleted_at IS NULL
        AND COALESCE(i.invoice_type, 'invoice') NOT IN ('credit_memo', 'opening_balance')
        AND i.status IN ('posted', 'paid', 'overdue')
    ), 0),
    'invoice_count', (
      SELECT COUNT(*)
      FROM public.invoices i
      WHERE i.customer_id = p_customer_id
        AND i.season = v_season
        AND i.deleted_at IS NULL
        AND COALESCE(i.invoice_type, 'invoice') NOT IN ('credit_memo', 'opening_balance')
        AND i.status IN ('posted', 'paid', 'overdue')
    ),
    'top_products', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'product_name', ranked.product_name,
        'total_qty', ranked.total_qty,
        'total_revenue_cents', ranked.total_revenue_cents
      ) ORDER BY ranked.total_revenue_cents DESC, ranked.product_name)
      FROM (
        SELECT
          p.product_name AS product_name,
          SUM(ii.quantity) AS total_qty,
          SUM(ii.extended_cents)::bigint AS total_revenue_cents
        FROM public.invoices i
        JOIN public.invoice_items ii ON ii.invoice_id = i.id
        JOIN public.products p ON p.id = ii.product_id
        WHERE i.customer_id = p_customer_id
          AND i.season = v_season
          AND i.deleted_at IS NULL
          AND COALESCE(i.invoice_type, 'invoice') NOT IN ('credit_memo', 'opening_balance')
          AND i.status IN ('posted', 'paid', 'overdue')
          -- Products only: service-fee / misc lines have no product_id and
          -- must not rank in "top products".
          AND ii.product_id IS NOT NULL
        GROUP BY ii.product_id, p.product_name
        ORDER BY SUM(ii.extended_cents) DESC, p.product_name
        LIMIT 10
      ) ranked
    ), '[]'::jsonb)
  );
END;
$function$;
$create_summary$;

  IF pg_temp.office_prep_card_fingerprint('public.get_customer_prep_card(uuid)') IS DISTINCT FROM 'c06e5c14f01e3b0ac98629c4ec451783' THEN
    RAISE EXCEPTION 'OFFICE_PREP_CARD_REVERSE_POSTFLIGHT: get_customer_prep_card is not exactly this file''s definition (body, owner, grants or settings differ)';
  END IF;
  IF pg_temp.office_prep_card_fingerprint('public.get_customer_purchase_summary(uuid,text)') IS DISTINCT FROM 'd54c7f67e35f8bcb66fc8bb01129ceb5' THEN
    RAISE EXCEPTION 'OFFICE_PREP_CARD_REVERSE_POSTFLIGHT: get_customer_purchase_summary is not exactly this file''s definition (body, owner, grants or settings differ)';
  END IF;
  -- Count the overloads again after the replacement, so an extra one created meanwhile and already committed is seen.
  IF (SELECT count(*) FROM pg_catalog.pg_proc WHERE pronamespace = 'public'::pg_catalog.regnamespace AND proname IN ('get_customer_prep_card', 'get_customer_purchase_summary')) <> 2 THEN
    RAISE EXCEPTION 'OFFICE_PREP_CARD_REVERSE_POSTFLIGHT: an extra overload of get_customer_prep_card or get_customer_purchase_summary exists in public';
  END IF;
  -- Leave the caller's lock_timeout as found (it is transaction-wide inside an explicit transaction).
  PERFORM pg_catalog.set_config('lock_timeout', v_lock_timeout, true);
END $apply$;
