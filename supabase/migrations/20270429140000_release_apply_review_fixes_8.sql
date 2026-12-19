-- Written 2026-12-16. Apply status is tracked in docs/reference/migrations.d/.
-- Apply in one transaction as postgres (psql -1). Round history, rationale and design notes: see
-- docs/reference/migrations.d/20270429140000_release_apply_review_fixes_8.md ("Design notes (moved from the migration)").
SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE release_apply_review_fixes_8_tx ON COMMIT DROP AS SELECT pg_current_xact_id()::text AS transaction_id;

DO $preflight$
DECLARE
  v_bad text;
BEGIN
  -- Two steps: in autocommit the temp table is already gone, and a query naming it would fail before the clear refusal.
  IF to_regclass('pg_temp.release_apply_review_fixes_8_tx') IS NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_PREFLIGHT: run as one transaction';
  END IF;
  IF (SELECT transaction_id FROM pg_temp.release_apply_review_fixes_8_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_PREFLIGHT: run as one transaction';
  END IF;
  IF to_regprocedure('public._activity_is_billing(text,text)') IS NOT NULL
     OR to_regprocedure('public._activity_feed_from_billing_record()') IS NOT NULL
     OR to_regprocedure('public._job_visible_to_caller()') IS NOT NULL
     OR to_regprocedure('public._job_action_authorized_now(uuid)') IS NOT NULL
     OR to_regprocedure('public._complete_job_work_canonical(jsonb)') IS NOT NULL
     OR to_regprocedure('public._complete_job_work_check(jsonb)') IS NOT NULL
     OR to_regprocedure('public._delivery_action_authorized_now(uuid)') IS NOT NULL
     OR to_regprocedure('public._job_applied_info_rep_may_write(uuid)') IS NOT NULL
     OR to_regprocedure('public._job_applied_info_advances_job()') IS NOT NULL
     OR to_regprocedure('public._field_acres_advance_jobs()') IS NOT NULL
     OR to_regprocedure('public._job_applied_info_job_open(uuid)') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_constraint WHERE conname IN ('quote_items_acres_finite_nonneg_chk',
                  'job_fields_acres_to_treat_finite_nonneg_chk', 'jobs_total_acres_finite_nonneg_chk',
                  'fields_total_acres_finite_nonneg_chk', 'application_record_fields_acres_finite_nonneg_chk',
                  'application_records_total_acres_finite_nonneg_chk', 'application_records_planned_acres_finite_nonneg_chk',
                  'job_applied_info_gallons_finite_nonneg_chk', 'job_applied_info_times_finite_chk',
                  'application_records_total_volume_finite_nonneg_chk', 'application_records_application_date_finite_chk',
                  'quote_items_actual_rate_finite_chk', 'job_chemicals_rate_per_acre_finite_chk'))
     OR EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.offline_action_receipts'::regclass
                AND attname = 'staged_version' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_PREFLIGHT: already applied';
  END IF;
  -- The bodies replaced, plus the Start wrapper left as it is.
  SELECT string_agg(e.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public._check_duplicate_receipt_20261213(uuid,text[],bigint,text,uuid,text,text,jsonb)', '8b8bdbb533516a29701f842f92737a4e', false, '{postgres=X/postgres}'),
      ('public._start_job_replay_impl_20261015(uuid,uuid,text)', 'ed05015351598b428fc58cea215c53c1', true, '{postgres=X/postgres}'),
      ('public._activity_row_hidden_from_caller(text,text)', '819dbf02732897fc8799a023b254c8fe', false, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public._complete_job_replay_impl_20261015(uuid,jsonb,uuid,text)', '86353f999898888cd0bfcc172302f6b7', true, '{postgres=X/postgres}'),
      ('public.complete_job(uuid,jsonb,uuid,text)', '841a0b5fc92f5c9245fd3d16fcbca7a8', true, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public.stage_offline_action(uuid,text,uuid,integer,timestamp with time zone,jsonb,text,timestamp with time zone)', '47e95e851c97a91acef3a3e1196bd2f1', true, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public._edit_prepay_credit_replay_impl_20261015(uuid,bigint,text,text,text,uuid,text)', '4d78fc3bcad1046cfe2bb26610f24270', true, '{postgres=X/postgres}'),
      ('public.process_offline_action(uuid,text)', '499e9b58a22430b2d657967ec1270699', true, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public.start_job(uuid,uuid,text)', '4200e7e704d3adcedb556802c436ffe0', true, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public._cmp_choice(text,jsonb,text)', '3b824226360cc1ff71649c415007efec', false, '{postgres=X/postgres}'),
      ('public.get_job_billed_customers(uuid)', '316d0eb63b76ef9a640a70db22b4f40c', true, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public._void_payment_replay_impl_20261015(uuid,text,uuid,text)', '9b95839c63cb1d26f3c6d876a7ce7dfc', true, '{postgres=X/postgres}'),
      ('public._delete_prepay_credit_replay_impl_20261015(uuid,text,uuid,text)', '9fb6f352ef7d5d41e21656092198e98b', true, '{postgres=X/postgres}'),
      ('public._apply_label_correction(uuid,jsonb,text,text,text)', '96e65035c3cff8bf0327686b69d8c8f6', true, '{postgres=X/postgres}')
    ) AS e(sig, body_md5, secdef, acl)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(e.sig)
   WHERE p.oid IS NULL
      OR md5(replace(p.prosrc, chr(13), '')) <> e.body_md5
      OR pg_get_userbyid(p.proowner) <> 'postgres' OR p.prosecdef IS DISTINCT FROM e.secdef
      OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
      OR p.proacl::text IS DISTINCT FROM e.acl;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_PREFLIGHT: body, owner, search_path or grants wrong for: %', v_bad;
  END IF;
  -- Receipts: the lookup's callers are the three receipt writers reviewed (each takes the customer receipt lock first).
  SELECT string_agg(p.proname, ',' ORDER BY p.proname) INTO v_bad
    FROM pg_proc p WHERE p.prosrc ~ '_check_duplicate_receipt_20261213\(' AND p.proname <> '_check_duplicate_receipt_20261213';
  IF v_bad IS DISTINCT FROM '_create_prepay_check_splits_replay_impl_20261015,_edit_prepay_credit_replay_impl_20261015,allocate_payment' THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_PREFLIGHT: duplicate lookup callers are not the three reviewed: %', v_bad;
  END IF;
  -- Billing activity: activity_insert is the feed's only insert policy and is as 20270427170000 left it; the feed is
  -- owned by postgres without FORCE ROW LEVEL SECURITY, so the definer writers (owner postgres) are not bound by it; the
  -- columns the feed triggers read exist, and write-offs have exactly the two reviewed kinds.
  IF (SELECT count(*) FROM pg_policy WHERE polrelid = 'public.activity_feed'::regclass AND polcmd IN ('a', '*')) <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_policy
        WHERE polrelid = 'public.activity_feed'::regclass AND polname = 'activity_insert' AND polcmd = 'a' AND polpermissive
          AND polroles = ARRAY['authenticated'::regrole]::oid[] AND polqual IS NULL
          AND pg_get_expr(polwithcheck, polrelid) =
              '((performed_by = ( SELECT auth.uid() AS uid)) AND (event_type !~~ ''auth\_password\_reset%''::text) AND (event_type <> ''duplicate_check_recorded_anyway''::text))')
     OR NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.activity_feed'::regclass AND relrowsecurity AND NOT relforcerowsecurity
                     AND pg_get_userbyid(relowner) = 'postgres')
     OR (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public'
          AND (table_name, column_name) IN (('write_offs', 'kind'), ('write_offs', 'created_by'), ('write_offs', 'reason'),
                                            ('returns', 'return_number'), ('returns', 'credited_by'), ('returns', 'customer_id'),
                                            ('financial_audit_log', 'actor_user_id'), ('financial_audit_log', 'new_values'),
                                            ('prepay_applications', 'applied_by'), ('prepay_credits', 'customer_id'))) <> 10
     OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.write_offs'::regclass AND contype = 'c'
                     AND pg_get_constraintdef(oid) = 'CHECK ((kind = ANY (ARRAY[''write_off''::text, ''early_pay_discount''::text])))')
     OR EXISTS (SELECT 1 FROM pg_trigger WHERE NOT tgisinternal AND tgname = 'zz_activity_feed_from_billing_record') THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_PREFLIGHT: activity_feed insert policy, row security or billing records are not the ones reviewed';
  END IF;
  -- The feed's billing entries are built from these records, so no signed-in user may insert them. Same reviewed role
  -- set as 20270429130000 (authenticator, pg_write_all_data, postgres, supabase_*), plus service_role (the server key);
  -- authenticated's INSERT on write_offs (20260727145843, admins only) is the one grant revoked below.
  SELECT string_agg(r.rolname || ':' || t.tab, ',' ORDER BY r.rolname, t.tab) INTO v_bad
    FROM pg_roles r
    CROSS JOIN (VALUES ('public.write_offs'), ('public.prepay_applications'), ('public.financial_audit_log'), ('public.returns')) t(tab)
   WHERE NOT r.rolsuper
     AND r.rolname NOT IN ('authenticator', 'pg_write_all_data', 'postgres', 'service_role')
     AND r.rolname NOT LIKE 'supabase\_%'
     AND NOT pg_has_role(r.oid, (SELECT relowner FROM pg_class WHERE oid = t.tab::regclass), 'MEMBER')
     AND NOT (r.rolname = 'authenticated' AND t.tab = 'public.write_offs')
     AND EXISTS (SELECT 1 FROM pg_roles i WHERE pg_has_role(r.oid, i.oid, 'MEMBER') AND has_any_column_privilege(i.oid, t.tab, 'INSERT'));
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_PREFLIGHT: these roles can insert billing records directly: %', v_bad;
  END IF;
  -- Job ids: Billing Office and field roles have no read on jobs (jobs_select: admin and sales reps only), and only the
  -- reviewed wrappers call the private Start and Complete bodies.
  IF (SELECT count(*) FROM pg_policy WHERE polrelid = 'public.jobs'::regclass AND polcmd IN ('r', '*')) <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.jobs'::regclass AND polname = 'jobs_select' AND polcmd = 'r'
                     AND pg_get_expr(polqual, polrelid) = '(is_admin() OR is_sales_rep())') THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_PREFLIGHT: jobs read policy is not the one reviewed';
  END IF;
  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO v_bad
    FROM pg_proc p
   WHERE (p.prosrc ~ '_start_job_replay_impl_20261015\(' AND p.oid <> 'public.start_job(uuid,uuid,text)'::regprocedure)
      OR (p.prosrc ~ '_complete_job_replay_impl_20261015\(' AND p.oid <> 'public.complete_job(uuid,jsonb,uuid,text)'::regprocedure);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_PREFLIGHT: unexpected callers of the private Start or Complete body: %', v_bad;
  END IF;
END;
$preflight$;

