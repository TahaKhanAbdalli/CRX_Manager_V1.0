-- WRITTEN 2026-12-04, REBUILT 2026-12-08 on staging after #3204 (Mason review of #3146). STATUS: NOT APPLIED.
-- WHY (M14, Mason 4 Nov): each customer's Chem Man balance is carried into CRX on switch day. It shows on statements
--   and aging, and is left out of sales on Month-End, the close receipt and the P&L, so December sales are not
--   overstated. A credit balance becomes prepay credit. No Chem Man import. Plan: vault Plans/2026-12-03 M14 opening
--   balances plan.md (Taha OK 3 Dec); design approved 3 Dec (canvas page m14).
-- WHAT:
--   1. invoices.invoice_type gains 'opening_balance'; financial_audit_log gains 'opening_balance_recorded'.
--   2. record_opening_balance(customer, 'owed' | 'credit', cents, as_of, due_date, note, key): active admin only, keyed
--      replay, as-of date in an open month (check_period_open) and not after today (Chicago).
--      owed: a draft opening-balance invoice with one charge line "Opening balance" (type other, qty 1, no cost), then
--        posted through post_invoice itself, so numbering, the invoice_posted audit row (as-of aging and statements
--        read it) and every posting check are the ones every invoice gets. Due date = the one typed, else the as-of date.
--      credit: one prepay credit, source_type and payment_method 'opening_balance', label "Opening balance", dated on
--        its as-of day; customers.prepay_balance_cents rises by the amount.
--      Either way one financial_audit_log row 'opening_balance_recorded' (credit_ids for a credit, invoice_id for owed).
--   3. Guard triggers: an opening-balance invoice is only created by (2); it never changes type, never goes back to
--      draft or unposted (unpost refused), and its amount and lines never change once posted. An opening credit's
--      amount can't be edited (deleting an unused one still works). Payments, prepay, write-off and
--      void (open month) work as on any invoice.
--   4. Re-emits (pinned bodies, md5 below): _month_close_figures_20270208 (invoices.* and close_receipt.* skip the type;
--      new figure opening_balances {owed_count, owed_cents, credit_count, credit_cents}); _get_bottom_line_pnl_cost_impl_20261019
--      (revenue and cost skip the type); _m9_check_records_20270225 (an opening-balance credit proven by exactly one
--      creation entry is a known source, so refunds, returned checks and the balance check keep working for its customer).
--   5. Finance charges (Mason, #3146, 7 Dec): _generate_finance_charges_idem_impl_20260721 and preview_finance_charges
--      skip the type as they skip misc_charge (no interest on carried-over balances yet).
--   6. Rep scope (Mason, #51 Q9, 7 Dec): a sales rep sees amount owed and year-end totals only for an own customer (on
--      its commission split): get_customer_year_end_summary refuses another's (CUSTOMER_SCOPE_DENIED);
--      get_customer_prep_card returns open_ar_cents null for another's. Prepay stays open to every rep (29 Nov rule).
--   7. Year-end summary adds up: total_invoiced_cents and invoice_count are sales; the new opening_balance_cents is the
--      carried-over figure; paid, prepay applied and outstanding include it; prior_season gives its opening balance on its own and a season
--      holding only one is no prior season.
--      Rebuilt on the 20270419190100 (#1933, per-unit usage) body.
-- NOT CHANGED: aging, statements, Record Payment, prepay apply, commission (types chemical_sale/misc_charge), sales tax,
--   standing discount, early-pay, payments received (a credit counts only when source_type = 'check').
-- BASE BODIES md5 (CR stripped): _month_close_figures_20270208 dff3bd085b807abb8ca2f8a0d8b3de48; _get_bottom_line_pnl_cost_impl_20261019
--   a96d82a6d5465535f33a28be6820b1b8; _m9_check_records_20270225 88c82a589b07b0bf273f2c816ba7f984.
-- ROLLBACK: proof-only scripts/smoke/opening-balances-reverse.sql; use a reviewed forward migration for production recovery.
-- ORDERING: after 20270301180000 (M9), 20270405130000 (M8) and 20270419190100 (#1933); preflight pins the reviewed bodies and constraints.
SET LOCAL lock_timeout = '5s';
CREATE TEMP TABLE m14_opening_balances_tx ON COMMIT DROP AS SELECT pg_current_xact_id()::text AS transaction_id;
DO $tx$
BEGIN
  IF to_regclass('pg_temp.m14_opening_balances_tx') IS NULL
     OR (SELECT transaction_id FROM pg_temp.m14_opening_balances_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'M14_NOT_IN_TRANSACTION';
  END IF;
END;
$tx$;

DO $preflight$
DECLARE v_bad text;
BEGIN
  IF to_regprocedure('public.record_opening_balance(uuid,text,bigint,date,date,text,text,boolean)') IS NOT NULL THEN
    RAISE EXCEPTION 'M14_PREFLIGHT: already applied';
  END IF;
  SELECT string_agg(f.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public._month_close_figures_20270208(date,date)', 'dff3bd085b807abb8ca2f8a0d8b3de48'),
      ('public._get_bottom_line_pnl_cost_impl_20261019(date,date)', 'a96d82a6d5465535f33a28be6820b1b8'),
      ('public._m9_check_records_20270225(uuid,uuid,uuid[],uuid[],uuid[],bigint)', '88c82a589b07b0bf273f2c816ba7f984')) AS f(sig, md5)
   WHERE to_regprocedure(f.sig) IS NULL
      OR (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = to_regprocedure(f.sig)) IS DISTINCT FROM f.md5;
  IF v_bad IS NOT NULL THEN RAISE EXCEPTION 'M14_PREFLIGHT: drifted: %', v_bad; END IF;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
       AND proname IN ('_month_close_figures_20270208', '_get_bottom_line_pnl_cost_impl_20261019', '_m9_check_records_20270225', 'record_opening_balance')) <> 3 THEN
    RAISE EXCEPTION 'M14_PREFLIGHT: an unexpected overload of a replaced or new function exists';
  END IF;
  SELECT string_agg(f.name, ', ') INTO v_bad
    FROM (VALUES
      ('get_customer_purchase_summary', '85bdf60843766b144c03422db18c90e4'),
      ('get_rep_customer_purchase_flags', 'b5fccaabaf172c5df7a9715173d22e46'),
      ('get_call_list_prepay_prospects', 'b0123ae8181da251b70eccd8a434d4fa'),
      ('get_customer_prep_card', '8c19b64a3d0b1736259aee8384e16ca4'),
      ('get_customer_year_end_summary', '7a70512641c3a120aaeb9dcfb43341eb'),
      ('_generate_finance_charges_idem_impl_20260721', '49496e51d0d3ee07e57f3afdc7c033ff'),
      ('preview_finance_charges', '5e4a719fc211ab5567fe20013913ea84')) AS f(name, md5)
   WHERE (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = f.name) <> 1
      OR (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = f.name) IS DISTINCT FROM f.md5;
  IF v_bad IS NOT NULL THEN RAISE EXCEPTION 'M14_PREFLIGHT: re-emitted read or finance-charge body drifted: %', v_bad; END IF;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'get_customer_opening_balances') THEN
    RAISE EXCEPTION 'M14_PREFLIGHT: get_customer_opening_balances exists';
  END IF;
  IF (SELECT md5(pg_get_constraintdef(oid)) FROM pg_constraint WHERE conname = 'invoices_invoice_type_check' AND conrelid = 'public.invoices'::regclass)
       IS DISTINCT FROM 'd8ba2cd2a035c0cfd68ec20f6fdab95e'
     OR (SELECT md5(pg_get_constraintdef(oid)) FROM pg_constraint WHERE conname = 'financial_audit_log_operation_type_check' AND conrelid = 'public.financial_audit_log'::regclass)
       IS DISTINCT FROM '7ff1ec1491e3652862b2d9032a830ba5' THEN
    RAISE EXCEPTION 'M14_PREFLIGHT: invoices_invoice_type_check or financial_audit_log_operation_type_check drifted';
  END IF;
  IF EXISTS (SELECT 1 FROM public.invoices WHERE invoice_type = 'opening_balance')
     OR EXISTS (SELECT 1 FROM public.prepay_credits WHERE source_type = 'opening_balance') THEN
    RAISE EXCEPTION 'M14_PREFLIGHT: opening-balance rows already exist';
  END IF;
END;
$preflight$;

-- 1. The new invoice type and audit operation ---------------------------------------------------------------------------
ALTER TABLE public.invoices DROP CONSTRAINT invoices_invoice_type_check;
ALTER TABLE public.invoices ADD CONSTRAINT invoices_invoice_type_check
  CHECK (invoice_type = ANY (ARRAY['chemical_sale'::text, 'field_application'::text, 'misc_charge'::text, 'credit_memo'::text, 'opening_balance'::text]));
ALTER TABLE public.financial_audit_log DROP CONSTRAINT financial_audit_log_operation_type_check;
ALTER TABLE public.financial_audit_log ADD CONSTRAINT financial_audit_log_operation_type_check
  CHECK ((operation_type = ANY (ARRAY['invoice_created'::text, 'invoice_posted'::text, 'invoice_unposted'::text, 'invoice_voided'::text, 'invoice_cancelled'::text, 'invoice_updated'::text, 'invoice_deleted'::text, 'invoice_marked_overdue'::text, 'payment_recorded'::text, 'payment_allocation'::text, 'payment_voided'::text, 'payment_allocated'::text, 'split_modified'::text, 'split_invoices_generated'::text, 'prepay_created'::text, 'prepay_applied'::text, 'prepay_credit_created'::text, 'prepay_batch_applied'::text, 'prepay_edited'::text, 'prepay_deleted'::text, 'prepay_reconciliation'::text, 'batch_prepay_apply'::text, 'write_off_recorded'::text, 'write_off_reversed'::text, 'write_off_applied'::text, 'finance_charge'::text, 'finance_charge_generated'::text, 'finance_charge_voided'::text, 'credit_memo_created'::text, 'credit_memo_applied'::text, 'credit_memo_unapplied'::text, 'return_created'::text, 'return_approved'::text, 'return_received'::text, 'return_credit_issued'::text, 'order_created'::text, 'order_updated'::text, 'order_voided'::text, 'order_cancelled'::text, 'order_restored'::text, 'delivery_created'::text, 'delivery_updated'::text, 'delivery_cancelled'::text, 'delivery_voided'::text, 'delivery_restored'::text, 'quote_converted'::text, 'blend_ticket_linked'::text, 'blend_ticket_unlinked'::text, 'commission_payment_created'::text, 'commission_payment_posted'::text, 'commission_payment_voided'::text, 'batch_post'::text, 'batch_void'::text, 'batch_payment'::text, 'period_reopened'::text, 'quote_status_reverted'::text, 'blend_ticket_approval_reversed'::text, 'cycle_count_completed'::text, 'vendor_bill_created'::text, 'vendor_bill_voided'::text, 'vendor_bill_updated'::text, 'vendor_payment_recorded'::text, 'vendor_payment_voided'::text, 'rup_sales_voided'::text, 'receiving_reversed'::text, 'payment_deleted'::text, 'allocation_set_deleted'::text, 'prepay_refunded_outside'::text, 'payment_returned'::text, 'opening_balance_recorded'::text])));

-- 2. The guard: only record_opening_balance creates one; it never goes back to draft; its lines never change -------------
CREATE FUNCTION public._guard_opening_balance_invoice_20270416()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.invoice_type = 'opening_balance' AND OLD.status NOT IN ('draft', 'unposted') THEN
      RAISE EXCEPTION 'OPENING_BALANCE_LOCKED: an opening balance can''t be deleted. Void it in an open month, or write it off.';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- Only record_opening_balance creates one: it runs as its owner (postgres) and marks the customer for this insert.
    IF NEW.invoice_type = 'opening_balance'
       AND (current_user <> 'postgres'
            OR current_setting('crx.m14_opening_balance_insert', true) IS DISTINCT FROM NEW.customer_id::text) THEN
      RAISE EXCEPTION 'OPENING_BALANCE_RECORD_ONLY: an opening balance is entered with Opening balance on the customer''s Financials';
    END IF;
    RETURN NEW;
  END IF;
  IF (OLD.invoice_type IS NOT DISTINCT FROM 'opening_balance') <> (NEW.invoice_type IS NOT DISTINCT FROM 'opening_balance') THEN
    RAISE EXCEPTION 'OPENING_BALANCE_TYPE_LOCKED: an invoice cannot become, or stop being, an opening balance';
  END IF;
  -- Posted (or later): never back to draft or unposted; its customer, date, season, posting stamp, amount and cost (none) are the ones entered and it is
  -- never deleted (void_invoice zeroes the total in the one update that voids it).
  IF OLD.invoice_type = 'opening_balance' AND OLD.status NOT IN ('draft', 'unposted')
     AND (NEW.status IN ('draft', 'unposted')
          OR NEW.customer_id IS DISTINCT FROM OLD.customer_id
          OR NEW.invoice_date IS DISTINCT FROM OLD.invoice_date
          OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at
          OR NEW.due_date IS DISTINCT FROM OLD.due_date
          OR NEW.header_notes IS DISTINCT FROM OLD.header_notes
          OR NEW.season IS DISTINCT FROM OLD.season
          OR NEW.posted_at IS DISTINCT FROM OLD.posted_at
          OR NEW.posted_by IS DISTINCT FROM OLD.posted_by
          OR NEW.total_cost_cents IS DISTINCT FROM OLD.total_cost_cents
          OR (OLD.status = 'voided' AND NEW.status IS DISTINCT FROM 'voided')
          OR (NEW.total_amount_cents IS DISTINCT FROM OLD.total_amount_cents
              AND NOT (OLD.status <> 'voided' AND NEW.status = 'voided' AND NEW.total_amount_cents = 0))) THEN
    RAISE EXCEPTION 'OPENING_BALANCE_LOCKED: an opening balance can''t be unposted or edited. Too high? Write off the extra. Too low? Add the missing part as another opening balance.';
  END IF;
  RETURN NEW;
END;
$function$;
ALTER FUNCTION public._guard_opening_balance_invoice_20270416() OWNER TO postgres;
REVOKE ALL ON FUNCTION public._guard_opening_balance_invoice_20270416() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER guard_opening_balance_invoice
  BEFORE INSERT OR DELETE OR UPDATE OF invoice_type, status, total_amount_cents, customer_id, invoice_date, deleted_at, due_date, header_notes, season, posted_at, posted_by, total_cost_cents ON public.invoices
  FOR EACH ROW EXECUTE FUNCTION public._guard_opening_balance_invoice_20270416();

CREATE FUNCTION public._guard_opening_balance_lines_20270416()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  -- SECURITY DEFINER: the parent invoice is read as the owner, so a writer whose RLS hides it is still refused (Sol r8).
  -- Any line write touching a posted (or later) opening-balance invoice, before or after the change; an update that
  -- changes nothing but updated_at is let through.
  IF TG_OP = 'UPDATE' AND (to_jsonb(NEW) - 'updated_at') = (to_jsonb(OLD) - 'updated_at') THEN RETURN NEW; END IF;
  IF EXISTS (SELECT 1 FROM public.invoices i
              WHERE i.id IN (CASE WHEN TG_OP <> 'INSERT' THEN OLD.invoice_id END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.invoice_id END)
                AND i.invoice_type = 'opening_balance' AND i.status NOT IN ('draft', 'unposted')) THEN
    RAISE EXCEPTION 'OPENING_BALANCE_LOCKED: an opening balance can''t be unposted or edited. Too high? Write off the extra. Too low? Add the missing part as another opening balance.';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$function$;
ALTER FUNCTION public._guard_opening_balance_lines_20270416() OWNER TO postgres;
REVOKE ALL ON FUNCTION public._guard_opening_balance_lines_20270416() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER guard_opening_balance_lines
  BEFORE INSERT OR DELETE OR UPDATE ON public.invoice_items
  FOR EACH ROW EXECUTE FUNCTION public._guard_opening_balance_lines_20270416();

-- An opening credit's amount is the one entered, as the owed side's is: no edit up or down. Deleting an unused one
-- (delete_prepay_credit zeroes it) stays allowed; the row itself is never removed. Too low is fixed by another opening balance.
CREATE FUNCTION public._guard_opening_balance_credit_20270416()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.source_type = 'opening_balance' THEN
      RAISE EXCEPTION 'OPENING_BALANCE_LOCKED: an opening credit can''t be removed. Delete an unused one with Delete on the credit (it goes to $0), or write it off.';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.source_type = 'opening_balance'
       AND (current_user <> 'postgres'
            OR current_setting('crx.m14_opening_balance_insert', true) IS DISTINCT FROM NEW.customer_id::text) THEN
      RAISE EXCEPTION 'OPENING_BALANCE_RECORD_ONLY: an opening balance is entered with Opening balance on the customer''s Financials';
    END IF;
    RETURN NEW;
  END IF;
  IF (OLD.source_type IS NOT DISTINCT FROM 'opening_balance') <> (NEW.source_type IS NOT DISTINCT FROM 'opening_balance') THEN
    RAISE EXCEPTION 'OPENING_BALANCE_TYPE_LOCKED: a prepay credit cannot become, or stop being, an opening balance';
  END IF;
  IF OLD.source_type = 'opening_balance'
     AND (NEW.customer_id IS DISTINCT FROM OLD.customer_id OR NEW.created_at IS DISTINCT FROM OLD.created_at
          OR NEW.allocation_set_id IS DISTINCT FROM OLD.allocation_set_id) THEN
    RAISE EXCEPTION 'OPENING_BALANCE_LOCKED: an opening credit''s customer and date can''t be changed';
  END IF;
  -- Its amount never changes, except to $0 together with its balance when an unused one is deleted.
  IF OLD.source_type = 'opening_balance' AND NEW.original_amount_cents IS DISTINCT FROM OLD.original_amount_cents
     AND NOT (NEW.original_amount_cents = 0 AND NEW.balance_cents = 0 AND OLD.balance_cents = OLD.original_amount_cents) THEN
    RAISE EXCEPTION 'OPENING_BALANCE_LOCKED: an opening credit''s amount can''t be edited. Too high and unused? Delete it and enter it again. Too low? Add the missing part as another opening balance.';
  END IF;
  RETURN NEW;
END;
$function$;
ALTER FUNCTION public._guard_opening_balance_credit_20270416() OWNER TO postgres;
REVOKE ALL ON FUNCTION public._guard_opening_balance_credit_20270416() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER guard_opening_balance_credit
  BEFORE INSERT OR DELETE OR UPDATE OF original_amount_cents, balance_cents, source_type, customer_id, created_at, allocation_set_id ON public.prepay_credits
  FOR EACH ROW EXECUTE FUNCTION public._guard_opening_balance_credit_20270416();

-- 3. The writer -----------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.record_opening_balance(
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
  SELECT farm_name INTO v_farm FROM public.customers WHERE id = p_customer_id FOR UPDATE;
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
    -- Insert as a draft (enforce_invoice_draft_on_insert), one charge line, then the real post.
    PERFORM set_config('crx.m14_opening_balance_insert', p_customer_id::text, true);
    INSERT INTO public.invoices (customer_id, invoice_type, status, season, invoice_date, due_date, due_date_is_custom,
                                 header_notes, total_amount_cents, created_by)
    VALUES (p_customer_id, 'opening_balance', 'draft', public.compute_season(p_as_of), p_as_of,
            COALESCE(p_due_date, p_as_of), true, v_label, p_amount_cents, v_actor)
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
ALTER FUNCTION public.record_opening_balance(uuid, text, bigint, date, date, text, text, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.record_opening_balance(uuid, text, bigint, date, date, text, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_opening_balance(uuid, text, bigint, date, date, text, text, boolean) TO authenticated, service_role;

-- 3b. The read behind the Financials line, for every role that sees the card --------------------------------------------
-- Admin and Office: any customer; a rep: an own customer (a recipient in its commission split, the X8 rule of
-- get_customer_ar_aging). Who entered it is named for admins only (design G). One row per recorded entry (its audit row,
-- as entered); `active` is false once its invoice is voided or deleted, or its credit deleted (the screen shows active ones;
-- the dialog counts the others so a re-entry after a void is recorded, not replayed).
CREATE FUNCTION public.get_customer_opening_balances(p_customer_id uuid)
 RETURNS TABLE(kind text, amount_cents bigint, as_of date, invoice_id uuid, invoice_number text, prepay_credit_id uuid, entered_by_name text, active boolean)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path = public, pg_temp
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_role text;
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  SELECT p.role INTO v_role FROM public.profiles p WHERE p.id = v_actor AND p.is_active = true;
  IF v_role IS NULL OR v_role NOT IN ('admin', 'office', 'sales_rep') THEN RAISE EXCEPTION 'INSUFFICIENT_ROLE'; END IF;
  IF p_customer_id IS NULL THEN RAISE EXCEPTION 'CUSTOMER_REQUIRED'; END IF;
  -- Settings > Page Access: a role with Customers hidden reads none of it (admins always may).
  IF NOT public.caller_page_allowed('customers') THEN RAISE EXCEPTION 'PAGE_ACCESS_DENIED: customers'; END IF;
  IF v_role = 'sales_rep' AND NOT EXISTS (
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
    SELECT f.new_values ->> 'kind', (f.new_values ->> 'amount_cents')::bigint, (f.new_values ->> 'as_of')::date,
           i.id, i.invoice_number, pc.id,
           CASE WHEN v_role = 'admin' THEN (SELECT p.full_name FROM public.profiles p WHERE p.id = f.actor_user_id) END,
           CASE WHEN f.new_values ->> 'kind' = 'owed' THEN COALESCE(i.status <> 'voided' AND i.deleted_at IS NULL, false)
                ELSE COALESCE(pc.original_amount_cents > 0, false) END
      FROM public.financial_audit_log f
      LEFT JOIN public.invoices i ON i.id = (f.new_values ->> 'invoice_id')::uuid AND i.customer_id = p_customer_id
      LEFT JOIN public.prepay_credits pc ON pc.id = (f.new_values -> 'credit_ids' ->> 0)::uuid AND pc.customer_id = p_customer_id
     WHERE f.operation_type = 'opening_balance_recorded' AND f.entity_type = 'customer' AND f.entity_id = p_customer_id
     ORDER BY 3 DESC, f.created_at DESC;
END;
$function$;
ALTER FUNCTION public.get_customer_opening_balances(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_customer_opening_balances(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_customer_opening_balances(uuid) TO authenticated, service_role;

-- 4. Re-emitted bodies --------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._month_close_figures_20270208(p_period_start date, p_period_end date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS
$function$
DECLARE
  v_payments record;
BEGIN
  SELECT * INTO v_payments FROM public._month_payments_received_20270208(p_period_start, p_period_end);
  RETURN jsonb_build_object(
    'period_start', p_period_start,
    'period_end', p_period_end,
    'invoices', jsonb_build_object(
      'posted_count', (SELECT count(*) FROM public.invoices WHERE invoice_date BETWEEN p_period_start AND p_period_end AND status IN ('posted', 'overdue', 'paid') AND deleted_at IS NULL AND invoice_type IS DISTINCT FROM 'opening_balance'),
      'total_amount_cents', COALESCE((SELECT sum(total_amount_cents - public._invoice_sales_tax_cents_20270109(id)) FROM public.invoices WHERE invoice_date BETWEEN p_period_start AND p_period_end AND status IN ('posted', 'overdue', 'paid') AND deleted_at IS NULL AND invoice_type IS DISTINCT FROM 'opening_balance'), 0),
      'total_cost_cents', COALESCE((SELECT sum(CASE
        WHEN inv.invoice_type = 'credit_memo'
         AND EXISTS (SELECT 1 FROM public.returns r WHERE r.credit_invoice_id = inv.id)
          THEN inv.total_cost_cents
        -- (KI-126) a fee line's cost is already extended by acres
        ELSE (SELECT COALESCE(sum(CASE WHEN ii.is_application_fee THEN ii.cost_cents
                                       ELSE ROUND(ii.cost_cents * ii.quantity)::bigint END), 0)
              FROM public.invoice_items ii WHERE ii.invoice_id = inv.id)
      END) FROM public.invoices inv WHERE inv.invoice_date BETWEEN p_period_start AND p_period_end AND inv.status IN ('posted', 'overdue', 'paid') AND inv.deleted_at IS NULL AND inv.invoice_type IS DISTINCT FROM 'opening_balance'), 0),
      'draft_count', (SELECT count(*) FROM public.invoices WHERE invoice_date BETWEEN p_period_start AND p_period_end AND status IN ('draft', 'unposted') AND deleted_at IS NULL AND invoice_type IS DISTINCT FROM 'opening_balance'),
      'voided_count', (SELECT count(*) FROM public.invoices WHERE invoice_date BETWEEN p_period_start AND p_period_end AND status = 'voided' AND deleted_at IS NULL AND invoice_type IS DISTINCT FROM 'opening_balance')
    ),
    -- M14: opening balances carried over from Chem Man, kept out of sales above. Owed = posted opening-balance invoices
    -- dated in the period (voided ones left out); credit = opening-balance prepay credits dated in the period.
    'opening_balances', jsonb_build_object(
      'owed_count', (SELECT count(*) FROM public.invoices WHERE invoice_type = 'opening_balance' AND invoice_date BETWEEN p_period_start AND p_period_end AND status IN ('posted', 'overdue', 'paid') AND deleted_at IS NULL),
      'owed_cents', COALESCE((SELECT sum(total_amount_cents) FROM public.invoices WHERE invoice_type = 'opening_balance' AND invoice_date BETWEEN p_period_start AND p_period_end AND status IN ('posted', 'overdue', 'paid') AND deleted_at IS NULL), 0),
      -- A credit counts in its as-of month (its creation audit row), as an owed balance counts by its invoice date.
      'credit_count', (SELECT count(*) FROM public.financial_audit_log f JOIN public.prepay_credits pc ON pc.id = (f.new_values -> 'credit_ids' ->> 0)::uuid
                        WHERE f.operation_type = 'opening_balance_recorded' AND f.new_values ->> 'kind' = 'credit'
                          AND (f.new_values ->> 'as_of')::date BETWEEN p_period_start AND p_period_end AND pc.original_amount_cents > 0),
      'credit_cents', COALESCE((SELECT sum(pc.original_amount_cents) FROM public.financial_audit_log f JOIN public.prepay_credits pc ON pc.id = (f.new_values -> 'credit_ids' ->> 0)::uuid
                        WHERE f.operation_type = 'opening_balance_recorded' AND f.new_values ->> 'kind' = 'credit'
                          AND (f.new_values ->> 'as_of')::date BETWEEN p_period_start AND p_period_end AND pc.original_amount_cents > 0), 0)
    ),
    -- (KI-129) money received: Record Payment, prepayment checks and live legacy rows
    'payments', jsonb_build_object('count', v_payments.payment_count, 'total_cents', v_payments.total_cents),
    -- M9: refunds paid outside CRX and returned checks recorded in the dates (returned checks are already netted out
    -- of payments received above).
    'refunds', (SELECT jsonb_build_object('count', count(*), 'total_cents', COALESCE(sum(mr.amount_cents), 0))
                  FROM public.money_reversals mr
                 WHERE mr.kind = 'outside_refund' AND mr.entry_date BETWEEN p_period_start AND p_period_end),
    'returned_checks', (SELECT jsonb_build_object('count', count(*), 'total_cents', COALESCE(sum(mr.amount_cents), 0))
                  FROM public.money_reversals mr
                 WHERE mr.kind = 'returned_check' AND mr.entry_date BETWEEN p_period_start AND p_period_end),
    'orders', jsonb_build_object('count', (SELECT count(*) FROM public.orders WHERE order_date BETWEEN p_period_start AND p_period_end AND deleted_at IS NULL AND status NOT IN ('cancelled', 'draft')), 'total_cents', COALESCE((SELECT sum((total_price * 100)::bigint) FROM public.orders WHERE order_date BETWEEN p_period_start AND p_period_end AND deleted_at IS NULL AND status NOT IN ('cancelled', 'draft')), 0)),
    'deliveries', jsonb_build_object('count', (SELECT count(*) FROM public.deliveries WHERE scheduled_date BETWEEN p_period_start AND p_period_end AND status NOT IN ('cancelled', 'voided') AND deleted_at IS NULL), 'completed_count', (SELECT count(*) FROM public.deliveries WHERE scheduled_date BETWEEN p_period_start AND p_period_end AND status = 'completed' AND deleted_at IS NULL)),
    'applications', jsonb_build_object('count', (SELECT count(*) FROM public.application_records WHERE application_date BETWEEN p_period_start AND p_period_end), 'total_acres', COALESCE((SELECT sum(total_acres) FROM public.application_records WHERE application_date BETWEEN p_period_start AND p_period_end), 0)),
    -- (KI-125) commission matched to the share of its sale billed in this period
    'commissions', (SELECT jsonb_build_object('earned_cents', r.earned_cents, 'paid_count', r.paid_count, 'basis', 'billed_share')
                       FROM public._report_commission_cents_20270203(p_period_start, p_period_end) r),
    'close_receipt', jsonb_build_object(
      'invoices_posted', (
        SELECT count(*) FROM public.invoices
         WHERE invoice_date BETWEEN p_period_start AND p_period_end
           AND status IN ('posted', 'overdue', 'paid') AND deleted_at IS NULL AND invoice_type IS DISTINCT FROM 'opening_balance'),
      'total_invoiced_cents', COALESCE((
        SELECT sum(total_amount_cents) FROM public.invoices
         WHERE invoice_date BETWEEN p_period_start AND p_period_end
           AND status IN ('posted', 'overdue', 'paid') AND deleted_at IS NULL AND invoice_type IS DISTINCT FROM 'opening_balance'), 0),
      'payments_received_cents', v_payments.total_cents,
      'refunds_paid_cents', COALESCE((SELECT sum(mr.amount_cents) FROM public.money_reversals mr
         WHERE mr.kind = 'outside_refund' AND mr.entry_date BETWEEN p_period_start AND p_period_end), 0),
      'returned_checks_cents', COALESCE((SELECT sum(mr.amount_cents) FROM public.money_reversals mr
         WHERE mr.kind = 'returned_check' AND mr.entry_date BETWEEN p_period_start AND p_period_end), 0),
      'orders_count', (
        SELECT count(*) FROM public.orders
         WHERE order_date BETWEEN p_period_start AND p_period_end AND deleted_at IS NULL),
      'deliveries_count', (
        SELECT count(*) FROM public.deliveries
         WHERE scheduled_date BETWEEN p_period_start AND p_period_end AND deleted_at IS NULL)
    )
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public._get_bottom_line_pnl_cost_impl_20261019(p_start_date date, p_end_date date)
 RETURNS TABLE(line_item text, amount numeric, pct_of_revenue numeric)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS
$function$
DECLARE
  v_revenue numeric := 0;
  v_cogs numeric := 0;
  v_gross_profit numeric := 0;
  v_commissions numeric := 0;
  v_net_profit numeric := 0;
BEGIN
  SELECT
    COALESCE(SUM(i.total_amount_cents - public._invoice_sales_tax_cents_20270109(i.id)), 0) / 100.0,
    COALESCE(SUM(CASE
      WHEN i.invoice_type = 'credit_memo'
       AND EXISTS (SELECT 1 FROM public.returns r WHERE r.credit_invoice_id = i.id)
        THEN i.total_cost_cents
      -- (KI-126) a fee line's cost is already extended by acres
      ELSE (SELECT COALESCE(SUM(CASE WHEN ii.is_application_fee THEN ii.cost_cents
                                     ELSE ROUND(ii.cost_cents * ii.quantity)::bigint END), 0)
            FROM public.invoice_items ii WHERE ii.invoice_id = i.id)
    END), 0) / 100.0
  INTO v_revenue, v_cogs
  FROM public.invoices i
  WHERE i.status IN ('posted', 'overdue', 'paid')
    AND i.invoice_date >= p_start_date
    AND i.invoice_date <= p_end_date
    AND i.deleted_at IS NULL
    AND i.invoice_type IS DISTINCT FROM 'opening_balance';  -- M14: an opening balance is not a sale

  v_gross_profit := v_revenue - v_cogs;
  -- (KI-125) commission matched to the share of its sale billed in this period
  v_commissions := (SELECT r.earned_cents FROM public._report_commission_cents_20270203(p_start_date, p_end_date) r) / 100.0;
  v_net_profit := v_gross_profit - v_commissions;

  RETURN QUERY VALUES
    ('Revenue'::text, v_revenue, 100.0::numeric),
    ('Cost of Goods Sold', v_cogs, CASE WHEN v_revenue > 0 THEN ROUND(v_cogs / v_revenue * 100, 1) ELSE 0 END),
    ('Gross Profit', v_gross_profit, CASE WHEN v_revenue > 0 THEN ROUND(v_gross_profit / v_revenue * 100, 1) ELSE 0 END),
    ('Commissions', v_commissions, CASE WHEN v_revenue > 0 THEN ROUND(v_commissions / v_revenue * 100, 1) ELSE 0 END),
    ('Net Profit', v_net_profit, CASE WHEN v_revenue > 0 THEN ROUND(v_net_profit / v_revenue * 100, 1) ELSE 0 END);
END;
$function$;

CREATE OR REPLACE FUNCTION public._m9_check_records_20270225(
  p_customer_id uuid, p_allocation_set_id uuid, p_credit_ids uuid[], p_bucket_ids uuid[], p_invoice_ids uuid[],
  p_customer_debit bigint)
RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_temp
AS
$function$
DECLARE
  v_code text;
BEGIN
  v_code := CASE
    -- every linked payment, allocation, invoice, credit and application is this customer's
    WHEN EXISTS (SELECT 1 FROM public.allocation_sets a WHERE a.id = p_allocation_set_id AND a.customer_id IS DISTINCT FROM p_customer_id)
      OR EXISTS (SELECT 1 FROM public.invoice_line_allocations l LEFT JOIN public.invoices i ON i.id = l.invoice_id
                  WHERE l.allocation_set_id = p_allocation_set_id
                    AND (l.bill_to_customer_id IS DISTINCT FROM p_customer_id OR i.customer_id IS DISTINCT FROM p_customer_id))
      OR EXISTS (SELECT 1 FROM public.prepay_credits pc WHERE pc.id = ANY (p_credit_ids) AND pc.customer_id IS DISTINCT FROM p_customer_id)
      OR EXISTS (SELECT 1 FROM public.prepay_applications pa JOIN public.invoices i ON i.id = pa.invoice_id
                  WHERE pa.prepay_credit_id = ANY (p_credit_ids) AND i.customer_id IS DISTINCT FROM p_customer_id)
      THEN 'CUSTOMER_MISMATCH'
    -- a Prepayment Manager check: every bucket its entry lists exists, is this customer's and is a check
    WHEN p_bucket_ids IS NOT NULL
         AND (cardinality(p_bucket_ids) = 0
              OR (SELECT count(*) FROM public.prepay_credits pc
                   WHERE pc.id = ANY (p_bucket_ids) AND pc.customer_id = p_customer_id
                     AND pc.source_type = 'check' AND pc.allocation_set_id IS NULL) <> cardinality(p_bucket_ids)
              -- the buckets are one receipt: one reference and one entry time
              OR (SELECT count(DISTINCT (pc.created_at, pc.source_reference)) FROM public.prepay_credits pc
                   WHERE pc.id = ANY (p_bucket_ids)) <> 1
              -- the entry is this customer's, for this check's reference
              OR EXISTS (SELECT 1 FROM public.financial_audit_log fal JOIN public.prepay_credits pc ON pc.id = p_bucket_ids[1]
                          WHERE fal.operation_type = 'prepay_credit_created' AND jsonb_typeof(fal.new_values -> 'credit_ids') = 'array' AND fal.new_values -> 'credit_ids' @> jsonb_build_array(pc.id::text)
                            AND (fal.entity_id IS DISTINCT FROM p_customer_id
                                 OR (fal.new_values ->> 'reference_number') IS DISTINCT FROM pc.source_reference))
              -- each bucket is in exactly one entry
              OR EXISTS (SELECT 1 FROM unnest(p_bucket_ids) b(id)
                          WHERE (SELECT count(*) FROM public.financial_audit_log fal
                                  WHERE fal.operation_type = 'prepay_credit_created' AND jsonb_typeof(fal.new_values -> 'credit_ids') = 'array' AND fal.new_values -> 'credit_ids' @> jsonb_build_array(b.id::text)) <> 1)
              -- no check bucket entered with them (same customer, reference and entry time) is missing from every entry
              OR EXISTS (SELECT 1 FROM public.prepay_credits o JOIN public.prepay_credits b ON b.id = ANY (p_bucket_ids)
                          WHERE o.customer_id = p_customer_id AND o.source_type = 'check' AND o.allocation_set_id IS NULL
                            AND o.created_at = b.created_at AND o.source_reference IS NOT DISTINCT FROM b.source_reference
                            AND NOT EXISTS (SELECT 1 FROM public.financial_audit_log fal
                                             WHERE fal.operation_type = 'prepay_credit_created' AND jsonb_typeof(fal.new_values -> 'credit_ids') = 'array' AND fal.new_values -> 'credit_ids' @> jsonb_build_array(o.id::text))))
      THEN 'CHECK_BUCKETS'
    WHEN EXISTS (SELECT 1 FROM public.financial_audit_log fal
                  WHERE fal.operation_type = 'prepay_deleted'
                    AND (fal.entity_id = ANY (p_credit_ids)
                         -- a Prepayment Manager check deleted whole names every bucket
                         OR (jsonb_typeof(fal.new_values -> 'credit_ids') = 'array'
                             AND EXISTS (SELECT 1 FROM unnest(p_credit_ids) c(id)
                                          WHERE fal.new_values -> 'credit_ids' @> jsonb_build_array(c.id::text)))))
      THEN 'CREDIT_DELETED'
    WHEN EXISTS (SELECT 1 FROM public.financial_audit_log fal
                  WHERE fal.operation_type = 'prepay_edited' AND fal.entity_id = ANY (p_credit_ids)
                    AND (fal.old_values ->> 'original_amount_cents') IS DISTINCT FROM (fal.new_values ->> 'original_amount_cents'))
      THEN 'CREDIT_AMOUNT_EDITED'
    -- the check's face value (its buckets' amounts) is the total its entry recorded
    WHEN p_bucket_ids IS NOT NULL
         AND (SELECT fal.new_values -> 'total_cents' FROM public.financial_audit_log fal
               WHERE fal.operation_type = 'prepay_credit_created' AND jsonb_typeof(fal.new_values -> 'credit_ids') = 'array' AND fal.new_values -> 'credit_ids' @> jsonb_build_array(p_bucket_ids[1]::text))
             IS DISTINCT FROM (SELECT to_jsonb(sum(pc.original_amount_cents)) FROM public.prepay_credits pc WHERE pc.id = ANY (p_bucket_ids))
      THEN 'CHECK_FACE_VALUE'
    -- a Record Payment: its allocated total is its invoice allocation rows, and those plus its prepay are the check
    WHEN EXISTS (SELECT 1 FROM public.allocation_sets a
                  WHERE a.id = p_allocation_set_id
                    AND (EXISTS (SELECT 1 FROM public.invoice_line_allocations l WHERE l.allocation_set_id = a.id
                                  AND (l.invoice_id IS NULL OR l.amount_cents <= 0))
                         OR COALESCE(a.total_allocated_cents, 0) IS DISTINCT FROM
                            (SELECT COALESCE(sum(l.amount_cents), 0) FROM public.invoice_line_allocations l WHERE l.allocation_set_id = a.id)
                         OR a.total_payment_cents IS DISTINCT FROM COALESCE(a.total_allocated_cents, 0)
                            + (SELECT COALESCE(sum(pc.original_amount_cents), 0) FROM public.prepay_credits pc
                                WHERE pc.allocation_set_id = a.id AND pc.source_type = 'overpayment')))
      THEN 'PAYMENT_TOTALS'
    -- each invoice touched: paid = its active payments' allocations less returned checks; prepay applied = its
    -- applications less the ones returned checks reversed
    WHEN EXISTS (SELECT 1 FROM public.invoices i
                  WHERE i.id = ANY (p_invoice_ids)
                    AND i.paid_amount_cents IS DISTINCT FROM
                        COALESCE((SELECT sum(l.amount_cents) FROM public.invoice_line_allocations l
                                    JOIN public.allocation_sets a ON a.id = l.allocation_set_id
                                   WHERE l.invoice_id = i.id AND a.is_active AND a.entity_type = 'payment'), 0)
                        - COALESCE((SELECT sum(r.amount_cents) FROM public.money_reversal_lines r
                                      WHERE r.invoice_id = i.id AND r.line_kind = 'invoice_payment'), 0))
      THEN 'INVOICE_PAID_MISMATCH'
    -- no active payment puts $0 or less on a touched invoice (a return must never drive paid below zero)
    WHEN EXISTS (SELECT 1 FROM public.invoice_line_allocations l JOIN public.allocation_sets a ON a.id = l.allocation_set_id
                  WHERE l.invoice_id = ANY (p_invoice_ids) AND a.is_active AND a.entity_type = 'payment' AND l.amount_cents <= 0)
      THEN 'INVOICE_NEGATIVE_ALLOCATION'
    WHEN EXISTS (SELECT 1 FROM public.invoices i
                  WHERE i.id = ANY (p_invoice_ids)
                    AND i.prepay_applied_cents IS DISTINCT FROM
                        COALESCE((SELECT sum(pa.applied_amount_cents) FROM public.prepay_applications pa WHERE pa.invoice_id = i.id), 0)
                        - COALESCE((SELECT sum(r.amount_cents) FROM public.money_reversal_lines r
                                      WHERE r.invoice_id = i.id AND r.line_kind = 'prepay_application'), 0))
      THEN 'INVOICE_PREPAY_MISMATCH'
    -- The whole customer (Sol round 4), not only what this touches: every credit's source payment is this customer's
    -- active payment (a voided one has $0 left), every application of its credits is on its own invoices, every credit
    -- agrees with its rows, and the stored balance is the credits' total.
    WHEN EXISTS (SELECT 1 FROM public.prepay_credits pc JOIN public.allocation_sets a ON a.id = pc.allocation_set_id
                  WHERE pc.customer_id = p_customer_id
                    AND (a.customer_id IS DISTINCT FROM p_customer_id OR a.entity_type IS DISTINCT FROM 'payment'
                         OR (NOT a.is_active AND (pc.original_amount_cents <> 0 OR pc.balance_cents <> 0))))
      THEN 'CREDIT_SOURCE_MISMATCH'
    -- every credit came from a Record Payment (overpayment, linked) or a Prepayment Manager check (check, unlinked)
    WHEN EXISTS (SELECT 1 FROM public.prepay_credits pc
                  WHERE pc.customer_id = p_customer_id
                    AND NOT ((pc.source_type = 'overpayment' AND pc.allocation_set_id IS NOT NULL)
                             OR (pc.source_type = 'check' AND pc.allocation_set_id IS NULL
                                 -- a Prepayment Manager check is proven by exactly one creation entry
                                 AND (SELECT count(*) FROM public.financial_audit_log fal
                                       WHERE fal.operation_type = 'prepay_credit_created'
                                         AND jsonb_typeof(fal.new_values -> 'credit_ids') = 'array' AND fal.new_values -> 'credit_ids' @> jsonb_build_array(pc.id::text)) = 1)
                             -- M14: an opening balance carried over from Chem Man, proven by exactly one entry
                             OR (pc.source_type = 'opening_balance' AND pc.allocation_set_id IS NULL
                                 AND (SELECT count(*) FROM public.financial_audit_log fal
                                       WHERE fal.operation_type = 'opening_balance_recorded' AND fal.entity_id = pc.customer_id
                                         AND fal.new_values ->> 'kind' = 'credit'
                                         AND ((fal.new_values ->> 'amount_cents')::bigint = pc.original_amount_cents OR pc.original_amount_cents = 0)
                                         AND jsonb_typeof(fal.new_values -> 'credit_ids') = 'array' AND fal.new_values -> 'credit_ids' @> jsonb_build_array(pc.id::text)) = 1)))
      THEN 'CREDIT_SOURCE_UNKNOWN'
    -- every Prepayment Manager entry naming one of the customer's check credits is one whole receipt of this
    -- customer: its buckets are all this customer's unlinked checks with the entry's reference and one entry time,
    -- they add up to the entry's recorded total, and no other check credit of that receipt sits outside it
    WHEN EXISTS (
      SELECT 1 FROM public.financial_audit_log fal
       WHERE fal.operation_type = 'prepay_credit_created'
         AND jsonb_typeof(fal.new_values -> 'credit_ids') = 'array'
         -- a check deleted whole (delete_prepay_credit, every bucket at $0) is no longer a receipt
         AND NOT (EXISTS (SELECT 1 FROM public.financial_audit_log d
                           WHERE d.operation_type = 'prepay_deleted' AND d.new_values ->> 'whole_check' = 'true'
                             AND jsonb_typeof(d.new_values -> 'credit_ids') = 'array'
                             AND (d.new_values -> 'credit_ids') @> (fal.new_values -> 'credit_ids')
                             AND (d.new_values -> 'credit_ids') <@ (fal.new_values -> 'credit_ids'))
                  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(fal.new_values -> 'credit_ids') = 'array' THEN fal.new_values -> 'credit_ids' END) b(id)
                                    JOIN public.prepay_credits pc ON pc.id::text = b.id
                                   WHERE pc.original_amount_cents <> 0 OR pc.balance_cents <> 0))
         AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(fal.new_values -> 'credit_ids') = 'array' THEN fal.new_values -> 'credit_ids' END) b(id)
                       JOIN public.prepay_credits pc ON pc.id::text = b.id
                      WHERE pc.customer_id = p_customer_id AND pc.source_type = 'check' AND pc.allocation_set_id IS NULL)
         AND (fal.entity_id IS DISTINCT FROM p_customer_id
              -- each bucket listed once
              OR jsonb_array_length(CASE WHEN jsonb_typeof(fal.new_values -> 'credit_ids') = 'array' THEN fal.new_values -> 'credit_ids' END)
                 <> (SELECT count(DISTINCT b.id) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(fal.new_values -> 'credit_ids') = 'array' THEN fal.new_values -> 'credit_ids' END) b(id))
              OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(fal.new_values -> 'credit_ids') = 'array' THEN fal.new_values -> 'credit_ids' END) b(id)
                           LEFT JOIN public.prepay_credits pc ON pc.id::text = b.id
                          WHERE pc.id IS NULL OR pc.customer_id IS DISTINCT FROM p_customer_id
                             OR pc.source_type IS DISTINCT FROM 'check' OR pc.allocation_set_id IS NOT NULL
                             OR pc.source_reference IS DISTINCT FROM (fal.new_values ->> 'reference_number'))
              OR (SELECT count(DISTINCT pc.created_at) FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(fal.new_values -> 'credit_ids') = 'array' THEN fal.new_values -> 'credit_ids' END) b(id)
                    JOIN public.prepay_credits pc ON pc.id::text = b.id) <> 1
              OR fal.new_values -> 'total_cents' IS DISTINCT FROM
                 (SELECT to_jsonb(sum(pc.original_amount_cents)) FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(fal.new_values -> 'credit_ids') = 'array' THEN fal.new_values -> 'credit_ids' END) b(id)
                    JOIN public.prepay_credits pc ON pc.id::text = b.id)
              OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(fal.new_values -> 'credit_ids') = 'array' THEN fal.new_values -> 'credit_ids' END) b(id)
                           JOIN public.prepay_credits pc ON pc.id::text = b.id
                           JOIN public.prepay_credits o ON o.customer_id = pc.customer_id AND o.source_type = 'check'
                                AND o.allocation_set_id IS NULL AND o.created_at = pc.created_at
                                AND o.source_reference IS NOT DISTINCT FROM pc.source_reference
                          WHERE NOT (jsonb_typeof(fal.new_values -> 'credit_ids') = 'array' AND fal.new_values -> 'credit_ids' @> jsonb_build_array(o.id::text)))))
      THEN 'CHECK_ENTRY_MISMATCH'
    -- a Prepayment Manager entry recorded for this customer lists its buckets as an array of distinct ids
    WHEN EXISTS (SELECT 1 FROM public.financial_audit_log fal
                  WHERE fal.operation_type = 'prepay_credit_created' AND fal.entity_type = 'prepay_credit'
                    AND fal.entity_id = p_customer_id AND fal.new_values ? 'credit_ids'
                    AND (jsonb_typeof(fal.new_values -> 'credit_ids') IS DISTINCT FROM 'array'
                         OR jsonb_array_length(CASE WHEN jsonb_typeof(fal.new_values -> 'credit_ids') = 'array' THEN fal.new_values -> 'credit_ids' END)
                            <> (SELECT count(DISTINCT b.id) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(fal.new_values -> 'credit_ids') = 'array' THEN fal.new_values -> 'credit_ids' END) b(id))))
      THEN 'CHECK_ENTRY_MALFORMED'
    -- every active payment behind the customer's credits adds up (its invoice rows plus its prepay are the check)
    WHEN EXISTS (SELECT 1 FROM public.allocation_sets a
                  WHERE a.is_active
                    AND a.id IN (SELECT pc.allocation_set_id FROM public.prepay_credits pc WHERE pc.customer_id = p_customer_id)
                    AND (EXISTS (SELECT 1 FROM public.invoice_line_allocations l WHERE l.allocation_set_id = a.id
                                  AND (l.invoice_id IS NULL OR l.amount_cents <= 0))
                         OR EXISTS (SELECT 1 FROM public.prepay_credits pc WHERE pc.allocation_set_id = a.id
                                     AND pc.customer_id IS DISTINCT FROM a.customer_id)
                         OR COALESCE(a.total_allocated_cents, 0) IS DISTINCT FROM
                            (SELECT COALESCE(sum(l.amount_cents), 0) FROM public.invoice_line_allocations l WHERE l.allocation_set_id = a.id)
                         OR a.total_payment_cents IS DISTINCT FROM COALESCE(a.total_allocated_cents, 0)
                            + (SELECT COALESCE(sum(pc.original_amount_cents), 0) FROM public.prepay_credits pc
                                WHERE pc.allocation_set_id = a.id AND pc.source_type = 'overpayment')))
      THEN 'SOURCE_PAYMENT_TOTALS'
    WHEN EXISTS (SELECT 1 FROM public.prepay_applications pa
                   JOIN public.prepay_credits pc ON pc.id = pa.prepay_credit_id
                   JOIN public.invoices i ON i.id = pa.invoice_id
                  WHERE pc.customer_id = p_customer_id AND i.customer_id IS DISTINCT FROM p_customer_id)
      THEN 'APPLICATION_CUSTOMER_MISMATCH'
    WHEN EXISTS (SELECT 1 FROM public.prepay_credits pc
                  WHERE (pc.customer_id = p_customer_id OR pc.id = ANY (p_credit_ids))
                    AND pc.balance_cents IS DISTINCT FROM public._prepay_credit_computed_balance_20270225(pc.id))
      THEN 'CREDIT_DRIFT'
    WHEN (SELECT COALESCE(c.prepay_balance_cents, 0) FROM public.customers c WHERE c.id = p_customer_id)
         IS DISTINCT FROM (SELECT COALESCE(sum(pc.balance_cents), 0) FROM public.prepay_credits pc WHERE pc.customer_id = p_customer_id)
      THEN 'STORED_BALANCE_MISMATCH'
    WHEN (SELECT COALESCE(c.prepay_balance_cents, 0) FROM public.customers c WHERE c.id = p_customer_id) < p_customer_debit
      THEN 'STORED_BALANCE_LOW'
  END;
  IF v_code IS NOT NULL THEN
    RAISE EXCEPTION 'RECORD_NEEDS_HAND_CHECK: % (the records this touches do not agree; record it by hand)', v_code;
  END IF;
