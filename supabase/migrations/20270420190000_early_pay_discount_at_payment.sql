-- Written 2026-12-01. STATUS: NOT APPLIED (local candidate). Apply status is tracked only in
-- docs/reference/migrations.d/20270420190000_early_pay_discount_at_payment.md.
--
-- WHY (billing plan M5; Mason 2026-11-04 "Terms and early-pay discount: default from the customer, editable on each
-- sale"; the 4 Nov plan: "taken only when the invoice is paid in full by the discount date", not prorated; Mason
-- 2026-11-25 "an early-pay discount earns no commission"; Taha 2026-12-01: the payment date counts, minimum first):
--   invoices.discount_earned_cents / discount_date were a printed figure only (20260625150000). Nothing ever took the
--   discount off: a grower who paid $1,212.26 on a $1,237.00 invoice with a $24.74 early-pay offer by the date still
--   owed $24.74, which went overdue and drew finance charges (nightly B23).
--
-- WHAT:
--   1. write_offs.kind ('write_off' default, or 'early_pay_discount') and one active early-pay row per invoice
--      (partial unique index). The discount is a write-off row of its own kind: it adds to invoices.write_off_cents,
--      so balance_cents, AR, aging, statements and finance charges see it with no other change, and invoice voids
--      (KI-99) and unpost already handle write-off rows.
--   2. _early_pay_discount_base_cents_20270410(invoice): what the rate applies to. Q1 (Mason, open; recommended):
--      the invoice total less sales tax, charge lines included. A "no" changes only this function.
--   3. _early_pay_prepay_counts_20270410(): Q2 (Mason, open; recommended yes): a prepay applied by the date counts as
--      paid on the Chicago day it was applied. A "no" makes this return false: only cash then qualifies, and an
--      invoice with any prepay applied never takes the discount.
--   4. _early_pay_discount_sync_20270410(invoice, may_take): the one rule, read from the rows, so every money path
--      gives the same answer.
--      TAKE (only when money came in, or when an admin sets the offer): a posted or overdue chemical-sale invoice with
--        an offer (amount above $0 and a date), no early-pay row active, whose balance is EXACTLY the offer; every
--        active payment on it is dated (the payment date typed on Record Payment) on or before the discount date,
--        and every prepay application on it was applied (Chicago day) on or before it; at least one such payment; the
--        invoice's cash and prepay are exactly those rows (no legacy or hand-edited money) and it has no write-off
--        (_early_pay_eligibility_20270410, Sol r1). A credit memo counts toward paid in full (it lowers what is owed; Taha
--        2026-12-01) but alone never earns it. Writes the write-off row (booked today, an open month), adds it to
--        write_off_cents, marks the invoice paid, and one financial_audit_log row (write_off_applied).
--      GIVE BACK: an active early-pay row on an invoice whose balance is above $0 again (a voided or returned check, a
--        prepay or credit taken back), or still $0 but no longer earned by dated payments alone (Sol r2), while the row's booked month (Chicago) is open: the row is reversed (who, when,
--        why), write_off_cents drops, a paid invoice goes back to overdue or posted (reverse_write_off's rule), one
--        write_off_reversed audit row. Booked month closed: left as it is (never write into a closed month; known
--        limit, the M11-M13 follow-up records the give-back in the open month).
--   5. Trigger invoices_early_pay_discount_20270410: a DEFERRABLE INITIALLY DEFERRED constraint trigger, AFTER UPDATE OF
--      paid_amount_cents, prepay_applied_cents, credit_applied_cents on a chemical-sale invoice that has an offer or a
--      write-off, so it judges the writer's finished rows at commit; takes only when cash or prepay changed. No payment writer is re-emitted: allocate_payment, the four prepay applies, credit apply,
--      void_payment and record_returned_check all end in that one UPDATE. Its own write sets only write_off_cents,
--      status and updated_at, so it never fires itself; both are columns the M7 lock lets a closed-month invoice
--      change, so an October invoice paid on time in November still gets its discount.
--   6. set_invoice_early_pay_discount(invoice, rate_pct, discount_date, key): admin only (like the standing
--      discount), key required, replay-bound. A posted or overdue chemical sale in an open month, no discount taken.
--      Rate above 0 and below 100 (two decimals) and a date on or after the invoice date: offer =
--      round(rate x base) cents, half up, above $0 and not above the balance. Rate 0 or NULL removes the offer.
--      One invoice_updated audit row (old and new offer, rate, base). Then the rule runs: an offer equal to the rest
--      owed is taken at once when every payment is dated by its date (Taha 2026-12-01), else refused
--      (EARLY_PAY_NOT_EARNED) and nothing is kept.
--   7. get_invoice_early_pay(invoice_ids): read-only, for anyone who can read those invoices (invoices_select's rule,
--      pinned) or the service role (the emailed PDF): offer, date, base, the rate last set, and the discount taken
--      (amount and Chicago day). The screens and PDFs read the taken amount here, not from the admin-only write_offs
--      rows, so every role sees the same words.
--
-- NOT CHANGED: every payment, prepay, credit, void and return function body; balance_cents; M7's guards; the
-- statement and Transaction Review (an early-pay row prints as a write-off whose reason names the discount);
-- Payment History and Month-End (a discount is not money received); commission (#2149's billed share counts invoice
-- lines, and a write-off is not one; payouts stay off until M16, which counts cash and prepay only); field-application
-- invoices (Mason's lane: their owner-typed "Discount Earned" stays printed only); the customer default (Mon 7 - Wed 9
-- Dec, its own PR). No existing row changes.
-- caller-analysis: set_invoice_early_pay_discount / get_invoice_early_pay :: new, called by the Invoice and Payments
-- screens and the PDF builder in this PR. The three internal helpers and the trigger function have no API EXECUTE.
-- ROLLBACK: scripts/smoke/early-pay-discount-reverse.sql (refused while any early-pay row exists), proven by
-- scripts/smoke/prove-early-pay-discount-real-schema.mjs.

SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE m5_early_pay_tx ON COMMIT DROP AS SELECT pg_current_xact_id()::text AS transaction_id;

DO $preflight$
DECLARE
  v_expr text;
  v_policy text;
  v_count bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('crx:migration:20270410180000_early_pay_discount_at_payment', 0));
  -- Under autocommit the ON COMMIT DROP marker is already gone here.
  IF to_regclass('pg_temp.m5_early_pay_tx') IS NULL THEN
    RAISE EXCEPTION 'M5_EARLY_PAY_PREFLIGHT: apply this file as ONE transaction';
  END IF;
  IF (SELECT transaction_id FROM pg_temp.m5_early_pay_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'M5_EARLY_PAY_PREFLIGHT: apply this file as ONE transaction';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.write_offs'::regclass AND attname = 'kind' AND NOT attisdropped)
     OR to_regprocedure('public._early_pay_discount_sync_20270410(uuid,boolean)') IS NOT NULL
     OR to_regprocedure('public.set_invoice_early_pay_discount(uuid,numeric,date,text)') IS NOT NULL
     OR to_regprocedure('public.get_invoice_early_pay(uuid[])') IS NOT NULL THEN
    RAISE EXCEPTION 'M5_EARLY_PAY_PREFLIGHT: already applied';
  END IF;
  -- The discount lowers the balance through write_off_cents.
  SELECT pg_get_expr(d.adbin, d.adrelid) INTO v_expr
    FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
   WHERE d.adrelid = 'public.invoices'::regclass AND a.attname = 'balance_cents' AND a.attgenerated = 's';
  IF v_expr IS DISTINCT FROM E'((((total_amount_cents - paid_amount_cents) - prepay_applied_cents) - write_off_cents) +\nCASE\n    WHEN (invoice_type = ''credit_memo''::text) THEN credit_applied_cents\n    ELSE (- credit_applied_cents)\nEND)' THEN
    RAISE EXCEPTION 'M5_EARLY_PAY_PREFLIGHT: invoices.balance_cents no longer subtracts write_off_cents: %', v_expr;
  END IF;
  -- M7 lets a closed-month invoice change write_off_cents (and status among posted/paid/overdue).
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.invoices'::regclass AND tgname = 'zzzz_m7_closed_month_invoices'
                    AND position('write_off_cents' IN encode(tgargs, 'escape')) > 0) THEN
    RAISE EXCEPTION 'M7 lock trigger on invoices is missing or no longer frees write_off_cents; re-review M5';
  END IF;
  -- get_invoice_early_pay mirrors the invoices read rule (M8), exactly.
  SELECT string_agg(policyname || ':' || permissive || ':' || cmd || ':' || roles::text || ':' || COALESCE(qual, ''), '|' ORDER BY policyname)
    INTO v_policy
    FROM pg_policies WHERE schemaname = 'public' AND tablename = 'invoices' AND cmd IN ('SELECT', 'ALL');
  IF v_policy IS DISTINCT FROM 'invoices_select:PERMISSIVE:SELECT:{public}:(is_admin() OR is_office() OR (created_by = ( SELECT auth.uid() AS uid)) OR (salesman_id = ( SELECT auth.uid() AS uid)))' THEN
    RAISE EXCEPTION 'M5_EARLY_PAY_PREFLIGHT: the invoices read policy is not the reviewed one (M8): %', v_policy;
  END IF;
  -- The helpers this file calls.
  IF to_regprocedure('public._invoice_sales_tax_cents_20270109(uuid)') IS NULL
     OR to_regprocedure('public._lock_accounting_months(date[],boolean)') IS NULL
     OR to_regprocedure('public.check_period_open(date)') IS NULL
     OR to_regprocedure('public.check_idempotency_intent(text,text,uuid,text)') IS NULL
     OR to_regprocedure('public._replay_fingerprint_20261015(jsonb)') IS NULL
     OR to_regprocedure('public._bind_replay_receipt_20261015(text,text,text)') IS NULL
     OR to_regprocedure('public.save_idempotency(text,text,jsonb)') IS NULL
     OR to_regprocedure('public.is_office()') IS NULL THEN
    RAISE EXCEPTION 'M5_EARLY_PAY_PREFLIGHT: a helper this migration calls is missing';
  END IF;
  -- A chemical sale that already carries an offer would take it on its next payment: none may exist (only field
  -- invoices had a screen for the offer). Invoice writers wait until commit, so none can add one after the count.
  LOCK TABLE public.invoices IN SHARE ROW EXCLUSIVE MODE;
  SELECT count(*) INTO v_count FROM public.invoices
   WHERE invoice_type = 'chemical_sale' AND (COALESCE(discount_earned_cents, 0) <> 0 OR discount_date IS NOT NULL);
  IF v_count > 0 THEN
    RAISE EXCEPTION 'M5_EARLY_PAY_PREFLIGHT: % chemical-sale invoice(s) already carry an early-pay offer; review them first', v_count;
  END IF;
