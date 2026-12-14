-- WRITTEN 2026-12-10. STATUS: NOT APPLIED. Follow-up to M14 #3146 (20270420180000, merged to staging 10 Dec).
-- WHY (Mason's answers on #3146, 8 Dec):
--   1. Reps see a customer's statement and running balance only for their own customers (on the customer's commission
--      split). This replaces the 13 Oct "any customer's statement" rule for reps. Amount owed and year-end already follow
--      "own customers" (Q9, M14); prepay credits stay open to every rep (29 Nov rule).
--   2. The customer's own rep should be able to open the opening-balance invoice and record a payment on it, like their
--      other invoices. M14 left its salesman_id empty and created_by is the admin, so invoices_select hid it from them.
--   3. (Taha, 10 Dec) The Customer page summary bar's AR balance follows the same "own customers" rule (Q9).
--   The opening invoice keeps the rep it was recorded with when the customer is later reassigned, as every invoice
--   keeps its sale's rep (Taha, 10 Dec: "keep recorded rep").
-- WHAT:
--   1. get_customer_statement: a sales rep gets CUSTOMER_SCOPE_DENIED for a customer whose commission split doesn't name
--      them (the X8 check, verbatim from get_customer_ar_aging). Admin and Office unchanged. Nothing else in the body.
--   2. record_opening_balance: an owed opening balance takes the customer's rep on record (customers.assigned_sales_rep)
--      as its salesman_id while that rep is an active sales rep named in the customer's commission split, else none
--      (Taha, 10 Dec, option A: a rep on record off the split never sees the amount owed; the customer stays admin/Office
--      only). invoices_select (salesman_id = the rep) then lets them open it, list it in Record Payment and pay it
--      (allocate_payment checks the same rule). Nothing else in the body; the replay fingerprint is unchanged.
--   3. Backfill: an opening-balance invoice already recorded with no rep takes its customer's rep on record by the same
--      rule (none can exist unless M14 was applied and used before this). Customer and rep rows locked FOR SHARE first.
--   4. get_customer_summary: for a caller other than an active admin or Office (in practice a sales rep) not in the
--      customer's commission split, ar_balance_cents is null (as
--      get_customer_prep_card's open_ar_cents); order and delivery counts, tier and last activity unchanged. Admin and
--      Office unchanged. Nothing else in the body.
-- NOT CHANGED: the opening-balance guards (salesman_id is outside their column lists), commission (follows the
--   commission split and only chemical_sale/misc_charge), Gross Sales by salesman (reads orders), grants.
-- BASE BODIES md5 (prosrc, CR stripped): get_customer_statement 4d799d9044d949e6a2a1ea2763b4c6e7 (M8 20270405130000);
--   record_opening_balance 3533cd0da1107f187fd7d0210f21c7d7 (M14 20270420180000); get_customer_summary
--   2fbdbc205dc2fa04df5f804c0c8ef6b2 (20270416010000).
-- ROLLBACK: a reviewed forward migration re-emitting the three base bodies (the backfilled reps can stay or be cleared).
-- ORDERING: after 20270420180000 (M14) and 20270416010000; preflight pins the three bodies, the invoices read policy and the grants.
SET LOCAL lock_timeout = '5s';
CREATE TEMP TABLE m14_rep_scope_tx ON COMMIT DROP AS SELECT pg_current_xact_id()::text AS transaction_id;
DO $tx$
BEGIN
  IF to_regclass('pg_temp.m14_rep_scope_tx') IS NULL
     OR (SELECT transaction_id FROM pg_temp.m14_rep_scope_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'M14_REP_SCOPE_NOT_IN_TRANSACTION';
  END IF;
END;
$tx$;

DO $preflight$
DECLARE v_bad text; v_policy text;
BEGIN
  IF (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = to_regprocedure('public.get_customer_statement(uuid,date,date)')) = 'd1618a04919c5240c1c52f9810276a89'
     AND (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = to_regprocedure('public.record_opening_balance(uuid,text,bigint,date,date,text,text,boolean)')) = 'be889cf87f381a1aad2e3696a302714c'
     AND (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = to_regprocedure('public.get_customer_summary(uuid)')) = '41c96ff737854671f87875d8dad12875' THEN
    RAISE EXCEPTION 'M14_REP_SCOPE_PREFLIGHT: already applied';
  END IF;
  SELECT string_agg(f.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public.get_customer_statement(uuid,date,date)', '4d799d9044d949e6a2a1ea2763b4c6e7'),
      ('public.record_opening_balance(uuid,text,bigint,date,date,text,text,boolean)', '3533cd0da1107f187fd7d0210f21c7d7'),
      ('public.get_customer_summary(uuid)', '2fbdbc205dc2fa04df5f804c0c8ef6b2')) AS f(sig, md5)
   WHERE to_regprocedure(f.sig) IS NULL
      OR (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = to_regprocedure(f.sig)) IS DISTINCT FROM f.md5;
  IF v_bad IS NOT NULL THEN RAISE EXCEPTION 'M14_REP_SCOPE_PREFLIGHT: drifted: %', v_bad; END IF;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
       AND proname IN ('get_customer_statement', 'record_opening_balance', 'get_customer_summary')) <> 3 THEN
    RAISE EXCEPTION 'M14_REP_SCOPE_PREFLIGHT: an unexpected overload of a replaced function exists';
  END IF;
  -- The rep's access to the opening invoice rests on the invoices read rule (M8), exactly.
  SELECT string_agg(policyname || ':' || permissive || ':' || cmd || ':' || roles::text || ':' || COALESCE(qual, ''), '|' ORDER BY policyname)
    INTO v_policy
    FROM pg_policies WHERE schemaname = 'public' AND tablename = 'invoices' AND cmd IN ('SELECT', 'ALL');
  IF v_policy IS DISTINCT FROM 'invoices_select:PERMISSIVE:SELECT:{public}:(is_admin() OR is_office() OR (created_by = ( SELECT auth.uid() AS uid)) OR (salesman_id = ( SELECT auth.uid() AS uid)))' THEN
    RAISE EXCEPTION 'M14_REP_SCOPE_PREFLIGHT: the invoices read policy is not the reviewed one (M8): %', v_policy;
  END IF;