END;
$function$;

-- Customer purchase and spend reads (Taha 4 Dec): an opening balance is not buying. Each keeps its signature, security,
-- grants and comment; only "not a credit memo" becomes "not a credit memo or an opening balance" (year-end summary:
-- total invoiced and invoice count only; paid and outstanding still include it).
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

CREATE OR REPLACE FUNCTION public.get_rep_customer_purchase_flags(p_season text DEFAULT NULL)
RETURNS TABLE(
  customer_id uuid,
  farm_name text,
  this_season_cents bigint,
  last_season_cents bigint,
  lapsed boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS
$$
DECLARE
  v_season integer := COALESCE(p_season::integer, public.current_season());
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = auth.uid() AND p.is_active
      AND (public.is_admin() OR public.is_sales_rep())
  ) THEN
    RAISE EXCEPTION 'PURCHASE_INTELLIGENCE_ACCESS_DENIED';
  END IF;

  RETURN QUERY
  SELECT
    c.id,
    c.farm_name,
    COALESCE(SUM(i.total_amount_cents) FILTER (
      WHERE i.season = v_season AND i.deleted_at IS NULL
        AND COALESCE(i.invoice_type, 'invoice') NOT IN ('credit_memo', 'opening_balance')
        AND i.status IN ('posted', 'paid', 'overdue')
    ), 0)::bigint,
    COALESCE(SUM(i.total_amount_cents) FILTER (
      WHERE i.season = v_season - 1 AND i.deleted_at IS NULL
        AND COALESCE(i.invoice_type, 'invoice') NOT IN ('credit_memo', 'opening_balance')
        AND i.status IN ('posted', 'paid', 'overdue')
    ), 0)::bigint,
    COALESCE(SUM(i.total_amount_cents) FILTER (
      WHERE i.season = v_season - 1 AND i.deleted_at IS NULL
        AND COALESCE(i.invoice_type, 'invoice') NOT IN ('credit_memo', 'opening_balance')
        AND i.status IN ('posted', 'paid', 'overdue')
    ), 0) > 0
    AND COALESCE(SUM(i.total_amount_cents) FILTER (
      WHERE i.season = v_season AND i.deleted_at IS NULL
        AND COALESCE(i.invoice_type, 'invoice') NOT IN ('credit_memo', 'opening_balance')
        AND i.status IN ('posted', 'paid', 'overdue')
    ), 0) = 0
  FROM public.customers c
  LEFT JOIN public.invoices i ON i.customer_id = c.id
  WHERE public.is_admin() OR c.assigned_sales_rep = auth.uid()
  GROUP BY c.id, c.farm_name;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_call_list_prepay_prospects(
  p_rep_id uuid DEFAULT NULL,
  p_min_prior_spend_cents bigint DEFAULT 100000
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS
$$
DECLARE
  v_season integer := public.current_season();
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = auth.uid()
      AND p.is_active
      AND (public.is_admin() OR public.is_sales_rep())
  ) OR (
    public.is_sales_rep()
    AND p_rep_id IS NOT NULL
    AND p_rep_id <> auth.uid()
  ) THEN
    RAISE EXCEPTION 'CALL_LIST_ACCESS_DENIED';
  END IF;

  RETURN (
    WITH prior_spend AS (
      SELECT i.customer_id, SUM(i.total_amount_cents)::bigint AS prior_season_spend_cents
      FROM public.invoices i
      WHERE i.season = v_season - 1
        AND i.deleted_at IS NULL
        AND COALESCE(i.invoice_type, 'invoice') NOT IN ('credit_memo', 'opening_balance')
        AND i.status IN ('posted', 'paid', 'overdue')
      GROUP BY i.customer_id
    ),
    current_prepay AS (
      SELECT pc.customer_id, SUM(pc.balance_cents)::bigint AS current_season_prepay_cents
      FROM public.prepay_credits pc
      WHERE pc.season = v_season
        AND pc.balance_cents > 0
      GROUP BY pc.customer_id
    )
    SELECT jsonb_build_object(
      'success', true,
      -- Every matching row, before the 200-row cut, so the screen can say "200 of N".
      'total_count', COALESCE(MAX(rows.total_count), 0),
      'rows', COALESCE(jsonb_agg(jsonb_build_object(
        'customer_id', rows.customer_id,
        'farm_name', rows.farm_name,
        'assigned_sales_rep', rows.assigned_sales_rep,
        'primary_contact_name', rows.primary_contact_name,
        'phone_display', rows.phone_display,
        'phone_e164', rows.phone_e164,
        'last_interaction_at', rows.last_interaction_at,
        'prior_season_spend_cents', rows.prior_season_spend_cents,
        'current_season_prepay_cents', rows.current_season_prepay_cents
      ) ORDER BY rows.prior_season_spend_cents DESC, rows.farm_name, rows.customer_id), '[]'::jsonb)
    )
    FROM (
      SELECT
        count(*) OVER () AS total_count,
        c.id AS customer_id,
        c.farm_name,
        c.assigned_sales_rep,
        contact.name AS primary_contact_name,
        contact.phone_display,
        contact.phone_e164,
        interaction.last_interaction_at,
        ps.prior_season_spend_cents,
        COALESCE(cp.current_season_prepay_cents, 0)::bigint AS current_season_prepay_cents
      FROM public.customers c
      JOIN prior_spend ps ON ps.customer_id = c.id
      LEFT JOIN current_prepay cp ON cp.customer_id = c.id
      LEFT JOIN LATERAL (
        SELECT cc.name, cc.phone_display, cc.phone_e164
        FROM public.customer_contacts cc
        WHERE cc.customer_id = c.id
          AND cc.is_primary
        LIMIT 1
      ) contact ON true
      LEFT JOIN LATERAL (
        SELECT MAX(ci.occurred_at) AS last_interaction_at
        FROM public.customer_interactions ci
        WHERE ci.customer_id = c.id
      ) interaction ON true
      WHERE c.is_active
        AND ps.prior_season_spend_cents >= p_min_prior_spend_cents
        AND COALESCE(cp.current_season_prepay_cents, 0) = 0
        AND (
          (public.is_admin() AND (p_rep_id IS NULL OR c.assigned_sales_rep = p_rep_id))
          OR (public.is_sales_rep() AND c.assigned_sales_rep = auth.uid())
        )
      ORDER BY ps.prior_season_spend_cents DESC, c.farm_name, c.id
      LIMIT 200
    ) rows
  );