END;
$preflight$;

-- 1. The kind of a write-off, and one active early-pay discount per invoice -------------------------------------
ALTER TABLE public.write_offs ADD COLUMN kind text NOT NULL DEFAULT 'write_off';
ALTER TABLE public.write_offs ADD CONSTRAINT write_offs_kind_check CHECK (kind IN ('write_off', 'early_pay_discount'));
CREATE UNIQUE INDEX write_offs_one_active_early_pay ON public.write_offs (invoice_id)
  WHERE kind = 'early_pay_discount' AND reversed_at IS NULL;
COMMENT ON COLUMN public.write_offs.kind IS
  'M5: write_off (apply_write_off) or early_pay_discount (taken by _early_pay_discount_sync_20270410 when the invoice is paid in full by its discount date).';

-- 2. Q1 (Mason, open): the base the rate applies to. Recommended: the invoice total less sales tax, charges included.
CREATE FUNCTION public._early_pay_discount_base_cents_20270410(p_invoice_id uuid)
 RETURNS bigint
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT i.total_amount_cents - public._invoice_sales_tax_cents_20270109(i.id)
    FROM public.invoices i
   WHERE i.id = p_invoice_id;
$function$;

-- 3. Q2 (Mason, open): does a prepay applied by the date count as paid? Recommended yes.
CREATE FUNCTION public._early_pay_prepay_counts_20270410()
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT true;
$function$;