END;
$preflight$;

-- 1. The statement: a rep reads an own customer's only ------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_customer_statement(p_customer_id uuid, p_start_date date DEFAULT ((((now() AT TIME ZONE 'America/Chicago'::text))::date - '90 days'::interval))::date, p_end_date date DEFAULT ((now() AT TIME ZONE 'America/Chicago'::text))::date)
 RETURNS TABLE(transaction_date date, transaction_type text, reference_number text, description text, amount_cents bigint, running_balance bigint)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_actor_role text;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'AUTH_REQUIRED';
  END IF;

  SELECT role
    INTO v_actor_role
    FROM public.profiles
   WHERE id = v_actor
     AND is_active = true;

  IF v_actor_role IS DISTINCT FROM 'sales_rep'
     AND v_actor_role IS DISTINCT FROM 'admin'
     AND v_actor_role IS DISTINCT FROM 'office' THEN
    RAISE EXCEPTION 'INSUFFICIENT_ROLE';
  END IF;

  -- A rep reads the statement and running balance of an own customer only: one whose commission split names them
  -- (Mason, #3146, 8 Dec; replaces the 13 Oct "any customer's statement" rule). The X8 check of get_customer_ar_aging.
  IF v_actor_role = 'sales_rep' AND NOT EXISTS (
    SELECT 1
      FROM public.customers c
     CROSS JOIN LATERAL jsonb_array_elements(
             CASE WHEN jsonb_typeof(c.default_commission_split -> 'splits') = 'array'
                  THEN c.default_commission_split -> 'splits' ELSE '[]'::jsonb END) AS s(elem)
     WHERE c.id = p_customer_id
       AND jsonb_typeof(s.elem) = 'object'
       AND lower(btrim(s.elem ->> 'recipient_user_id')) = v_actor::text
  ) THEN
    RAISE EXCEPTION 'CUSTOMER_SCOPE_DENIED';
  END IF;

  RETURN QUERY
  SELECT *
    FROM public._get_customer_statement_scoped_impl(
      p_customer_id,
      p_start_date,
      p_end_date
    );
END;
$function$;

-- 2. The writer: an owed opening balance carries the customer's rep on record ------------------------------------------
CREATE OR REPLACE FUNCTION public.record_opening_balance(
  p_customer_id uuid,
  p_kind text,
  p_amount_cents bigint,
  p_as_of date,
  p_due_date date DEFAULT NULL::date,
  p_note text DEFAULT NULL::text,
  p_idempotency_key text DEFAULT NULL::text,
  p_allow_duplicate boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_actor       uuid := auth.uid();
  v_today       date := (now() AT TIME ZONE 'America/Chicago')::date;
  v_note        text := NULLIF(regexp_replace(p_note, '^\s+|\s+$', '', 'g'), '');
  v_fingerprint text;
  v_replay      jsonb;
  v_farm        text;
  v_rep         uuid;
  v_label       text;
  v_invoice_id  uuid;
  v_number      text;
  v_credit_id   uuid;
  v_result      jsonb;
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  -- FOR SHARE holds off a deactivation or demotion until this call commits.
  PERFORM 1 FROM public.profiles WHERE id = v_actor AND is_active = true AND role = 'admin' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'INSUFFICIENT_ROLE: only an active admin can record an opening balance'; END IF;
  IF p_idempotency_key IS NULL OR p_idempotency_key !~ '\S' THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED: record_opening_balance requires p_idempotency_key';
  END IF;

  v_fingerprint := public._replay_fingerprint_20261015(jsonb_build_object(
    'actor_id', v_actor, 'customer_id', p_customer_id, 'kind', p_kind, 'amount_cents', p_amount_cents,
    'as_of', p_as_of, 'due_date', p_due_date, 'note', v_note, 'allow_duplicate', COALESCE(p_allow_duplicate, false)));
  v_replay := public.check_idempotency_intent(p_idempotency_key, 'record_opening_balance', v_actor, v_fingerprint);
  IF v_replay IS NOT NULL THEN
    IF jsonb_typeof(v_replay -> 'result') IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'IDEMPOTENCY_RESULT_INVALID'; END IF;
    -- The earlier save under this key was voided or deleted since: never report it as recorded now (Sol r5).
    IF EXISTS (SELECT 1 FROM public.invoices i WHERE i.id = (v_replay -> 'result' ->> 'invoice_id')::uuid
                AND (i.status = 'voided' OR i.deleted_at IS NOT NULL))
       OR EXISTS (SELECT 1 FROM public.prepay_credits pc WHERE pc.id = (v_replay -> 'result' ->> 'prepay_credit_id')::uuid
                   AND pc.original_amount_cents = 0) THEN
      RAISE EXCEPTION 'OPENING_BALANCE_REPLAY_VOIDED: the earlier save of this entry was voided or deleted since; nothing new was saved';
    END IF;
    RETURN v_replay -> 'result';
  END IF;

  IF p_customer_id IS NULL THEN RAISE EXCEPTION 'CUSTOMER_REQUIRED: choose the customer'; END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('owed', 'credit') THEN
    RAISE EXCEPTION 'BAD_VALUE: the opening balance is either owed or credit';
  END IF;
  IF p_amount_cents IS NULL OR p_amount_cents <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT: enter an amount above $0.00';
  END IF;
  IF p_amount_cents > 100000000000 THEN RAISE EXCEPTION 'INVALID_AMOUNT: the amount is too large'; END IF;
  IF p_as_of IS NULL OR NOT isfinite(p_as_of) THEN RAISE EXCEPTION 'BAD_VALUE: the as-of date must be a real date'; END IF;
  IF p_as_of < DATE '2000-01-01' OR (p_due_date IS NOT NULL AND p_due_date < DATE '2000-01-01') THEN
    RAISE EXCEPTION 'BAD_VALUE: dates before 01/01/2000 are not accepted';
  END IF;
  IF p_as_of > v_today THEN
    RAISE EXCEPTION 'AS_OF_IN_FUTURE: as-of date % is after today (%) in Central time', p_as_of, v_today;
  END IF;
  -- An opening credit is dated in the current month (Taha 6 Dec): its record date, Month-End month and prepay history
  -- agree, and the normal closed-month lock covers deleting it.
  IF p_kind = 'credit' AND date_trunc('month', p_as_of) <> date_trunc('month', v_today::timestamp) THEN
    RAISE EXCEPTION 'BAD_VALUE: an opening credit is dated in the current month';
  END IF;
  IF p_due_date IS NOT NULL AND (p_kind = 'credit' OR NOT isfinite(p_due_date)) THEN
    RAISE EXCEPTION 'BAD_VALUE: a due date is only for an amount owed, and must be a real date';
  END IF;
  IF length(v_note) > 2000 THEN RAISE EXCEPTION 'BAD_VALUE: the note is at most 2000 characters'; END IF;

  -- The month first (M7 lock order), then the customer.
  PERFORM public.check_period_open(p_as_of);
  SELECT c.farm_name, c.assigned_sales_rep INTO v_farm, v_rep FROM public.customers c WHERE c.id = p_customer_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'CUSTOMER_NOT_FOUND: %', p_customer_id; END IF;
  -- One entry per balance (Taha 5–6 Dec): the same kind, amount and as-of date as an active entry of this customer is
  -- refused unless the admin confirmed a second one. Checked under the customer lock above, so two admins entering the
  -- same balance at once see each other.
  IF NOT COALESCE(p_allow_duplicate, false) AND EXISTS (
       SELECT 1 FROM public.financial_audit_log f
         LEFT JOIN public.invoices i ON i.id = (f.new_values ->> 'invoice_id')::uuid
         LEFT JOIN public.prepay_credits pc ON pc.id = (f.new_values -> 'credit_ids' ->> 0)::uuid
        WHERE f.operation_type = 'opening_balance_recorded' AND f.entity_type = 'customer' AND f.entity_id = p_customer_id
          AND f.new_values ->> 'kind' = p_kind AND (f.new_values ->> 'amount_cents')::bigint = p_amount_cents
          AND (f.new_values ->> 'as_of')::date = p_as_of
          AND CASE WHEN p_kind = 'owed' THEN COALESCE(i.status <> 'voided' AND i.deleted_at IS NULL, false)
                   ELSE COALESCE(pc.original_amount_cents > 0, false) END) THEN
    RAISE EXCEPTION 'OPENING_BALANCE_DUPLICATE: this customer already has an opening balance of $% % as of %; confirm it is a second one to record it',
      round(p_amount_cents / 100.0, 2), CASE WHEN p_kind = 'owed' THEN 'owed' ELSE 'in credit' END, to_char(p_as_of, 'MM/DD/YYYY');
  END IF;
  v_label := 'Opening balance from Chem Man (as of ' || to_char(p_as_of, 'MM/DD/YYYY') || ')' || COALESCE(' · ' || v_note, '');

  IF p_kind = 'owed' THEN
    -- The customer's own rep (its rep on record, while an active sales rep AND named in its commission split) is the
    -- invoice's rep, so they open it and take a payment on it as on their other invoices (invoices_select reads
    -- salesman_id; Mason, #3146, 8 Dec). A rep on record off the split gets none, so they never see an amount owed on a
    -- customer that isn't theirs (Taha, 10 Dec, option A). The split is read under the customer lock above.
    -- FOR SHARE holds off that rep's deactivation or demotion until this call commits (Luna r1).
    IF NOT EXISTS (SELECT 1 FROM public.customers c WHERE c.id = p_customer_id AND EXISTS (
                     SELECT 1 FROM jsonb_array_elements(
                              CASE WHEN jsonb_typeof(c.default_commission_split -> 'splits') = 'array'
                                   THEN c.default_commission_split -> 'splits' ELSE '[]'::jsonb END) AS s(elem)
                      WHERE jsonb_typeof(s.elem) = 'object' AND lower(btrim(s.elem ->> 'recipient_user_id')) = v_rep::text)) THEN
      v_rep := NULL;
    END IF;
    PERFORM 1 FROM public.profiles p WHERE p.id = v_rep AND p.role = 'sales_rep' AND p.is_active FOR SHARE;
    IF NOT FOUND THEN v_rep := NULL; END IF;
    -- Insert as a draft (enforce_invoice_draft_on_insert), one charge line, then the real post.
    PERFORM set_config('crx.m14_opening_balance_insert', p_customer_id::text, true);
    INSERT INTO public.invoices (customer_id, invoice_type, status, season, invoice_date, due_date, due_date_is_custom,
                                 header_notes, total_amount_cents, created_by, salesman_id)
    VALUES (p_customer_id, 'opening_balance', 'draft', public.compute_season(p_as_of), p_as_of,
            COALESCE(p_due_date, p_as_of), true, v_label, p_amount_cents, v_actor, v_rep)
    RETURNING id INTO v_invoice_id;
    PERFORM set_config('crx.m14_opening_balance_insert', '', true);
    INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price_cents, extended_cents, cost_cents,
                                      sort_order, notes, charge_type)
    VALUES (v_invoice_id, 'Opening balance', 1, p_amount_cents, p_amount_cents, 0, 0, v_label, 'other');
    PERFORM public.post_invoice(v_invoice_id, public._invoice_post_version(v_invoice_id),
                                'record_opening_balance:' || p_idempotency_key);
    SELECT invoice_number INTO v_number FROM public.invoices WHERE id = v_invoice_id AND status IN ('posted', 'overdue');
    IF NOT FOUND THEN RAISE EXCEPTION 'OPENING_BALANCE_NOT_POSTED: the opening balance did not post; nothing was saved'; END IF;
  ELSE
    PERFORM set_config('crx.m14_opening_balance_insert', p_customer_id::text, true);
    INSERT INTO public.prepay_credits (customer_id, original_amount_cents, balance_cents, season, payment_method,
                                       source_type, bucket_label, notes, created_by, created_at)
    VALUES (p_customer_id, p_amount_cents, p_amount_cents, public.compute_season(p_as_of), 'opening_balance',
            'opening_balance', 'Opening balance', v_label, v_actor,
            -- Recorded when entered (as-of reads see it from then); Month-End counts it in its as-of month from the audit row.
            now())
    RETURNING id INTO v_credit_id;
    PERFORM set_config('crx.m14_opening_balance_insert', '', true);
    UPDATE public.customers
       SET prepay_balance_cents = COALESCE(prepay_balance_cents, 0) + p_amount_cents, updated_at = now()
     WHERE id = p_customer_id;
  END IF;

  INSERT INTO public.financial_audit_log (
    operation_type, entity_type, entity_id, actor_user_id, actor_role, new_values, total_impact_cents, description)
  VALUES (
    'opening_balance_recorded', 'customer', p_customer_id, v_actor, 'admin',
    jsonb_build_object('kind', p_kind, 'amount_cents', p_amount_cents, 'as_of', p_as_of, 'due_date', COALESCE(p_due_date, CASE WHEN p_kind = 'owed' THEN p_as_of END),
                       'note', v_note, 'invoice_id', v_invoice_id,
                       'credit_ids', CASE WHEN v_credit_id IS NOT NULL THEN jsonb_build_array(v_credit_id::text) END),
    CASE WHEN p_kind = 'owed' THEN p_amount_cents ELSE -p_amount_cents END,
    'Opening balance $' || round(p_amount_cents / 100.0, 2) || CASE WHEN p_kind = 'owed' THEN ' owed by ' ELSE ' in credit for ' END
      || COALESCE(v_farm, 'customer') || COALESCE(' (' || v_number || ')', ''));

  v_result := jsonb_build_object(
    'kind', p_kind, 'customer_id', p_customer_id, 'amount_cents', p_amount_cents, 'as_of', p_as_of,
    'invoice_id', v_invoice_id, 'invoice_number', v_number, 'prepay_credit_id', v_credit_id,
    'prepay_balance_cents', (SELECT prepay_balance_cents FROM public.customers WHERE id = p_customer_id));
  PERFORM public.save_idempotency(p_idempotency_key, 'record_opening_balance', v_result);
  PERFORM public._bind_replay_receipt_20261015(p_idempotency_key, 'record_opening_balance', v_fingerprint);
  RETURN v_result;
END;
$function$;

-- 2b. The Customer page summary bar: a rep's AR balance on an own customer only ------------------------------------------
CREATE OR REPLACE FUNCTION public.get_customer_summary(p_customer_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_result jsonb;
  v_ar_balance bigint;
  v_order_count int;
  v_delivery_count int;
  v_credit_tier int;
  v_last_activity timestamptz;
  v_season_start date;
  v_season_end date;
BEGIN
  -- Office staff only (active admin or sales rep); every other account is refused (row 11.4).
  PERFORM public.require_admin_sales_rep_or_office();
  IF extract(month FROM (now() AT TIME ZONE 'America/Chicago')::date) >= 10 THEN
    v_season_start := make_date(extract(year FROM (now() AT TIME ZONE 'America/Chicago')::date)::int, 10, 1);
    v_season_end := make_date(extract(year FROM (now() AT TIME ZONE 'America/Chicago')::date)::int + 1, 9, 30);
  ELSE
    v_season_start := make_date(extract(year FROM (now() AT TIME ZONE 'America/Chicago')::date)::int - 1, 10, 1);
    v_season_end := make_date(extract(year FROM (now() AT TIME ZONE 'America/Chicago')::date)::int, 9, 30);
  END IF;

  -- M14 follow-up (Mason, #51 Q9; Taha 10 Dec): a sales rep sees amount owed only on an own customer (a recipient in
  -- its commission split, the X8 check of get_customer_ar_aging); null for another's, as get_customer_prep_card does.
  -- The other figures stay open to every rep.
  -- One statement, one snapshot: the split check and the sum can't straddle a split change.
  SELECT CASE
           -- Fails closed: anyone but an active admin or Office is held to the split, so a role change between the gate
           -- above and this read can't open the unrestricted branch (Sol r3).
           WHEN NOT EXISTS (SELECT 1 FROM public.profiles pr
                             WHERE pr.id = auth.uid() AND pr.role IN ('admin', 'office') AND pr.is_active)
            AND NOT EXISTS (
              SELECT 1
                FROM public.customers c
               CROSS JOIN LATERAL jsonb_array_elements(
                       CASE WHEN jsonb_typeof(c.default_commission_split -> 'splits') = 'array'
                            THEN c.default_commission_split -> 'splits' ELSE '[]'::jsonb END) AS s(elem)
               WHERE c.id = p_customer_id
                 AND jsonb_typeof(s.elem) = 'object'
                 AND lower(btrim(s.elem ->> 'recipient_user_id')) = auth.uid()::text) THEN NULL
           ELSE COALESCE((SELECT sum(balance_cents)
                            FROM invoices
                           WHERE customer_id = p_customer_id
                             AND status IN ('posted', 'overdue')), 0)
         END
  INTO v_ar_balance;

  SELECT count(*)
  INTO v_order_count
  FROM orders
  WHERE customer_id = p_customer_id
    AND order_date >= v_season_start
    AND order_date <= v_season_end
    AND status NOT IN ('cancelled', 'voided');

  SELECT count(*)
  INTO v_delivery_count
  FROM deliveries
  WHERE customer_id = p_customer_id
    AND status = 'completed'
    AND (completed_at AT TIME ZONE 'America/Chicago')::date >= v_season_start
    AND (completed_at AT TIME ZONE 'America/Chicago')::date <= v_season_end;

  SELECT assigned_tier
  INTO v_credit_tier
  FROM customers
  WHERE id = p_customer_id;

  SELECT max(created_at)
  INTO v_last_activity
  FROM activity_feed
  WHERE customer_id = p_customer_id AND NOT public._activity_row_hidden_from_caller(event_type, related_entity_type);

  v_result := jsonb_build_object(
    'ar_balance_cents', v_ar_balance,
    'order_count', v_order_count,
    'delivery_count', v_delivery_count,
    'credit_tier', v_credit_tier,
    'last_activity', v_last_activity
  );

  RETURN v_result;
END;
$function$;

-- 3. Backfill: opening balances already recorded with no rep take the customer's rep on record, on its split (same rule)
-- The customers and their reps are locked FOR SHARE first, so a reassignment, deactivation or demotion running alongside
-- waits for this commit and the rep named is the one on record now (Luna r1, r2).
WITH reps AS (
  SELECT c.id AS customer_id, c.assigned_sales_rep AS rep_id
    FROM public.customers c
    JOIN public.profiles p ON p.id = c.assigned_sales_rep
   WHERE p.role = 'sales_rep' AND p.is_active
     AND EXISTS (
       SELECT 1 FROM jsonb_array_elements(
                CASE WHEN jsonb_typeof(c.default_commission_split -> 'splits') = 'array'
                     THEN c.default_commission_split -> 'splits' ELSE '[]'::jsonb END) AS s(elem)
        WHERE jsonb_typeof(s.elem) = 'object' AND lower(btrim(s.elem ->> 'recipient_user_id')) = c.assigned_sales_rep::text)
     AND EXISTS (SELECT 1 FROM public.invoices i
                  WHERE i.customer_id = c.id AND i.invoice_type = 'opening_balance' AND i.salesman_id IS NULL)
     FOR SHARE OF c, p)
-- A closed month's invoice is left as it is: the M7 lock refuses a salesman_id change there (Sol r3); admin or Office
-- collects it.
UPDATE public.invoices i
   SET salesman_id = r.rep_id
  FROM reps r
 WHERE i.customer_id = r.customer_id
   AND i.invoice_type = 'opening_balance'
   AND i.salesman_id IS NULL
   AND NOT EXISTS (SELECT 1 FROM public.accounting_periods ap
                    WHERE ap.status = 'closed' AND i.invoice_date BETWEEN ap.period_start AND ap.period_end);

DO $postflight$
DECLARE v_bad text;
BEGIN
  SELECT string_agg(f.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public.get_customer_statement(uuid,date,date)', 'd1618a04919c5240c1c52f9810276a89'),
      ('public.record_opening_balance(uuid,text,bigint,date,date,text,text,boolean)', 'be889cf87f381a1aad2e3696a302714c'),
      ('public.get_customer_summary(uuid)', '41c96ff737854671f87875d8dad12875')) AS f(sig, md5)
   WHERE (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = to_regprocedure(f.sig)) IS DISTINCT FROM f.md5
      OR (SELECT NOT prosecdef OR proowner <> 'postgres'::regrole OR proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
            FROM pg_proc WHERE oid = to_regprocedure(f.sig))
      OR (SELECT array_agg(g.who ORDER BY g.who) FROM (
            SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END AS who
              FROM pg_proc p, aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
             WHERE p.oid = to_regprocedure(f.sig) AND a.privilege_type = 'EXECUTE') g)
         IS DISTINCT FROM ARRAY['authenticated', 'postgres', 'service_role']::text[];
  IF v_bad IS NOT NULL THEN RAISE EXCEPTION 'M14_REP_SCOPE_POSTFLIGHT: body, security or grants not as reviewed: %', v_bad; END IF;
  IF EXISTS (SELECT 1 FROM public.invoices i JOIN public.customers c ON c.id = i.customer_id
               JOIN public.profiles p ON p.id = c.assigned_sales_rep AND p.role = 'sales_rep' AND p.is_active
              WHERE i.invoice_type = 'opening_balance' AND i.salesman_id IS NULL
                AND NOT EXISTS (SELECT 1 FROM public.accounting_periods ap
                                 WHERE ap.status = 'closed' AND i.invoice_date BETWEEN ap.period_start AND ap.period_end)
                AND EXISTS (
                  SELECT 1 FROM jsonb_array_elements(
                           CASE WHEN jsonb_typeof(c.default_commission_split -> 'splits') = 'array'
                                THEN c.default_commission_split -> 'splits' ELSE '[]'::jsonb END) AS s(elem)
                   WHERE jsonb_typeof(s.elem) = 'object' AND lower(btrim(s.elem ->> 'recipient_user_id')) = c.assigned_sales_rep::text)) THEN
    RAISE EXCEPTION 'M14_REP_SCOPE_POSTFLIGHT: an opening balance whose rep on record is on the split still has no salesman';
  END IF;
END;
$postflight$;