END;
$$;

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

CREATE OR REPLACE FUNCTION public.get_customer_year_end_summary(p_customer_id uuid, p_season integer)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_cust record;
  v_season_start date;
  v_season_end date;
  v_financial jsonb;
  v_product_usage jsonb;
  v_acreage jsonb;
  v_invoices jsonb;
  v_shares jsonb;
  v_prior_season jsonb;
BEGIN
  PERFORM public.require_admin_or_sales_rep();
  -- KI-119 (Mason, 2026-11-21; Sol r4): a sales rep with both Reports and Customers hidden has no page that offers
  -- this summary, so the database refuses it too. Either page alone still allows it (the Customer page uses it).
  IF NOT public.is_admin() AND EXISTS (
       SELECT 1 FROM public.profiles pr
        WHERE pr.id = auth.uid()
          AND COALESCE(pr.denied_pages, ARRAY[]::text[]) @> ARRAY['reports', 'customers']::text[]) THEN
    RAISE EXCEPTION 'PAGE_ACCESS_DENIED: reports, customers' USING ERRCODE = '42501';
  END IF;
  -- M14 (Mason, #51 Q9, 7 Dec 2026): a sales rep reads amount owed and year-end totals only for an own customer (a
  -- recipient in its commission split, the X8 rule of get_customer_ar_aging). This replaces the 2026-10-13 "any
  -- customer" rule for this summary; admins and Office read any customer.
  IF EXISTS (SELECT 1 FROM public.profiles pr WHERE pr.id = auth.uid() AND pr.role = 'sales_rep')
     AND NOT EXISTS (SELECT 1 FROM public.customers c
                      CROSS JOIN LATERAL jsonb_array_elements(
                              CASE WHEN jsonb_typeof(c.default_commission_split -> 'splits') = 'array'
                                   THEN c.default_commission_split -> 'splits' ELSE '[]'::jsonb END) AS sp(elem)
                      WHERE c.id = p_customer_id AND jsonb_typeof(sp.elem) = 'object'
                        AND lower(btrim(sp.elem ->> 'recipient_user_id')) = auth.uid()::text) THEN
    RAISE EXCEPTION 'CUSTOMER_SCOPE_DENIED' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_cust FROM public.customers WHERE id = p_customer_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Customer not found: %', p_customer_id; END IF;
  v_season_start := public.season_start_date(p_season);
  v_season_end := public.season_end_date(p_season);

  -- M14: invoiced and the count are sales; an opening balance carried over is its own figure, so invoiced + opening
  -- balance = the invoice rows, and paid, prepay applied and outstanding include it.
  SELECT jsonb_build_object(
    'total_invoiced_cents', COALESCE(SUM(total_amount_cents) FILTER (WHERE invoice_type IS DISTINCT FROM 'opening_balance'), 0),
    'opening_balance_cents', COALESCE(SUM(total_amount_cents) FILTER (WHERE invoice_type = 'opening_balance'), 0),
    'total_paid_cents', COALESCE(SUM(paid_amount_cents), 0),
    'prepay_applied_cents', COALESCE(SUM(prepay_applied_cents), 0),
    'outstanding_balance_cents', COALESCE(SUM(balance_cents), 0),
    'invoice_count', COUNT(*) FILTER (WHERE invoice_type IS DISTINCT FROM 'opening_balance')
  ) INTO v_financial
  FROM public.invoices
  WHERE customer_id = p_customer_id AND season = p_season
    AND status IN ('posted', 'overdue', 'paid') AND deleted_at IS NULL;

  SELECT COALESCE(jsonb_agg(row_to_json(t)::jsonb ORDER BY t.category, t.product_name, t.epa_registration NULLS LAST,
    t.total_applied_unit, t.unit_size, t.rate_unit), '[]'::jsonb)
  INTO v_product_usage
  FROM (
    SELECT COALESCE(p.category, 'Uncategorized') AS category,
      COALESCE(p.product_name, ii.description) AS product_name,
      -- The line's own EPA copy (what the invoice printed); the product's only for a line with none (PAR-1 7.7).
      COALESCE(public._epa_norm(ii.epa_registration), public._epa_norm(p.epa_registration)) AS epa_registration,
      SUM(ii.quantity) AS total_quantity,
      MAX(ii.unit_size) AS unit_size,
      CASE WHEN SUM(COALESCE(ii.acres, 0)) > 0 THEN ROUND(AVG(ii.rate_per_acre)::numeric, 2) ELSE NULL END AS avg_rate_per_acre,
      MAX(ii.rate_unit) AS rate_unit, SUM(COALESCE(ii.acres, 0)) AS total_acres_treated,
      SUM(ii.extended_cents) AS total_cost_cents,
      SUM(COALESCE(ii.total_applied, 0)) AS total_applied,
      MAX(ii.total_applied_unit) AS total_applied_unit,
      SUM(COALESCE(ii.total_applied_gl_lb, 0)) AS total_applied_gl_lb,
      MAX(ii.gl_lb_unit) AS gl_lb_unit, ii.is_application_fee
    FROM public.invoice_items ii
    JOIN public.invoices i ON i.id = ii.invoice_id
    LEFT JOIN public.products p ON p.id = ii.product_id
    WHERE i.customer_id = p_customer_id AND i.season = p_season
      AND i.status IN ('posted', 'overdue', 'paid') AND i.deleted_at IS NULL
      AND i.invoice_type IS DISTINCT FROM 'opening_balance'
    -- #1933 (Mason, 2026-12-06): one row per unit, so amounts recorded in different units are never added together.
    GROUP BY COALESCE(p.category, 'Uncategorized'), COALESCE(p.product_name, ii.description),
      COALESCE(public._epa_norm(ii.epa_registration), public._epa_norm(p.epa_registration)), ii.is_application_fee,
      lower(btrim(COALESCE(ii.unit_size, ''))), lower(btrim(COALESCE(ii.rate_unit, ''))),
      lower(btrim(COALESCE(ii.total_applied_unit, '')))
  ) t;

  SELECT jsonb_build_object(
    'total_acres', COALESCE(SUM(i.total_acres), 0),
    'by_crop', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('crop_type', sub.crop_type, 'acres', sub.total_acres) ORDER BY sub.total_acres DESC)
      FROM (
        SELECT COALESCE(crop_type, 'Unknown') AS crop_type, SUM(total_acres) AS total_acres
        FROM public.invoices
        WHERE customer_id = p_customer_id AND season = p_season AND invoice_type = 'field_application'
          AND status IN ('posted', 'overdue', 'paid') AND deleted_at IS NULL AND total_acres IS NOT NULL
        GROUP BY COALESCE(crop_type, 'Unknown')
      ) sub
    ), '[]'::jsonb)
  ) INTO v_acreage
  FROM public.invoices i
  WHERE i.customer_id = p_customer_id AND i.season = p_season AND i.invoice_type = 'field_application'
    AND i.status IN ('posted', 'overdue', 'paid') AND i.deleted_at IS NULL;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'invoice_number', i.invoice_number, 'invoice_date', i.invoice_date, 'invoice_type', i.invoice_type,
    'field_names', i.field_names, 'total_acres', i.total_acres, 'crop_type', i.crop_type,
    'total_amount_cents', i.total_amount_cents, 'balance_cents', i.balance_cents, 'status', i.status
  ) ORDER BY i.invoice_date, i.created_at), '[]'::jsonb)
  INTO v_invoices
  FROM public.invoices i
  WHERE i.customer_id = p_customer_id AND i.season = p_season
    AND i.status IN ('posted', 'overdue', 'paid') AND i.deleted_at IS NULL;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'invoice_number', i.invoice_number, 'field_names', i.field_names,
    'share_customer_name', s.customer_name, 'split_percentage', s.split_percentage,
    'acres', s.acres, 'amount_cents', s.amount_cents,
    'price_per_acre_cents', s.price_per_acre_cents, 'pricing_note', s.pricing_note
  ) ORDER BY i.invoice_date, s.sort_order), '[]'::jsonb)
  INTO v_shares
  FROM public.invoice_shares s JOIN public.invoices i ON i.id = s.invoice_id
  WHERE i.customer_id = p_customer_id AND i.season = p_season
    AND i.status IN ('posted', 'overdue', 'paid') AND i.deleted_at IS NULL;

  -- M14: the same split as this season's figures; a season holding only an opening balance is no prior season.
  SELECT CASE WHEN COUNT(*) FILTER (WHERE invoice_type IS DISTINCT FROM 'opening_balance') > 0 THEN jsonb_build_object(
    'total_invoiced_cents', COALESCE(SUM(total_amount_cents) FILTER (WHERE invoice_type IS DISTINCT FROM 'opening_balance'), 0),
    'opening_balance_cents', COALESCE(SUM(total_amount_cents) FILTER (WHERE invoice_type = 'opening_balance'), 0),
    'total_paid_cents', COALESCE(SUM(paid_amount_cents), 0),
    'invoice_count', COUNT(*) FILTER (WHERE invoice_type IS DISTINCT FROM 'opening_balance'),
    'total_acres', COALESCE((
      SELECT SUM(total_acres) FROM public.invoices
      WHERE customer_id = p_customer_id AND season = p_season - 1 AND invoice_type = 'field_application'
        AND status IN ('posted', 'overdue', 'paid') AND deleted_at IS NULL
    ), 0)
  ) ELSE NULL END INTO v_prior_season
  FROM public.invoices
  WHERE customer_id = p_customer_id AND season = p_season - 1
    AND status IN ('posted', 'overdue', 'paid') AND deleted_at IS NULL;

  RETURN jsonb_build_object(
    'customer', jsonb_build_object('id', v_cust.id, 'farm_name', v_cust.farm_name,
      'contact_name', v_cust.contact_name, 'account_number', v_cust.account_number,
      'email', v_cust.email, 'phone', v_cust.phone, 'billing_address', v_cust.billing_address,
      'city', v_cust.city, 'state', v_cust.state, 'zip', v_cust.zip,
      'assigned_tier', v_cust.assigned_tier, 'payment_terms', v_cust.payment_terms),
    'season', p_season, 'season_start', v_season_start, 'season_end', v_season_end,
    'financial', v_financial, 'product_usage', v_product_usage, 'acreage', v_acreage,
    'invoices', v_invoices, 'shares', v_shares, 'prior_season', v_prior_season
  );