DO $preflight_r23$
BEGIN
  IF (SELECT count(*) FROM pg_policy p
       WHERE p.polrelid = 'public.job_applied_info'::regclass
         AND ((p.polname = 'job_applied_info_insert' AND p.polcmd = 'a' AND p.polqual IS NULL
               AND pg_get_expr(p.polwithcheck, p.polrelid) = '(is_admin() OR is_sales_rep() OR (is_applicator() AND (EXISTS ( SELECT 1
   FROM jobs_crew j
  WHERE ((j.id = job_applied_info.job_id) AND (j.applicator_id = ( SELECT auth.uid() AS uid)))))))')
           OR (p.polname = 'job_applied_info_update' AND p.polcmd = 'w'
               AND pg_get_expr(p.polqual, p.polrelid) = '(is_admin() OR is_sales_rep() OR (is_applicator() AND (EXISTS ( SELECT 1
   FROM jobs_crew j
  WHERE ((j.id = job_applied_info.job_id) AND (j.applicator_id = ( SELECT auth.uid() AS uid)))))))'
               AND pg_get_expr(p.polwithcheck, p.polrelid) = '(is_admin() OR is_sales_rep() OR (is_applicator() AND (EXISTS ( SELECT 1
   FROM jobs_crew j
  WHERE ((j.id = job_applied_info.job_id) AND (j.applicator_id = ( SELECT auth.uid() AS uid)))))))'))) <> 2 THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_PREFLIGHT: job_applied_info write policies are not the expected ones';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = 'public.job_applied_info'::regclass AND p.polcmd <> 'r'
               AND p.polname NOT IN ('job_applied_info_insert', 'job_applied_info_update')) THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_PREFLIGHT: another job_applied_info write policy exists';
  END IF;
  IF NOT (has_table_privilege('service_role', 'public.offline_action_receipts', 'SELECT')
          AND has_table_privilege('service_role', 'public.offline_action_receipts', 'INSERT')
          AND has_table_privilege('service_role', 'public.offline_action_receipts', 'UPDATE')
          AND has_table_privilege('service_role', 'public.offline_action_receipts', 'DELETE')
          AND has_table_privilege('service_role', 'public.offline_action_receipts', 'TRUNCATE'))
     OR has_table_privilege('authenticated', 'public.offline_action_receipts', 'INSERT, UPDATE, DELETE')
     OR has_table_privilege('anon', 'public.offline_action_receipts', 'INSERT, UPDATE, DELETE') THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_PREFLIGHT: offline_action_receipts grants are not the expected ones';
  END IF;
  IF NOT has_table_privilege('service_role', 'public.job_applied_info', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
     OR has_table_privilege('anon', 'public.job_applied_info', 'INSERT, UPDATE, DELETE, TRUNCATE') THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_PREFLIGHT: job_applied_info grants are not the expected ones';
  END IF;
END;
$preflight_r23$;

CREATE OR REPLACE FUNCTION public._check_duplicate_receipt_20261213(p_customer_id uuid, p_refs text[], p_total_cents bigint, p_token text, p_actor uuid, p_kind text, p_idempotency_key text, p_request jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_is_check boolean := (p_request->>'payment_method') = 'check';
  v_whitespace constant text := E' \t\n\r\f\013';
  v_nums text[];
  v_count integer;
  v_all jsonb;
  v_token text;
  v_payload text;
  v_nonce text;
  v_detail jsonb;
  v_billing boolean;
  v_hit_nums text[];
  v_entered jsonb;
  v_sets jsonb;
BEGIN
  -- v0.5.0 apply review 8 (H1): every receipt writer calls this lookup after it takes the customer's receipt lock. Only
  -- READ COMMITTED gives the lookup a fresh snapshot after that wait; REPEATABLE READ and SERIALIZABLE keep the
  -- snapshot from before the lock and would miss a receipt saved meanwhile, so they are refused before anything is saved.
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION 'RECEIPT_NEEDS_READ_COMMITTED: a payment or Prepay Credits check can be saved only in a read committed transaction (this one is %), so the duplicate check sees every receipt saved before it.',
      current_setting('transaction_isolation') USING ERRCODE = '0A000';
  END IF;
  -- v0.5.0 apply review 12 (H2): every receipt writer (payment, Prepay Credits check, its edit, Record Anyway through
  -- them) checks the caller's role before it waits on the month and customer locks. A deactivation or role change
  -- committed during that wait must still stop the save, so the role is read again here, after the locks, and the
  -- profile row is held FOR SHARE: a later change to it waits until this receipt commits or rolls back (the pattern of
  -- _job_staff_can_start_or_complete). The roles are each writer's own early check.
  PERFORM 1 FROM public.profiles pr
   WHERE pr.id = p_actor AND pr.is_active
     AND pr.role = ANY (CASE p_kind WHEN 'allocate_payment' THEN ARRAY['admin', 'sales_rep', 'office']
                                    WHEN 'create_prepay_check_splits' THEN ARRAY['admin', 'office']
                                    WHEN 'edit_prepay_credit' THEN ARRAY['admin'] END)
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'RECEIPT_NOT_AUTHORIZED: your access changed while this receipt was waiting to save. Nothing was saved.'
      USING ERRCODE = '42501';
  END IF;
  -- Every receipt names a known method, so the duplicate test below always has a match group (release v0.5.0 apply review H2).
  IF (p_request->>'payment_method') IS NULL
     OR (p_request->>'payment_method') NOT IN ('check', 'ach', 'cash', 'credit_card', 'wire', 'other') THEN
    RAISE EXCEPTION 'PAYMENT_METHOD_REQUIRED: choose how the payment was made (check, ACH, cash, credit card, wire or other).'
      USING ERRCODE = '22023';
  END IF;
  -- A check number goes only with a check (v0.5.0 apply review 4, H1): any other method matches on its reference alone,
  -- so a check number sent with it would be stored on the receipt without ever being matched. allocate_payment, the one
  -- caller with another method, passes [check number, reference] and calls this before it writes anything.
  IF NOT v_is_check AND NULLIF(btrim(p_refs[1], v_whitespace), '') IS NOT NULL THEN
    RAISE EXCEPTION 'PAYMENT_CHECK_NUMBER_NOT_CHECK: a check number can be entered only for a check payment. Choose Check as the method, or clear the check number.'
      USING ERRCODE = '22023';
  END IF;
  IF v_is_check THEN
    SELECT COALESCE(array_agg(DISTINCT x.n), '{}'::text[]) INTO v_nums
      FROM (SELECT public._normalize_check_ref_20261213(r) AS n FROM unnest(p_refs) AS r) x
     WHERE x.n <> '';
  ELSE
    -- allocate_payment passes [check number, reference]. Only the reference counts here, punctuation included.
    v_nums := ARRAY[lower(btrim(p_refs[2], v_whitespace))];
    IF NULLIF(v_nums[1], '') IS NULL THEN RETURN NULL; END IF;
  END IF;
  IF cardinality(v_nums) = 0 OR p_customer_id IS NULL OR p_total_cents IS NULL THEN
    RETURN NULL;
  END IF;

  -- Which receipts matched (their dates, numbers and how many) can show which one a returned check excluded, and only
  -- admin and Office may read returns (v0.5.0 apply review 3, H3).
  -- v0.5.0 apply review 11 (H1): this is the one role read for the duplicate decision, after the caller's locks. The
  -- Prepay Credits edit (admin only, checked once after its locks) asks for the internal count: admin matching, never
  -- redacted and independent of the caller's role, so a demotion mid-edit cannot turn its guard into a no-op.
  v_billing := p_kind = 'edit_prepay_credit'
    OR EXISTS (SELECT 1 FROM public.profiles pr WHERE pr.id = p_actor AND pr.is_active AND pr.role IN ('admin', 'office'));

  -- Match within the same method group at the whole receipt total. Unknown methods match neither group.
  -- v0.5.0 apply review 9 (H2): a returned check is left out only for admin and Office, who may read returns. For
  -- everyone else it still matches, so whether a warning appears, and which entries it names, never depends on
  -- returned-check state they cannot read.
  WITH aud AS (
    -- this customer's prepay check creation audit rows only (the writer stores entity_type 'prepay_credit' and the customer id),
    -- read once and through the (entity_type, entity_id) index
    SELECT fal.id, fal.new_values -> 'credit_ids' AS ids
      FROM public.financial_audit_log fal
     WHERE fal.operation_type = 'prepay_credit_created' AND fal.entity_type = 'prepay_credit' AND fal.entity_id = p_customer_id
  ), cand AS (
    -- (a) an active payment, including any part kept as prepay
    SELECT 1 AS ord, 'payment'::text AS kind, a.id AS rid, a.payment_date AS pdate,
           COALESCE(a.total_payment_cents, a.total_allocated_cents)::bigint AS total,
           CASE WHEN v_is_check THEN ARRAY[public._normalize_check_ref_20261213(a.check_number), public._normalize_check_ref_20261213(a.reference_number)]
                ELSE ARRAY[lower(btrim(a.reference_number, v_whitespace))] END AS nums,
           CASE WHEN v_is_check THEN COALESCE(NULLIF(a.check_number, ''), NULLIF(a.reference_number, ''))
                ELSE a.reference_number END AS shown
      FROM public.allocation_sets a
     WHERE a.customer_id = p_customer_id AND a.entity_type = 'payment' AND (a.payment_method = 'check') = v_is_check AND a.is_active AND a.payment_date IS NOT NULL
       AND COALESCE(a.total_payment_cents, a.total_allocated_cents) = p_total_cents
       AND (NOT v_billing OR NOT EXISTS (SELECT 1 FROM public.money_reversals mr WHERE mr.kind = 'returned_check' AND mr.allocation_set_id = a.id))
    UNION ALL
    -- (b) a standalone prepay check batch: the whole batch is summed BEFORE any number filtering, and it counts as
    -- returned when any bucket was (the return covers the whole batch)
    SELECT 2, 'prepay_check', COALESCE(b.audit_id, b.first_credit), (b.created_at AT TIME ZONE 'America/Chicago')::date, b.total, b.nums, b.shown
      FROM (SELECT pc.created_at, pc.source_reference, pc.audit_id,
                   (array_agg(pc.id ORDER BY pc.id))[1] AS first_credit,
                   sum(pc.original_amount_cents)::bigint AS total,
                   bool_or(EXISTS (SELECT 1 FROM public.money_reversals mr WHERE mr.kind = 'returned_check' AND mr.prepay_credit_id = pc.id)) AS returned,
                   array_remove(array_agg(DISTINCT public._normalize_check_ref_20261213(pc.reference_number))
                                || array_agg(DISTINCT public._normalize_check_ref_20261213(pc.source_reference)), '') AS nums,
                   string_agg(DISTINCT COALESCE(NULLIF(pc.reference_number, ''), pc.source_reference), ', ') AS shown
              FROM (SELECT p.*, (SELECT a.id FROM aud a WHERE a.ids ? p.id::text ORDER BY a.id LIMIT 1) AS audit_id
                      FROM public.prepay_credits p
                     WHERE v_is_check AND p.customer_id = p_customer_id AND p.source_type = 'check' AND p.allocation_set_id IS NULL AND p.original_amount_cents > 0) pc
             GROUP BY pc.created_at, pc.source_reference, pc.audit_id) b
     WHERE b.total = p_total_cents AND (NOT v_billing OR NOT b.returned)
    UNION ALL
    -- (c) a live row of the old payments table (none live; Payment History still lists it)
    SELECT 3, 'legacy', p.id, p.payment_date, CASE WHEN p.amount BETWEEN -10000000000000 AND 10000000000000 THEN (p.amount * 100)::bigint END,
           CASE WHEN v_is_check THEN ARRAY[public._normalize_check_ref_20261213(p.reference_number)]
                ELSE ARRAY[lower(btrim(p.reference_number, v_whitespace))] END, NULLIF(p.reference_number, '')
      FROM public.payments p
     WHERE p.customer_id = p_customer_id AND (p.payment_method = 'check') = v_is_check AND p.deleted_at IS NULL AND p.payment_date IS NOT NULL
       AND CASE WHEN p.amount BETWEEN -10000000000000 AND 10000000000000 THEN (p.amount * 100)::bigint END = p_total_cents
  ), hit AS (
    SELECT c.*, (SELECT x FROM unnest(c.nums) AS x WHERE x = ANY (v_nums) ORDER BY x LIMIT 1) AS matched,
           -- every entered number this receipt matches, sorted (v0.5.0 apply review 4, H2)
           (SELECT array_agg(DISTINCT x ORDER BY x) FROM unnest(c.nums) AS x WHERE x = ANY (v_nums)) AS matched_all
      FROM cand c WHERE c.nums && v_nums
  )
  SELECT count(*),
         jsonb_agg(jsonb_build_object('kind', h.kind, 'id', h.rid, 'payment_date', h.pdate, 'total_cents', h.total,
                                      'matched_number', h.matched, 'shown_number', h.shown,
                                      'shown_differs', v_is_check AND public._normalize_check_ref_20261213(h.shown) IS DISTINCT FROM h.matched)
                   ORDER BY h.pdate DESC NULLS LAST, h.ord, h.rid),
         (SELECT array_agg(DISTINCT x) FROM hit h2 CROSS JOIN LATERAL unnest(h2.nums) AS x WHERE x = ANY (v_nums)),
         jsonb_agg(to_jsonb(h.matched_all) ORDER BY h.pdate DESC NULLS LAST, h.ord, h.rid)
    INTO v_count, v_all, v_hit_nums, v_sets
    FROM hit h;

  IF v_count = 0 THEN
    RETURN NULL;
  END IF;

  -- Everyone but admin and Office gets the same refusal with one generic match, and their override's activity entry
  -- names no earlier receipt; the admin-only audit entry still lists every match (v0.5.0 apply review 3, H3).
  -- Which of the caller's OWN entries matched, as typed (the second ref is the reference, the first the check number),
  -- so the warning names the right field; it says nothing about another receipt (v0.5.0 apply review 3 r2).
  SELECT jsonb_agg(jsonb_build_object('field', CASE WHEN r.i = 2 THEN 'reference' ELSE 'check_number' END, 'number', r.v) ORDER BY r.i)
    INTO v_entered
    FROM unnest(p_refs) WITH ORDINALITY AS r(v, i)
   WHERE CASE WHEN v_is_check THEN public._normalize_check_ref_20261213(r.v) = ANY (v_hit_nums) ELSE r.i = 2 END;

  -- SHA-256 over canonical JSONB preserves array order and covers even matches beyond the five shown.
  -- A caller without a retry key can still record an ordinary payment, but cannot confirm a duplicate.
  -- Keyed by a server-only secret, so only a warning from this database can carry a valid token (v0.5.0 apply review 2, H1).
  -- It also binds every receipt's full set of matching numbers, the warning's matched entries and whether it was
  -- redacted, so any change to the warning shown makes an earlier token stale (v0.5.0 apply review 4, H2).
  -- Randomized (v0.5.0 apply review 8, H2): token = 32 hex random nonce || HMAC(key, nonce || everything above). Every
  -- warning carries a fresh token, so two identical requests never return the same one and a redacted warning reveals
  -- nothing about the matches it hides; Record Anyway recomputes the HMAC with the nonce it sends back, so the token
  -- still confirms only that exact warning.
  v_payload := jsonb_build_array(
    p_actor, p_kind, p_idempotency_key, p_customer_id, p_total_cents, p_refs, p_request, v_all, v_sets, v_entered, v_billing)::text;
  IF NULLIF(btrim(p_idempotency_key), '') IS NOT NULL AND p_token ~ '^[0-9a-f]{96}$' THEN
    v_nonce := left(p_token, 32);
    v_token := v_nonce || encode(extensions.hmac(convert_to(v_nonce || v_payload, 'UTF8'),
      (SELECT k.key FROM crx_private.receipt_confirmation_key_20261215 k WHERE k.id), 'sha256'), 'hex');
  END IF;
  IF v_token IS NOT NULL AND p_token = v_token THEN
    RETURN jsonb_build_object(
      'matched_receipts', (SELECT jsonb_agg(jsonb_build_object('kind', e->'kind', 'id', e->'id', 'payment_date', e->'payment_date', 'total_cents', e->'total_cents'))
                             FROM jsonb_array_elements(v_all) AS e),
      'earlier_kind', CASE WHEN v_billing THEN v_all->0->>'kind' ELSE 'receipt' END,
      -- the number as typed in THIS request that matched (check number or reference, whichever it was)
      'request_number', CASE WHEN v_is_check THEN
        (SELECT r FROM unnest(p_refs) AS r WHERE public._normalize_check_ref_20261213(r) = v_all->0->>'matched_number' LIMIT 1)
        ELSE p_refs[2] END,
      'earlier_date', CASE WHEN v_billing THEN v_all->0->>'payment_date' END);
  END IF;

  v_nonce := encode(extensions.gen_random_bytes(16), 'hex');
  v_token := v_nonce || encode(extensions.hmac(convert_to(v_nonce || v_payload, 'UTF8'),
    (SELECT k.key FROM crx_private.receipt_confirmation_key_20261215 k WHERE k.id), 'sha256'), 'hex');
  IF v_billing THEN
    v_detail := jsonb_build_object(
      'kind', v_all->0->>'kind',
      'payment_date', v_all->0->>'payment_date',
      'effective_payment_date', p_request->'payment_date',
      'match_count', v_count,
      'matches', (SELECT jsonb_agg(t.e - 'id' ORDER BY t.i) FROM (SELECT e, i FROM jsonb_array_elements(v_all) WITH ORDINALITY AS q(e, i) ORDER BY i LIMIT 5) t),
      'entered', v_entered,
      'match_token', v_token);
  ELSE
    -- Redacted: no receipt and no count (either can show which receipt a return excluded), only what the screen can
    -- say truthfully: which of the caller's own entries matched, and the Record Anyway token (apply review 3 r2).
    v_detail := jsonb_build_object(
      'kind', 'receipt',
      'payment_date', NULL,
      'effective_payment_date', p_request->'payment_date',
      'redacted', true,
      'match_count', NULL,
      'matches', '[]'::jsonb,
      'entered', v_entered,
      'match_token', v_token);
  END IF;
  IF NOT v_is_check THEN
    RAISE EXCEPTION 'DUPLICATE_CHECK_RECEIPT: this customer already has a payment with the same reference number and amount. If this really is a second payment, reload the page and use Record Anyway.'
      USING ERRCODE = 'P0001', DETAIL = v_detail::text;
  END IF;
  RAISE EXCEPTION 'DUPLICATE_CHECK_RECEIPT: this customer already has a receipt with the same check number and amount. If this really is a second check, reload the page and use Record Anyway.'
    USING ERRCODE = 'P0001', DETAIL = v_detail::text;
END;
$function$;
REVOKE ALL ON FUNCTION public._check_duplicate_receipt_20261213(uuid, text[], bigint, text, uuid, text, text, jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- ponytail: billing is a name pattern plus two named events (round 7's ceiling and smoke scan carry over).
CREATE OR REPLACE FUNCTION public._activity_is_billing(p_event_type text, p_related_entity_type text)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  -- v0.5.0 apply review 8 (H3): receipt and payment activity (round 7, Rule A).
  SELECT (COALESCE(p_event_type, '') || ' ' || COALESCE(p_related_entity_type, ''))
           ~* '(payment|prepay|receipt|refund|write_?off|allocat|duplicate_check|returned_check|money_reversal|credit_memo)'
         OR COALESCE(p_event_type, '') IN ('invoice_voided', 'return_credited');
$function$;
REVOKE ALL ON FUNCTION public._activity_is_billing(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public._activity_is_billing(text, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public._activity_row_hidden_from_caller(p_event_type text, p_related_entity_type text)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  -- v0.5.0 apply review 7, Rule A (Mason, 16 Dec): receipt and payment activity is for admins and Office only.
  -- v0.5.0 apply review 8 (H3): the billing test is _activity_is_billing, shared with the activity_insert policy.
  SELECT public._activity_is_billing(p_event_type, p_related_entity_type)
     AND NOT EXISTS (
       SELECT 1 FROM public.profiles p
        WHERE p.id = (SELECT auth.uid()) AND p.role IN ('admin', 'office'))
  OR (COALESCE(p_event_type, '') LIKE 'rebate\_%' OR COALESCE(p_related_entity_type, '') LIKE 'rebate\_%')
    AND EXISTS (
      SELECT 1 FROM public.profiles p
       WHERE p.id = (SELECT auth.uid()) AND p.role <> 'admin'
         AND (p.role <> 'sales_rep' OR 'rebates' = ANY(p.denied_pages)));
$function$;
REVOKE ALL ON FUNCTION public._activity_row_hidden_from_caller(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public._activity_row_hidden_from_caller(text, text) TO authenticated, service_role;

ALTER POLICY activity_insert ON public.activity_feed
  WITH CHECK (performed_by = (SELECT auth.uid()) AND event_type NOT LIKE 'auth\_password\_reset%'
              AND event_type <> 'duplicate_check_recorded_anyway'
              AND NOT public._activity_is_billing(event_type, related_entity_type));

CREATE OR REPLACE FUNCTION public._activity_feed_from_billing_record()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_event text;
  v_description text;
  v_entity_type text;
  v_entity_id uuid;
  v_customer uuid;
  v_actor uuid;
BEGIN
  -- v0.5.0 apply review 10 (H1, H2): clients cannot write billing entries, so the operation's own record writes them.
  IF TG_TABLE_NAME = 'write_offs' THEN
    -- v0.5.0 apply review 12 (H1): format() writes a missing value as empty text, so no input can make the description
    -- NULL (activity_feed.description is NOT NULL and a failed feed insert would roll back the receipt itself).
    SELECT 'apply_write_off', format('Write-off of $%s applied to invoice %s. Reason: %s',
             to_char(NEW.amount_cents / 100.0, 'FM999,999,999,990.00'), i.invoice_number, btrim(NEW.reason)),
           'invoice', NEW.invoice_id, NULL::uuid, NEW.created_by
      INTO v_event, v_description, v_entity_type, v_entity_id, v_customer, v_actor
      FROM public.invoices i WHERE i.id = NEW.invoice_id;
  ELSIF TG_TABLE_NAME = 'returns' THEN
    -- v0.5.0 apply review 15 (H4), 18 Dec: issue_return_credit's nothing-to-credit path closes a return as credited at $0
    -- with no credit memo (20270409110000), so only a return with a credit total reads "Credit issued".
    SELECT 'return_credited', CASE WHEN NEW.total_credit_cents > 0 THEN format('Credit issued for return %s', NEW.return_number)
                                   ELSE format('Return %s closed at $0: no credit issued', NEW.return_number) END,
           'return', NEW.id, NULL::uuid,
           COALESCE(NEW.credited_by, auth.uid())
      INTO v_event, v_description, v_entity_type, v_entity_id, v_customer, v_actor;
  ELSIF TG_TABLE_NAME = 'financial_audit_log' THEN
    -- A check may be saved without a number (20270429001200): it reads "Prepay check (no number)".
    SELECT 'prepay_check_created', format('Prepay check %s ($%s) split into %s bucket(s)',
             COALESCE('#' || NULLIF(btrim(NEW.new_values ->> 'reference_number'), ''), '(no number)'),
             COALESCE(to_char((NEW.new_values ->> 'total_cents')::numeric / 100.0, 'FM999,999,999,990.00'), '?'),
             COALESCE(NEW.new_values ->> 'split_count', '?')),
           'customer', NEW.entity_id, NEW.entity_id, NEW.actor_user_id
      INTO v_event, v_description, v_entity_type, v_entity_id, v_customer, v_actor;
  ELSIF TG_TABLE_NAME = 'prepay_applications' THEN
    SELECT 'prepay_applied', format('Applied $%s prepay to 1 invoice(s) for %s',
             to_char(NEW.applied_amount_cents / 100.0, 'FM999,999,999,990.00'), c.farm_name),
           'customer', c.id, c.id, COALESCE(NEW.applied_by, auth.uid())
      INTO v_event, v_description, v_entity_type, v_entity_id, v_customer, v_actor
      FROM public.prepay_credits pc JOIN public.customers c ON c.id = pc.customer_id WHERE pc.id = NEW.prepay_credit_id;
  END IF;
  IF v_event IS NOT NULL AND v_actor IS NOT NULL THEN
    INSERT INTO public.activity_feed (event_type, description, performed_by, related_entity_type, related_entity_id, customer_id)
    VALUES (v_event, COALESCE(v_description, v_event), v_actor, v_entity_type, v_entity_id, v_customer);
  END IF;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public._activity_feed_from_billing_record() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER zz_activity_feed_from_billing_record AFTER INSERT ON public.write_offs
  FOR EACH ROW WHEN (NEW.kind = 'write_off') EXECUTE FUNCTION public._activity_feed_from_billing_record();
CREATE TRIGGER zz_activity_feed_from_billing_record AFTER UPDATE OF status ON public.returns
  FOR EACH ROW WHEN (NEW.status = 'credited' AND OLD.status IS DISTINCT FROM 'credited')
  EXECUTE FUNCTION public._activity_feed_from_billing_record();
CREATE TRIGGER zz_activity_feed_from_billing_record AFTER INSERT ON public.financial_audit_log
  FOR EACH ROW WHEN (NEW.operation_type = 'prepay_credit_created' AND NEW.entity_type = 'prepay_credit' AND NEW.new_values ? 'split_count')
  EXECUTE FUNCTION public._activity_feed_from_billing_record();
CREATE TRIGGER zz_activity_feed_from_billing_record AFTER INSERT ON public.prepay_applications
  FOR EACH ROW EXECUTE FUNCTION public._activity_feed_from_billing_record();

REVOKE INSERT ON public.write_offs FROM PUBLIC, anon, authenticated;


CREATE OR REPLACE FUNCTION public._job_visible_to_caller()
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT COALESCE(public.is_admin() OR public.is_sales_rep(), false);
$function$;
REVOKE ALL ON FUNCTION public._job_visible_to_caller() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public._job_action_authorized_now(p_entity_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_actor_role text;
BEGIN
  SELECT p.role INTO v_actor_role FROM public.profiles p WHERE p.id = v_actor AND p.is_active = true;
  IF NOT FOUND OR NOT COALESCE(public.is_admin() OR public.is_office() OR public.is_sales_rep() OR public.is_applicator(), false) THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.jobs j
     WHERE j.id = p_entity_id AND j.stock_path IS DISTINCT FROM 'batch'
       AND (NOT public.is_office() OR (j.stock_path = 'at_completion' AND j.deleted_at IS NULL))
  ) THEN
    RETURN false;
  END IF;
  RETURN COALESCE((
      public._job_staff_can_start_or_complete(p_entity_id, false)
      OR public._is_job_applicator(p_entity_id)  -- KI-73 part C: access ends when the job ends
      OR (
        public.is_applicator()
        AND public._is_dispatched_to_me(p_entity_id)
        AND NOT EXISTS (
          SELECT 1
          FROM public.job_fields jf2
          WHERE jf2.job_id = p_entity_id
            AND NOT EXISTS (
              SELECT 1
              FROM public.job_location_dispatches d2
              WHERE d2.job_field_id = jf2.id
                AND d2.dispatch_status = 'dispatched'
                AND (
                  d2.applicator_id = v_actor
                  OR (
                    d2.crew_id IS NOT NULL
                    AND EXISTS (
                      SELECT 1
                      FROM public.ground_crew_members gcm
                      JOIN public.ground_crews gc ON gc.id = gcm.crew_id
                      WHERE gcm.crew_id = d2.crew_id
                        AND gcm.profile_id = v_actor
                        AND gcm.is_active
                        AND gc.is_active
                    )
                  )
                )
            )
        )
        AND NOT EXISTS (
          SELECT 1
          FROM public.job_location_dispatches d
          WHERE d.job_id = p_entity_id
            AND d.dispatch_status = 'dispatched'
            AND NOT (
              (d.applicator_id IS NOT NULL AND d.applicator_id = v_actor)
              OR (
                d.crew_id IS NOT NULL
                AND EXISTS (
                  SELECT 1
                  FROM public.ground_crew_members gcm
                  JOIN public.ground_crews gc ON gc.id = gcm.crew_id
                  WHERE gcm.crew_id = d.crew_id
                    AND gcm.profile_id = v_actor
                    AND gcm.is_active
                    AND gc.is_active
                )
              )
            )
        )
      )
    ), false);
END;
$function$;
REVOKE ALL ON FUNCTION public._job_action_authorized_now(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public._delivery_action_authorized_now(p_entity_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles p JOIN public.deliveries d ON d.id = p_entity_id
     WHERE p.id = auth.uid() AND p.is_active = true
       AND (p.role IN ('admin', 'sales_rep')
            OR (p.role = 'driver' AND d.assigned_driver IS NOT NULL AND d.assigned_driver = p.id))
  );
$function$;
REVOKE ALL ON FUNCTION public._delivery_action_authorized_now(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public._complete_job_work_canonical(p_applied_info jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_num constant text := '^-?([0-9]+(\.[0-9]+)?|\.[0-9]+)$';
  v_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v jsonb;
  v_key text;
BEGIN
  IF jsonb_typeof(p_applied_info) IS DISTINCT FROM 'object' THEN RETURN p_applied_info; END IF;
  SELECT COALESCE(jsonb_object_agg(e.key, e.value), '{}'::jsonb) INTO v
    FROM jsonb_each(p_applied_info - 'expected_job_updated_at') e
   -- v0.5.0 apply review 16 (H3), 18 Dec: an explicit null field_acres stays. The Complete body refuses it but accepts
   -- omitted acres (planned acres), so the two must never share a fingerprint and replay each other's result.
   WHERE e.value <> 'null'::jsonb OR e.key = 'field_acres';
  FOREACH v_key IN ARRAY ARRAY['wind_speed', 'temperature', 'humidity', 'actual_gallons_applied'] LOOP
    IF jsonb_typeof(v -> v_key) IN ('number', 'string') AND (v ->> v_key) ~ v_num THEN
      v := v || jsonb_build_object(v_key, trim_scale((v ->> v_key)::numeric));
    END IF;
  END LOOP;
  FOREACH v_key IN ARRAY ARRAY['actual_start_time', 'actual_end_time'] LOOP
    IF jsonb_typeof(v -> v_key) = 'string' THEN
      BEGIN
        v := v || jsonb_build_object(v_key,
          'epoch ' || extract(epoch FROM (v ->> v_key)::timestamptz)::text);
      EXCEPTION WHEN data_exception THEN NULL;
      END;
    END IF;
  END LOOP;
  IF jsonb_typeof(v -> 'field_acres') = 'array' AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(v -> 'field_acres') e
     WHERE jsonb_typeof(e) <> 'object' OR (e - ARRAY['field_id', 'acres_applied']) <> '{}'::jsonb
        OR jsonb_typeof(e -> 'field_id') IS DISTINCT FROM 'string' OR (e ->> 'field_id') !~* v_uuid
        OR jsonb_typeof(e -> 'acres_applied') NOT IN ('number', 'string') OR (e ->> 'acres_applied') !~ v_num
  ) THEN
    v := v || jsonb_build_object('field_acres', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object('field_id', (e ->> 'field_id')::uuid,
                                                   'acres_applied', trim_scale((e ->> 'acres_applied')::numeric))
                                ORDER BY lower(e ->> 'field_id')), '[]'::jsonb)
        FROM jsonb_array_elements(v -> 'field_acres') e));
  END IF;
  RETURN v;
END;
$function$;
REVOKE ALL ON FUNCTION public._complete_job_work_canonical(jsonb) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public._complete_job_work_check(p_applied_info jsonb)
 RETURNS void
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_elem jsonb;
  v_acres_txt text;
  v_volume numeric;
  v_key text;
  v_time timestamptz;
BEGIN
  IF jsonb_typeof(p_applied_info) IS DISTINCT FROM 'object' THEN RETURN; END IF;
  -- v0.5.0 apply review 18 (H3), 18 Dec: the start time becomes the legal record's application date, so a start or end
  -- time, when sent, must be a real (finite) date and time.
  FOREACH v_key IN ARRAY ARRAY['actual_start_time', 'actual_end_time'] LOOP
    IF p_applied_info->>v_key IS NOT NULL THEN
      BEGIN
        v_time := (p_applied_info->>v_key)::timestamptz;
      EXCEPTION WHEN data_exception THEN v_time := 'infinity';
      END;
      IF NOT isfinite(v_time) THEN
        RAISE EXCEPTION 'APPLIED_TIME_INVALID: start and end times must be real dates and times. Nothing was completed.' USING ERRCODE = '22023';
      END IF;
    END IF;
  END LOOP;
  IF p_applied_info ? 'field_acres' THEN
    IF jsonb_typeof(p_applied_info->'field_acres') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'FIELD_ACRES_INVALID: the acres sprayed must be sent as a list of fields. Nothing was completed.' USING ERRCODE = '22023';
    END IF;
    FOR v_elem IN SELECT e FROM jsonb_array_elements(p_applied_info->'field_acres') e LOOP
      IF jsonb_typeof(v_elem) IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION 'FIELD_ACRES_INVALID: each field''s acres sprayed must name its field. Nothing was completed.' USING ERRCODE = '22023';
      END IF;
      v_acres_txt := btrim(v_elem->>'acres_applied');
      IF v_acres_txt IS NULL OR v_acres_txt !~ '^([0-9]+(\.[0-9]*)?|\.[0-9]+)$' THEN
        RAISE EXCEPTION 'FIELD_ACRES_INVALID: acres sprayed must be a number of 0 or more for every field. Nothing was completed.' USING ERRCODE = '22023';
      END IF;
    END LOOP;
  END IF;
  IF p_applied_info->>'actual_gallons_applied' IS NOT NULL THEN
    BEGIN
      v_volume := (p_applied_info->>'actual_gallons_applied')::numeric;
    EXCEPTION WHEN data_exception THEN v_volume := 'NaN';
    END;
    IF v_volume IN ('NaN', 'Infinity', '-Infinity') OR v_volume < 0 THEN
      RAISE EXCEPTION 'APPLIED_VOLUME_INVALID: gallons applied must be a number of 0 or more. Nothing was completed.' USING ERRCODE = '22023';
    END IF;
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public._complete_job_work_check(jsonb) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public._start_job_replay_impl_20261015(p_job_id uuid, p_performed_by uuid, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor     uuid := auth.uid();
  v_existing  jsonb;
  v_job       record;
  v_now       timestamptz := now();
  v_result    jsonb;
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  IF p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'p_performed_by does not match authenticated user';
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    SELECT result INTO v_existing
      FROM idempotency_keys
     WHERE idempotency_key = p_idempotency_key AND operation = 'start_job';
    IF v_existing IS NOT NULL THEN RETURN v_existing; END IF;
  END IF;

  SELECT * INTO v_job FROM jobs WHERE id = p_job_id FOR UPDATE;
  -- v0.5.0 apply review 8 (H4): a missing job gets the same refusal as a job the caller may not start, so Start does
  -- not say which job ids exist.
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Not authorized to start this job';
  END IF;

  -- An applicator's access is held to commit too (staff are held by _job_staff_can_start_or_complete).
  PERFORM 1 FROM profiles WHERE id = v_actor FOR SHARE;
  IF NOT (
    public._job_staff_can_start_or_complete(p_job_id, v_job.status = 'scheduled')
    OR public._is_job_applicator(p_job_id)  -- KI-73 part C: access ends when the job ends
    OR (is_applicator() AND public._is_dispatched_to_me(p_job_id))
  ) THEN
    RAISE EXCEPTION 'Not authorized to start this job';
  END IF;
  -- Release v0.5.0 apply review 4 (H3, Taha's decision): Start moves only at-completion jobs, for every caller. A batch
  -- job moves to in progress from field work (20270417120000): its first confirmed load, a saved work pass or Job done.
  IF v_job.stock_path IS DISTINCT FROM 'at_completion' THEN
    -- v0.5.0 apply review 8 (H4): Billing Office cannot read jobs (jobs_select: admin and sales reps), so it gets the
    -- common refusal, as Complete gives it, instead of learning that the job exists and takes stock in batches.
    IF NOT public._job_visible_to_caller() THEN RAISE EXCEPTION 'Not authorized to start this job'; END IF;
    RAISE EXCEPTION 'BATCH_JOB_START_FORBIDDEN: only jobs that take stock at completion use Start. A batch job starts from field work: its first confirmed load, a saved work pass or Job done.';
  END IF;

  IF v_job.status = 'in_progress' THEN
    v_result := jsonb_build_object(
      'job_id', p_job_id,
      'status', 'in_progress',
      'started_at', (SELECT actual_start_time FROM job_applied_info WHERE job_id = p_job_id),
      'already_started', true
    );
    IF p_idempotency_key IS NOT NULL THEN
      INSERT INTO idempotency_keys (idempotency_key, operation, result)
      VALUES (p_idempotency_key, 'start_job', v_result)
      ON CONFLICT (idempotency_key) DO NOTHING;
    END IF;
    RETURN v_result;
  END IF;

  IF v_job.status != 'scheduled' THEN
    IF NOT public._job_visible_to_caller() THEN RAISE EXCEPTION 'Not authorized to start this job'; END IF;
    RAISE EXCEPTION 'Cannot start job — current status is %, expected scheduled', v_job.status;
  END IF;

  UPDATE jobs SET status = 'in_progress' WHERE id = p_job_id;

  INSERT INTO job_applied_info (job_id, actual_start_time)
  VALUES (p_job_id, v_now)
  ON CONFLICT (job_id) DO UPDATE SET
    actual_start_time = COALESCE(job_applied_info.actual_start_time, EXCLUDED.actual_start_time);

  INSERT INTO activity_feed (
    event_type, description, performed_by,
    related_entity_type, related_entity_id, customer_id
  ) VALUES (
    'job_started',
    'Job ' || v_job.job_number || ' started',
    p_performed_by, 'job', p_job_id, v_job.customer_id
  );

  v_result := jsonb_build_object(
    'job_id', p_job_id,
    'status', 'in_progress',
    'started_at', v_now,
    'already_started', false
  );

  IF p_idempotency_key IS NOT NULL THEN
    INSERT INTO idempotency_keys (idempotency_key, operation, result)
    VALUES (p_idempotency_key, 'start_job', v_result);
  END IF;

  RETURN v_result;
END;
$function$;
REVOKE ALL ON FUNCTION public._start_job_replay_impl_20261015(uuid, uuid, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public._complete_job_replay_impl_20261015(p_job_id uuid, p_applied_info jsonb, p_performed_by uuid, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor          uuid := auth.uid();
  v_existing       jsonb;
  v_job            record;
  v_actual_note    text := p_applied_info->>'notes';
  v_note_space constant text := E' \t\n\r\f\013\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000';
  v_record_number  text;
  v_record_id      uuid;
  v_product_data   jsonb;
  v_weather        jsonb;
  v_chem           record;
  v_inv            record;
  v_inv_found      boolean;
  v_jf             record;
  v_first_field_id uuid;
  v_field_count    int := 0;
  v_short_count    int := 0;
  v_new_avail      numeric;
  v_short_flag     boolean;
  v_result         jsonb;
  v_deduct_qty     numeric;
  -- Count once: this line's claim, the job/ticket group's claims and amount taken so far,
  -- and the part of the claim another posting already took.
  v_claim          numeric;
  v_cj             numeric;
  v_ct             numeric;
  v_taken          numeric;
  v_counted        numeric;
  v_counted_count  int := 0;
  -- U11<<< raw-fallback bookkeeping for unconvertible units
  v_unconverted    boolean;
  v_unconv_count   int := 0;
  -- >>>U11
  -- U12 (Codex R2 P2): running sum of the per-field acres actually recorded, so
  -- the record header can be corrected when the caller sent 'field_acres' overrides.
  v_acres_sum      numeric := 0;
  v_auto_draft_on    boolean := false;
  v_existing_invoice uuid;
  v_auto_draft_key   text;
  -- N2-7 #106a/#106b<<< actual application date + applicator snapshot locals.
  v_application_date date;
  -- KI-185 (decision 33): sprayed acres per job field, the planned and sprayed totals, each line's sprayed quantity.
  v_elem           jsonb;
  v_acres_txt      text;
  v_match          uuid;
  v_field_name     text;
  v_field_size     numeric;
  v_given          jsonb := '{}'::jsonb;
  v_confirm_acres  boolean;
  v_planned        numeric := 0;
  v_applicator_id      uuid;
  v_applicator_name    text;
  v_applicator_license text;
  -- >>>N2-7
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  IF p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'p_performed_by does not match authenticated user';
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    SELECT result INTO v_existing
      FROM idempotency_keys
     WHERE idempotency_key = p_idempotency_key AND operation = 'complete_job';
    IF v_existing IS NOT NULL THEN RETURN v_existing; END IF;
  END IF;

  -- Round 28/29 (fixes_8 review H1): hold this job's fields until commit, taken before the job row so Complete and a
  -- field acreage change (which locks the field, then bumps its open jobs' version) lock in the same order. A
  -- correction then waits instead of changing the size the cap, the filed acres, the stock draw and the bill read below.
  PERFORM 1 FROM fields f WHERE f.id IN (SELECT jf.field_id FROM job_fields jf WHERE jf.job_id = p_job_id)
    ORDER BY f.id FOR SHARE OF f;

  SELECT j.*, c.farm_name AS customer_name
    INTO v_job
    FROM jobs j
    JOIN customers c ON c.id = j.customer_id
   WHERE j.id = p_job_id
   FOR UPDATE OF j;

  IF NOT FOUND THEN
    -- v0.5.0 apply review 9 (H3): a caller who cannot read jobs (jobs_select: admin and sales reps) gets the same
    -- refusal for a missing job as for a job they may not complete.
    IF NOT public._job_visible_to_caller() THEN RAISE EXCEPTION 'Not authorized to complete this job'; END IF;
    RAISE EXCEPTION 'Job not found: %', p_job_id;
  END IF;

  -- An applicator's access is held to commit too (staff are held by _job_staff_can_start_or_complete).
  PERFORM 1 FROM profiles WHERE id = v_actor FOR SHARE;
  -- Location-only completion still requires full coverage and no competing dispatch.
  IF NOT (
    public._job_staff_can_start_or_complete(p_job_id, true)
    OR public._is_job_applicator(p_job_id)  -- KI-73 part C: access ends when the job ends
    OR (
      is_applicator()
      AND public._is_dispatched_to_me(p_job_id)
      -- (1) every field on the job is actively dispatched to the caller.
      -- Crew ownership requires BOTH the membership row AND the crew itself to
      -- be active (RLS R2 M2) — matching _is_dispatched_to_me and the
      -- job_location_dispatches_select policy, so the completion power is never
      -- looser than the read power.
      AND NOT EXISTS (
        SELECT 1
          FROM job_fields jf2
         WHERE jf2.job_id = p_job_id
           AND NOT EXISTS (
             SELECT 1
               FROM job_location_dispatches d2
              WHERE d2.job_field_id = jf2.id
                AND d2.dispatch_status = 'dispatched'
                AND (
                  d2.applicator_id = v_actor
                  OR (d2.crew_id IS NOT NULL AND EXISTS (
                        SELECT 1
                          FROM ground_crew_members gcm
                          JOIN ground_crews gc ON gc.id = gcm.crew_id
                         WHERE gcm.crew_id = d2.crew_id
                           AND gcm.profile_id = v_actor
                           AND gcm.is_active
                           AND gc.is_active))
                )
           )
      )
      -- (2) and nobody ELSE holds an active dispatch on the job. The applicator
      -- comparison is wrapped null-safe (RLS R2 M1): on a crew-held dispatch
      -- d.applicator_id IS NULL, and `NULL = v_actor` would poison the NOT()
      -- into NULL and silently drop the row from the EXISTS.
      AND NOT EXISTS (
        SELECT 1
          FROM job_location_dispatches d
         WHERE d.job_id = p_job_id
           AND d.dispatch_status = 'dispatched'
           AND NOT (
             (d.applicator_id IS NOT NULL AND d.applicator_id = v_actor)
             OR (d.crew_id IS NOT NULL AND EXISTS (
                   SELECT 1
                     FROM ground_crew_members gcm
                     JOIN ground_crews gc ON gc.id = gcm.crew_id
                    WHERE gcm.crew_id = d.crew_id
                      AND gcm.profile_id = v_actor
                      AND gcm.is_active
                      AND gc.is_active))
           )
      )
    )
  ) THEN
    IF public.is_sales_rep() THEN
      RAISE EXCEPTION 'This job needs its selling rep or job creator with Jobs access. Ask an admin for help.';
    END IF;
    RAISE EXCEPTION 'Not authorized to complete this job';
  END IF;

  IF v_job.status != 'in_progress' THEN
    -- v0.5.0 apply review 13 (H1): Billing Office and applicators cannot read jobs; a job they may complete that is not
    -- in progress gets the common refusal, not its status.
    IF NOT public._job_visible_to_caller() THEN RAISE EXCEPTION 'Not authorized to complete this job'; END IF;
    RAISE EXCEPTION 'Job must be in_progress before completion. Current status: %. Use start_job() first.', v_job.status;
  END IF;

  -- Check the version after authorization while the job is locked and before any completion writes.
  IF jsonb_typeof(p_applied_info) = 'object' AND p_applied_info ? 'expected_job_updated_at'
     AND (p_applied_info->>'expected_job_updated_at')::timestamptz IS DISTINCT FROM v_job.updated_at THEN
    RAISE EXCEPTION 'JOB_CHANGED_SINCE_LOADED: This job changed after you opened it. Reload the job and recheck the applied acres before completing.';
  END IF;

  -- Existing callers keep their previous contract. Never silently use planned
  -- acres for staff newly admitted by #3711. Ownership was checked above.
  v_confirm_acres := public.is_office() OR (public.is_sales_rep() AND EXISTS (
    SELECT 1 FROM public.quotes q WHERE q.id = v_job.quote_id AND q.created_by IS DISTINCT FROM v_actor
  ));
  IF v_confirm_acres AND (p_applied_info->>'expected_job_updated_at') IS NULL THEN
    RAISE EXCEPTION 'Review the started job and confirm acres sprayed for every field before completing. Use a form that supports per-field acres.' USING ERRCODE = '22023';
  END IF;

  -- KI-185: the acres sprayed on each job field, by its master field (a field is on a job once:
  -- job_fields_job_id_field_id_key). A job field not listed keeps today's fallback (planned acres): the phone sends [] for a whole-job card and only
  -- the fields its card shows. A bad entry refuses
  -- the completion; nothing is clamped or guessed.
  IF p_applied_info ? 'field_acres' THEN
    IF jsonb_typeof(p_applied_info->'field_acres') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'FIELD_ACRES_INVALID: the acres sprayed must be sent as a list of fields. Nothing was completed.' USING ERRCODE = '22023';
    END IF;
    FOR v_elem IN SELECT e FROM jsonb_array_elements(p_applied_info->'field_acres') e LOOP
      IF jsonb_typeof(v_elem) IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION 'FIELD_ACRES_INVALID: each field''s acres sprayed must name its field. Nothing was completed.' USING ERRCODE = '22023';
      END IF;
      v_acres_txt := btrim(v_elem->>'acres_applied');
      IF v_acres_txt IS NULL OR v_acres_txt !~ '^([0-9]+(\.[0-9]*)?|\.[0-9]+)$' THEN
        RAISE EXCEPTION 'FIELD_ACRES_INVALID: acres sprayed must be a number of 0 or more for every field. Nothing was completed.' USING ERRCODE = '22023';
      END IF;
      SELECT jf.field_id INTO v_match FROM job_fields jf
       WHERE jf.job_id = p_job_id AND jf.field_id::text = lower(btrim(v_elem->>'field_id'));
      IF NOT FOUND THEN
        RAISE EXCEPTION 'FIELD_ACRES_UNKNOWN_FIELD: acres sprayed were sent for a field that is not on this job. Reload the job and try again. Nothing was completed.' USING ERRCODE = '22023';
      ELSIF v_given ? v_match::text THEN
        RAISE EXCEPTION 'FIELD_ACRES_DUPLICATE: acres sprayed were sent twice for one field. Reload the job and try again. Nothing was completed.' USING ERRCODE = '22023';
      END IF;
      -- Mason, 2026-12-06 ("guard"): a field cannot be sprayed on more acres than the field has (a typo like 800 for 80);
      -- overspray up to the field's size is allowed. The size is the largest the app knows (the office override, the mapped
      -- size, the recorded size, or this job's planned acres for it, Sol 2026-12-06), so a job scheduled from any of them
      -- completes; a field with no size anywhere is not checked.
      SELECT f.field_name, GREATEST(COALESCE(f.override_acres, 0), COALESCE(f.measured_acres, 0), COALESCE(f.total_acres, 0),
                                    COALESCE((SELECT max(jf.acres_to_treat) FROM job_fields jf WHERE jf.job_id = p_job_id AND jf.field_id = f.id), 0))
        INTO v_field_name, v_field_size FROM fields f WHERE f.id = v_match;
      IF v_field_size > 0 AND v_acres_txt::numeric > v_field_size THEN
        -- Round 29 (batch review H2): the refusal names no field and no size, which Billing Office cannot read.
        RAISE EXCEPTION 'FIELD_ACRES_TOO_LARGE: % acres sprayed is more than the field has. Check the number. Nothing was completed.',
          v_acres_txt::numeric USING ERRCODE = '22023';
      END IF;
      v_given := v_given || jsonb_build_object(v_match::text, v_acres_txt::numeric);
    END LOOP;
  END IF;
  -- Crew View seeds field_acres from the plan. Only an explicit confirmation
  -- of the reviewed values can enable a newly admitted completion.
  IF v_confirm_acres AND ((p_applied_info->'acres_confirmed') IS DISTINCT FROM 'true'::jsonb
    OR v_given = '{}'::jsonb OR EXISTS (
    SELECT 1 FROM public.job_fields jf LEFT JOIN public.fields f ON f.id = jf.field_id
     WHERE jf.job_id = p_job_id AND (f.id IS NULL OR NOT (v_given ? jf.field_id::text))
  )) THEN
    RAISE EXCEPTION 'Confirm acres sprayed for every field before completing this job.' USING ERRCODE = '22023';
  END IF;

  -- Fires A4's jobs lifecycle trigger → _sync_job_holds releases this job's hold
  -- and re-syncs the parent quote (keeping the draw). The quote hold / booking is
  -- owned by A4 from here; the loop below only deducts physical stock.
  -- v0.5.0 apply review 19 (H3), 18 Dec: the planned acres the record files (each job field's, else its master
  -- field's, and the job's own total) must be a finite number of 0 or more; rows saved before the checks on those
  -- columns are not rescanned. Acres sprayed as sent were checked by _complete_job_work_check.
  IF EXISTS (SELECT 1 FROM job_fields jf JOIN fields f ON f.id = jf.field_id
              WHERE jf.job_id = p_job_id
                AND NOT (COALESCE(jf.acres_to_treat, f.total_acres, 0) >= 0
                         AND COALESCE(jf.acres_to_treat, f.total_acres, 0) < 'Infinity'::numeric))
     OR NOT (COALESCE(v_job.total_acres, 0) >= 0 AND COALESCE(v_job.total_acres, 0) < 'Infinity'::numeric) THEN
    RAISE EXCEPTION 'FIELD_ACRES_INVALID: this job''s planned acres are not a number of 0 or more. Correct the job''s acres, then complete it. Nothing was completed.' USING ERRCODE = '22023';
  END IF;
  -- v0.5.0 apply review 20 (round 7 check), 18 Dec: the start that dates the legal record (the one sent, else the one
  -- stored) must be a real time; the stored one is not rechecked by _complete_job_work_check.
  IF NOT isfinite(COALESCE((p_applied_info->>'actual_start_time')::timestamptz,
                           (SELECT jai.actual_start_time FROM job_applied_info jai WHERE jai.job_id = p_job_id),
                           now())) THEN
    RAISE EXCEPTION 'APPLIED_TIME_INVALID: start and end times must be real dates and times. Nothing was completed.' USING ERRCODE = '22023';
  END IF;
  -- v0.5.0 apply review 23 (H3), 18 Dec: the rate filed for each product on the legal record must be blank or a real
  -- number; rows saved before the check on job_chemicals.rate_per_acre are not rescanned.
  IF EXISTS (SELECT 1 FROM job_chemicals jc
              WHERE jc.job_id = p_job_id AND jc.rate_per_acre IS NOT NULL
                AND NOT (jc.rate_per_acre > '-Infinity'::numeric AND jc.rate_per_acre < 'Infinity'::numeric)) THEN
    RAISE EXCEPTION 'JOB_RATE_INVALID: a product on this job has a rate that is not a real number. Correct the product''s rate on the job, then complete it. Nothing was completed.' USING ERRCODE = '22023';
  END IF;

  UPDATE jobs SET status = 'completed' WHERE id = p_job_id;

  INSERT INTO job_applied_info (
    job_id, actual_start_time, actual_end_time,
    wind_speed, wind_direction, temperature, humidity,
    actual_gallons_applied, notes
  ) VALUES (
    p_job_id,
    CASE WHEN p_applied_info->>'actual_start_time' IS NOT NULL
      THEN (p_applied_info->>'actual_start_time')::timestamptz ELSE NULL END,
    CASE WHEN p_applied_info->>'actual_end_time' IS NOT NULL
      THEN (p_applied_info->>'actual_end_time')::timestamptz ELSE NULL END,
    (p_applied_info->>'wind_speed')::numeric,
    p_applied_info->>'wind_direction',
    (p_applied_info->>'temperature')::numeric,
    (p_applied_info->>'humidity')::numeric,
    (p_applied_info->>'actual_gallons_applied')::numeric,
    p_applied_info->>'notes'
  )
  ON CONFLICT (job_id) DO UPDATE SET
    actual_start_time      = COALESCE(EXCLUDED.actual_start_time,      job_applied_info.actual_start_time),
    actual_end_time        = EXCLUDED.actual_end_time,
    wind_speed             = EXCLUDED.wind_speed,
    wind_direction         = EXCLUDED.wind_direction,
    temperature            = EXCLUDED.temperature,
    humidity               = EXCLUDED.humidity,
    actual_gallons_applied = EXCLUDED.actual_gallons_applied,
    notes                  = EXCLUDED.notes;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'product_id',       jc.product_id,
        'job_chemical_id',  jc.id,  -- KI-185: ties the line's stock claim to it (ids change if the job is saved later)
        'product_name',     p.product_name,
        'quantity',         jc.quantity,
        'unit',             jc.unit,
        'rate_per_acre',    jc.rate_per_acre,
        'rate_unit',        jc.rate_unit,
        'epa_registration', p.epa_registration,
        'is_rup',           COALESCE(p.is_rup, false),
        -- U4<<< legal record marks a grower-supplied product; the row STAYS in
        -- product_data (REI/PHI watchdog + as-applied proof still see it). (#53/#54)
        'customer_supplied', jc.customer_supplied
        -- >>>U4
      )
      ORDER BY jc.sort_order
    ),
    '[]'::jsonb
  )
  INTO v_product_data
  FROM job_chemicals jc
  LEFT JOIN products p ON p.id = jc.product_id
  WHERE jc.job_id = p_job_id;

  v_weather := jsonb_build_object(
    'wind_speed',     (p_applied_info->>'wind_speed')::numeric,
    'wind_direction', p_applied_info->>'wind_direction',
    'temperature',    (p_applied_info->>'temperature')::numeric,
    'humidity',       (p_applied_info->>'humidity')::numeric
  );

  v_record_number := next_application_record_number();

  SELECT field_id INTO v_first_field_id
    FROM job_fields
   WHERE job_id = p_job_id
   ORDER BY sort_order, id
   LIMIT 1;

  -- N2-7 #106a<<< the ACTUAL application date. The job_applied_info upsert above already
  -- merged the completer-sent start with the start_job-stamped start
  -- (COALESCE(EXCLUDED.actual_start_time, existing)), so that row's actual_start_time is
  -- the single source of truth for "when it was actually applied". Prefer the just-sent
  -- value, then the stored start, then fall back to v_job.job_date EXACTLY as before this
  -- migration when no actual start exists anywhere (byte-identical to old behavior).
  -- Codex R1 P2: cast through the BUSINESS timezone, not the session default
  -- (UTC on Supabase) — a 7:30 PM Central start is still "today" on the legal
  -- record, not tomorrow. CRX operates in US Central only (single-region ag
  -- retailer); if that ever changes this becomes an app_settings value.
  v_application_date := COALESCE(
    (
      COALESCE(
        (p_applied_info->>'actual_start_time')::timestamptz,
        (SELECT jai.actual_start_time FROM job_applied_info jai WHERE jai.job_id = p_job_id)
      ) AT TIME ZONE 'America/Chicago'
    )::date,
    v_job.job_date
  );
  -- >>>N2-7 #106a

  -- N2-7 #106b<<< snapshot the applicator's identity as-of NOW onto the legal record.
  -- Same applicator the record is attributed to (below): the completer when they're an
  -- applicator, else the job-header applicator (which may be NULL for wizard-dispatched
  -- jobs → both snapshot columns stay NULL, additive-safe).
  v_applicator_id := CASE WHEN is_applicator() THEN v_actor ELSE v_job.applicator_id END;
  IF v_applicator_id IS NOT NULL THEN
    SELECT pr.full_name, pr.applicator_license_number
      INTO v_applicator_name, v_applicator_license
      FROM profiles pr WHERE pr.id = v_applicator_id;
    -- Codex R1 P2: applicator_licenses is the CANONICAL license store for staff
    -- (the assignment gate + UI read it); profiles.applicator_license_number is
    -- not maintained by the current frontend. Prefer the newest active canonical
    -- license; keep the profiles value only as a fallback for shops that typed
    -- it there.
    SELECT COALESCE(
             (SELECT al.license_number
                FROM applicator_licenses al
               WHERE al.profile_id = v_applicator_id
                 AND al.is_active = true
               ORDER BY al.expiry_date DESC NULLS LAST
               LIMIT 1),
             v_applicator_license
           )
      INTO v_applicator_license;
  END IF;
  -- >>>N2-7 #106b

  INSERT INTO application_records (
    record_number, source_type, source_id,
    customer_id, applicator_id, field_id,
    application_date, product_data,
    total_acres, total_volume, total_volume_unit,
    vehicle_id, weather_conditions,
    notes, season, created_by,
    -- N2-7 #106b: legal-record applicator snapshot columns.
    applicator_name, applicator_license_number
  ) VALUES (
    v_record_number, 'job', p_job_id,
    v_job.customer_id,
    -- U12 (Codex R2 P1): attribute the legal application record to the person who
    -- ACTUALLY completed it when that person is an applicator — the new location-
    -- dispatch path means the completer may not be jobs.applicator_id (which can
    -- even be NULL for wizard-dispatched jobs). For the whole-job assignee this is
    -- the same value as before (v_actor = v_job.applicator_id); for office closes
    -- (admin/sales_rep) keep the job-header applicator exactly as today.
    -- N2-7: this is exactly v_applicator_id (computed above from the same CASE), so
    -- applicator_id is byte-identical to live; reusing the local keeps it in lockstep
    -- with the name/license snapshot.
    v_applicator_id,
    v_first_field_id,
    -- N2-7 #106a: actual application date (was v_job.job_date).
    v_application_date, v_product_data,
    v_job.total_acres,
    (p_applied_info->>'actual_gallons_applied')::numeric,
    'gallons',
    v_job.vehicle_id, v_weather,
    CASE
      WHEN nullif(btrim(v_actual_note, v_note_space), '') IS NULL THEN
        CASE WHEN btrim(v_job.notes, v_note_space) <> '' THEN v_job.notes END
      WHEN nullif(btrim(v_job.notes, v_note_space), '') IS NULL
        OR btrim(v_job.notes, v_note_space) = btrim(v_actual_note, v_note_space) THEN v_actual_note
      ELSE 'Planned: ' || v_job.notes || E'\nCompletion: ' || v_actual_note
    END,
    v_job.season,
    p_performed_by,
    -- N2-7 #106b: applicator identity snapshot.
    v_applicator_name, v_applicator_license
  )
  RETURNING id INTO v_record_id;

  FOR v_jf IN
    SELECT jf.field_id,
           -- KI-185: the validated acres sprayed for this job field, else the ORIGINAL chain (planned acres).
           COALESCE((v_given->>jf.field_id::text)::numeric, jf.acres_to_treat, f.total_acres, 0) AS acres,
           COALESCE(jf.acres_to_treat, f.total_acres, 0) AS planned,  -- the plan the record falls back to
           COALESCE(jf.sort_order, 0)                    AS sort_order
      FROM job_fields jf
      JOIN fields f ON f.id = jf.field_id
     WHERE jf.job_id = p_job_id
     ORDER BY jf.sort_order, jf.id
  LOOP
    INSERT INTO application_record_fields (application_record_id, field_id, acres, sort_order)
    VALUES (v_record_id, v_jf.field_id, v_jf.acres, v_jf.sort_order);
    v_field_count := v_field_count + 1;
    v_acres_sum   := v_acres_sum + COALESCE(v_jf.acres, 0);
    v_planned     := v_planned + v_jf.planned;
  END LOOP;
  -- KI-185: the acres as stored (the column's own rounding), so stock and billing start from one figure.
  SELECT COALESCE(sum(arf.acres), 0) INTO v_acres_sum FROM application_record_fields arf WHERE arf.application_record_id = v_record_id;

  -- KI-185 (Mason, 2026-11-22, answer 4): a job with 0 acres sprayed on every field is not completed; the office cancels it.
  -- v0.5.0 apply review 22 (H1), 18 Dec: Taha 2026-12-18 (option 1b) replaces the 2026-12-07 zero-plan rule for jobs with
  -- product: 0 acres sprayed is refused; enter acres or cancel. Product means a product line with a quantity above 0 (the
  -- lines the record lists, stock draws and billing bills). Acres not sent fall back to the plan, so on a 0-acre plan they
  -- are 0 too. A 0-acre plan with no product still completes, as before. The refusal rolls back everything above.
  IF v_acres_sum = 0 AND (v_confirm_acres OR (v_field_count > 0 AND v_planned > 0)) THEN
    RAISE EXCEPTION 'NOTHING_SPRAYED: every field on this job has 0 acres sprayed. Nothing was completed; cancel the job instead.' USING ERRCODE = 'P0001';
  ELSIF v_acres_sum = 0 AND v_field_count > 0
        AND EXISTS (SELECT 1 FROM job_chemicals jc WHERE jc.job_id = p_job_id AND jc.quantity > 0) THEN
    RAISE EXCEPTION 'NOTHING_SPRAYED: Every field on this job has 0 acres sprayed. Enter the acres actually sprayed, or cancel the job. Nothing was completed.' USING ERRCODE = 'P0001';
  END IF;

  -- KI-185: the record keeps what was sprayed. Each product line carries its sprayed quantity (quantity) beside the
  -- planned one; the header carries the planned and sprayed totals; billing reads these, never the plan. A job with no
  -- fields is left as before (nothing to scale; billed as before).
  UPDATE application_records ar
     SET sprayed_revision = 1,
         planned_acres    = v_planned,
         product_data     = COALESCE((
           SELECT jsonb_agg(e || jsonb_build_object(
                    'planned_quantity', e->'quantity',
                    'quantity', public._job_sprayed_qty_20270418((e->>'quantity')::numeric, v_planned, v_acres_sum))
                  ORDER BY ord)
             FROM jsonb_array_elements(ar.product_data) WITH ORDINALITY x(e, ord)), '[]'::jsonb)
   WHERE ar.id = v_record_id AND v_field_count > 0
     AND (v_planned > 0 OR v_acres_sum > 0);  -- all-blank job: no sprayed record, so it bills and draws the plan as today

  -- KI-185 (Mason, 2026-12-06: "Fix it in this PR"): a booking-backed job draws only what was sprayed; the unused
  -- booked quantity stays on the customer's booking. The status trigger above drew the plan; rebuild this job's draw now
  -- that the record holds the sprayed quantities (the trigger's own completing mark, cleared the same way).
  IF v_job.quote_id IS NOT NULL AND v_field_count > 0 AND v_acres_sum IS DISTINCT FROM v_planned THEN
    PERFORM set_config('crx.job_completing', p_job_id::text, true);
    PERFORM public._sync_quote_job_reservations(v_job.quote_id, auth.uid());
    PERFORM set_config('crx.job_completing', '', true);
  END IF;

  -- U12 (Codex R2 P2): when the caller sent per-field applied-acres overrides,
  -- the record HEADER must reflect what was actually recorded, not the planned
  -- job total — reports read application_records.total_acres. Only corrected
  -- when 'field_acres' was provided: callers that omit it keep today's header
  -- value byte-for-byte (v_job.total_acres), preserving backward compatibility.
  IF v_field_count > 0 THEN
    UPDATE application_records
       SET total_acres = v_acres_sum
     WHERE id = v_record_id;
  END IF;

  FOR v_chem IN
    SELECT jc.product_id, jc.unit, p.inventory_unit AS inv_unit, p.product_form AS prod_form,
           jc.quantity AS planned_quantity,
           public._job_sprayed_qty_20270418(jc.quantity, v_planned, v_acres_sum) AS quantity  -- KI-185: what was sprayed
      FROM job_chemicals jc
      JOIN products p ON p.id = jc.product_id
     -- U4<<< skip customer-supplied lines: they came from the grower, not our
     -- shed — no stock to deduct, no 'job_applied' inventory transaction. (#53/#54)
     WHERE jc.job_id = p_job_id AND jc.quantity > 0 AND jc.customer_supplied = false
     -- >>>U4
     ORDER BY jc.sort_order, jc.id  -- count once: credit goes to lines in a fixed order
  LOOP
    -- U11<<< convert the rate-unit job-chem quantity to the product's inventory unit
    -- before deducting stock (a 16-pt line on a gallons-stocked product must remove 2
    -- gal, not 16). On an unconvertible / blank / unknown unit, DO NOT block the field
    -- job (a stuck applicator can't ship the day's work): fall back to the RAW quantity
    -- and flag the row for office review. This mirrors the hold engine EXACTLY —
    -- _sync_job_holds reserved COALESCE(field_app_priced_quantity(...), jc.quantity)
    -- inventory-units for this same line, so deducting the same fallback keeps the
    -- "reserved X → removed X" invariant intact (was: A6 hard RAISE JOB_INV_UNIT_UNCONVERTIBLE,
    -- which blocked completion of ANY job carrying an unconvertible unit).
    -- Codex P1: normalize FIRST — legacy rows may carry per-acre-suffixed units
    -- ('pt/ac'); the raw string NULLs out of the converter and would raw-deduct
    -- 16 "pt/ac" as 16 gal. normalize_rate_unit('pt/ac')='pt' → converts to 2 gal.
    -- (The hold engines share this normalization gap — queued as a follow-up;
    -- correcting the PHYSICAL deduction takes precedence over symmetry.)
    v_deduct_qty  := field_app_priced_quantity(v_chem.quantity, normalize_rate_unit(v_chem.unit), v_chem.inv_unit, v_chem.prod_form);
    v_unconverted := (v_deduct_qty IS NULL);
    IF v_unconverted THEN
      v_deduct_qty   := v_chem.quantity;      -- raw fallback, equals the reserved hold
      v_unconv_count := v_unconv_count + 1;
    END IF;
    -- >>>U11

    -- Count once: v_deduct_qty is this line's claim. Take only what the job's claims and its linked tickets'
    -- claims, whichever is larger, still need beyond what this job and its tickets already took. Earlier
    -- lines of this completion are already in the ledger and counted.
    v_claim := v_deduct_qty;
    SELECT g.job_claim, g.ticket_claim, g.taken INTO v_cj, v_ct, v_taken
      FROM public._job_stock_group_20270310(p_job_id, v_chem.product_id) g;
    -- Never more than this line claims: a ticket reversed before this rule could otherwise leave extra.
    v_deduct_qty := LEAST(v_claim, GREATEST(0, GREATEST(v_cj + v_claim, v_ct) - v_taken));
    v_counted := v_claim - v_deduct_qty;
    IF v_counted > 0 THEN
      v_counted_count := v_counted_count + 1;
    END IF;

    SELECT * INTO v_inv
      FROM inventory
     WHERE product_id = v_chem.product_id AND location = 'Main Warehouse'
     FOR UPDATE;
    v_inv_found := FOUND;

    v_new_avail  := COALESCE(v_inv.quantity_available, 0) - v_deduct_qty;
    v_short_flag := v_deduct_qty > 0 AND v_new_avail < 0;  -- a line that moves nothing is not short
    IF v_short_flag THEN
      v_short_count := v_short_count + 1;
    END IF;

    -- LAYER2<<< §3.5 fix: deduct physical stock ONLY. The parent quote's holds
    -- and prebooked are owned by A4's jobs lifecycle trigger (which already fired
    -- on the status='completed' update above). The removed "Phase 7" drain
    -- (v_hold_qty / v_decrement_pb / prebooked decrement / crop_program FIFO
    -- drain) double-reduced free stock for order-drawn planned quotes.
    IF NOT v_inv_found THEN
      INSERT INTO inventory (product_id, location, quantity_available, quantity_prebooked, quantity_on_order)
      VALUES (v_chem.product_id, 'Main Warehouse', -v_deduct_qty, 0, 0);
    ELSE
      UPDATE inventory SET
        quantity_available = quantity_available - v_deduct_qty,
        updated_at         = now()
      WHERE product_id = v_chem.product_id AND location = 'Main Warehouse';
    END IF;
    -- >>>LAYER2

    INSERT INTO inventory_transactions (
      product_id, transaction_type, quantity, from_location,
      performed_by, notes, job_id, requires_review, application_record_id, already_counted
    ) VALUES (
      v_chem.product_id, 'job_applied', v_deduct_qty, 'Main Warehouse',
      p_performed_by,
      -- U11<<< recorded qty ALWAYS = what stock moved (converted, or raw fallback). Name
      -- the original line qty/unit when a conversion (or a raw fallback) happened, so the
      -- audit row is self-explaining and reconcilable (mirrors A5's link/audit-row lesson).
      'Job ' || v_job.job_number || ' completed — ' || v_deduct_qty || ' units applied' ||
        CASE
          WHEN v_unconverted
            THEN ' [UNIT NOT CONVERTIBLE — line ' || v_chem.quantity || ' ' || COALESCE(NULLIF(v_chem.unit, ''), '?')
                 || ' recorded raw vs inventory unit ' || COALESCE(NULLIF(v_chem.inv_unit, ''), '?') || '; review required]'
          WHEN lower(btrim(COALESCE(v_chem.unit, ''))) IS DISTINCT FROM lower(btrim(COALESCE(v_chem.inv_unit, '')))
            THEN ' (converted from ' || v_chem.quantity || ' ' || COALESCE(NULLIF(v_chem.unit, ''), '?') || ')'
          ELSE ''
        END ||
        CASE WHEN v_short_flag THEN ' [SHORT STOCK — review required]' ELSE '' END ||
        CASE WHEN v_counted > 0 THEN ' [' || v_counted || ' already counted by blend ticket(s) for this job — review]' ELSE '' END ||
        CASE WHEN v_acres_sum IS DISTINCT FROM v_planned
             THEN ' [sprayed ' || v_acres_sum || ' of ' || v_planned || ' planned acres; planned ' || v_chem.planned_quantity || ']'
             ELSE '' END,
      p_job_id,
      (v_short_flag OR v_unconverted OR v_counted > 0),
      v_record_id, NULLIF(v_counted, 0)
      -- >>>U11
    );
  END LOOP;

  INSERT INTO activity_feed (
    event_type, description, performed_by,
    related_entity_type, related_entity_id, customer_id
  ) VALUES (
    'job_completed',
    'Job ' || v_job.job_number || ' completed across ' || v_field_count || ' field(s). Application record: ' || v_record_number ||
      CASE WHEN v_short_count > 0
           THEN ' (⚠ ' || v_short_count || ' short-stock chemical(s) — review required)'
           ELSE '' END ||
      -- U11<<< surface raw-fallback lines to the office the same way short-stock is surfaced
      CASE WHEN v_unconv_count > 0
           THEN ' (⚠ ' || v_unconv_count || ' chemical(s) with non-convertible units — recorded raw, review required)'
           ELSE '' END ||
      CASE WHEN v_counted_count > 0
           THEN ' (' || v_counted_count || ' chemical line(s) already counted by blend tickets — review)'
           ELSE '' END,
      -- >>>U11
    p_performed_by, 'job', p_job_id, v_job.customer_id
  );

  v_result := jsonb_build_object(
    'success',                true,
    'job_id',                 p_job_id,
    'application_record_id',  v_record_id,
    'record_number',          v_record_number,
    'field_count',            v_field_count,
    'short_stock_count',      v_short_count
  );

  BEGIN
    SELECT (setting_value = 'true')
      INTO v_auto_draft_on
      FROM app_settings
     WHERE setting_key = 'auto_draft_invoice_on_job_completion';
    v_auto_draft_on := COALESCE(v_auto_draft_on, false);

    -- #117<<< make every skip visible. Previously: the flag-ON + non-office case
    -- (the #107 applicator gap) and the already-invoiced case both did NOTHING —
    -- silence indistinguishable from success. Now each writes an
    -- 'auto_draft_skipped' activity row. The POLICY (should applicator
    -- completions auto-draft?) is unchanged and stays an owner decision (#107).
    IF v_auto_draft_on THEN
      IF (is_admin() OR is_sales_rep()) THEN
        SELECT i.id INTO v_existing_invoice
          FROM invoices i
         WHERE i.job_id = p_job_id
           AND i.deleted_at IS NULL
           AND i.status NOT IN ('voided', 'cancelled')
         LIMIT 1;

        IF v_existing_invoice IS NULL THEN
          v_auto_draft_key := 'auto_draft_job:' || p_job_id::text;
          PERFORM transfer_job_to_invoice(p_job_id, p_performed_by, v_auto_draft_key);
        ELSE
          INSERT INTO activity_feed (
            event_type, description, performed_by,
            related_entity_type, related_entity_id, customer_id
          ) VALUES (
            'auto_draft_skipped',
            'Job ' || v_job.job_number || ' completed — automatic draft invoice skipped: '
              || 'an active invoice already exists for this job.',
            p_performed_by, 'job', p_job_id, v_job.customer_id
          );
        END IF;
      ELSE
        INSERT INTO activity_feed (
          event_type, description, performed_by,
          related_entity_type, related_entity_id, customer_id
        ) VALUES (
          'auto_draft_skipped',
          'Job ' || v_job.job_number || ' completed — automatic draft '
            || 'invoice skipped (auto-draft only runs for admin or sales rep completions). '
            || 'Bill this job manually.',
          p_performed_by, 'job', p_job_id, v_job.customer_id
        );
      END IF;
    END IF;
    -- >>>#117
  EXCEPTION WHEN OTHERS THEN
    BEGIN
      INSERT INTO activity_feed (
        event_type, description, performed_by,
        related_entity_type, related_entity_id, customer_id
      ) VALUES (
        'auto_draft_failed',
        'Job ' || v_job.job_number || ' completed, but the automatic draft invoice could '
          || 'not be created (needs attention — bill it manually). Reason: '
          -- every active profile reads activity_feed; a below-cost detail can carry the admin's cost
          || CASE WHEN SQLERRM LIKE 'BELOW\_COST\_%' THEN split_part(SQLERRM, ':', 1) ELSE SQLERRM END,
        p_performed_by, 'job', p_job_id, v_job.customer_id
      );
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END;

  IF p_idempotency_key IS NOT NULL THEN
    INSERT INTO idempotency_keys (idempotency_key, operation, result)
    VALUES (p_idempotency_key, 'complete_job', v_result);
  END IF;

  RETURN v_result;
END;
$function$;
REVOKE ALL ON FUNCTION public._complete_job_replay_impl_20261015(uuid, jsonb, uuid, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.complete_job(p_job_id uuid, p_applied_info jsonb, p_performed_by uuid, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_fingerprint text;
  v_old_fingerprint text;
  v_replay jsonb;
  v_result jsonb;
BEGIN
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED: complete_job requires p_idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF v_actor IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  IF p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'ACTOR_MISMATCH: p_performed_by does not match authenticated user';
  END IF;
  -- v0.5.0 apply review 17 (H1, H2), 18 Dec: work the writer refuses is refused before it can match a saved completion.
  PERFORM public._complete_job_work_check(p_applied_info);
  -- v0.5.0 apply review 13 (H2): the work in its one canonical form (offline staging and processing use the same).
  v_fingerprint := public._replay_fingerprint_20261015(jsonb_build_object(
    'actor_id', v_actor, 'job_id', p_job_id, 'applied_info', public._complete_job_work_canonical(p_applied_info)));
  -- A receipt saved before this form keeps its own: the submitted work without the precondition.
  v_old_fingerprint := public._replay_fingerprint_20261015(jsonb_build_object(
    'actor_id', v_actor, 'job_id', p_job_id, 'applied_info',
    CASE WHEN jsonb_typeof(p_applied_info) = 'object' THEN p_applied_info - 'expected_job_updated_at'
         ELSE p_applied_info END));
  IF v_old_fingerprint <> v_fingerprint AND EXISTS (
    SELECT 1 FROM public.idempotency_keys k
     WHERE k.idempotency_key = p_idempotency_key AND k.operation = 'complete_job'
       AND k.request_actor_id = v_actor AND k.request_fingerprint = v_old_fingerprint
  ) THEN
    v_fingerprint := v_old_fingerprint;
  END IF;
  v_replay := public.check_idempotency_intent(p_idempotency_key, 'complete_job', v_actor, v_fingerprint);
  IF v_replay IS NOT NULL AND jsonb_typeof(v_replay -> 'result') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'IDEMPOTENCY_RESULT_INVALID';
  END IF;
  IF v_replay IS NULL THEN
    IF NOT (public.is_admin() OR public.is_office() OR public.is_sales_rep() OR public.is_applicator()) THEN
      RAISE EXCEPTION 'Not authorized to complete this job';
    END IF;
    PERFORM 1 FROM public.jobs j WHERE j.id = p_job_id FOR NO KEY UPDATE;
    -- Billing Office has no general read grant. Don't distinguish missing,
    -- hidden and batch jobs in the refusal on this new path.
    IF public.is_office() AND NOT EXISTS (
      SELECT 1 FROM public.jobs j WHERE j.id = p_job_id AND j.deleted_at IS NULL AND j.stock_path = 'at_completion'
    ) THEN
      RAISE EXCEPTION 'Not authorized to complete this job';
    END IF;
    IF EXISTS (SELECT 1 FROM public.jobs j WHERE j.id = p_job_id AND j.stock_path = 'batch') THEN
      -- v0.5.0 apply review 9 (H3): this runs before the job's own authorization, so a caller who cannot read jobs
      -- gets the common refusal instead of learning that the job exists and takes stock in batches.
      IF NOT public._job_visible_to_caller() THEN RAISE EXCEPTION 'Not authorized to complete this job'; END IF;
      RAISE EXCEPTION 'BATCH_JOB_COMPLETION_FORBIDDEN: batch jobs close through field review';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtext('next_application_record_number'));
    -- Taha review (a46ae0e) MED: take the PO/stock lock before the hold-sync trigger locks any stock
    -- row, so receiving (73492009, then rows) and loads cannot invert against this completion.
    PERFORM pg_advisory_xact_lock(73492009);
  END IF;
  PERFORM set_config('crx.complete_job_rpc', p_job_id::text, true);
  v_result := public._complete_job_replay_impl_20261015(p_job_id, p_applied_info, p_performed_by, p_idempotency_key);
  PERFORM set_config('crx.complete_job_rpc', '', true);
  IF v_replay IS NULL THEN
    PERFORM public._bind_replay_receipt_20261015(p_idempotency_key, 'complete_job', v_fingerprint);
  END IF;
  RETURN v_result;
END;
$function$;
REVOKE ALL ON FUNCTION public.complete_job(uuid, jsonb, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.complete_job(uuid, jsonb, uuid, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.stage_offline_action(p_client_action_id uuid, p_operation text, p_entity_id uuid, p_schema_version integer, p_client_created_at timestamp with time zone, p_payload jsonb, p_idempotency_key text DEFAULT NULL::text, p_entity_snapshot_at timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_actor_role text;
  v_existing public.offline_action_receipts%ROWTYPE;
  v_fingerprint text;
  v_replay jsonb;
  v_canonical jsonb := '{}'::jsonb;
  v_quantities jsonb;
  v_canonical_quantities jsonb := '{}'::jsonb;
  v_field_acres jsonb := '[]'::jsonb;
  v_canonical_field_acres jsonb := '[]'::jsonb;
  v_seen_fields jsonb := '{}'::jsonb;
  v_key text;
  v_text text;
  v_value jsonb;
  v_uuid uuid;
  v_number numeric;
  v_timestamp timestamptz;
  v_assigned_driver uuid;
  v_job_applicator uuid;
  v_target_updated_at timestamptz;
  v_target_exists boolean := false;
  v_authorized boolean := false;
  v_initial_status text := 'received';
  v_failure_code text;
  v_failure_summary text;
  v_payload_requires_review boolean := false;
  v_payload_review_summary text;
  v_now timestamptz := now();
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'AUTH_REQUIRED';
  END IF;

  SELECT p.role
    INTO v_actor_role
    FROM public.profiles p
   WHERE p.id = v_actor
     AND p.is_active = true;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_AUTHORIZED: active profile required';
  END IF;

  IF p_client_action_id IS NULL OR p_entity_id IS NULL OR p_client_created_at IS NULL THEN
    RAISE EXCEPTION 'PAYLOAD_INVALID: action, entity, and client timestamp are required';
  END IF;
  IF p_client_created_at > v_now + interval '24 hours' THEN
    RAISE EXCEPTION 'PAYLOAD_INVALID: client timestamp is too far in the future';
  END IF;
  IF p_schema_version IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'UNSUPPORTED_SCHEMA_VERSION';
  END IF;
  IF p_operation IS NULL
     OR p_operation NOT IN ('complete_delivery', 'complete_job') THEN
    RAISE EXCEPTION 'UNSUPPORTED_OPERATION';
  END IF;
  IF p_idempotency_key IS NULL
     OR btrim(p_idempotency_key) = ''
     OR length(p_idempotency_key) > 200 THEN
    RAISE EXCEPTION 'PAYLOAD_INVALID: a bounded idempotency key is required';
  END IF;
  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'PAYLOAD_INVALID: payload must be a JSON object';
  END IF;
  IF pg_column_size(p_payload) > 65536 THEN
    RAISE EXCEPTION 'PAYLOAD_TOO_LARGE';
  END IF;

  IF p_operation = 'complete_delivery' THEN
    IF (p_payload - ARRAY['signed_by', 'quantities', 'issue_type', 'issue_notes', 'completed_at']) <> '{}'::jsonb THEN
      RAISE EXCEPTION 'PAYLOAD_INVALID: unsupported complete_delivery field';
    END IF;

    v_text := btrim(COALESCE(p_payload->>'signed_by', ''));
    IF v_text = '' OR length(v_text) > 200 THEN
      RAISE EXCEPTION 'PAYLOAD_INVALID: signed_by is required and limited to 200 characters';
    END IF;
    v_canonical := jsonb_build_object('signed_by', v_text);

    IF p_payload ? 'quantities' AND p_payload->'quantities' <> 'null'::jsonb THEN
      IF jsonb_typeof(p_payload->'quantities') <> 'object' THEN
        RAISE EXCEPTION 'PAYLOAD_INVALID: quantities must be an object';
      END IF;
      v_quantities := p_payload->'quantities';
      IF (SELECT count(*) FROM jsonb_object_keys(v_quantities)) > 500 THEN
        RAISE EXCEPTION 'PAYLOAD_TOO_LARGE: quantities exceeds 500 entries';
      END IF;

      FOR v_key, v_value IN SELECT key, value FROM jsonb_each(v_quantities)
      LOOP
        IF v_key !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
          RAISE EXCEPTION 'PAYLOAD_INVALID: quantity key must be a UUID';
        END IF;
        IF jsonb_typeof(v_value) NOT IN ('number', 'string') THEN
          RAISE EXCEPTION 'PAYLOAD_INVALID: quantity must be numeric';
        END IF;
        v_text := v_value #>> '{}';
        IF v_text IS NULL OR v_text !~ '^-?([0-9]+(\.[0-9]+)?|\.[0-9]+)$' THEN
          RAISE EXCEPTION 'PAYLOAD_INVALID: quantity must be a finite decimal';
        END IF;
        v_number := v_text::numeric;
        IF v_number < 0 THEN
          RAISE EXCEPTION 'PAYLOAD_INVALID: quantity cannot be negative';
        END IF;
        v_uuid := v_key::uuid;
        v_canonical_quantities := v_canonical_quantities || jsonb_build_object(v_uuid::text, to_jsonb(v_number));
      END LOOP;
      v_canonical := v_canonical || jsonb_build_object('quantities', v_canonical_quantities);
    END IF;

    IF p_payload ? 'issue_type' AND p_payload->'issue_type' <> 'null'::jsonb THEN
      v_text := p_payload->>'issue_type';
      IF v_text NOT IN ('none', 'customer_not_home', 'gate_locked', 'road_blocked', 'wrong_address', 'refused', 'weather', 'other') THEN
        RAISE EXCEPTION 'PAYLOAD_INVALID: issue_type is not supported';
      END IF;
      v_canonical := v_canonical || jsonb_build_object('issue_type', v_text);
    END IF;

    IF p_payload ? 'issue_notes' AND p_payload->'issue_notes' <> 'null'::jsonb THEN
      IF jsonb_typeof(p_payload->'issue_notes') <> 'string' OR length(p_payload->>'issue_notes') > 2000 THEN
        RAISE EXCEPTION 'PAYLOAD_INVALID: issue_notes must be text up to 2000 characters';
      END IF;
      v_canonical := v_canonical || jsonb_build_object('issue_notes', p_payload->>'issue_notes');
    END IF;

    IF p_payload ? 'completed_at' AND p_payload->'completed_at' <> 'null'::jsonb THEN
      IF jsonb_typeof(p_payload->'completed_at') <> 'string' THEN
        RAISE EXCEPTION 'PAYLOAD_INVALID: completed_at must be an ISO timestamp';
      END IF;
      BEGIN
        v_timestamp := (p_payload->>'completed_at')::timestamptz;
      EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN
        RAISE EXCEPTION 'PAYLOAD_INVALID: completed_at must be an ISO timestamp';
      END;
      IF v_timestamp > v_now + interval '5 minutes' THEN
        v_payload_requires_review := true;
        v_payload_review_summary := 'The saved completion time is ahead of the server clock. Office review is required.';
      ELSIF v_timestamp < v_now - interval '14 days' THEN
        v_payload_requires_review := true;
        v_payload_review_summary := 'The saved completion time is more than 14 days old. Office review is required before posting into a prior period.';
      END IF;
      v_canonical := v_canonical || jsonb_build_object('completed_at', to_jsonb(v_timestamp));
    END IF;

    SELECT d.assigned_driver, d.updated_at
      INTO v_assigned_driver, v_target_updated_at
      FROM public.deliveries d
     WHERE d.id = p_entity_id;
    v_target_exists := FOUND;
    -- v0.5.0 apply review 13b: the rule lives in _delivery_action_authorized_now, shared with offline processing.
    v_authorized := v_target_exists AND public._delivery_action_authorized_now(p_entity_id);

    IF v_target_exists AND v_quantities IS NOT NULL AND EXISTS (
      SELECT 1
      FROM jsonb_object_keys(v_quantities) q(item_id)
      WHERE NOT EXISTS (
        SELECT 1
        FROM public.delivery_items di
        WHERE di.id = q.item_id::uuid
          AND di.delivery_id = p_entity_id
      )
    ) THEN
      v_payload_requires_review := true;
      v_payload_review_summary := 'A saved delivery item no longer belongs to this delivery. Office review is required.';
    END IF;

  ELSE
    -- v0.5.0 apply review 17 (H1, H2), 18 Dec: the writer's own checks first (signed zero acres, invalid volume).
    PERFORM public._complete_job_work_check(p_payload);
    IF (p_payload - ARRAY[
      'actual_start_time', 'actual_end_time', 'wind_speed', 'wind_direction',
      'temperature', 'humidity', 'actual_gallons_applied', 'notes', 'field_acres', 'acres_confirmed'
    ]) <> '{}'::jsonb THEN
      RAISE EXCEPTION 'PAYLOAD_INVALID: unsupported complete_job field';
    END IF;
    IF p_payload ? 'acres_confirmed' THEN
      IF jsonb_typeof(p_payload->'acres_confirmed') <> 'boolean' THEN
        RAISE EXCEPTION 'PAYLOAD_INVALID: acres_confirmed must be a boolean';
      END IF;
      v_canonical := v_canonical || jsonb_build_object('acres_confirmed', p_payload->'acres_confirmed');
    END IF;

    FOREACH v_key IN ARRAY ARRAY['wind_speed', 'temperature', 'humidity', 'actual_gallons_applied']::text[]
    LOOP
      IF p_payload ? v_key AND p_payload->v_key <> 'null'::jsonb THEN
        IF jsonb_typeof(p_payload->v_key) NOT IN ('number', 'string') THEN
          RAISE EXCEPTION 'PAYLOAD_INVALID: % must be numeric', v_key;
        END IF;
        v_text := p_payload->>v_key;
        IF v_text IS NULL OR v_text !~ '^-?([0-9]+(\.[0-9]+)?|\.[0-9]+)$' THEN
          RAISE EXCEPTION 'PAYLOAD_INVALID: % must be a finite decimal', v_key;
        END IF;
        v_number := v_text::numeric;
        v_canonical := v_canonical || jsonb_build_object(v_key, to_jsonb(v_number));
      END IF;
    END LOOP;

    IF p_payload ? 'wind_direction' AND p_payload->'wind_direction' <> 'null'::jsonb THEN
      IF jsonb_typeof(p_payload->'wind_direction') <> 'string' OR length(p_payload->>'wind_direction') > 64 THEN
        RAISE EXCEPTION 'PAYLOAD_INVALID: wind_direction must be text up to 64 characters';
      END IF;
      v_canonical := v_canonical || jsonb_build_object('wind_direction', p_payload->>'wind_direction');
    END IF;

    IF p_payload ? 'notes' AND p_payload->'notes' <> 'null'::jsonb THEN
      IF jsonb_typeof(p_payload->'notes') <> 'string' OR length(p_payload->>'notes') > 4000 THEN
        RAISE EXCEPTION 'PAYLOAD_INVALID: notes must be text up to 4000 characters';
      END IF;
      v_canonical := v_canonical || jsonb_build_object('notes', p_payload->>'notes');
    END IF;

    FOREACH v_key IN ARRAY ARRAY['actual_start_time', 'actual_end_time']::text[]
    LOOP
      IF p_payload ? v_key AND p_payload->v_key <> 'null'::jsonb THEN
        IF jsonb_typeof(p_payload->v_key) <> 'string' THEN
          RAISE EXCEPTION 'PAYLOAD_INVALID: % must be an ISO timestamp', v_key;
        END IF;
        BEGIN
          v_timestamp := (p_payload->>v_key)::timestamptz;
        EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN
          RAISE EXCEPTION 'PAYLOAD_INVALID: % must be an ISO timestamp', v_key;
        END;
        v_canonical := v_canonical || jsonb_build_object(v_key, to_jsonb(v_timestamp));
      END IF;
    END LOOP;

    -- v0.5.0 apply review 16 (H3), 18 Dec: an explicit null is refused, as complete_job refuses it, instead of being
    -- stored as omitted acres (planned acres) and matched to a completion saved with them.
    IF p_payload ? 'field_acres' THEN
      IF jsonb_typeof(p_payload->'field_acres') <> 'array' THEN
        RAISE EXCEPTION 'PAYLOAD_INVALID: field_acres must be an array';
      END IF;
      v_field_acres := p_payload->'field_acres';
      IF jsonb_array_length(v_field_acres) > 500 THEN
        RAISE EXCEPTION 'PAYLOAD_TOO_LARGE: field_acres exceeds 500 entries';
      END IF;

      FOR v_value IN SELECT value FROM jsonb_array_elements(v_field_acres)
      LOOP
        IF jsonb_typeof(v_value) <> 'object'
           OR (v_value - ARRAY['field_id', 'acres_applied']) <> '{}'::jsonb
           OR NOT (v_value ? 'field_id')
           OR NOT (v_value ? 'acres_applied') THEN
          RAISE EXCEPTION 'PAYLOAD_INVALID: field_acres entry shape is invalid';
        END IF;
        v_text := v_value->>'field_id';
        IF v_text IS NULL OR v_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
          RAISE EXCEPTION 'PAYLOAD_INVALID: field_id must be a UUID';
        END IF;
        v_uuid := v_text::uuid;
        IF v_seen_fields ? v_uuid::text THEN
          RAISE EXCEPTION 'PAYLOAD_INVALID: duplicate field_id';
        END IF;
        v_seen_fields := v_seen_fields || jsonb_build_object(v_uuid::text, true);

        IF jsonb_typeof(v_value->'acres_applied') NOT IN ('number', 'string') THEN
          RAISE EXCEPTION 'PAYLOAD_INVALID: acres_applied must be numeric';
        END IF;
        v_text := v_value->>'acres_applied';
        IF v_text IS NULL OR v_text !~ '^-?([0-9]+(\.[0-9]+)?|\.[0-9]+)$' THEN
          RAISE EXCEPTION 'PAYLOAD_INVALID: acres_applied must be a finite decimal';
        END IF;
        v_number := v_text::numeric;
        IF v_number < 0 THEN
          RAISE EXCEPTION 'PAYLOAD_INVALID: acres_applied cannot be negative';
        END IF;
        v_canonical_field_acres := v_canonical_field_acres || jsonb_build_array(
          jsonb_build_object('field_id', v_uuid, 'acres_applied', v_number)
        );
      END LOOP;

      SELECT COALESCE(jsonb_agg(e.value ORDER BY e.value->>'field_id'), '[]'::jsonb)
        INTO v_canonical_field_acres
        FROM jsonb_array_elements(v_canonical_field_acres) e(value);
      v_canonical := v_canonical || jsonb_build_object('field_acres', v_canonical_field_acres);
    END IF;

    SELECT j.applicator_id, j.updated_at
      INTO v_job_applicator, v_target_updated_at
      FROM public.jobs j
     WHERE j.id = p_entity_id;
    v_target_exists := FOUND;

    -- v0.5.0 apply review 11 (H3): the rule lives in _job_action_authorized_now, shared with offline processing.
    v_authorized := v_target_exists AND public._job_action_authorized_now(p_entity_id);

    IF v_target_exists AND p_payload ? 'field_acres' AND EXISTS (
      SELECT 1
      FROM jsonb_array_elements(v_canonical_field_acres) e(value)
      WHERE NOT EXISTS (
        SELECT 1
        FROM public.job_fields jf
        WHERE jf.job_id = p_entity_id
          AND jf.field_id = (e.value->>'field_id')::uuid
      )
    ) THEN
      v_payload_requires_review := true;
      v_payload_review_summary := 'A saved field no longer belongs to this job. Office review is required.';
    END IF;
  END IF;

  -- A stage replay of an existing receipt returns the stored row, so it skips the key lock: taking it there
  -- could deadlock with process_offline_action, which holds this receipt's row lock while it waits for the same key.
  IF p_operation = 'complete_job' AND NOT EXISTS (
    SELECT 1 FROM public.offline_action_receipts r WHERE r.client_action_id = p_client_action_id
  ) THEN
    -- Serialize with complete_job before checking its bound, committed receipt.
    PERFORM pg_advisory_xact_lock(hashtextextended('crx:idempotency:' || p_idempotency_key, 0));
    -- v0.5.0 apply review 13 (H2): complete_job's canonical form, or a receipt saved before it (the work as sent).
    v_fingerprint := public._replay_fingerprint_20261015(jsonb_build_object(
      'actor_id', v_actor, 'job_id', p_entity_id, 'applied_info', public._complete_job_work_canonical(p_payload)));
    SELECT k.result INTO v_replay
      FROM public.idempotency_keys k
     WHERE k.idempotency_key = p_idempotency_key
       AND k.operation = 'complete_job'
       AND k.request_actor_id = v_actor
       AND k.request_fingerprint IN (v_fingerprint, public._replay_fingerprint_20261015(jsonb_build_object(
             'actor_id', v_actor, 'job_id', p_entity_id, 'applied_info', p_payload)))
       AND k.expires_at >= now()
       AND jsonb_typeof(k.result) = 'object'
       AND k.result->'success' = 'true'::jsonb
       AND k.result->>'job_id' = p_entity_id::text
       AND jsonb_typeof(k.result->'record_number') = 'string'
       AND (k.result->>'record_number') ~ '[[:alnum:]]';
  END IF;

  IF v_replay IS NOT NULL THEN
    v_initial_status := 'succeeded';
  -- v0.5.0 apply review 9 (H3), 12 (H3), 13b: for a job or a delivery, only an admin hears that it is missing; every
  -- other role gets NOT_AUTHORIZED (v_authorized is false then), the outcome of one they may not complete.
  ELSIF NOT v_target_exists AND public.is_admin() THEN
    v_initial_status := 'needs_review';
    v_failure_code := 'TARGET_NOT_FOUND';
    v_failure_summary := 'The referenced delivery or job no longer exists.';
  ELSIF NOT v_authorized THEN
    v_initial_status := 'needs_review';
    v_failure_code := 'NOT_AUTHORIZED';
    v_failure_summary := 'The current user is no longer authorized to complete this delivery or job.';
  ELSIF p_entity_snapshot_at IS NULL THEN
    v_initial_status := 'needs_review';
    v_failure_code := 'LEGACY_OUTCOME_UNKNOWN';
    v_failure_summary := 'This saved action does not include a target snapshot. Office review is required before it can run.';
  ELSIF p_entity_snapshot_at IS NOT NULL
        AND v_target_updated_at IS DISTINCT FROM p_entity_snapshot_at THEN
    v_initial_status := 'needs_review';
    v_failure_code := 'TARGET_STATE_CONFLICT';
    v_failure_summary := 'The delivery or job changed after this action was saved offline. Office review is required.';
  ELSIF v_payload_requires_review THEN
    v_initial_status := 'needs_review';
    v_failure_code := 'PAYLOAD_INVALID';
    v_failure_summary := v_payload_review_summary;
  END IF;

  INSERT INTO public.offline_action_receipts (
    client_action_id, actor_id, operation, entity_id, schema_version,
    client_created_at, entity_snapshot_at, request_payload, idempotency_key,
    status, failure_code, failure_summary, needs_review_at, result, succeeded_at,
    staged_version  -- v0.5.0 apply review 20 (H1), 18 Dec: this stager's work checks were run on this receipt
  ) VALUES (
    p_client_action_id, v_actor, p_operation, p_entity_id, p_schema_version,
    p_client_created_at, p_entity_snapshot_at, v_canonical, p_idempotency_key,
    v_initial_status, v_failure_code, v_failure_summary,
    CASE WHEN v_initial_status = 'needs_review' THEN v_now ELSE NULL END,
    v_replay, CASE WHEN v_initial_status = 'succeeded' THEN v_now ELSE NULL END,
    1
  )
  ON CONFLICT DO NOTHING;

  SELECT *
    INTO v_existing
    FROM public.offline_action_receipts r
   WHERE r.client_action_id = p_client_action_id;

  IF NOT FOUND THEN
    IF EXISTS (
      SELECT 1
      FROM public.offline_action_receipts r
      WHERE r.idempotency_key = p_idempotency_key AND r.actor_id = v_actor
    ) THEN
      RAISE EXCEPTION 'IDEMPOTENCY_KEY_REUSE';
    END IF;
    RAISE EXCEPTION 'OFFLINE_STAGE_CONFLICT';
  END IF;

  IF v_existing.actor_id IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'OFFLINE_STAGE_CONFLICT';
  END IF;
  IF v_existing.operation IS DISTINCT FROM p_operation
     OR v_existing.entity_id IS DISTINCT FROM p_entity_id
     OR v_existing.schema_version IS DISTINCT FROM p_schema_version
     OR v_existing.client_created_at IS DISTINCT FROM p_client_created_at
     OR v_existing.entity_snapshot_at IS DISTINCT FROM p_entity_snapshot_at
     OR v_existing.idempotency_key IS DISTINCT FROM p_idempotency_key
     OR v_existing.request_payload IS DISTINCT FROM v_canonical THEN
    RAISE EXCEPTION 'OFFLINE_ACTION_ID_REUSE';
  END IF;

  RETURN jsonb_build_object(
    'client_action_id', v_existing.client_action_id,
    'operation', v_existing.operation,
    'entity_id', v_existing.entity_id,
    'status', v_existing.status,
    'result', v_existing.result,
    'failure_code', v_existing.failure_code,
    'failure_summary', v_existing.failure_summary,
    'attempt_count', v_existing.attempt_count,
    'client_created_at', v_existing.client_created_at,
    'received_at', v_existing.received_at,
    'updated_at', v_existing.updated_at
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.stage_offline_action(uuid, text, uuid, integer, timestamptz, jsonb, text, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.stage_offline_action(uuid, text, uuid, integer, timestamptz, jsonb, text, timestamptz) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public._edit_prepay_credit_replay_impl_20261015(p_credit_id uuid, p_new_balance_cents bigint DEFAULT NULL::bigint, p_reference_number text DEFAULT NULL::text, p_bucket_label text DEFAULT NULL::text, p_notes text DEFAULT NULL::text, p_performed_by uuid DEFAULT NULL::uuid, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_credit      record;
  v_old_balance bigint;
  v_delta       bigint;
  v_actor       uuid;
  v_actor_role  text;
  v_existing    jsonb;
  v_sum_applied bigint;
  v_check_cents bigint;
  v_matches_before integer;
  v_matches_after integer;
  v_dup_detail  text;
BEGIN
  IF p_idempotency_key IS NOT NULL THEN
    SELECT result INTO v_existing
      FROM idempotency_keys
      WHERE idempotency_key = p_idempotency_key AND operation = 'edit_prepay_credit';
    IF v_existing IS NOT NULL THEN
      RETURN jsonb_build_object('success', true, 'credit_id', p_credit_id, 'idempotent', true);
    END IF;
  END IF;

  v_actor := auth.uid();
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'ACTOR_MISMATCH';
  END IF;

  -- The month lock(s) this writer will need, then the customer's receipt lock, before any row lock: a payment save's
  -- order (check_period_open, then the receipt lock), so a queued Month-End Close cannot deadlock them (apply review 3 r2).
  -- An edit rewrites the credit (its month, by the closed-month trigger).
  PERFORM _lock_accounting_months(ARRAY(SELECT (c.created_at AT TIME ZONE 'America/Chicago')::date FROM prepay_credits c WHERE c.id = p_credit_id), false);
  PERFORM pg_advisory_xact_lock(hashtextextended('crx.receipt_customer:' || c.customer_id::text, 0))
     FROM prepay_credits c WHERE c.id = p_credit_id;

  -- v0.5.0 apply review 11 (H1): the one role read, after the month and receipt locks. Codex P1 fix (2026-05-16):
  -- IS DISTINCT FROM treats NULL (deactivated user or missing profile row) as "not admin" and raises.
  -- v0.5.0 apply review 12 (H2): held FOR SHARE, so a role change waits for this edit instead of landing during the
  -- credit row wait below.
  SELECT role INTO v_actor_role
  FROM profiles
  WHERE id = v_actor AND is_active = true
  FOR SHARE;

  IF v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Admin access required to edit prepay credits';
  END IF;
  SELECT * INTO v_credit FROM prepay_credits WHERE id = p_credit_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Prepay credit not found: %', p_credit_id; END IF;

  -- M9: a credit with a refund or a returned check recorded on it keeps its amounts (the edit would rewrite its
  -- original amount and erase them). Reference, label and notes can still change; the screen always sends the
  -- balance, so an unchanged balance is treated as no balance change.
  -- A Prepayment Manager check's amounts are locked too (its creation entry records them; a mistyped check is deleted
  -- whole and entered again). So is an overpayment's: its payment records it (an edit would break the payment's totals
  -- and stop the customer's refunds and returns); the payment is voided instead.
  IF public._prepay_credit_reversed_20270225(p_credit_id)
     OR (v_credit.source_type = 'check' AND v_credit.allocation_set_id IS NULL)
     OR v_credit.source_type = 'overpayment' THEN
    IF p_new_balance_cents IS NOT NULL AND p_new_balance_cents IS DISTINCT FROM v_credit.balance_cents THEN
      IF public._prepay_credit_reversed_20270225(p_credit_id) THEN
        RAISE EXCEPTION 'PREPAY_CREDIT_HAS_REVERSALS: this credit has a refund or returned check recorded; its balance cannot be edited';
      END IF;
      IF v_credit.source_type = 'overpayment' THEN
        RAISE EXCEPTION 'PREPAY_OVERPAYMENT_LOCKED: an overpayment''s amount comes from its payment and cannot be edited; void the payment to undo it';
      END IF;
      RAISE EXCEPTION 'PREPAY_CHECK_AMOUNT_LOCKED: a prepayment check''s amount cannot be edited; delete the whole check and enter it again';
    END IF;
    p_new_balance_cents := NULL;
  END IF;

  v_old_balance := v_credit.balance_cents;

  SELECT COALESCE(SUM(applied_amount_cents), 0) INTO v_sum_applied
  FROM prepay_applications WHERE prepay_credit_id = p_credit_id;

  -- A new reference on a Prepayment Manager check must not make it match another active receipt (same customer, number
  -- and check total): an edit has no Record Anyway. The duplicate lookup counts the matches for the new number before
  -- and after the change, under the receipt lock taken above (v0.5.0 apply review 3, H2).
  IF p_reference_number IS NOT NULL AND v_credit.source_type = 'check' AND v_credit.allocation_set_id IS NULL
     AND v_credit.original_amount_cents > 0 THEN
    -- The check's total as the lookup sums it: every bucket of the same entry.
    SELECT COALESCE(sum(p.original_amount_cents), 0)::bigint INTO v_check_cents
      FROM prepay_credits p
     WHERE p.customer_id = v_credit.customer_id AND p.source_type = 'check' AND p.allocation_set_id IS NULL
       AND p.original_amount_cents > 0 AND p.created_at = v_credit.created_at
       AND p.source_reference IS NOT DISTINCT FROM v_credit.source_reference
       AND (SELECT a.id FROM financial_audit_log a
             WHERE a.operation_type = 'prepay_credit_created' AND a.entity_type = 'prepay_credit'
               AND a.entity_id = v_credit.customer_id AND a.new_values -> 'credit_ids' ? p.id::text ORDER BY a.id LIMIT 1)
           IS NOT DISTINCT FROM
           (SELECT a.id FROM financial_audit_log a
             WHERE a.operation_type = 'prepay_credit_created' AND a.entity_type = 'prepay_credit'
               AND a.entity_id = v_credit.customer_id AND a.new_values -> 'credit_ids' ? p_credit_id::text ORDER BY a.id LIMIT 1);
    BEGIN
      PERFORM public._check_duplicate_receipt_20261213(v_credit.customer_id, ARRAY[p_reference_number], v_check_cents,
        NULL, v_actor, 'edit_prepay_credit', NULL, '{"payment_method": "check"}'::jsonb);
      v_matches_before := 0;
    EXCEPTION WHEN SQLSTATE 'P0001' THEN
      IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
      GET STACKED DIAGNOSTICS v_dup_detail = PG_EXCEPTION_DETAIL;
      v_matches_before := (v_dup_detail::jsonb ->> 'match_count')::integer;
    END;
    -- The lookup's internal count is never redacted; a missing one refuses (v0.5.0 apply review 11, H1).
    IF v_matches_before IS NULL THEN
      RAISE EXCEPTION 'PREPAY_EDIT_DUPLICATE_RECEIPT: Another receipt already has this check number and amount. Nothing was saved.';
    END IF;
  END IF;

  UPDATE prepay_credits SET
    balance_cents    = COALESCE(p_new_balance_cents, balance_cents),
    original_amount_cents = CASE
      WHEN p_new_balance_cents IS NOT NULL THEN p_new_balance_cents + v_sum_applied
      ELSE original_amount_cents
    END,
    reference_number = COALESCE(p_reference_number, reference_number),
    bucket_label     = COALESCE(p_bucket_label, bucket_label),
    notes            = COALESCE(p_notes, notes),
    updated_at       = now()
  WHERE id = p_credit_id;

  -- Another receipt already matched the new number; the change added this check to them.
  IF v_matches_before > 0 THEN
    BEGIN
      PERFORM public._check_duplicate_receipt_20261213(v_credit.customer_id, ARRAY[p_reference_number], v_check_cents,
        NULL, v_actor, 'edit_prepay_credit', NULL, '{"payment_method": "check"}'::jsonb);
      v_matches_after := 0;
    EXCEPTION WHEN SQLSTATE 'P0001' THEN
      IF SQLERRM NOT LIKE 'DUPLICATE_CHECK_RECEIPT:%' THEN RAISE; END IF;
      GET STACKED DIAGNOSTICS v_dup_detail = PG_EXCEPTION_DETAIL;
      v_matches_after := (v_dup_detail::jsonb ->> 'match_count')::integer;
    END;
    -- The lookup's internal count is never redacted; a missing one refuses (v0.5.0 apply review 11, H1).
    IF v_matches_after IS NULL OR v_matches_after > v_matches_before THEN
      RAISE EXCEPTION 'PREPAY_EDIT_DUPLICATE_RECEIPT: Another receipt already has this check number and amount. Nothing was saved.';
    END IF;
  END IF;

  IF p_new_balance_cents IS NOT NULL AND p_new_balance_cents != v_old_balance THEN
    v_delta := p_new_balance_cents - v_old_balance;
    UPDATE customers
    SET prepay_balance_cents = GREATEST(prepay_balance_cents + v_delta, 0), updated_at = now() /* M9: the cached balance changed */
    WHERE id = v_credit.customer_id;
  END IF;

  INSERT INTO financial_audit_log (
    operation_type, entity_type, entity_id,
    actor_user_id, old_values, new_values,
    total_impact_cents, description
  ) VALUES (
    'prepay_edited', 'prepay', p_credit_id, v_actor,
    jsonb_build_object(
      'balance_cents', v_old_balance,
      'original_amount_cents', v_credit.original_amount_cents,
      'sum_applied_cents', v_sum_applied,
      'reference_number', v_credit.reference_number,
      'bucket_label', v_credit.bucket_label
    ),
    jsonb_build_object(
      'balance_cents', COALESCE(p_new_balance_cents, v_old_balance),
      'original_amount_cents', CASE
        WHEN p_new_balance_cents IS NOT NULL THEN p_new_balance_cents + v_sum_applied
        ELSE v_credit.original_amount_cents
      END,
      'reference_number', COALESCE(p_reference_number, v_credit.reference_number),
      'bucket_label', COALESCE(p_bucket_label, v_credit.bucket_label)
    ),
    COALESCE(p_new_balance_cents - v_old_balance, 0),
    'Edited prepay credit ' || COALESCE(v_credit.reference_number, v_credit.id::text)
  );

  IF p_idempotency_key IS NOT NULL THEN
    INSERT INTO idempotency_keys (idempotency_key, operation, result)
    VALUES (p_idempotency_key, 'edit_prepay_credit', jsonb_build_object('credit_id', p_credit_id));
  END IF;

  RETURN jsonb_build_object(
    'success', true, 'credit_id', p_credit_id,
    'old_balance_cents', v_old_balance,
    'new_balance_cents', COALESCE(p_new_balance_cents, v_old_balance)
  );
END;
$function$;
REVOKE ALL ON FUNCTION public._edit_prepay_credit_replay_impl_20261015(uuid, bigint, text, text, text, uuid, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.process_offline_action(p_client_action_id uuid, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_receipt public.offline_action_receipts%ROWTYPE;
  v_result jsonb;
  v_sqlstate text;
  v_message text;
  v_failure_code text;
  v_failure_summary text;
  v_target_updated_at timestamptz;
  v_work_ok boolean := true;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'AUTH_REQUIRED';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = v_actor AND p.is_active = true
  ) THEN
    RAISE EXCEPTION 'NOT_AUTHORIZED: active profile required';
  END IF;
  IF p_client_action_id IS NULL OR p_idempotency_key IS NULL OR btrim(p_idempotency_key) = '' THEN
    RAISE EXCEPTION 'PAYLOAD_INVALID: action ID and idempotency key are required';
  END IF;

  SELECT *
    INTO v_receipt
    FROM public.offline_action_receipts r
   WHERE r.client_action_id = p_client_action_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'TARGET_NOT_FOUND: offline receipt not found';
  END IF;
  IF v_receipt.actor_id IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'ACTOR_MISMATCH';
  END IF;
  IF v_receipt.idempotency_key IS DISTINCT FROM p_idempotency_key THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REUSE';
  END IF;

  IF v_receipt.status = 'succeeded' THEN
    RETURN jsonb_build_object(
      'client_action_id', v_receipt.client_action_id,
      'operation', v_receipt.operation,
      'entity_id', v_receipt.entity_id,
      'status', v_receipt.status,
      'result', v_receipt.result,
      'attempt_count', v_receipt.attempt_count,
      'succeeded_at', v_receipt.succeeded_at,
      'updated_at', v_receipt.updated_at
    );
  END IF;
  IF v_receipt.status = 'needs_review' THEN
    RAISE EXCEPTION 'OFFLINE_ACTION_NEEDS_REVIEW';
  END IF;

  -- v0.5.0 apply review 20 (H1), 18 Dec: a completion receipt not stored by this stager (no staged_version) may have
  -- come from an earlier stager still running when this release committed; it may have dropped a null field_acres or
  -- kept work the writer refuses. It goes to Office review, never to a saved result or Complete.
  IF v_receipt.operation = 'complete_job' AND v_receipt.staged_version IS NULL THEN
    UPDATE public.offline_action_receipts
       SET status = 'needs_review',
           failure_code = 'PAYLOAD_INVALID',
           failure_summary = 'Saved offline before v0.5.0. Check the acres sprayed, times and gallons before completing this job.',
           needs_review_at = now()
     WHERE client_action_id = p_client_action_id;
    RETURN jsonb_build_object(
      'client_action_id', v_receipt.client_action_id,
      'operation', v_receipt.operation,
      'entity_id', v_receipt.entity_id,
      'status', 'needs_review',
      'failure_code', 'PAYLOAD_INVALID',
      'failure_summary', 'Saved offline before v0.5.0. Check the acres sprayed, times and gallons before completing this job.',
      'attempt_count', v_receipt.attempt_count
    );
  END IF;

  -- Re-check immediately before the canonical mutation. This closes the gap
  -- where staging committed as received, the target changed, and processing
  -- retried later after a weak-connection interruption.
  IF v_receipt.entity_snapshot_at IS NOT NULL THEN
    IF v_receipt.operation = 'complete_delivery' THEN
      SELECT d.updated_at INTO v_target_updated_at
      FROM public.deliveries d
      WHERE d.id = v_receipt.entity_id
      FOR UPDATE;
    ELSE
      -- Take the same per-request lock as online completion before the job lock.
      PERFORM pg_advisory_xact_lock(hashtextextended('crx:idempotency:' || p_idempotency_key, 0));
      SELECT j.updated_at INTO v_target_updated_at
      FROM public.jobs j
      WHERE j.id = v_receipt.entity_id
      FOR UPDATE;
    END IF;
  END IF;

  -- v0.5.0 apply review 12 (H4): this receipt's completion may already be saved (the reply was lost and the same work
  -- reached complete_job under the same key). An exact, unexpired completion receipt (key, actor, job and complete_job's
  -- own fingerprint of this payload, the rules stage_offline_action uses) is the result, before any access or version
  -- check: the completed job has moved past the snapshot and its applicator's access has ended.
  IF v_receipt.operation = 'complete_job' THEN
    -- v0.5.0 apply review 19 (H2), 18 Dec: stored work the writer refuses never takes a saved result; it goes on to
    -- complete_job, which refuses it, and the receipt goes to Office review.
    BEGIN
      PERFORM public._complete_job_work_check(v_receipt.request_payload);
    EXCEPTION WHEN invalid_parameter_value THEN v_work_ok := false;
    END;
    -- complete_job's per-request lock (taken above too when there is a snapshot; it is re-entrant).
    PERFORM pg_advisory_xact_lock(hashtextextended('crx:idempotency:' || p_idempotency_key, 0));
    SELECT k.result INTO v_result
      FROM public.idempotency_keys k
     WHERE k.idempotency_key = v_receipt.idempotency_key
       AND k.operation = 'complete_job'
       AND k.request_actor_id = v_actor
       -- v0.5.0 apply review 13 (H2): complete_job's canonical form of the stored work (the same for the work as sent
       -- and as staging stored it), or a receipt saved before that form for this stored work.
       AND k.request_fingerprint IN (
             public._replay_fingerprint_20261015(jsonb_build_object('actor_id', v_actor, 'job_id', v_receipt.entity_id,
               'applied_info', public._complete_job_work_canonical(v_receipt.request_payload))),
             public._replay_fingerprint_20261015(jsonb_build_object('actor_id', v_actor, 'job_id', v_receipt.entity_id,
               'applied_info', CASE WHEN jsonb_typeof(v_receipt.request_payload) = 'object'
                                    THEN v_receipt.request_payload - 'expected_job_updated_at' ELSE v_receipt.request_payload END)))
       AND k.expires_at >= now()
       AND jsonb_typeof(k.result) = 'object'
       AND k.result->'success' = 'true'::jsonb
       AND k.result->>'job_id' = v_receipt.entity_id::text
       AND jsonb_typeof(k.result->'record_number') = 'string'
       AND (k.result->>'record_number') ~ '[[:alnum:]]'
       AND v_work_ok;
    IF FOUND THEN
      UPDATE public.offline_action_receipts
         SET status = 'succeeded', result = v_result, failure_code = NULL, failure_summary = NULL,
             succeeded_at = now(), needs_review_at = NULL
       WHERE client_action_id = p_client_action_id
       RETURNING * INTO v_receipt;
      RETURN jsonb_build_object(
        'client_action_id', v_receipt.client_action_id,
        'operation', v_receipt.operation,
        'entity_id', v_receipt.entity_id,
        'status', v_receipt.status,
        'result', v_receipt.result,
        'attempt_count', v_receipt.attempt_count,
        'succeeded_at', v_receipt.succeeded_at,
        'updated_at', v_receipt.updated_at
      );
    END IF;
  END IF;

  -- v0.5.0 apply review 11 (H3), 13b: a pending receipt says nothing about its job or delivery (changed, missing) to a
  -- caller who may no longer complete it. These are the only two operations.
  IF (v_receipt.operation = 'complete_job' AND NOT public._job_action_authorized_now(v_receipt.entity_id))
     OR (v_receipt.operation = 'complete_delivery' AND NOT public._delivery_action_authorized_now(v_receipt.entity_id)) THEN
    UPDATE public.offline_action_receipts
       SET status = 'needs_review',
           failure_code = 'NOT_AUTHORIZED',
           failure_summary = 'The current user is not authorized to complete this delivery or job.',
           needs_review_at = now()
     WHERE client_action_id = p_client_action_id;
    RETURN jsonb_build_object(
      'client_action_id', v_receipt.client_action_id,
      'operation', v_receipt.operation,
      'entity_id', v_receipt.entity_id,
      'status', 'needs_review',
      'failure_code', 'NOT_AUTHORIZED',
      'failure_summary', 'The current user is not authorized to complete this delivery or job.',
      'attempt_count', v_receipt.attempt_count
    );
  END IF;

  IF v_receipt.entity_snapshot_at IS NULL
     OR v_target_updated_at IS DISTINCT FROM v_receipt.entity_snapshot_at THEN
    v_failure_code := CASE
      WHEN v_receipt.entity_snapshot_at IS NULL THEN 'LEGACY_OUTCOME_UNKNOWN'
      ELSE 'TARGET_STATE_CONFLICT'
    END;
    v_failure_summary := CASE
      WHEN v_receipt.entity_snapshot_at IS NULL
        THEN 'This saved action does not include a target snapshot. Office review is required before it can run.'
      ELSE 'The delivery or job changed after this action reached the server. Office review is required.'
    END;
    UPDATE public.offline_action_receipts
       SET status = 'needs_review',
           failure_code = v_failure_code,
           failure_summary = v_failure_summary,
           needs_review_at = now()
     WHERE client_action_id = p_client_action_id;
    RETURN jsonb_build_object(
      'client_action_id', v_receipt.client_action_id,
      'operation', v_receipt.operation,
      'entity_id', v_receipt.entity_id,
      'status', 'needs_review',
      'failure_code', v_failure_code,
      'failure_summary', v_failure_summary,
      'attempt_count', v_receipt.attempt_count
    );
  END IF;

  IF v_receipt.attempt_count >= 50 THEN
    UPDATE public.offline_action_receipts
       SET status = 'needs_review',
           failure_code = 'RETRY_LIMIT',
           failure_summary = 'The server retry limit was reached. Office review is required.',
           needs_review_at = now()
     WHERE client_action_id = p_client_action_id;
    RETURN jsonb_build_object(
      'client_action_id', v_receipt.client_action_id,
      'operation', v_receipt.operation,
      'entity_id', v_receipt.entity_id,
      'status', 'needs_review',
      'failure_code', 'RETRY_LIMIT',
      'failure_summary', 'The server retry limit was reached. Office review is required.'
    );
  END IF;

  UPDATE public.offline_action_receipts
     SET attempt_count = attempt_count + 1,
         last_attempt_at = now()
   WHERE client_action_id = p_client_action_id;

  BEGIN
    IF v_receipt.operation = 'complete_delivery' THEN
      SELECT public.complete_delivery(
        p_delivery_id => v_receipt.entity_id,
        p_signed_by => v_receipt.request_payload->>'signed_by',
        p_performed_by => v_actor,
        p_quantities => v_receipt.request_payload->'quantities',
        p_issue_type => v_receipt.request_payload->>'issue_type',
        p_issue_notes => v_receipt.request_payload->>'issue_notes',
        p_idempotency_key => v_receipt.idempotency_key,
        p_completed_at => (v_receipt.request_payload->>'completed_at')::timestamptz
      ) INTO v_result;

      IF jsonb_typeof(v_result) <> 'object'
         OR v_result->>'delivery_id' IS DISTINCT FROM v_receipt.entity_id::text
         OR v_result->>'status' NOT IN ('completed', 'partial') THEN
        RAISE EXCEPTION 'OFFLINE_RESULT_INVALID';
      END IF;

    ELSIF v_receipt.operation = 'complete_job' THEN
      SELECT public.complete_job(
        p_job_id => v_receipt.entity_id,
        -- Forward the checked version without changing the stored payload or replay fingerprint.
        p_applied_info => v_receipt.request_payload ||
          jsonb_build_object('expected_job_updated_at', v_receipt.entity_snapshot_at),
        p_performed_by => v_actor,
        p_idempotency_key => v_receipt.idempotency_key
      ) INTO v_result;

      IF jsonb_typeof(v_result) <> 'object'
         OR v_result->'success' IS DISTINCT FROM 'true'::jsonb
         OR v_result->>'job_id' IS DISTINCT FROM v_receipt.entity_id::text
         OR COALESCE(btrim(v_result->>'record_number'), '') = '' THEN
        RAISE EXCEPTION 'OFFLINE_RESULT_INVALID';
      END IF;

    ELSE
      RAISE EXCEPTION 'UNSUPPORTED_OPERATION';
    END IF;

  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS
      v_sqlstate = RETURNED_SQLSTATE,
      v_message = MESSAGE_TEXT;

    -- These classes are retryable infrastructure/transaction failures. Re-raise
    -- so this entire call, including attempt_count, rolls back to received.
    IF left(v_sqlstate, 2) IN ('08', '40', '53', '57', '58') THEN
      RAISE;
    END IF;

    -- The canonical functions currently use stable English tokens rather than
    -- structured SQLSTATEs for business failures. Keep these phrases aligned
    -- with their live definitions; the rolled-back smoke deliberately catches
    -- drift in the lifecycle-conflict phrase.
    IF v_message = 'OFFLINE_RESULT_INVALID' THEN
      v_failure_code := 'RESULT_INVALID';
      v_failure_summary := 'The business action returned an unexpected result. Office review is required.';
    ELSIF v_message IN (
      'Not authorized to complete this delivery',
      'Not authorized to complete this job',
      'This job needs its selling rep or job creator with Jobs access. Ask an admin for help.'
    ) THEN
      v_failure_code := 'NOT_AUTHORIZED';
      v_failure_summary := 'The current user is not authorized to complete this delivery or job.';
    ELSIF v_message LIKE 'Delivery not found:%'
       OR v_message LIKE 'Job not found:%' THEN
      v_failure_code := 'TARGET_NOT_FOUND';
      v_failure_summary := 'The referenced delivery or job no longer exists.';
    ELSIF v_message LIKE 'Delivery must be in_progress to complete%'
       OR v_message LIKE 'Job must be in_progress before completion.%' THEN
      v_failure_code := 'TARGET_STATE_CONFLICT';
      v_failure_summary := 'The delivery or job changed after this offline action was saved. Office comparison is required.';
    ELSIF v_message ILIKE '%IDEMPOTENCY%CROSS%OP%'
       OR v_message ILIKE '%idempotency%reuse%' THEN
      v_failure_code := 'IDEMPOTENCY_KEY_REUSE';
      v_failure_summary := 'The idempotency key is already tied to different work. Office review is required.';
    ELSIF v_sqlstate = '23505' THEN
      -- A canonical UNIQUE failure is not necessarily an idempotency collision
      -- (for example, a record-number collision). Do not mislabel it.
      v_failure_code := 'UNEXPECTED_SERVER_ERROR';
      v_failure_summary := 'The business action hit an unexpected uniqueness conflict. Office review is required.';
    ELSIF v_receipt.operation = 'complete_job' AND
        (v_message LIKE 'Confirm acres sprayed%' OR v_message LIKE 'NOTHING_SPRAYED:%') THEN
      v_failure_code := 'PAYLOAD_INVALID';
      v_failure_summary := 'Check the acres sprayed on every field before completing this job.';
    ELSIF left(v_sqlstate, 2) IN ('22', '23') THEN
      v_failure_code := 'PAYLOAD_INVALID';
      v_failure_summary := 'The saved action no longer satisfies the database contract. Office review is required.';
    ELSE
      v_failure_code := 'UNEXPECTED_SERVER_ERROR';
      v_failure_summary := 'The server could not safely complete this action. Office review is required.';
    END IF;

    UPDATE public.offline_action_receipts
       SET status = 'needs_review',
           result = NULL,
           failure_code = v_failure_code,
           failure_summary = v_failure_summary,
           needs_review_at = now()
     WHERE client_action_id = p_client_action_id;

    RETURN jsonb_build_object(
      'client_action_id', v_receipt.client_action_id,
      'operation', v_receipt.operation,
      'entity_id', v_receipt.entity_id,
      'status', 'needs_review',
      'failure_code', v_failure_code,
      'failure_summary', v_failure_summary,
      'attempt_count', v_receipt.attempt_count + 1
    );
  END;

  UPDATE public.offline_action_receipts
     SET status = 'succeeded',
         result = v_result,
         failure_code = NULL,
         failure_summary = NULL,
         succeeded_at = now(),
         needs_review_at = NULL
   WHERE client_action_id = p_client_action_id
   RETURNING * INTO v_receipt;

  RETURN jsonb_build_object(
    'client_action_id', v_receipt.client_action_id,
    'operation', v_receipt.operation,
    'entity_id', v_receipt.entity_id,
    'status', v_receipt.status,
    'result', v_receipt.result,
    'attempt_count', v_receipt.attempt_count,
    'succeeded_at', v_receipt.succeeded_at,
    'updated_at', v_receipt.updated_at
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.process_offline_action(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.process_offline_action(uuid, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public._cmp_choice(p_fingerprint text, p_response jsonb, p_idempotency_key text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_receipt jsonb;
BEGIN
  IF nullif(btrim(p_idempotency_key), '') IS NULL THEN RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED'; END IF;
  IF p_response IS NULL THEN
    v_receipt := public.check_idempotency(p_idempotency_key, '_cmp_choice');
    -- The key lock can wait: read the caller's access again, with the profile row held to commit.
    PERFORM 1 FROM public.profiles WHERE id = v_actor FOR SHARE;
    PERFORM public._cmp_authorize(true);
    IF v_receipt IS NOT NULL AND (v_receipt->>'actor_id' IS DISTINCT FROM v_actor::text
       OR v_receipt->>'request_fingerprint' IS DISTINCT FROM p_fingerprint) THEN
      RAISE EXCEPTION 'IDEMPOTENCY_PAYLOAD_MISMATCH';
    END IF;
    RETURN v_receipt->'response';
  END IF;
  -- Every editor saves its choice and history first, then comes here after the choice, product and ingredient locks: an
  -- admin demoted, deactivated or denied the page during those waits is refused and the whole save rolls back.
  PERFORM 1 FROM public.profiles WHERE id = v_actor FOR SHARE;
  PERFORM public._cmp_authorize(true);
  PERFORM public.save_idempotency(p_idempotency_key, '_cmp_choice',
    jsonb_build_object('actor_id', v_actor, 'request_fingerprint', p_fingerprint, 'response', p_response));
  RETURN p_response;
END;
$function$;
REVOKE ALL ON FUNCTION public._cmp_choice(text, jsonb, text) FROM PUBLIC, anon, authenticated, service_role, metabase_ro;

CREATE OR REPLACE FUNCTION public.get_job_billed_customers(p_job_id uuid)
 RETURNS TABLE(customer_id uuid, farm_name text, account_number text, is_primary boolean)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_primary_customer_id uuid;
  v_applicator_id uuid;
BEGIN
  -- Load the job's gate columns (definer-privileged read).
  SELECT j.customer_id, j.applicator_id
    INTO v_primary_customer_id, v_applicator_id
  FROM jobs j
  WHERE j.id = p_job_id;

  -- Only a caller who can read jobs learns that one is missing; everyone else gets the refusal below.
  IF NOT FOUND AND public._job_visible_to_caller() THEN
    RAISE EXCEPTION 'Job not found' USING ERRCODE = 'no_data_found';
  END IF;

  -- SELF-GATE: mirror the FULL live jobs visibility — BOTH SELECT policies OR'd:
  --   jobs_select:                     is_admin OR is_sales_rep OR (is_applicator AND applicator_id = auth.uid())
  --   jobs_select_location_dispatchee: _is_dispatched_to_me(job_id)  (per-location / crew dispatch)
  -- Without the dispatch leg a per-location-dispatched applicator (who CAN see the
  -- job) is refused here and their compliance PDF is blocked — the exact bug FIX 5
  -- closes. The dispatch helper is SECURITY DEFINER + re-checks active profile / active
  -- crew, so it never widens visibility beyond the live policy. Reject a caller who
  -- can't view the job (do NOT return a partial set — compliance is complete-or-refused).
  -- IS NOT TRUE, not NOT (...): on a job with no whole-job applicator the applicator leg is
  -- NULL, and NOT NULL never refused, so any active applicator got any such job's billed
  -- customers (row 11.4 part B).
  IF (
    is_admin()
    OR is_sales_rep()
    OR public._is_job_applicator(p_job_id)  -- KI-73 part C: access ends when the job ends
    OR _is_dispatched_to_me(p_job_id)
  ) IS NOT TRUE THEN
    RAISE EXCEPTION 'Not authorized to view this job''s billed customers'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN QUERY
  WITH job_field_ids AS (
    -- Every field on the job (field_id is the unit of billing precedence).
    SELECT DISTINCT jf.field_id
    FROM job_fields jf
    WHERE jf.job_id = p_job_id AND jf.field_id IS NOT NULL
  ),
  fields_with_share AS (
    -- Only shares whose field is ACTUALLY on the job (guard against an orphan
    -- job_field_shares row for a field no longer on the job).
    SELECT DISTINCT jfs.field_id
    FROM job_field_shares jfs
    JOIN job_field_ids jfi ON jfi.field_id = jfs.field_id
    WHERE jfs.job_id = p_job_id
  ),
  resolved AS (
    -- 1. Saved per-field shares (explicit split) — only for fields on the job, so an
    --    orphan share (field removed from the job) never adds a customer (Codex LOW).
    SELECT jfs.customer_id
    FROM job_field_shares jfs
    JOIN job_field_ids jfi ON jfi.field_id = jfs.field_id
    WHERE jfs.job_id = p_job_id AND jfs.customer_id IS NOT NULL

    UNION ALL

    -- 2. field_billing_defaults for fields WITHOUT a saved share.
    SELECT fbd.customer_id
    FROM job_field_ids jfi
    JOIN field_billing_defaults fbd ON fbd.field_id = jfi.field_id
    WHERE jfi.field_id NOT IN (SELECT field_id FROM fields_with_share)
      AND fbd.customer_id IS NOT NULL

    UNION ALL

    -- 3. The job's PRIMARY customer for fields that have neither a saved share
    --    nor a billing default.
    SELECT v_primary_customer_id
    FROM job_field_ids jfi
    WHERE jfi.field_id NOT IN (SELECT field_id FROM fields_with_share)
      AND NOT EXISTS (
        SELECT 1 FROM field_billing_defaults fbd WHERE fbd.field_id = jfi.field_id
      )
      AND v_primary_customer_id IS NOT NULL

    UNION ALL

    -- 4. SAFETY FALLBACK: a job with NO fields at all still has a primary customer
    --    — surface it so the resolver never returns an empty set for a real job
    --    (mirrors the frontend "if custMap empty → add primary" fallback).
    SELECT v_primary_customer_id
    WHERE NOT EXISTS (SELECT 1 FROM job_field_ids)
      AND v_primary_customer_id IS NOT NULL
  )
  -- LEFT JOIN (not INNER) so a billed customer_id that does NOT resolve to a
  -- customers row (e.g. a since-removed customer) still surfaces — as a row with a
  -- NULL farm_name. The frontend resolver treats a NULL/blank name as an INCOMPLETE
  -- resolution and ABORTS the compliance PDF, rather than silently omitting that
  -- billed party.
  SELECT
    d.customer_id,
    c.farm_name,
    c.account_number,
    (d.customer_id = v_primary_customer_id) AS is_primary
  FROM (SELECT DISTINCT r.customer_id FROM resolved r) d
  LEFT JOIN customers c ON c.id = d.customer_id
  ORDER BY (d.customer_id = v_primary_customer_id) DESC, c.farm_name NULLS LAST;
END;
$function$;
REVOKE ALL ON FUNCTION public.get_job_billed_customers(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_job_billed_customers(uuid) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public._void_payment_replay_impl_20261015(p_allocation_set_id uuid, p_reason text, p_performed_by uuid DEFAULT NULL::uuid, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_set              record;
  v_alloc            record;
  v_actor            uuid;
  v_reversed_cents   bigint := 0;
  v_invoice_count    int    := 0;
  v_prepay_reversed  bigint := 0;
  v_old_balance      bigint;
  v_credit           record;
  v_app              record;
  v_apps_reversed_cents bigint := 0;
  v_existing         jsonb;
BEGIN
  v_actor := auth.uid();
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'ACTOR_MISMATCH';
  END IF;
  -- Held to commit: every lock below can wait, and an admin demoted or deactivated meanwhile must not finish the void.
  PERFORM 1 FROM profiles WHERE id = v_actor AND is_active = true AND role = 'admin' FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INSUFFICIENT_ROLE';
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    SELECT result INTO v_existing
      FROM idempotency_keys
      WHERE idempotency_key = p_idempotency_key AND operation = 'void_payment';
    IF v_existing IS NOT NULL THEN
      RETURN jsonb_build_object('success', true, 'allocation_set_id', p_allocation_set_id, 'idempotent', true);
    END IF;
  END IF;

  -- The month lock(s) this writer will need, then the customer's receipt lock, before any row lock: a payment save's
  -- order (check_period_open, then the receipt lock), so a queued Month-End Close cannot deadlock them (apply review 3 r2).
  -- A void checks the payment's month and zeroes its overpayment credits (each credit's month, by the closed-month trigger).
  PERFORM _lock_accounting_months(ARRAY(
    SELECT COALESCE(a.payment_date, (now() AT TIME ZONE 'America/Chicago')::date) FROM allocation_sets a WHERE a.id = p_allocation_set_id
    UNION ALL
    SELECT (pc.created_at AT TIME ZONE 'America/Chicago')::date FROM prepay_credits pc
     WHERE pc.allocation_set_id = p_allocation_set_id AND pc.source_type = 'overpayment'), false);
  PERFORM pg_advisory_xact_lock(hashtextextended('crx.receipt_customer:' || a.customer_id::text, 0))
     FROM allocation_sets a WHERE a.id = p_allocation_set_id;
  SELECT * INTO v_set FROM allocation_sets WHERE id = p_allocation_set_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Allocation set not found: %', p_allocation_set_id; END IF;
  IF NOT v_set.is_active THEN RAISE EXCEPTION 'Payment already voided'; END IF;

  -- M9: a check recorded as returned (bounced) is not voided as well, and a payment whose prepay was partly refunded
  -- cannot be voided (its credit would go below $0). The credits are locked first, as a refund locks them.
  -- Only a payment is voided here (an order or invoice allocation set is not money received).
  IF v_set.entity_type IS DISTINCT FROM 'payment' THEN
    RAISE EXCEPTION 'NOT_A_PAYMENT: this allocation set is not a payment; only a payment can be voided';
  END IF;
  PERFORM 1 FROM prepay_credits
   WHERE allocation_set_id = p_allocation_set_id AND source_type = 'overpayment' ORDER BY id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM money_reversals WHERE kind = 'returned_check' AND allocation_set_id = p_allocation_set_id) THEN
    RAISE EXCEPTION 'PAYMENT_RETURNED: this check is recorded as returned (bounced); it cannot also be voided';
  END IF;
  IF EXISTS (SELECT 1 FROM money_reversal_lines l JOIN prepay_credits pc ON pc.id = l.prepay_credit_id
              WHERE pc.allocation_set_id = p_allocation_set_id AND pc.source_type = 'overpayment') THEN
    RAISE EXCEPTION 'PAYMENT_PREPAY_REFUNDED: part of this payment''s prepay was refunded to the customer; it cannot be voided';
  END IF;

  PERFORM check_period_open(COALESCE(v_set.payment_date, (now() AT TIME ZONE 'America/Chicago')::date));

  -- M9: every invoice this void touches (its payment lines and its prepay's applications), locked in one id-ordered
  -- pass, the order record_returned_check takes them in.
  PERFORM 1 FROM invoices
   WHERE id IN (SELECT ila.invoice_id FROM invoice_line_allocations ila
                 WHERE ila.allocation_set_id = p_allocation_set_id AND ila.invoice_id IS NOT NULL
                UNION
                SELECT pa.invoice_id FROM prepay_applications pa JOIN prepay_credits pc ON pc.id = pa.prepay_credit_id
                 WHERE pc.allocation_set_id = p_allocation_set_id AND pc.source_type = 'overpayment')
   ORDER BY id FOR UPDATE;

  FOR v_alloc IN
    SELECT ila.invoice_id, SUM(ila.amount_cents) AS total_amount
    FROM invoice_line_allocations ila
    WHERE ila.allocation_set_id = p_allocation_set_id AND ila.invoice_id IS NOT NULL
    GROUP BY ila.invoice_id
  LOOP
    UPDATE invoices
    SET paid_amount_cents = GREATEST(paid_amount_cents - v_alloc.total_amount, 0),
        status = CASE
          WHEN status IN ('paid', 'posted') THEN
            -- CREDIT-APPLY: include credit_applied_cents in the settled recompute
            CASE WHEN (total_amount_cents - (GREATEST(paid_amount_cents - v_alloc.total_amount, 0) + prepay_applied_cents + write_off_cents + credit_applied_cents)) <= 0
                 THEN 'paid' ELSE 'posted' END
          ELSE status
        END,
        updated_at = now()
    WHERE id = v_alloc.invoice_id;
    v_reversed_cents := v_reversed_cents + v_alloc.total_amount;
    v_invoice_count  := v_invoice_count + 1;
  END LOOP;

  FOR v_credit IN
    SELECT id, balance_cents
    FROM prepay_credits
    WHERE source_type = 'overpayment'
      AND customer_id = v_set.customer_id
      AND allocation_set_id = p_allocation_set_id
    FOR UPDATE
  LOOP
    FOR v_app IN
      SELECT pa.invoice_id, pa.applied_amount_cents
      FROM prepay_applications pa
      WHERE pa.prepay_credit_id = v_credit.id
    LOOP
      PERFORM 1 FROM invoices WHERE id = v_app.invoice_id FOR UPDATE;
      UPDATE invoices
      SET prepay_applied_cents = GREATEST(prepay_applied_cents - v_app.applied_amount_cents, 0),
          status = CASE
            WHEN status IN ('paid', 'posted') THEN
              CASE WHEN (total_amount_cents - (paid_amount_cents + GREATEST(prepay_applied_cents - v_app.applied_amount_cents, 0) + write_off_cents + credit_applied_cents)) <= 0
                   THEN 'paid' ELSE 'posted' END
            ELSE status
          END,
          updated_at = now()
      WHERE id = v_app.invoice_id;
      v_apps_reversed_cents := v_apps_reversed_cents + v_app.applied_amount_cents;
    END LOOP;

    DELETE FROM prepay_applications WHERE prepay_credit_id = v_credit.id;

    UPDATE prepay_credits
    SET balance_cents = 0, original_amount_cents = 0, notes = COALESCE(notes, '') || ' [VOIDED: ' || p_reason || ']', updated_at = now()
    WHERE id = v_credit.id;
    v_prepay_reversed := v_prepay_reversed + v_credit.balance_cents;
  END LOOP;

  IF v_prepay_reversed > 0 THEN
    UPDATE customers SET prepay_balance_cents = GREATEST(prepay_balance_cents - v_prepay_reversed, 0), updated_at = now() /* M9: the cached balance changed */ WHERE id = v_set.customer_id;
  END IF;

  UPDATE allocation_sets SET is_active = false, notes = COALESCE(notes, '') || ' [VOIDED: ' || p_reason || ']', updated_at = now() WHERE id = p_allocation_set_id;

  INSERT INTO financial_audit_log (
    operation_type, entity_type, entity_id, actor_user_id, old_values, new_values, total_impact_cents, description
  ) VALUES (
    'payment_voided', 'allocation_set', p_allocation_set_id, v_actor,
    jsonb_build_object('total_payment_cents', v_set.total_payment_cents, 'total_allocated_cents', v_set.total_allocated_cents, 'payment_method', v_set.payment_method, 'check_number', v_set.check_number, 'customer_id', v_set.customer_id),
    jsonb_build_object('reason', p_reason, 'invoices_reversed', v_invoice_count, 'prepay_reversed_cents', v_prepay_reversed, 'prepay_applications_reversed_cents', v_apps_reversed_cents),
    -1 * v_reversed_cents,
    'Voided payment ' || COALESCE(v_set.check_number, v_set.reference_number, v_set.id::text) || ' — ' || p_reason
  );

  IF p_idempotency_key IS NOT NULL THEN
    INSERT INTO idempotency_keys (idempotency_key, operation, result)
    VALUES (p_idempotency_key, 'void_payment', to_jsonb(p_allocation_set_id));
  END IF;

  RETURN jsonb_build_object('success', true, 'allocation_set_id', p_allocation_set_id, 'reversed_cents', v_reversed_cents, 'invoices_affected', v_invoice_count, 'prepay_reversed_cents', v_prepay_reversed, 'prepay_applications_reversed_cents', v_apps_reversed_cents);
END;
$function$;
REVOKE ALL ON FUNCTION public._void_payment_replay_impl_20261015(uuid, text, uuid, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public._delete_prepay_credit_replay_impl_20261015(p_credit_id uuid, p_reason text, p_performed_by uuid DEFAULT NULL::uuid, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_credit      record;
  v_old_balance bigint;
  v_actor       uuid;
  v_actor_role  text;
  v_existing    jsonb;
  v_sum_applied bigint;
BEGIN
  IF p_idempotency_key IS NOT NULL THEN
    SELECT result INTO v_existing
      FROM idempotency_keys
      WHERE idempotency_key = p_idempotency_key AND operation = 'delete_prepay_credit';
    IF v_existing IS NOT NULL THEN
      -- M9: a whole-check delete saved its full receipt; a retry answers with it.
      IF v_existing ? 'credit_ids' THEN RETURN v_existing || jsonb_build_object('idempotent', true); END IF;
      RETURN jsonb_build_object('success', true, 'credit_id', p_credit_id, 'idempotent', true);
    END IF;
  END IF;

  v_actor := auth.uid();
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'ACTOR_MISMATCH';
  END IF;

  -- Codex P1 fix (2026-05-16): null-safe admin check via IS DISTINCT FROM.
  -- Held to commit: every lock below can wait, and an admin demoted or deactivated meanwhile must not finish the delete.
  SELECT role INTO v_actor_role
  FROM profiles
  WHERE id = v_actor AND is_active = true
  FOR SHARE;

  IF v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Admin access required to delete prepay credits';
  END IF;

  -- The month lock(s) this writer will need, then the customer's receipt lock, before any row lock: a payment save's
  -- order (check_period_open, then the receipt lock), so a queued Month-End Close cannot deadlock them (apply review 3 r2).
  -- A delete checks and rewrites the credit (its month); a whole check's buckets share its entry time.
  PERFORM _lock_accounting_months(ARRAY(SELECT (c.created_at AT TIME ZONE 'America/Chicago')::date FROM prepay_credits c WHERE c.id = p_credit_id), false);
  PERFORM pg_advisory_xact_lock(hashtextextended('crx.receipt_customer:' || c.customer_id::text, 0))
     FROM prepay_credits c WHERE c.id = p_credit_id;
  -- M9: the customer's credits first, in id order (a refund's order), so a whole-check delete cannot deadlock with it.
  PERFORM 1 FROM prepay_credits
   WHERE customer_id = (SELECT pc.customer_id FROM prepay_credits pc WHERE pc.id = p_credit_id) ORDER BY id FOR UPDATE;
  SELECT * INTO v_credit FROM prepay_credits WHERE id = p_credit_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Prepay credit not found: %', p_credit_id; END IF;

  -- M9: a credit with a refund or a returned check recorded on it cannot be deleted (the delete would rewrite its
  -- original amount and erase them).
  IF public._prepay_credit_reversed_20270225(p_credit_id) THEN
    RAISE EXCEPTION 'PREPAY_CREDIT_HAS_REVERSALS: this credit has a refund or returned check recorded; it cannot be deleted';
  END IF;
  -- M9: an overpayment comes from its payment (a delete would break the payment's totals and stop the customer's
  -- refunds and returns); the payment is voided instead, which removes its credit.
  IF v_credit.source_type = 'overpayment' THEN
    RAISE EXCEPTION 'PREPAY_OVERPAYMENT_LOCKED: an overpayment comes from its payment and cannot be deleted; void the payment to undo it';
  END IF;
  -- M9: a Prepayment Manager check is deleted whole: every bucket its creation entry lists, together, in one audit
  -- row, refused when any bucket was applied or has a refund / returned-check line. Its amounts go to $0 (the entry
  -- stays; the gate skips an entry deleted whole).
  IF v_credit.source_type = 'check' AND v_credit.allocation_set_id IS NULL THEN
    DECLARE
      v_ids    uuid[];
      v_total  bigint;
      v_before jsonb;
      v_result jsonb;
    BEGIN
      IF (SELECT count(*) FROM financial_audit_log fal
           WHERE fal.operation_type = 'prepay_credit_created' AND jsonb_typeof(fal.new_values -> 'credit_ids') = 'array'
             AND fal.new_values -> 'credit_ids' @> jsonb_build_array(p_credit_id::text)) <> 1 THEN
        RAISE EXCEPTION 'RECORD_NEEDS_HAND_CHECK: CHECK_BUCKETS (this prepayment check''s entry cannot be identified; delete it by hand)';
      END IF;
      SELECT array_agg(DISTINCT b.id::uuid) INTO v_ids
        FROM financial_audit_log fal
        CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(fal.new_values -> 'credit_ids') = 'array'
                                                          THEN fal.new_values -> 'credit_ids' END) AS b(id)
       WHERE fal.operation_type = 'prepay_credit_created' AND jsonb_typeof(fal.new_values -> 'credit_ids') = 'array'
         AND fal.new_values -> 'credit_ids' @> jsonb_build_array(p_credit_id::text);
      PERFORM 1 FROM prepay_credits WHERE id = ANY (v_ids) ORDER BY id FOR UPDATE;
      IF (SELECT count(*) FROM prepay_credits WHERE id = ANY (v_ids) AND customer_id = v_credit.customer_id
             AND source_type = 'check' AND allocation_set_id IS NULL) <> cardinality(v_ids) THEN
        RAISE EXCEPTION 'RECORD_NEEDS_HAND_CHECK: CHECK_BUCKETS (this prepayment check''s buckets do not agree; delete it by hand)';
      END IF;
      IF EXISTS (SELECT 1 FROM prepay_applications WHERE prepay_credit_id = ANY (v_ids)) THEN
        RAISE EXCEPTION 'PREPAY_CHECK_APPLIED: part of this check was applied to an invoice; it cannot be deleted';
      END IF;
      IF EXISTS (SELECT 1 FROM unnest(v_ids) c(id) WHERE public._prepay_credit_reversed_20270225(c.id)) THEN
        RAISE EXCEPTION 'PREPAY_CREDIT_HAS_REVERSALS: this check has a refund or returned check recorded; it cannot be deleted';
      END IF;
      IF EXISTS (SELECT 1 FROM prepay_credits WHERE id = ANY (v_ids) AND balance_cents IS DISTINCT FROM original_amount_cents) THEN
        RAISE EXCEPTION 'RECORD_NEEDS_HAND_CHECK: CREDIT_DRIFT (a bucket of this check does not match its amount; delete it by hand)';
      END IF;
      SELECT COALESCE(sum(balance_cents), 0) INTO v_total FROM prepay_credits WHERE id = ANY (v_ids);
      IF v_total = 0 THEN RAISE EXCEPTION 'Prepay credit already has zero balance'; END IF;
      -- The month the check was received in must be open (its Month-End receipt would move), under the month lock
      -- taken first; then the customer.
      PERFORM check_period_open((v_credit.created_at AT TIME ZONE 'America/Chicago')::date);
      PERFORM 1 FROM customers WHERE id = v_credit.customer_id FOR UPDATE;
      -- The entry must be one whole receipt of this customer, by the refund / return gate's own rules.
      PERFORM public._m9_check_records_20270225(v_credit.customer_id, NULL, v_ids, v_ids, ARRAY[]::uuid[], 0);
      -- The before-image, read before anything is zeroed.
      SELECT jsonb_agg(jsonb_build_object('id', id, 'original_amount_cents', original_amount_cents,
                                          'balance_cents', balance_cents, 'bucket_label', bucket_label) ORDER BY id)
        INTO v_before FROM prepay_credits WHERE id = ANY (v_ids);
      IF (SELECT COALESCE(prepay_balance_cents, 0) FROM customers WHERE id = v_credit.customer_id) < v_total THEN
        RAISE EXCEPTION 'RECORD_NEEDS_HAND_CHECK: STORED_BALANCE_LOW (the customer''s stored prepay is below this check; delete it by hand)';
      END IF;
      UPDATE prepay_credits
         SET balance_cents = 0, original_amount_cents = 0,
             notes = COALESCE(notes, '') || ' [DELETED: ' || p_reason || ']', updated_at = now()
       WHERE id = ANY (v_ids);
      UPDATE customers SET prepay_balance_cents = prepay_balance_cents - v_total, updated_at = now()
       WHERE id = v_credit.customer_id;
      INSERT INTO financial_audit_log (
        operation_type, entity_type, entity_id, actor_user_id, old_values, new_values, total_impact_cents, description
      ) VALUES (
        'prepay_deleted', 'prepay', p_credit_id, v_actor,
        jsonb_build_object('total_cents', v_total, 'reference_number', v_credit.source_reference, 'buckets', v_before),
        jsonb_build_object('whole_check', true, 'credit_ids', to_jsonb(v_ids), 'balance_cents', 0, 'original_amount_cents', 0,
                           'reason', p_reason),
        -1 * v_total,
        'Deleted prepayment check ' || COALESCE(v_credit.source_reference, v_credit.id::text) || ' (' || cardinality(v_ids)
          || ' bucket(s)) — ' || p_reason
      );
      v_result := jsonb_build_object('success', true, 'credit_id', p_credit_id, 'credit_ids', to_jsonb(v_ids),
                                     'deleted_balance_cents', v_total);
      IF p_idempotency_key IS NOT NULL THEN
        -- The whole receipt is kept, so a retry with the same key answers exactly as this call did.
        INSERT INTO idempotency_keys (idempotency_key, operation, result)
        VALUES (p_idempotency_key, 'delete_prepay_credit', v_result);
      END IF;
      RETURN v_result;
    END;
  END IF;

  v_old_balance := v_credit.balance_cents;
  IF v_old_balance = 0 THEN RAISE EXCEPTION 'Prepay credit already has zero balance'; END IF;

  SELECT COALESCE(SUM(applied_amount_cents), 0) INTO v_sum_applied
  FROM prepay_applications WHERE prepay_credit_id = p_credit_id;

  UPDATE prepay_credits
  SET balance_cents         = 0,
      original_amount_cents = v_sum_applied,
      notes                 = COALESCE(notes, '') || ' [DELETED: ' || p_reason || ']',
      updated_at            = now()
  WHERE id = p_credit_id;

  UPDATE customers
  SET prepay_balance_cents = GREATEST(prepay_balance_cents - v_old_balance, 0), updated_at = now() /* M9: the cached balance changed */
  WHERE id = v_credit.customer_id;

  INSERT INTO financial_audit_log (
    operation_type, entity_type, entity_id,
    actor_user_id, old_values, new_values,
    total_impact_cents, description
  ) VALUES (
    'prepay_deleted', 'prepay', p_credit_id, v_actor,
    jsonb_build_object(
      'balance_cents', v_old_balance,
      'original_amount_cents', v_credit.original_amount_cents,
      'sum_applied_cents', v_sum_applied,
      'reference_number', v_credit.reference_number,
      'bucket_label', v_credit.bucket_label
    ),
    jsonb_build_object('balance_cents', 0, 'original_amount_cents', v_sum_applied, 'reason', p_reason),
    -1 * v_old_balance,
    'Deleted prepay credit ' || COALESCE(v_credit.reference_number, v_credit.id::text) || ' — ' || p_reason
  );

  IF p_idempotency_key IS NOT NULL THEN
    INSERT INTO idempotency_keys (idempotency_key, operation, result)
    VALUES (p_idempotency_key, 'delete_prepay_credit', jsonb_build_object('credit_id', p_credit_id));
  END IF;

  RETURN jsonb_build_object(
    'success', true, 'credit_id', p_credit_id, 'deleted_balance_cents', v_old_balance
  );
END;
$function$;
REVOKE ALL ON FUNCTION public._delete_prepay_credit_replay_impl_20261015(uuid, text, uuid, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public._apply_label_correction(p_parent_id uuid, p_corrections jsonb, p_epa_registration text,
  p_label_url text, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_parent record;
  v_version bigint;
  v_number text := public._normalize_epa_registration(p_epa_registration);
  v_link record;
  v_before jsonb;
  v_after jsonb;
  v_entry jsonb;
  v_row public.product_parent_ingredients;
  v_old public.active_ingredients;
  v_new public.active_ingredients;
  v_new_id uuid;
  v_new_row uuid;
  v_s jsonb;
  v_printed text;
  v_places smallint;
  v_label_date date;
  v_registration_url text;
  v_registration_version bigint;
  v_precision_url text;
  v_precision_version bigint;
  v_precision_date date;
  v_start uuid[];
  v_rows uuid[] := '{}';
  v_targets uuid[] := '{}';
  v_moves jsonb := '[]'::jsonb;
  v_event bigint;
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  -- The save and the preview come here after the parent and chemistry locks: read the admin role again, held to commit.
  PERFORM 1 FROM public.profiles WHERE id = v_actor FOR SHARE;
  PERFORM public._product_parent_require_admin();
  IF p_corrections IS NULL OR jsonb_typeof(p_corrections) IS DISTINCT FROM 'array' OR jsonb_array_length(p_corrections) = 0 THEN
    RAISE EXCEPTION 'CHEMISTRY_EMPTY: nothing to save';
  END IF;
  IF jsonb_array_length(p_corrections) > 50 THEN
    RAISE EXCEPTION 'CHEMISTRY_CHANGE_INVALID: at most 50 corrections in one save';
  END IF;
  IF p_label_url IS NULL OR p_label_url !~ '^https?://[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+(:[0-9]+)?([/?#][^[:space:]]*)?$' OR length(p_label_url) > 1000 THEN
    RAISE EXCEPTION 'LABEL_LINK_REQUIRED: give the link to this product''s label (http or https, up to 1000 characters)';
  END IF;
  SELECT id, name, is_active INTO v_parent FROM public.product_parents WHERE id = p_parent_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'PRODUCT_PARENT_NOT_FOUND'; END IF;
  SELECT chemistry_version INTO v_version FROM public.product_parent_chemistry_state WHERE parent_id = p_parent_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'CHEMISTRY_NOT_LOCKED: lock the parent''s chemistry first'; END IF;
  IF NOT v_parent.is_active THEN
    RAISE EXCEPTION 'PRODUCT_PARENT_INACTIVE: "%" is inactive', v_parent.name;
  END IF;
  -- Only products whose chemistry comes from EPA (D-Z); every other product keeps the normal correction.
  IF public._parent_chemistry_epa_refusal(p_parent_id) IS NULL THEN
    RAISE EXCEPTION 'LABEL_CORRECTION_NOT_EPA: "%" has no EPA number; use the normal chemistry correction', v_parent.name;
  END IF;
  -- The label must be one of this product's own registrations (generic, size, brand or legacy brand).
  SELECT * INTO v_link FROM public._epa_find_link(p_parent_id, v_number);
  SELECT label_accepted_on, label_url, registration_version INTO v_label_date, v_registration_url, v_registration_version
    FROM public.epa_registrations WHERE epa_registration = v_number;
  IF v_number IS NULL OR v_link.link_id IS NULL THEN
    RAISE EXCEPTION 'LABEL_REGISTRATION_NOT_ON_PRODUCT: pick which of "%"''s EPA numbers this label is for', v_parent.name;
  END IF;
  -- Where the printed precision is recorded as read: the registration's label, or with none on file the admin's own
  -- link, with no registry edition or label date (it was never checked against a registry label).
  v_precision_url := COALESCE(v_registration_url, btrim(p_label_url));
  v_precision_version := CASE WHEN v_registration_url IS NOT NULL THEN v_registration_version END;
  v_precision_date := CASE WHEN v_registration_url IS NOT NULL THEN v_label_date END;
  v_before := public._parent_chemistry_values(p_parent_id);
  v_start := ARRAY(SELECT ingredient_id FROM public.product_parent_ingredients WHERE parent_id = p_parent_id AND status = 'active');

  FOR v_entry IN SELECT e FROM jsonb_array_elements(p_corrections) e LOOP
    IF jsonb_typeof(v_entry) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'CHEMISTRY_CHANGE_INVALID: each correction is an object'; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_object_keys(v_entry) k
                WHERE k NOT IN ('row_id', 'ingredient_id', 'strength_value', 'strength_unit', 'strength_basis', 'printed_strength'))
       OR NOT (v_entry ?& ARRAY['row_id', 'ingredient_id', 'strength_value', 'strength_unit', 'strength_basis']) THEN
      RAISE EXCEPTION 'CHEMISTRY_CHANGE_INVALID: a label correction gives row_id, ingredient_id, strength_value, strength_unit and strength_basis';
    END IF;
    -- The label states the figure: no "unknown" here.
    IF jsonb_typeof(v_entry->'strength_value') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'LABEL_STRENGTH_REQUIRED: enter the strength the label states';
    END IF;
    v_s := public._chemistry_strength(v_entry - 'row_id' - 'ingredient_id' - 'printed_strength'
             || jsonb_build_object('source', 'label', 'source_note', p_label_url), 'correct');
    IF scale((v_s->>'value')::numeric) > 10 THEN
      RAISE EXCEPTION 'CHEMISTRY_STRENGTH_INVALID: at most 10 decimal places';
    END IF;

    -- The old app sends only a number. It cannot attest to trailing zeros.
    v_places := NULL;
    IF v_entry ? 'printed_strength' THEN
      v_printed := v_entry->>'printed_strength';
      IF jsonb_typeof(v_entry->'printed_strength') <> 'string' OR length(v_printed) > 20
         OR v_printed !~ '^([0-9]+|[0-9]*[.][0-9]{1,10})$' THEN
        RAISE EXCEPTION 'CHEMISTRY_STRENGTH_INVALID: enter the printed number with up to 10 decimal places';
      END IF;
      IF v_printed::numeric <> (v_s->>'value')::numeric THEN
        RAISE EXCEPTION 'CHEMISTRY_STRENGTH_INVALID: the printed number must match the strength';
      END IF;
      v_places := scale(v_printed::numeric);
      -- With a label on file, the printed precision is recorded against the registry's label, so it must be read from
      -- that same label (v0.5.0 apply review 3, CMP-2 H1): an older or different label cannot attest to the current edition.
      IF v_registration_url IS NOT NULL AND btrim(p_label_url) IS DISTINCT FROM v_registration_url THEN
        RAISE EXCEPTION 'CHEMISTRY_LABEL_NOT_REGISTRY_LABEL: the printed number can only be checked against the label on file for EPA %. Use the label link from the registration (%), or leave the printed number blank.',
          v_number, v_registration_url;
      END IF;
    END IF;

    SELECT * INTO v_row FROM public.product_parent_ingredients
     WHERE id = public._chemistry_uuid(v_entry->'row_id', 'row_id') AND parent_id = p_parent_id AND status = 'active' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'CHEMISTRY_ROW_NOT_FOUND: that ingredient row is not active on this product; reload'; END IF;
    IF v_row.id = ANY (v_rows) THEN RAISE EXCEPTION 'CHEMISTRY_DUPLICATE_CHANGE: one ingredient row is corrected twice in this save'; END IF;
    v_rows := v_rows || v_row.id;
    v_new_id := public._chemistry_uuid(v_entry->'ingredient_id', 'ingredient_id');
    -- The preview fingerprint compares IDs as text, so only the canonical spelling is accepted.
    IF v_new_id::text <> (v_entry->>'ingredient_id') OR v_row.id::text <> (v_entry->>'row_id') THEN
      RAISE EXCEPTION 'CHEMISTRY_CHANGE_INVALID: IDs must be lowercase';
    END IF;

    IF v_new_id = v_row.ingredient_id THEN
      IF v_row.strength_value IS NOT DISTINCT FROM (v_s->>'value')::numeric AND v_row.strength_unit = v_s->>'unit'
         AND v_row.strength_basis = v_s->>'basis' AND v_row.source = 'label' AND v_row.source_note IS NOT DISTINCT FROM p_label_url
         AND (v_places IS NULL OR (v_row.label_decimal_places IS NOT DISTINCT FROM v_places
              AND v_row.label_precision_registration IS NOT DISTINCT FROM v_number
              AND public._cmp_precision_current(v_row))) THEN
        RAISE EXCEPTION 'CHEMISTRY_NO_CHANGE: nothing differs on that ingredient row';
      END IF;
      UPDATE public.product_parent_ingredients
         SET strength_value = (v_s->>'value')::numeric, strength_unknown = false, strength_unit = v_s->>'unit',
             strength_basis = v_s->>'basis', source = 'label', source_note = p_label_url,
             row_version = row_version + 1, updated_by = v_actor, updated_at = now()
       WHERE id = v_row.id;
      -- A changed label clears the prior verification before this explicit recheck.
      IF v_places IS NOT NULL THEN
        UPDATE public.product_parent_ingredients SET label_decimal_places = v_places,
          label_precision_registration = v_number, label_precision_date = v_precision_date,
          label_precision_url = v_precision_url, label_precision_registration_version = v_precision_version
        WHERE id = v_row.id;
      END IF;
    ELSE
      -- Another form of the same chemical. Both records are held still until commit, so no acid-link edit lands
      -- between this check and the save (_lock_parent_chemistry already holds the ingredient-list lock).
      PERFORM 1 FROM public.active_ingredients WHERE id IN (v_new_id, v_row.ingredient_id) ORDER BY id FOR SHARE;
      SELECT * INTO v_old FROM public.active_ingredients WHERE id = v_row.ingredient_id;
      SELECT * INTO v_new FROM public.active_ingredients WHERE id = v_new_id;
      IF NOT FOUND OR v_new.status <> 'active' THEN
        RAISE EXCEPTION 'INGREDIENT_NOT_FOUND: pick an active ingredient record';
      END IF;
      -- Same chemical = the same acid by the stored one-step link (a form names its acid; an acid is its own).
      IF COALESCE(v_old.canonical_ingredient_id, v_old.id) IS DISTINCT FROM COALESCE(v_new.canonical_ingredient_id, v_new.id) THEN
        RAISE EXCEPTION 'LABEL_FORM_NOT_SAME_CHEMICAL: % is not a form of the same chemical as %; only the EPA lookup changes which chemicals a product has',
          v_new.name, v_old.name;
      END IF;
      -- Checked against the product before this save, so the order of the corrections never matters.
      IF v_new_id = ANY (v_start) OR v_new_id = ANY (v_targets) THEN
        RAISE EXCEPTION 'INGREDIENT_ALREADY_ON_PARENT: % is already on this product or chosen twice', v_new.name;
      END IF;
      v_targets := v_targets || v_new_id;
      INSERT INTO public.product_parent_ingredients (parent_id, ingredient_id, strength_value, strength_unknown, strength_unit,
        strength_basis, source, source_note, label_decimal_places, label_precision_registration, label_precision_date,
        label_precision_url, label_precision_registration_version, created_by, updated_by)
      VALUES (p_parent_id, v_new_id, (v_s->>'value')::numeric, false, v_s->>'unit', v_s->>'basis', 'label', p_label_url, v_places,
              CASE WHEN v_places IS NOT NULL THEN v_number END, CASE WHEN v_places IS NOT NULL THEN v_precision_date END,
              CASE WHEN v_places IS NOT NULL THEN v_precision_url END,
              CASE WHEN v_places IS NOT NULL THEN v_precision_version END, v_actor, v_actor)
      RETURNING id INTO v_new_row;
      UPDATE public.product_parent_ingredients
         SET status = 'retired', replaced_by_row_id = v_new_row, row_version = row_version + 1, updated_by = v_actor, updated_at = now()
       WHERE id = v_row.id;
      -- Modes of action move to the new form as typed: the EPA lookup confirmed them for the old form, not this one.
      INSERT INTO public.product_parent_modes_of_action (parent_id, ingredient_id, scheme, group_code, source, created_by, updated_by)
      SELECT p_parent_id, v_new_id, m.scheme, m.group_code, 'typed', v_actor, v_actor
        FROM public.product_parent_modes_of_action m
       WHERE m.parent_id = p_parent_id AND m.ingredient_id = v_row.ingredient_id AND m.status = 'active'
      ON CONFLICT (parent_id, ingredient_id, scheme, group_code) WHERE status = 'active' DO NOTHING;
      UPDATE public.product_parent_modes_of_action SET status = 'retired', row_version = row_version + 1, updated_by = v_actor, updated_at = now()
       WHERE parent_id = p_parent_id AND ingredient_id = v_row.ingredient_id AND status = 'active';
      v_moves := v_moves || jsonb_build_array(jsonb_build_object('from_row_id', v_row.id, 'from_ingredient_id', v_old.id,
        'from_name', v_old.name, 'from_cas', v_old.cas, 'to_row_id', v_new_row, 'to_ingredient_id', v_new.id,
        'to_name', v_new.name, 'to_cas', v_new.cas));
    END IF;
  END LOOP;

  PERFORM public._check_parent_chemistry(p_parent_id);
  v_after := public._parent_chemistry_values(p_parent_id);
  UPDATE public.product_parent_chemistry_state
     SET chemistry_version = v_version + 1, updated_by = v_actor, updated_at = now()
   WHERE parent_id = p_parent_id;
  -- after_values.source_path = 'label'; after_values.label_correction holds the registration, link, label date and moves.
  INSERT INTO public.product_chemistry_events (parent_id, event_type, chemistry_version, reason, evidence, before_values,
    after_values, changed_by)
  VALUES (p_parent_id, 'corrected', v_version + 1, p_reason, p_label_url, v_before,
    v_after || jsonb_build_object('source_path', 'label', 'label_correction', jsonb_build_object(
      'epa_registration', v_number, 'label_url', p_label_url,
      'label_accepted_on', v_label_date, 'registration_version', v_registration_version,
      'row_ids', to_jsonb(v_rows), 'moves', v_moves)), v_actor)
  RETURNING id INTO v_event;
  RETURN jsonb_build_object('parent_id', p_parent_id, 'changed', true, 'chemistry_version', v_version + 1,
    'event_id', v_event, 'chemistry', v_after);
END;
$function$;
REVOKE ALL ON FUNCTION public._apply_label_correction(uuid, jsonb, text, text, text) FROM PUBLIC, anon, authenticated, service_role;

LOCK TABLE public.offline_action_receipts IN EXCLUSIVE MODE;
ALTER TABLE public.offline_action_receipts ADD COLUMN staged_version smallint;
UPDATE public.offline_action_receipts
   SET status = 'needs_review', needs_review_at = now(), failure_code = 'PAYLOAD_INVALID',
       failure_summary = 'Saved offline before v0.5.0. Check the acres sprayed, times and gallons before completing this job.'
 WHERE operation = 'complete_job' AND status = 'received';

ALTER TABLE public.quote_items ADD CONSTRAINT quote_items_acres_finite_nonneg_chk
  CHECK (acres IS NULL OR (acres >= 0 AND acres < 'Infinity'::numeric)) NOT VALID;
ALTER TABLE public.job_fields ADD CONSTRAINT job_fields_acres_to_treat_finite_nonneg_chk
  CHECK (acres_to_treat IS NULL OR (acres_to_treat >= 0 AND acres_to_treat < 'Infinity'::numeric)) NOT VALID;
ALTER TABLE public.jobs ADD CONSTRAINT jobs_total_acres_finite_nonneg_chk
  CHECK (total_acres IS NULL OR (total_acres >= 0 AND total_acres < 'Infinity'::numeric)) NOT VALID;
ALTER TABLE public.fields ADD CONSTRAINT fields_total_acres_finite_nonneg_chk
  CHECK (total_acres IS NULL OR (total_acres >= 0 AND total_acres < 'Infinity'::numeric)) NOT VALID;
ALTER TABLE public.application_record_fields ADD CONSTRAINT application_record_fields_acres_finite_nonneg_chk
  CHECK (acres IS NULL OR (acres >= 0 AND acres < 'Infinity'::numeric)) NOT VALID;
ALTER TABLE public.application_records ADD CONSTRAINT application_records_total_acres_finite_nonneg_chk
  CHECK (total_acres IS NULL OR (total_acres >= 0 AND total_acres < 'Infinity'::numeric)) NOT VALID;
ALTER TABLE public.application_records ADD CONSTRAINT application_records_planned_acres_finite_nonneg_chk
  CHECK (planned_acres IS NULL OR (planned_acres >= 0 AND planned_acres < 'Infinity'::numeric)) NOT VALID;
ALTER TABLE public.job_applied_info ADD CONSTRAINT job_applied_info_gallons_finite_nonneg_chk
  CHECK (actual_gallons_applied IS NULL OR (actual_gallons_applied >= 0 AND actual_gallons_applied < 'Infinity'::numeric));
ALTER TABLE public.job_applied_info ADD CONSTRAINT job_applied_info_times_finite_chk
  CHECK ((actual_start_time IS NULL OR isfinite(actual_start_time)) AND (actual_end_time IS NULL OR isfinite(actual_end_time)));
ALTER TABLE public.application_records ADD CONSTRAINT application_records_total_volume_finite_nonneg_chk
  CHECK (total_volume IS NULL OR (total_volume >= 0 AND total_volume < 'Infinity'::numeric)) NOT VALID;
ALTER TABLE public.application_records ADD CONSTRAINT application_records_application_date_finite_chk
  CHECK (application_date IS NULL OR isfinite(application_date)) NOT VALID;

CREATE FUNCTION public._job_applied_info_rep_may_write(p_job_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path = public, pg_temp
AS $function$
  SELECT COALESCE(public.is_sales_rep() AND public._job_action_authorized_now(p_job_id), false)
$function$;
REVOKE ALL ON FUNCTION public._job_applied_info_rep_may_write(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public._job_applied_info_rep_may_write(uuid) TO authenticated;
CREATE FUNCTION public._job_applied_info_job_open(p_job_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = public, pg_temp
AS $function$
BEGIN
  -- Batch review H1 (19 Dec): only a caller who may write this job's applied info takes the job lock.
  IF NOT (public.is_admin() OR public._job_applied_info_rep_may_write(p_job_id)
          OR (public.is_applicator() AND EXISTS (SELECT 1 FROM public.jobs_crew c
                                                  WHERE c.id = p_job_id AND c.applicator_id = auth.uid()))) THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM public.jobs j WHERE j.id = p_job_id AND j.deleted_at IS NULL AND j.status IN ('scheduled', 'in_progress') FOR SHARE;
  RETURN FOUND;
END;
$function$;
REVOKE ALL ON FUNCTION public._job_applied_info_job_open(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public._job_applied_info_job_open(uuid) TO authenticated;
DROP POLICY job_applied_info_insert ON public.job_applied_info;
CREATE POLICY job_applied_info_insert ON public.job_applied_info AS PERMISSIVE FOR INSERT TO public
  WITH CHECK (public._job_applied_info_job_open(job_id) AND (public.is_admin() OR public._job_applied_info_rep_may_write(job_id) OR (public.is_applicator() AND (EXISTS ( SELECT 1
   FROM public.jobs_crew j
  WHERE ((j.id = job_applied_info.job_id) AND (j.applicator_id = ( SELECT auth.uid() AS uid))))))));
DROP POLICY job_applied_info_update ON public.job_applied_info;
CREATE POLICY job_applied_info_update ON public.job_applied_info AS PERMISSIVE FOR UPDATE TO public
  USING (public._job_applied_info_job_open(job_id) AND (public.is_admin() OR public._job_applied_info_rep_may_write(job_id) OR (public.is_applicator() AND (EXISTS ( SELECT 1
   FROM public.jobs_crew j
  WHERE ((j.id = job_applied_info.job_id) AND (j.applicator_id = ( SELECT auth.uid() AS uid))))))))
  WITH CHECK (public._job_applied_info_job_open(job_id) AND (public.is_admin() OR public._job_applied_info_rep_may_write(job_id) OR (public.is_applicator() AND (EXISTS ( SELECT 1
   FROM public.jobs_crew j
  WHERE ((j.id = job_applied_info.job_id) AND (j.applicator_id = ( SELECT auth.uid() AS uid))))))));

CREATE FUNCTION public._job_applied_info_advances_job()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = public, pg_temp
AS $function$
BEGIN
  UPDATE public.jobs SET updated_at = updated_at WHERE id IN (NEW.job_id, OLD.job_id);
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public._job_applied_info_advances_job() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER zz_job_applied_info_advances_job AFTER INSERT OR UPDATE ON public.job_applied_info
  FOR EACH ROW EXECUTE FUNCTION public._job_applied_info_advances_job();
-- Round 29 (fixes_8 review H1, offline): a field's acreage change advances the version of every open job on that
-- field, so a completion loaded or staged before it fails the version check (online refusal, offline Office review)
-- instead of filing and billing the new acres.
CREATE FUNCTION public._field_acres_advance_jobs()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = public, pg_temp
AS $function$
BEGIN
  UPDATE public.jobs j SET updated_at = j.updated_at
   WHERE j.deleted_at IS NULL AND j.status IN ('scheduled', 'in_progress')
     AND j.id IN (SELECT jf.job_id FROM public.job_fields jf WHERE jf.field_id = NEW.id);
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public._field_acres_advance_jobs() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER zz_field_acres_advance_jobs AFTER UPDATE OF total_acres, override_acres, measured_acres ON public.fields
  FOR EACH ROW WHEN (OLD.total_acres IS DISTINCT FROM NEW.total_acres OR OLD.override_acres IS DISTINCT FROM NEW.override_acres
                     OR OLD.measured_acres IS DISTINCT FROM NEW.measured_acres)
  EXECUTE FUNCTION public._field_acres_advance_jobs();
REVOKE ALL ON TABLE public.offline_action_receipts FROM service_role, anon, authenticated;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.job_applied_info FROM service_role, anon;
-- Round 26 (release review round 14 H2) and 27 (fixes_8 review H1, filed acreage that invoices bill from): money
-- and filed-acreage rows are written only by owner-run functions (apply, void, write-off, prepay, Complete and
-- blend-ticket filing); the Data API's service_role key keeps reading them but can no longer write them.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.allocation_sets, public.invoice_line_allocations, public.order_line_allocations, public.prepay_credits, public.prepay_applications, public.write_offs, public.application_records, public.application_record_fields FROM service_role, anon;
GRANT SELECT ON TABLE public.offline_action_receipts TO service_role;

ALTER TABLE public.quote_items ADD CONSTRAINT quote_items_actual_rate_finite_chk
  CHECK (actual_rate IS NULL OR (actual_rate > '-Infinity'::numeric AND actual_rate < 'Infinity'::numeric)) NOT VALID;
ALTER TABLE public.job_chemicals ADD CONSTRAINT job_chemicals_rate_per_acre_finite_chk
  CHECK (rate_per_acre IS NULL OR (rate_per_acre > '-Infinity'::numeric AND rate_per_acre < 'Infinity'::numeric)) NOT VALID;

DO $postflight$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(e.sig, ', ') INTO v_bad
    FROM (VALUES
      ('public._check_duplicate_receipt_20261213(uuid,text[],bigint,text,uuid,text,text,jsonb)', '6c8c2e8ddad8ea6eb5e5fed8edf21776', false, '{postgres=X/postgres}'),
      ('public._start_job_replay_impl_20261015(uuid,uuid,text)', '833269ab641feef91bb5be60a91b6351', true, '{postgres=X/postgres}'),
      ('public._activity_row_hidden_from_caller(text,text)', 'de72a6298da182991934d9ecbd76c385', false, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public._activity_is_billing(text,text)', '4c7b750c10d9ff67a4576986af48578d', false, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public._activity_feed_from_billing_record()', '66c0bca1a0174aba5fa0b5eb2a620bc0', true, '{postgres=X/postgres}'),
      ('public._job_visible_to_caller()', '1ecd2b4b7da59c96bb0773b918bb013f', false, '{postgres=X/postgres}'),
      ('public._job_action_authorized_now(uuid)', 'aad1a173925a5eec881c467b0e2b9ff3', true, '{postgres=X/postgres}'),
      ('public._complete_job_work_canonical(jsonb)', '108aefcc7b180226a529a21447d0da8a', false, '{postgres=X/postgres}'),
      ('public._complete_job_work_check(jsonb)', 'f9e738c22176b30f1ec10b041a68768b', false, '{postgres=X/postgres}'),
      ('public._delivery_action_authorized_now(uuid)', 'ba723dfcfa8331f208863d603724a2fd', true, '{postgres=X/postgres}'),
      ('public._edit_prepay_credit_replay_impl_20261015(uuid,bigint,text,text,text,uuid,text)', '81181a0756c347952416b5cbbc7e826b', true, '{postgres=X/postgres}'),
      ('public.process_offline_action(uuid,text)', '6d6646250fbae1dfe21d519ca289076a', true, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public._complete_job_replay_impl_20261015(uuid,jsonb,uuid,text)', 'b96f46e3e15ab6a5955667d1b68f905e', true, '{postgres=X/postgres}'),
      ('public.complete_job(uuid,jsonb,uuid,text)', '3dee6dec122e07ff0b789abf6f02ac85', true, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public.stage_offline_action(uuid,text,uuid,integer,timestamp with time zone,jsonb,text,timestamp with time zone)', '9a4b479ec6dc5833e4adf4bae12357e5', true, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public._cmp_choice(text,jsonb,text)', 'd791e395870b5a6075a8b18dbfdc23cb', false, '{postgres=X/postgres}'),
      ('public.get_job_billed_customers(uuid)', '25f08d4a89223446bac495ea37446158', true, '{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}'),
      ('public._void_payment_replay_impl_20261015(uuid,text,uuid,text)', '798533bfc5dc455eae8e9a4753d71747', true, '{postgres=X/postgres}'),
      ('public._delete_prepay_credit_replay_impl_20261015(uuid,text,uuid,text)', 'cb87a672d825bf750593f32e1050d561', true, '{postgres=X/postgres}'),
      ('public._apply_label_correction(uuid,jsonb,text,text,text)', '63cf847b865f0109f0bd17b572a6b5f7', true, '{postgres=X/postgres}'),
      ('public._job_applied_info_rep_may_write(uuid)', '1deb1868da4de72b54af8423a23b6c9a', true, '{postgres=X/postgres,authenticated=X/postgres}'),
      ('public._job_applied_info_advances_job()', '6d82dbda515282d13d7acd47903d5fbd', true, '{postgres=X/postgres}'),
      ('public._job_applied_info_job_open(uuid)', 'ff8d84fe5376e14c2e3ae2ee754a93b6', true, '{postgres=X/postgres,authenticated=X/postgres}')
    ) AS e(sig, body_md5, secdef, acl)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(e.sig)
   WHERE p.oid IS NULL
      OR md5(replace(p.prosrc, chr(13), '')) <> e.body_md5
      OR pg_get_userbyid(p.proowner) <> 'postgres' OR p.prosecdef IS DISTINCT FROM e.secdef
      OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
      OR p.proacl::text IS DISTINCT FROM e.acl;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_POSTFLIGHT: body, owner, search_path or grants wrong for: %', v_bad;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policy
        WHERE polrelid = 'public.activity_feed'::regclass AND polname = 'activity_insert' AND polcmd = 'a'
          AND polroles = ARRAY['authenticated'::regrole]::oid[] AND polqual IS NULL
          AND pg_get_expr(polwithcheck, polrelid) = '((performed_by = ( SELECT auth.uid() AS uid)) AND (event_type !~~ ''auth\_password\_reset%''::text) AND (event_type <> ''duplicate_check_recorded_anyway''::text) AND (NOT _activity_is_billing(event_type, related_entity_type)))')
     OR (SELECT count(*) FROM pg_policy WHERE polrelid = 'public.activity_feed'::regclass AND polcmd IN ('a', '*')) <> 1 THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_POSTFLIGHT: activity_insert is not the one applied';
  END IF;
  IF (SELECT count(*) FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgname = 'zz_activity_feed_from_billing_record'
        AND t.tgenabled = 'O' AND t.tgfoid = 'public._activity_feed_from_billing_record()'::regprocedure
        AND t.tgrelid IN ('public.write_offs'::regclass, 'public.returns'::regclass, 'public.financial_audit_log'::regclass,
                          'public.prepay_applications'::regclass)) <> 4 THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_POSTFLIGHT: the four billing feed triggers are not in place';
  END IF;
  SELECT string_agg(r.rolname || ':' || t.tab, ',' ORDER BY r.rolname, t.tab) INTO v_bad
    FROM pg_roles r
    CROSS JOIN (VALUES ('public.write_offs'), ('public.prepay_applications'), ('public.financial_audit_log'), ('public.returns')) t(tab)
   WHERE NOT r.rolsuper
     AND r.rolname NOT IN ('authenticator', 'pg_write_all_data', 'postgres', 'service_role')
     AND r.rolname NOT LIKE 'supabase\_%'
     AND NOT pg_has_role(r.oid, (SELECT relowner FROM pg_class WHERE oid = t.tab::regclass), 'MEMBER')
     AND EXISTS (SELECT 1 FROM pg_roles i WHERE pg_has_role(r.oid, i.oid, 'MEMBER') AND has_any_column_privilege(i.oid, t.tab, 'INSERT'));
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_POSTFLIGHT: these roles can still insert billing records directly: %', v_bad;
  END IF;
  -- Round 18 H1 and H5; round 20 H1.
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.offline_action_receipts'::regclass
                    AND attname = 'staged_version' AND atttypid = 'smallint'::regtype AND NOT attisdropped) THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_POSTFLIGHT: offline_action_receipts.staged_version is missing';
  END IF;
  IF EXISTS (SELECT 1 FROM public.offline_action_receipts WHERE operation = 'complete_job' AND status = 'received') THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_POSTFLIGHT: a completion receipt saved before this apply is still pending';
  END IF;
  IF (SELECT count(*) FROM pg_constraint c
       WHERE c.contype = 'c' AND NOT c.convalidated
         AND ((c.conrelid = 'public.quote_items'::regclass AND c.conname = 'quote_items_acres_finite_nonneg_chk'
               AND pg_get_constraintdef(c.oid) = 'CHECK (((acres IS NULL) OR ((acres >= (0)::numeric) AND (acres < ''Infinity''::numeric)))) NOT VALID')
           OR (c.conrelid = 'public.job_fields'::regclass AND c.conname = 'job_fields_acres_to_treat_finite_nonneg_chk'
               AND pg_get_constraintdef(c.oid) = 'CHECK (((acres_to_treat IS NULL) OR ((acres_to_treat >= (0)::numeric) AND (acres_to_treat < ''Infinity''::numeric)))) NOT VALID')
           OR (c.conrelid = 'public.jobs'::regclass AND c.conname = 'jobs_total_acres_finite_nonneg_chk'
               AND pg_get_constraintdef(c.oid) = 'CHECK (((total_acres IS NULL) OR ((total_acres >= (0)::numeric) AND (total_acres < ''Infinity''::numeric)))) NOT VALID')
           OR (c.conrelid IN ('public.fields'::regclass, 'public.application_records'::regclass)
               AND c.conname IN ('fields_total_acres_finite_nonneg_chk', 'application_records_total_acres_finite_nonneg_chk')
               AND pg_get_constraintdef(c.oid) = 'CHECK (((total_acres IS NULL) OR ((total_acres >= (0)::numeric) AND (total_acres < ''Infinity''::numeric)))) NOT VALID')
           OR (c.conrelid = 'public.application_records'::regclass AND c.conname = 'application_records_planned_acres_finite_nonneg_chk'
               AND pg_get_constraintdef(c.oid) = 'CHECK (((planned_acres IS NULL) OR ((planned_acres >= (0)::numeric) AND (planned_acres < ''Infinity''::numeric)))) NOT VALID')
           OR (c.conrelid = 'public.application_record_fields'::regclass AND c.conname = 'application_record_fields_acres_finite_nonneg_chk'
               AND pg_get_constraintdef(c.oid) = 'CHECK (((acres IS NULL) OR ((acres >= (0)::numeric) AND (acres < ''Infinity''::numeric)))) NOT VALID'))) <> 7 THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_POSTFLIGHT: the planned acreage checks are not the ones applied';
  END IF;
  -- Round 21 (privileges): job_applied_info's checks are validated, the legal record's are NOT VALID.
  IF (SELECT count(*) FROM pg_constraint c
       WHERE (c.conrelid = 'public.job_applied_info'::regclass AND c.convalidated
              AND ((c.conname = 'job_applied_info_gallons_finite_nonneg_chk'
                    AND pg_get_constraintdef(c.oid) = 'CHECK (((actual_gallons_applied IS NULL) OR ((actual_gallons_applied >= (0)::numeric) AND (actual_gallons_applied < ''Infinity''::numeric))))')
                OR (c.conname = 'job_applied_info_times_finite_chk'
                    AND pg_get_constraintdef(c.oid) = 'CHECK ((((actual_start_time IS NULL) OR isfinite(actual_start_time)) AND ((actual_end_time IS NULL) OR isfinite(actual_end_time))))')))
          OR (c.conrelid = 'public.application_records'::regclass AND NOT c.convalidated
              AND ((c.conname = 'application_records_total_volume_finite_nonneg_chk'
                    AND pg_get_constraintdef(c.oid) = 'CHECK (((total_volume IS NULL) OR ((total_volume >= (0)::numeric) AND (total_volume < ''Infinity''::numeric)))) NOT VALID')
                OR (c.conname = 'application_records_application_date_finite_chk'
                    AND pg_get_constraintdef(c.oid) = 'CHECK (((application_date IS NULL) OR isfinite(application_date))) NOT VALID')))) <> 4 THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_POSTFLIGHT: the round 21 completion figure checks are wrong or missing';
  END IF;
  -- Round 23 H1, H2, H3.
  IF (SELECT count(*) FROM pg_policy p
       WHERE p.polrelid = 'public.job_applied_info'::regclass
         AND ((p.polname = 'job_applied_info_insert' AND p.polcmd = 'a' AND p.polqual IS NULL
               AND pg_get_expr(p.polwithcheck, p.polrelid) = '(_job_applied_info_job_open(job_id) AND (is_admin() OR _job_applied_info_rep_may_write(job_id) OR (is_applicator() AND (EXISTS ( SELECT 1
   FROM jobs_crew j
  WHERE ((j.id = job_applied_info.job_id) AND (j.applicator_id = ( SELECT auth.uid() AS uid))))))))')
           OR (p.polname = 'job_applied_info_update' AND p.polcmd = 'w'
               AND pg_get_expr(p.polqual, p.polrelid) = '(_job_applied_info_job_open(job_id) AND (is_admin() OR _job_applied_info_rep_may_write(job_id) OR (is_applicator() AND (EXISTS ( SELECT 1
   FROM jobs_crew j
  WHERE ((j.id = job_applied_info.job_id) AND (j.applicator_id = ( SELECT auth.uid() AS uid))))))))'
               AND pg_get_expr(p.polwithcheck, p.polrelid) = '(_job_applied_info_job_open(job_id) AND (is_admin() OR _job_applied_info_rep_may_write(job_id) OR (is_applicator() AND (EXISTS ( SELECT 1
   FROM jobs_crew j
  WHERE ((j.id = job_applied_info.job_id) AND (j.applicator_id = ( SELECT auth.uid() AS uid))))))))'))) <> 2 THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_POSTFLIGHT: job_applied_info write policies are wrong';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = 'public.job_applied_info'::regclass AND p.polcmd <> 'r'
               AND p.polname NOT IN ('job_applied_info_insert', 'job_applied_info_update')) THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_POSTFLIGHT: another job_applied_info write policy exists';
  END IF;
  IF (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = 'public.job_applied_info'::regclass AND NOT t.tgisinternal
        AND t.tgfoid = 'public._job_applied_info_advances_job()'::regprocedure AND t.tgenabled = 'O'
        AND pg_get_triggerdef(t.oid) = 'CREATE TRIGGER zz_job_applied_info_advances_job AFTER INSERT OR UPDATE ON public.job_applied_info FOR EACH ROW EXECUTE FUNCTION _job_applied_info_advances_job()') <> 1 THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_POSTFLIGHT: the job_applied_info version trigger is wrong or missing';
  END IF;
  IF (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = 'public.fields'::regclass AND NOT t.tgisinternal
        AND t.tgfoid = 'public._field_acres_advance_jobs()'::regprocedure AND t.tgenabled = 'O') <> 1
     OR has_function_privilege('authenticated', 'public._field_acres_advance_jobs()', 'EXECUTE') THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_POSTFLIGHT: the field acreage version trigger is wrong or missing';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
              WHERE c.oid = 'public.offline_action_receipts'::regclass AND a.grantee <> c.relowner
                AND a.privilege_type <> 'SELECT')
     OR EXISTS (SELECT 1 FROM pg_attribute t, aclexplode(t.attacl) a
                 WHERE t.attrelid = 'public.offline_action_receipts'::regclass AND a.privilege_type <> 'SELECT')
     OR NOT has_table_privilege('service_role', 'public.offline_action_receipts', 'SELECT') THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_POSTFLIGHT: a role other than the owner can still write offline_action_receipts';
  END IF;
  IF NOT has_table_privilege('service_role', 'public.job_applied_info', 'SELECT')
     OR has_table_privilege('service_role', 'public.job_applied_info', 'INSERT, UPDATE, DELETE, TRUNCATE')
     OR has_any_column_privilege('service_role', 'public.job_applied_info', 'INSERT, UPDATE')
     OR has_table_privilege('anon', 'public.job_applied_info', 'INSERT, UPDATE, DELETE, TRUNCATE')
     OR has_any_column_privilege('anon', 'public.job_applied_info', 'INSERT, UPDATE') THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_POSTFLIGHT: service_role or anon can still write job_applied_info';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(ARRAY['public.allocation_sets', 'public.invoice_line_allocations', 'public.order_line_allocations', 'public.prepay_credits', 'public.prepay_applications', 'public.write_offs', 'public.application_records', 'public.application_record_fields']::regclass[]) AS t(rel), unnest(ARRAY['service_role', 'anon']) AS r(role)
             WHERE has_table_privilege(r.role, t.rel, 'INSERT, UPDATE, DELETE, TRUNCATE')
                OR has_any_column_privilege(r.role, t.rel, 'INSERT, UPDATE'))
     OR EXISTS (SELECT 1 FROM unnest(ARRAY['public.allocation_sets', 'public.invoice_line_allocations', 'public.order_line_allocations', 'public.prepay_credits', 'public.prepay_applications', 'public.write_offs', 'public.application_records', 'public.application_record_fields']::regclass[]) AS t(rel)
                WHERE NOT has_table_privilege('service_role', t.rel, 'SELECT')) THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_POSTFLIGHT: service_role or anon can still write a money table, or service_role lost SELECT';
  END IF;
  IF (SELECT count(*) FROM pg_constraint c
       WHERE NOT c.convalidated
         AND ((c.conrelid = 'public.quote_items'::regclass AND c.conname = 'quote_items_actual_rate_finite_chk'
               AND pg_get_constraintdef(c.oid) = 'CHECK (((actual_rate IS NULL) OR ((actual_rate > ''-Infinity''::numeric) AND (actual_rate < ''Infinity''::numeric)))) NOT VALID')
           OR (c.conrelid = 'public.job_chemicals'::regclass AND c.conname = 'job_chemicals_rate_per_acre_finite_chk'
               AND pg_get_constraintdef(c.oid) = 'CHECK (((rate_per_acre IS NULL) OR ((rate_per_acre > ''-Infinity''::numeric) AND (rate_per_acre < ''Infinity''::numeric)))) NOT VALID'))) <> 2 THEN
    RAISE EXCEPTION 'RELEASE_APPLY_REVIEW_8_POSTFLIGHT: the round 23 rate checks are wrong or missing';
  END IF;
END;
$postflight$;