-- 4. Whether the money on an invoice can earn its discount -------------------------------------------------------
-- Sol r1: only the payments the rule can date count. The invoice's cash must equal its active Record Payment lines
-- (a voided or returned check excluded) and its prepay its prepay applications (not one a returned check took back);
-- any other money (a legacy payment, a hand edit) or a write-off on the invoice (a write-off row, or write_off_cents
-- beyond the early-pay row itself) disqualifies it, so a write-off or an
-- undated amount can never supply part of "paid in full". reason: NULL (qualifies), 'write_off', 'unmatched_money',
-- 'prepay' (Q2 no), 'late_credit' (a credit memo applied after the discount date; Taha 2026-12-08), 'no_payment' or
-- 'late'. paid_on: the latest payment date counted. 8 Dec (Taha, final Sol S1/S3): 'offer_unapproved' when the offer
-- on the row is not the one the admin setter last wrote (its audit row; direct audit DML is revoked), and the credit
-- total must equal its active credit-memo applications like cash and prepay ('unmatched_money').
CREATE FUNCTION public._early_pay_eligibility_20270410(p_invoice_id uuid)
 RETURNS TABLE(reason text, paid_on date)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_inv record;
  v_cash bigint;
  v_prepay bigint;
  v_late boolean;
  v_count bigint;
  v_last date;
  v_other_write_offs bigint;
  v_early_pay bigint;
  v_late_credit boolean;
  v_credit bigint;
  v_approved boolean;
BEGIN
  SELECT paid_amount_cents, prepay_applied_cents, credit_applied_cents, write_off_cents, discount_earned_cents, discount_date
    INTO v_inv FROM public.invoices WHERE id = p_invoice_id;
  SELECT (f.new_values ->> 'offer_cents')::bigint = COALESCE(v_inv.discount_earned_cents, 0)
         AND (f.new_values ->> 'discount_date')::date IS NOT DISTINCT FROM v_inv.discount_date
    INTO v_approved
    FROM public.financial_audit_log f
   WHERE f.entity_type = 'invoice' AND f.entity_id = p_invoice_id AND f.operation_type = 'invoice_updated'
     AND f.new_values ->> 'kind' = 'early_pay_offer'
   ORDER BY f.created_at DESC, f.id DESC LIMIT 1;
  SELECT COALESCE(sum(w.amount_cents) FILTER (WHERE w.kind = 'write_off'), 0),
         COALESCE(sum(w.amount_cents) FILTER (WHERE w.kind = 'early_pay_discount'), 0)
    INTO v_other_write_offs, v_early_pay
    FROM public.write_offs w
   WHERE w.invoice_id = p_invoice_id AND w.reversed_at IS NULL;
  SELECT COALESCE(sum(a.amount_cents), 0) INTO v_cash
    FROM public.invoice_line_allocations a
    JOIN public.allocation_sets s ON s.id = a.allocation_set_id
   WHERE a.invoice_id = p_invoice_id AND s.entity_type = 'payment' AND s.is_active
     AND NOT EXISTS (SELECT 1 FROM public.money_reversals r WHERE r.kind = 'returned_check' AND r.allocation_set_id = s.id);
  SELECT COALESCE(sum(pa.applied_amount_cents), 0) INTO v_prepay
    FROM public.prepay_applications pa
   WHERE pa.invoice_id = p_invoice_id
     AND NOT EXISTS (SELECT 1 FROM public.money_reversal_lines l WHERE l.prepay_application_id = pa.id);
  SELECT bool_or(m.d IS NULL OR m.d > v_inv.discount_date), count(*), max(m.d)
    INTO v_late, v_count, v_last
    FROM (
      SELECT s.payment_date AS d
        FROM public.invoice_line_allocations a
        JOIN public.allocation_sets s ON s.id = a.allocation_set_id
       WHERE a.invoice_id = p_invoice_id AND a.amount_cents > 0 AND s.entity_type = 'payment' AND s.is_active
         AND NOT EXISTS (SELECT 1 FROM public.money_reversals r WHERE r.kind = 'returned_check' AND r.allocation_set_id = s.id)
      UNION ALL
      SELECT (pa.applied_at AT TIME ZONE 'America/Chicago')::date
        FROM public.prepay_applications pa
       WHERE pa.invoice_id = p_invoice_id AND pa.applied_amount_cents > 0
         AND NOT EXISTS (SELECT 1 FROM public.money_reversal_lines l WHERE l.prepay_application_id = pa.id)
    ) m;
  -- H2 (Taha 2026-12-08): a credit memo counts toward paid in full only when it was applied (Chicago day) on or before
  -- the discount date; one applied later means the invoice was not paid in full by the date.
  SELECT COALESCE(bool_or((c.applied_at AT TIME ZONE 'America/Chicago')::date > v_inv.discount_date), false),
         COALESCE(sum(c.amount_cents), 0)
    INTO v_late_credit, v_credit
    FROM public.credit_memo_applications c
   WHERE c.target_invoice_id = p_invoice_id AND c.reversed_at IS NULL;
  paid_on := v_last;
  reason := CASE
    WHEN COALESCE(v_inv.discount_earned_cents, 0) > 0 AND v_approved IS NOT TRUE THEN 'offer_unapproved'
    -- Sol r2: write_off_cents with no row behind it (legacy or a hand edit) counts as a write-off too.
    WHEN v_other_write_offs > 0 OR v_inv.write_off_cents <> v_early_pay THEN 'write_off'
    WHEN v_cash <> v_inv.paid_amount_cents OR v_prepay <> v_inv.prepay_applied_cents
         OR v_credit <> COALESCE(v_inv.credit_applied_cents, 0) THEN 'unmatched_money'
    WHEN v_inv.prepay_applied_cents > 0 AND NOT public._early_pay_prepay_counts_20270410() THEN 'prepay'
    WHEN v_late_credit THEN 'late_credit'
    WHEN v_count = 0 THEN 'no_payment'
    WHEN v_late THEN 'late'
  END;
  RETURN NEXT;