END;
$function$;

-- Finance charges (Mason, #3146, 7 Dec 2026: "no need to charge interest on chem man balances yet"): the run and its
-- preview leave an opening balance out, as they leave out misc charges. Only that filter changes in each body.
CREATE OR REPLACE FUNCTION public._generate_finance_charges_idem_impl_20260721(p_as_of_date date, p_performed_by uuid, p_customer_ids uuid[] DEFAULT NULL::uuid[], p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor uuid;
  v_customer record;
  v_charge_amount bigint;
  v_invoice_id uuid;
  v_inv_num text;
  v_charges jsonb := '[]'::jsonb;
  v_count integer := 0;
  v_skipped integer := 0;
  v_min_balance bigint;
  v_existing jsonb;
  v_result jsonb;
  v_contract CONSTANT text := 'generate_finance_charges_v2';
  v_request jsonb;
  v_fingerprint text;
  v_customer_ids uuid[];
BEGIN
  v_actor := auth.uid();
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'ACTOR_MISMATCH';
  END IF;
  IF NOT is_admin() THEN RAISE EXCEPTION 'INSUFFICIENT_ROLE'; END IF;

  IF p_as_of_date IS NULL THEN
    RAISE EXCEPTION 'FINANCE_CHARGE_DATE_REQUIRED';
  END IF;
  IF p_as_of_date > (now() AT TIME ZONE 'America/Chicago')::date THEN
    RAISE EXCEPTION 'FUTURE_FINANCE_CHARGE_DATE: finance charges cannot be generated for a future business date';
  END IF;

  IF p_customer_ids IS NOT NULL THEN
    SELECT COALESCE(array_agg(DISTINCT customer_id ORDER BY customer_id), '{}'::uuid[])
      INTO v_customer_ids
      FROM unnest(p_customer_ids) AS selected(customer_id);
  END IF;
  v_request := jsonb_build_object(
    'contract_version', v_contract,
    'actor_id', v_actor,
    'as_of_date', p_as_of_date,
    'customer_ids', to_jsonb(v_customer_ids)
  );
  v_fingerprint := md5(v_request::text);
  IF p_idempotency_key IS NOT NULL THEN
    v_existing := public._claim_bound_lifecycle_idempotency(
      p_idempotency_key,
      'generate_finance_charges',
      v_contract,
      v_fingerprint,
      v_request
    );
    IF v_existing IS NOT NULL THEN RETURN v_existing; END IF;
  END IF;

  -- H2 fix: key the serialization lock on the MONTH, not the exact as-of date,
  -- so two concurrent runs in the same month (different as-of dates) serialize
  -- and the second sees the first's committed charge — matching the month-level
  -- dedup below. (Keying on the date let them take different locks and both pass
  -- the EXISTS check before either inserted — the double-charge this fixes.)
  PERFORM pg_advisory_xact_lock(hashtext('generate_finance_charges:' || to_char(p_as_of_date, 'YYYY-MM')));
  PERFORM public.check_period_open(p_as_of_date);

  SELECT COALESCE(s.setting_value::bigint, 500)
    INTO v_min_balance
    FROM public.app_settings s
   WHERE s.setting_key = 'finance_charge_min_balance_cents';

  IF v_min_balance IS NULL THEN
    v_min_balance := 500;
  END IF;

  FOR v_customer IN
    SELECT c.id AS customer_id, c.farm_name, c.finance_charge_rate,
           COALESCE(c.finance_charge_grace_days, 0) AS grace_days,
           COALESCE(sum(i.balance_cents), 0) AS overdue_balance
      FROM public.customers c
      INNER JOIN public.invoices i
        ON i.customer_id = c.id
        AND i.status IN ('posted', 'overdue')
        AND i.balance_cents > 0
        AND i.deleted_at IS NULL
        AND i.invoice_type NOT IN ('misc_charge', 'opening_balance')
        AND i.due_date IS NOT NULL
        AND i.due_date < (p_as_of_date - (COALESCE(c.finance_charge_grace_days, 0) || ' days')::interval)
      WHERE c.finance_charge_rate > 0
        AND c.is_active = true
        AND COALESCE(c.finance_charge_enabled, true) = true
        AND (v_customer_ids IS NULL OR c.id = ANY(v_customer_ids))
      GROUP BY c.id, c.farm_name, c.finance_charge_rate, c.finance_charge_grace_days
      HAVING sum(i.balance_cents) >= v_min_balance
  LOOP
    -- H2 fix: dedup on the CALENDAR MONTH, not the exact as-of date. Two runs
    -- in the same month (different as-of dates) must not both charge the same
    -- overdue balance; a genuinely new month still charges.
    IF EXISTS (
      SELECT 1
        FROM public.finance_charges fc
        INNER JOIN public.invoices charge_invoice
          ON charge_invoice.id = fc.invoice_id
       WHERE fc.customer_id = v_customer.customer_id
         AND date_trunc('month', fc.period_end) = date_trunc('month', p_as_of_date)
         AND charge_invoice.deleted_at IS NULL
         AND charge_invoice.status NOT IN ('voided', 'cancelled')
    ) THEN
      v_skipped := v_skipped + 1;
      CONTINUE;
    END IF;

    v_charge_amount := ROUND(v_customer.overdue_balance * (v_customer.finance_charge_rate / 100.0 / 12.0));

    IF v_charge_amount > 0 THEN
      v_inv_num := next_invoice_number('misc_charge');

      INSERT INTO public.invoices (
        invoice_number, customer_id, invoice_type, status, invoice_date, due_date,
        total_amount_cents, total_cost_cents,
        header_notes, season, created_by
      ) VALUES (
        -- OVERNIGHT FIX (finding #1): insert as 'draft' — the BEFORE INSERT trigger
        -- rejects any non-draft, non-credit_memo insert. Flipped to 'unposted' below
        -- once the item / finance_charges / audit rows are built. Live literal was 'unposted'.
        v_inv_num, v_customer.customer_id, 'misc_charge', 'draft', p_as_of_date,
        (p_as_of_date + interval '30 days')::date,
        v_charge_amount, 0,
        'Finance charge: ' || v_customer.finance_charge_rate || '% annual on overdue balance of $' ||
        to_char(v_customer.overdue_balance / 100.0, 'FM999,999,990.00') ||
        CASE WHEN v_customer.grace_days > 0
             THEN ' (after ' || v_customer.grace_days || ' day grace period)'
             ELSE '' END,
        CASE WHEN extract(month FROM p_as_of_date) >= 10
             THEN extract(year FROM p_as_of_date)::integer + 1
             ELSE extract(year FROM p_as_of_date)::integer END,
        v_actor
      ) RETURNING id INTO v_invoice_id;

      INSERT INTO public.invoice_items (
        invoice_id, description, quantity, unit_price_cents, extended_cents,
        cost_cents, is_application_fee, sort_order
      ) VALUES (
        v_invoice_id,
        'Finance Charge - ' || v_customer.finance_charge_rate || '% annual rate on overdue balance',
        1, v_charge_amount, v_charge_amount,
        0, false, 1
      );

      INSERT INTO public.finance_charges (
        customer_id, invoice_id, amount_cents, charge_rate,
        base_amount_cents, period_start, period_end, created_by
      ) VALUES (
        v_customer.customer_id, v_invoice_id, v_charge_amount,
        v_customer.finance_charge_rate, v_customer.overdue_balance,
        (p_as_of_date - interval '30 days')::date, p_as_of_date,
        v_actor
      );

      INSERT INTO public.financial_audit_log (
        operation_type,
        entity_type,
        entity_id,
        actor_user_id, total_impact_cents, description
      ) VALUES (
        'finance_charge', 'invoice', v_invoice_id,
        v_actor, v_charge_amount,
        'Finance charge generated for ' || v_customer.farm_name ||
        ': $' || to_char(v_charge_amount / 100.0, 'FM999,999,990.00') ||
        ' at ' || v_customer.finance_charge_rate || '% on $' ||
        to_char(v_customer.overdue_balance / 100.0, 'FM999,999,990.00') || ' overdue'
      );

      -- OVERNIGHT FIX (finding #1): now that the invoice and its child rows are fully
      -- built, flip draft -> unposted (the original intended end state). Allowed by
      -- _enforce_invoice_status_transition (draft -> unposted).
      UPDATE public.invoices SET status = 'unposted' WHERE id = v_invoice_id;

      v_count := v_count + 1;
      v_charges := v_charges || jsonb_build_object(
        'customer', v_customer.farm_name,
        'base_balance_cents', v_customer.overdue_balance,
        'charge_cents', v_charge_amount,
        'rate', v_customer.finance_charge_rate,
        'invoice_number', v_inv_num,
        'grace_days', v_customer.grace_days
      );
    END IF;
  END LOOP;

  v_result := jsonb_build_object(
    'charges_generated', v_count,
    'skipped_already_charged', v_skipped,
    'details', v_charges
  );

  IF p_idempotency_key IS NOT NULL THEN
    PERFORM public._bind_completed_lifecycle_idempotency(
      p_idempotency_key,
      'generate_finance_charges',
      v_contract,
      v_fingerprint,
      v_request,
      v_result
    );
  END IF;

  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.preview_finance_charges(p_as_of_date date)
 RETURNS TABLE(customer_id uuid, customer_name text, account_number text, overdue_balance_cents bigint, charge_rate numeric, grace_days integer, days_overdue integer, charge_amount_cents bigint, finance_charge_enabled boolean, open_credit_cents bigint)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_min_balance bigint;
BEGIN
  PERFORM require_admin();
  IF p_as_of_date IS NULL THEN
    RAISE EXCEPTION 'FINANCE_CHARGE_DATE_REQUIRED';
  END IF;
  IF p_as_of_date > (now() AT TIME ZONE 'America/Chicago')::date THEN
    RAISE EXCEPTION 'FUTURE_FINANCE_CHARGE_DATE: finance charges cannot be previewed for a future business date';
  END IF;
  PERFORM public.check_period_open(p_as_of_date);

  SELECT COALESCE(s.setting_value::bigint, 500)
    INTO v_min_balance
    FROM public.app_settings s
   WHERE s.setting_key = 'finance_charge_min_balance_cents';
  IF v_min_balance IS NULL THEN v_min_balance := 500; END IF;

  RETURN QUERY
  SELECT
    c.id,
    c.farm_name::text,
    c.account_number::text,
    agg.overdue_balance_cents,
    c.finance_charge_rate,
    COALESCE(c.finance_charge_grace_days, 0),
    agg.max_days_overdue,
    ROUND(agg.overdue_balance_cents * (c.finance_charge_rate / 100.0 / 12.0))::bigint,
    COALESCE(c.finance_charge_enabled, true),
    COALESCE(cm.credit_cents, 0)::bigint
  FROM public.customers c
  INNER JOIN (
    SELECT i.customer_id,
           COALESCE(sum(i.balance_cents), 0)::bigint AS overdue_balance_cents,
           max((p_as_of_date - i.due_date))::integer AS max_days_overdue
      FROM public.invoices i
      JOIN public.customers cc ON cc.id = i.customer_id
     WHERE i.status IN ('posted', 'overdue')
       AND i.balance_cents > 0
       AND i.deleted_at IS NULL
       AND i.invoice_type NOT IN ('misc_charge', 'opening_balance')
       AND i.due_date IS NOT NULL
       AND i.due_date < (p_as_of_date - (COALESCE(cc.finance_charge_grace_days, 0) || ' days')::interval)
     GROUP BY i.customer_id
  ) agg ON agg.customer_id = c.id
  LEFT JOIN (
    SELECT ci.customer_id, -SUM(ci.balance_cents) AS credit_cents
      FROM public.invoices ci
     WHERE ci.invoice_type = 'credit_memo'
       AND ci.status = 'posted'
       AND ci.balance_cents < 0
       AND ci.deleted_at IS NULL
     GROUP BY ci.customer_id
  ) cm ON cm.customer_id = c.id
  WHERE c.finance_charge_rate > 0
    AND c.is_active = true
    AND COALESCE(c.finance_charge_enabled, true) = true
    AND agg.overdue_balance_cents >= v_min_balance
    AND ROUND(agg.overdue_balance_cents * (c.finance_charge_rate / 100.0 / 12.0))::bigint > 0
    AND NOT EXISTS (
      SELECT 1
        FROM public.finance_charges fc
        INNER JOIN public.invoices charge_invoice
          ON charge_invoice.id = fc.invoice_id
       WHERE fc.customer_id = c.id
         AND date_trunc('month', fc.period_end) = date_trunc('month', p_as_of_date)
         AND charge_invoice.deleted_at IS NULL
         AND charge_invoice.status NOT IN ('voided', 'cancelled')
    )
  ORDER BY c.farm_name;
END;
$function$;

DO $postflight$
DECLARE v_bad text;
BEGIN
  SELECT string_agg(f.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public._month_close_figures_20270208(date,date)', '8d698eb5f3222da4c32012d2fc7d100e'),
      ('public._get_bottom_line_pnl_cost_impl_20261019(date,date)', 'cf05a76e104972709bd905f9cf871557'),
      ('public._m9_check_records_20270225(uuid,uuid,uuid[],uuid[],uuid[],bigint)', '35adadca56bf928cd603cb868a5c2523')) AS f(sig, md5)
   WHERE (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE oid = to_regprocedure(f.sig)) IS DISTINCT FROM f.md5;
  IF v_bad IS NOT NULL THEN RAISE EXCEPTION 'M14_POSTFLIGHT: not the expected body: %', v_bad; END IF;
  SELECT string_agg(f.name, ', ') INTO v_bad
    FROM (VALUES
      ('get_customer_purchase_summary', '88d35845702c2df65460154b795a8b84'),
      ('get_rep_customer_purchase_flags', 'ebbb1aa6c4480bcfcf02f57dc65058aa'),
      ('get_call_list_prepay_prospects', '0d8bc694b00c8002f33873987dd3df2a'),
      ('get_customer_prep_card', 'c67eef70ac3faa47fd88f9e1c06b5b2e'),
      ('get_customer_year_end_summary', '250bb2e2ea5b19bcfa8e555df74b5ad8'),
      ('_generate_finance_charges_idem_impl_20260721', '2622a1c0ba8e85cdf1b835c88f9dd691'),
      ('preview_finance_charges', '9496901b2964bccdf214a5375f5157ea')) AS f(name, md5)
   WHERE (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = f.name) IS DISTINCT FROM f.md5;
  IF v_bad IS NOT NULL THEN RAISE EXCEPTION 'M14_POSTFLIGHT: re-emitted read or finance-charge body not the expected one: %', v_bad; END IF;
  IF (SELECT array_agg(g.who ORDER BY g.who) FROM (
        SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END AS who
          FROM pg_proc p, aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
         WHERE p.oid = to_regprocedure('public.record_opening_balance(uuid,text,bigint,date,date,text,text,boolean)')
           AND a.privilege_type = 'EXECUTE') g) IS DISTINCT FROM ARRAY['authenticated', 'postgres', 'service_role']::text[]
     OR NOT (SELECT prosecdef FROM pg_proc WHERE oid = to_regprocedure('public.record_opening_balance(uuid,text,bigint,date,date,text,text,boolean)')) THEN
    RAISE EXCEPTION 'M14_POSTFLIGHT: record_opening_balance grants or security differ';
  END IF;
END;
$postflight$;