END;
$function$;

-- Whether today's accounting month (Chicago) is closed, under the shared month lock (a close waits for this commit).
CREATE FUNCTION public._early_pay_today_closed_20270410()
 RETURNS boolean
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_today date := (now() AT TIME ZONE 'America/Chicago')::date;
BEGIN
  PERFORM public._lock_accounting_months(ARRAY[v_today], false);
  RETURN EXISTS (SELECT 1 FROM public.accounting_periods WHERE status = 'closed' AND v_today BETWEEN period_start AND period_end);
END;
$function$;

-- 5. The rule ------------------------------------------------------------------------------------------------------
CREATE FUNCTION public._early_pay_discount_sync_20270410(p_invoice_id uuid, p_may_take boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_today date := (now() AT TIME ZONE 'America/Chicago')::date;
  v_inv record;
  v_active record;
  v_booked date;
  v_reason text;
  v_paid_on date;
  v_wo uuid;
  v_status text;
BEGIN
  -- The money writer that fired this already holds the invoice row lock (its UPDATE).
  SELECT id, customer_id, invoice_type, status, deleted_at, balance_cents, prepay_applied_cents, due_date,
         discount_earned_cents, discount_date, invoice_number
    INTO v_inv FROM public.invoices WHERE id = p_invoice_id;
  IF NOT FOUND OR v_inv.invoice_type IS DISTINCT FROM 'chemical_sale' OR v_inv.deleted_at IS NOT NULL THEN
    RETURN;
  END IF;

  SELECT id, amount_cents, created_at INTO v_active
    FROM public.write_offs
   WHERE invoice_id = p_invoice_id AND kind = 'early_pay_discount' AND reversed_at IS NULL;

  IF FOUND THEN
    -- GIVE BACK: no longer paid in full, or still paid but no longer by dated payments alone (Sol r2: a timely check
    -- voided and a late one recorded in the same transaction), while the month the discount was booked in is open.
    IF v_inv.balance_cents = 0 THEN
      SELECT e.reason INTO v_reason FROM public._early_pay_eligibility_20270410(p_invoice_id) e;
    END IF;
    IF v_inv.status IN ('posted', 'overdue', 'paid') AND (v_inv.balance_cents > 0 OR v_reason IS NOT NULL) THEN
      v_booked := (v_active.created_at AT TIME ZONE 'America/Chicago')::date;
      PERFORM public._lock_accounting_months(ARRAY[v_booked], false);
      IF EXISTS (SELECT 1 FROM public.accounting_periods
                  WHERE status = 'closed' AND v_booked BETWEEN period_start AND period_end) THEN
        RETURN;  -- known limit: a closed month is never written; the follow-up records it in the open month
      END IF;
      UPDATE public.write_offs
         SET reversed_at = now(), reversed_by = v_actor,
             reversed_reason = 'Early-pay discount given back: no longer paid in full by '
                               || to_char(v_inv.discount_date, 'MM/DD/YYYY')
                               || CASE WHEN v_reason IS NOT NULL THEN ' (' || v_reason || ')' ELSE '' END
       WHERE id = v_active.id;
      v_status := CASE WHEN v_inv.status = 'paid'
                       THEN CASE WHEN v_inv.due_date IS NOT NULL AND v_inv.due_date < v_today THEN 'overdue' ELSE 'posted' END
                       ELSE v_inv.status END;
      UPDATE public.invoices
         SET write_off_cents = GREATEST(write_off_cents - v_active.amount_cents, 0), status = v_status, updated_at = now()
       WHERE id = p_invoice_id;
      INSERT INTO public.financial_audit_log (operation_type, entity_type, entity_id, actor_user_id, actor_role,
                                              old_values, new_values, total_impact_cents, description)
      VALUES ('write_off_reversed', 'write_off', v_active.id, v_actor, (SELECT role FROM public.profiles WHERE id = v_actor),
              jsonb_build_object('kind', 'early_pay_discount', 'invoice_id', p_invoice_id, 'invoice_status', v_inv.status,
                                 'amount_cents', v_active.amount_cents),
              jsonb_build_object('kind', 'early_pay_discount', 'invoice_status', v_status, 'reversed_at', now(), 'reason', v_reason),
              v_active.amount_cents,
              format('Early-pay discount of $%s on invoice %s given back: no longer paid in full by %s',
                     to_char(v_active.amount_cents / 100.0, 'FM999,999,990.00'), v_inv.invoice_number,
                     to_char(v_inv.discount_date, 'MM/DD/YYYY')));
    END IF;
    RETURN;
  END IF;

  -- TAKE: paid in full by the discount date.
  IF NOT p_may_take OR v_inv.status NOT IN ('posted', 'overdue')
     OR COALESCE(v_inv.discount_earned_cents, 0) <= 0 OR v_inv.discount_date IS NULL
     OR v_inv.balance_cents <> v_inv.discount_earned_cents THEN
    RETURN;
  END IF;
  SELECT e.reason, e.paid_on INTO v_reason, v_paid_on FROM public._early_pay_eligibility_20270410(p_invoice_id) e;
  IF v_reason IS NOT NULL THEN
    RETURN;
  END IF;

  -- H1 (Taha 2026-12-08): the discount is booked today. When today's month is closed the payment still saves and no
  -- discount is taken (get_invoice_early_pay says why: month_closed); never raise inside the payment's commit.
  IF public._early_pay_today_closed_20270410() THEN
    RETURN;
  END IF;
  INSERT INTO public.write_offs (invoice_id, customer_id, amount_cents, reason, approved_by, created_by, kind)
  VALUES (p_invoice_id, v_inv.customer_id, v_inv.discount_earned_cents,
          'Early-pay discount: paid in full by ' || to_char(v_inv.discount_date, 'MM/DD/YYYY'),
          v_actor, v_actor, 'early_pay_discount')
  RETURNING id INTO v_wo;
  UPDATE public.invoices
     SET write_off_cents = write_off_cents + v_inv.discount_earned_cents, status = 'paid', updated_at = now()
   WHERE id = p_invoice_id;
  INSERT INTO public.financial_audit_log (operation_type, entity_type, entity_id, actor_user_id, actor_role,
                                          new_values, total_impact_cents, description)
  VALUES ('write_off_applied', 'write_off', v_wo, v_actor, (SELECT role FROM public.profiles WHERE id = v_actor),
          jsonb_build_object('kind', 'early_pay_discount', 'invoice_id', p_invoice_id,
                             'amount_cents', v_inv.discount_earned_cents, 'discount_date', v_inv.discount_date,
                             'last_payment_date', v_paid_on),
          -v_inv.discount_earned_cents,
          format('Early-pay discount of $%s on invoice %s: paid in full by %s',
                 to_char(v_inv.discount_earned_cents / 100.0, 'FM999,999,990.00'), v_inv.invoice_number,
                 to_char(v_inv.discount_date, 'MM/DD/YYYY')));
END;
$function$;

-- 6. Every money writer ends in this UPDATE -----------------------------------------------------------------------
CREATE FUNCTION public._early_pay_discount_on_money_20270410()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  -- Take when the cash or prepay on the invoice changed (a payment in, or a late one voided); a credit memo alone
  -- never earns it. Give back on any change that leaves a balance.
  PERFORM public._early_pay_discount_sync_20270410(NEW.id,
    (NEW.paid_amount_cents, NEW.prepay_applied_cents) IS DISTINCT FROM (OLD.paid_amount_cents, OLD.prepay_applied_cents));
  RETURN NULL;
END;
$function$;

-- Deferred to commit: a writer that changes the invoice before its payment rows (void_payment marks the set inactive
-- after the invoice) is judged on its finished rows, not halfway (prover case 7c). It fires once per change and the
-- rule reads the invoice as it is then, so several changes in one transaction give one answer.
CREATE CONSTRAINT TRIGGER invoices_early_pay_discount_20270410
  AFTER UPDATE OF paid_amount_cents, prepay_applied_cents, credit_applied_cents ON public.invoices
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.invoice_type = 'chemical_sale'
        AND (NEW.discount_earned_cents > 0 OR NEW.write_off_cents > 0)
        AND (OLD.paid_amount_cents, OLD.prepay_applied_cents, OLD.credit_applied_cents)
            IS DISTINCT FROM (NEW.paid_amount_cents, NEW.prepay_applied_cents, NEW.credit_applied_cents))
  EXECUTE FUNCTION public._early_pay_discount_on_money_20270410();

-- 6b. Unpost clears the offer (Mason's review MED 3): it is fixed cents of the posted total, so an edited and reposted
-- invoice would otherwise take the old amount. The admin sets it again after the repost. One audit row.
CREATE FUNCTION public._early_pay_offer_cleared_on_unpost_20270410()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor uuid := auth.uid();
BEGIN
  IF v_actor IS NOT NULL THEN
    INSERT INTO public.financial_audit_log (operation_type, entity_type, entity_id, actor_user_id, actor_role, old_values,
                                            new_values, total_impact_cents, description)
    VALUES ('invoice_updated', 'invoice', NEW.id, v_actor, (SELECT role FROM public.profiles WHERE id = v_actor),
            jsonb_build_object('kind', 'early_pay_offer', 'offer_cents', OLD.discount_earned_cents, 'discount_date', OLD.discount_date),
            jsonb_build_object('kind', 'early_pay_offer', 'offer_cents', 0, 'discount_date', NULL, 'rate_pct', NULL, 'reason', 'unposted'),
            0, format('Early-pay discount cleared from invoice %s when it was unposted', NEW.invoice_number));
  END IF;
  NEW.discount_earned_cents := 0;
  NEW.discount_date := NULL;
  RETURN NEW;
END;
$function$;

CREATE TRIGGER invoices_early_pay_offer_cleared_on_unpost_20270410
  BEFORE UPDATE OF status ON public.invoices
  FOR EACH ROW
  WHEN (NEW.invoice_type = 'chemical_sale' AND OLD.status IN ('posted', 'overdue') AND NEW.status NOT IN ('posted', 'overdue', 'paid')
        AND (COALESCE(NEW.discount_earned_cents, 0) <> 0 OR NEW.discount_date IS NOT NULL))
  EXECUTE FUNCTION public._early_pay_offer_cleared_on_unpost_20270410();

-- 6c. An early-pay row is reversed only by the rule (Taha 2026-12-08, final Sol S2): reverse_write_off on a discount
-- the invoice still earns would reopen it for the discount with no money change to fire the rule again. Refused while
-- the invoice's money alone (cash, prepay, credit; not write_off_cents, which reverse_write_off lowers first) leaves
-- exactly this discount and that money still earns it. The rule's give-back (a balance, or money it no longer counts)
-- and void_invoice (it deletes the prepay applications first: unmatched_money) pass.
CREATE FUNCTION public._early_pay_reverse_guard_20270410()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_reason text;
BEGIN
  SELECT e.reason INTO v_reason FROM public._early_pay_eligibility_20270410(OLD.invoice_id) e;
  IF EXISTS (SELECT 1 FROM public.invoices i WHERE i.id = OLD.invoice_id
                AND i.total_amount_cents - COALESCE(i.paid_amount_cents, 0) - COALESCE(i.prepay_applied_cents, 0)
                    - COALESCE(i.credit_applied_cents, 0) = OLD.amount_cents)
     AND (v_reason IS NULL OR v_reason = 'write_off') THEN
    RAISE EXCEPTION 'EARLY_PAY_REVERSE_REFUSED: this early-pay discount was earned (paid in full by its date); it comes off only when a payment is voided or returned'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE TRIGGER write_offs_early_pay_reverse_guard_20270410
  BEFORE UPDATE OF reversed_at ON public.write_offs
  FOR EACH ROW
  WHEN (OLD.kind = 'early_pay_discount' AND OLD.reversed_at IS NULL AND NEW.reversed_at IS NOT NULL)
  EXECUTE FUNCTION public._early_pay_reverse_guard_20270410();

-- 7. The admin sets the offer on each invoice ("editable on each sale") -------------------------------------------
CREATE FUNCTION public.set_invoice_early_pay_discount(p_invoice_id uuid, p_rate_pct numeric, p_discount_date date,
                                                      p_idempotency_key text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_inv public.invoices%ROWTYPE;
  v_fingerprint text;
  v_replay jsonb;
  v_base bigint;
  v_offer bigint := 0;
  v_date date;
  v_result jsonb;
  v_remove boolean := COALESCE(p_rate_pct, 0) = 0;
  v_reason text;
BEGIN
  -- IS NOT TRUE: a NULL from is_admin() refuses too.
  IF v_actor IS NULL OR public.is_admin() IS NOT TRUE THEN
    RAISE EXCEPTION 'EARLY_PAY_ADMIN_ONLY: only an admin can set an invoice''s early-pay discount' USING ERRCODE = '42501';
  END IF;
  IF NOT v_remove AND (p_rate_pct <= 0 OR p_rate_pct >= 100 OR p_rate_pct <> round(p_rate_pct, 2)) THEN
    RAISE EXCEPTION 'EARLY_PAY_RATE_INVALID: the rate is above 0 and below 100%%, with at most two decimals' USING ERRCODE = '22023';
  END IF;
  IF NOT v_remove AND (p_discount_date IS NULL OR NOT isfinite(p_discount_date)) THEN
    RAISE EXCEPTION 'EARLY_PAY_DATE_REQUIRED: pick the date the invoice must be paid in full by' USING ERRCODE = '22023';
  END IF;

  v_fingerprint := public._replay_fingerprint_20261015(jsonb_build_object('invoice_id', p_invoice_id,
    'rate_pct', CASE WHEN v_remove THEN NULL ELSE p_rate_pct END, 'discount_date', CASE WHEN v_remove THEN NULL ELSE p_discount_date END));
  v_replay := public.check_idempotency_intent(p_idempotency_key, 'set_invoice_early_pay_discount', v_actor, v_fingerprint);
  IF v_replay IS NOT NULL THEN
    RETURN v_replay -> 'result';
  END IF;

  SELECT * INTO v_inv FROM public.invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND OR v_inv.deleted_at IS NOT NULL OR v_inv.invoice_type <> 'chemical_sale'
     OR v_inv.status NOT IN ('posted', 'overdue') THEN
    RAISE EXCEPTION 'EARLY_PAY_INVOICE_NOT_OPEN: an early-pay discount is set on a posted chemical-sale invoice that is not paid'
      USING ERRCODE = '22023';
  END IF;
  PERFORM public.check_period_open(v_inv.invoice_date);
  IF EXISTS (SELECT 1 FROM public.write_offs WHERE invoice_id = v_inv.id AND kind = 'early_pay_discount' AND reversed_at IS NULL) THEN
    RAISE EXCEPTION 'EARLY_PAY_ALREADY_TAKEN: this invoice''s early-pay discount was already taken' USING ERRCODE = '22023';
  END IF;

  v_base := public._early_pay_discount_base_cents_20270410(v_inv.id);
  IF NOT v_remove THEN
    IF p_discount_date < v_inv.invoice_date THEN
      RAISE EXCEPTION 'EARLY_PAY_DATE_BEFORE_INVOICE: the date is on or after the invoice date (%)', to_char(v_inv.invoice_date, 'MM/DD/YYYY')
        USING ERRCODE = '22023';
    END IF;
    -- Whole cents, half up, in exact integer arithmetic (rate in hundredths of a percent; Sol r1).
    v_offer := div(2 * v_base * (p_rate_pct * 100)::bigint + 10000, 20000)::bigint;
    IF v_offer <= 0 THEN
      RAISE EXCEPTION 'EARLY_PAY_AMOUNT_ZERO: % of this invoice rounds to $0.00', p_rate_pct || '%' USING ERRCODE = '22023';
    END IF;
    IF v_offer > v_inv.balance_cents THEN
      RAISE EXCEPTION 'EARLY_PAY_ABOVE_BALANCE: the discount ($%) is more than the balance still owed ($%)',
        to_char(v_offer / 100.0, 'FM999,999,990.00'), to_char(v_inv.balance_cents / 100.0, 'FM999,999,990.00')
        USING ERRCODE = '22023';
    END IF;
    v_date := p_discount_date;
  END IF;

  UPDATE public.invoices SET discount_earned_cents = v_offer, discount_date = v_date, updated_at = now() WHERE id = v_inv.id;
  INSERT INTO public.financial_audit_log (operation_type, entity_type, entity_id, actor_user_id, actor_role, old_values,
                                          new_values, total_impact_cents, description)
  VALUES ('invoice_updated', 'invoice', v_inv.id, v_actor, (SELECT role FROM public.profiles WHERE id = v_actor),
          jsonb_build_object('kind', 'early_pay_offer', 'offer_cents', v_inv.discount_earned_cents, 'discount_date', v_inv.discount_date),
          jsonb_build_object('kind', 'early_pay_offer', 'offer_cents', v_offer, 'discount_date', v_date,
                             'rate_pct', CASE WHEN v_remove THEN NULL ELSE p_rate_pct END, 'base_cents', v_base),
          0,
          CASE WHEN v_remove THEN format('Early-pay discount removed from invoice %s', v_inv.invoice_number)
               ELSE format('Early-pay discount on invoice %s set to %s%% ($%s) if paid in full by %s', v_inv.invoice_number,
                           trim_scale(p_rate_pct), to_char(v_offer / 100.0, 'FM999,999,990.00'), to_char(v_date, 'MM/DD/YYYY')) END);

  -- An invoice already paid down to the new offer by its date takes it now (Taha 2026-12-01: an offer set after an
  -- on-time payment settles at once). An offer nothing could ever earn (a write-off, money it cannot date, a payment
  -- or credit after the date: Mason's review MED 1 / Sol H6) is refused at any amount, so no PDF or screen promises
  -- it. Judged after the UPDATE (the new date); a refusal rolls the whole call back.
  IF NOT v_remove THEN
    SELECT e.reason INTO v_reason FROM public._early_pay_eligibility_20270410(v_inv.id) e;
    IF v_reason IS NULL AND v_offer = v_inv.balance_cents AND public._early_pay_today_closed_20270410() THEN
      v_reason := 'month_closed';
    END IF;
    IF v_reason IN ('offer_unapproved', 'write_off', 'unmatched_money', 'prepay', 'late', 'late_credit')
       OR (v_offer = v_inv.balance_cents AND v_reason IS NOT NULL) THEN
      RAISE EXCEPTION 'EARLY_PAY_NOT_EARNED: this discount ($%) could not be taken: %',
        to_char(v_offer / 100.0, 'FM999,999,999,999,999,990.00'),
        CASE v_reason
          WHEN 'late' THEN 'a payment on it is dated after ' || to_char(v_date, 'MM/DD/YYYY')
          WHEN 'write_off' THEN 'part of it was written off'
          WHEN 'unmatched_money' THEN 'part of its money has no dated payment'
          WHEN 'prepay' THEN 'prepay does not count toward the discount'
          WHEN 'late_credit' THEN 'a credit was applied to it after ' || to_char(v_date, 'MM/DD/YYYY')
          WHEN 'month_closed' THEN 'today''s accounting month is closed'
          WHEN 'offer_unapproved' THEN 'its offer was not set by an admin'
          ELSE 'nothing has been paid on it' END
        USING ERRCODE = '22023';
    END IF;
  END IF;
  PERFORM public._early_pay_discount_sync_20270410(v_inv.id, true);

  v_result := jsonb_build_object('invoice_id', v_inv.id, 'offer_cents', v_offer, 'discount_date', v_date,
    'rate_pct', CASE WHEN v_remove THEN NULL ELSE p_rate_pct END, 'base_cents', v_base,
    'taken_cents', COALESCE((SELECT amount_cents FROM public.write_offs WHERE invoice_id = v_inv.id
                               AND kind = 'early_pay_discount' AND reversed_at IS NULL), 0));
  PERFORM public.save_idempotency(p_idempotency_key, 'set_invoice_early_pay_discount', v_result);
  PERFORM public._bind_replay_receipt_20261015(p_idempotency_key, 'set_invoice_early_pay_discount', v_fingerprint);
  RETURN v_result;
END;
$function$;

-- 8. Offer and discount taken, as the screens and PDFs print them --------------------------------------------------
CREATE FUNCTION public.get_invoice_early_pay(p_invoice_ids uuid[])
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_service boolean := COALESCE(auth.role(), '') = 'service_role';
  v_today date := (now() AT TIME ZONE 'America/Chicago')::date;
  v_today_closed boolean;
BEGIN
  IF v_actor IS NULL AND NOT v_service THEN
    RAISE EXCEPTION 'AUTH_REQUIRED' USING ERRCODE = '42501';
  END IF;
  IF COALESCE(cardinality(p_invoice_ids), 0) > 500 THEN
    RAISE EXCEPTION 'EARLY_PAY_READ_TOO_MANY: at most 500 invoices per read' USING ERRCODE = '22023';
  END IF;
  -- No month lock in a read: a close racing this read only changes the words, never money.
  v_today_closed := EXISTS (SELECT 1 FROM public.accounting_periods WHERE status = 'closed' AND v_today BETWEEN period_start AND period_end);
  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
             'invoice_id', i.id,
             'offer_cents', COALESCE(i.discount_earned_cents, 0),
             'discount_date', i.discount_date,
             'base_cents', public._early_pay_discount_base_cents_20270410(i.id),
             'rate_pct', (SELECT (f.new_values ->> 'rate_pct')::numeric FROM public.financial_audit_log f
                           WHERE f.entity_type = 'invoice' AND f.entity_id = i.id AND f.operation_type = 'invoice_updated'
                             AND f.new_values ->> 'kind' = 'early_pay_offer'
                           ORDER BY f.created_at DESC, f.id DESC LIMIT 1),
             'taken_cents', COALESCE(w.amount_cents, 0),
             'taken_on', (w.created_at AT TIME ZONE 'America/Chicago')::date,
             -- the latest payment date counted, and why an open offer can no longer be earned (NULL = it still can)
             'paid_on', e.paid_on,
             'blocked', CASE WHEN w.id IS NOT NULL THEN NULL
                             WHEN e.reason IN ('offer_unapproved', 'write_off', 'unmatched_money', 'prepay', 'late', 'late_credit') THEN e.reason
                             WHEN v_today_closed AND COALESCE(i.discount_earned_cents, 0) > 0 THEN 'month_closed' END)
             ORDER BY i.id)
      FROM public.invoices i
      LEFT JOIN public.write_offs w ON w.invoice_id = i.id AND w.kind = 'early_pay_discount' AND w.reversed_at IS NULL
      CROSS JOIN LATERAL public._early_pay_eligibility_20270410(i.id) e
     WHERE i.id = ANY (p_invoice_ids)
       AND i.invoice_type = 'chemical_sale'
       -- invoices_select (M8), pinned by the preflight; the service role reads for the emailed PDF.
       AND (v_service OR public.is_admin() OR public.is_office() OR i.created_by = v_actor OR i.salesman_id = v_actor)
  ), '[]'::jsonb);
END;
$function$;

ALTER FUNCTION public._early_pay_discount_base_cents_20270410(uuid) OWNER TO postgres;
ALTER FUNCTION public._early_pay_prepay_counts_20270410() OWNER TO postgres;
ALTER FUNCTION public._early_pay_eligibility_20270410(uuid) OWNER TO postgres;
ALTER FUNCTION public._early_pay_discount_sync_20270410(uuid, boolean) OWNER TO postgres;
ALTER FUNCTION public._early_pay_discount_on_money_20270410() OWNER TO postgres;
ALTER FUNCTION public._early_pay_today_closed_20270410() OWNER TO postgres;
ALTER FUNCTION public._early_pay_offer_cleared_on_unpost_20270410() OWNER TO postgres;
ALTER FUNCTION public._early_pay_reverse_guard_20270410() OWNER TO postgres;
ALTER FUNCTION public.set_invoice_early_pay_discount(uuid, numeric, date, text) OWNER TO postgres;
ALTER FUNCTION public.get_invoice_early_pay(uuid[]) OWNER TO postgres;
REVOKE ALL ON FUNCTION public._early_pay_discount_base_cents_20270410(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._early_pay_prepay_counts_20270410() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._early_pay_eligibility_20270410(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._early_pay_discount_sync_20270410(uuid, boolean) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._early_pay_discount_on_money_20270410() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._early_pay_today_closed_20270410() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._early_pay_offer_cleared_on_unpost_20270410() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._early_pay_reverse_guard_20270410() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.set_invoice_early_pay_discount(uuid, numeric, date, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_invoice_early_pay(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_invoice_early_pay_discount(uuid, numeric, date, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_invoice_early_pay(uuid[]) TO authenticated, service_role;

DO $postflight$
BEGIN
  IF (SELECT count(*) FROM pg_trigger WHERE tgrelid = 'public.invoices'::regclass
         AND tgname IN ('invoices_early_pay_discount_20270410', 'invoices_early_pay_offer_cleared_on_unpost_20270410')
         AND tgenabled = 'O') <> 2
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.write_offs'::regclass
                     AND tgname = 'write_offs_early_pay_reverse_guard_20270410' AND tgenabled = 'O')
     OR NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'write_offs_one_active_early_pay')
     OR (SELECT count(*) FROM public.write_offs WHERE kind <> 'write_off') <> 0
     OR has_function_privilege('authenticated', 'public._early_pay_discount_sync_20270410(uuid,boolean)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.get_invoice_early_pay(uuid[])', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.set_invoice_early_pay_discount(uuid,numeric,date,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'M5_EARLY_PAY_POSTFLIGHT: objects, grants or rows are not as reviewed';
  END IF;
  RAISE NOTICE 'M5_EARLY_PAY_POSTFLIGHT_OK';
END;
$postflight$;
