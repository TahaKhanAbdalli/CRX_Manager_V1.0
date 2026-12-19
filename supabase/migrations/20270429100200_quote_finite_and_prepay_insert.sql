-- Written 2026-12-15. Apply status is tracked in docs/reference/migrations.d/.
-- Release v0.5.0 live-apply review fix-forward (rls-security-reviewer H1 on 20270429090000 and on 20270429020000):
--   Quote H1: a rate x acres quote line could still store a non-finite oz/acre (save_quote computes it as rate x
--       rate-unit factor; with a NaN or Infinity rate and a stock unit whose factor is 0, the quantity and $/acre fall
--       back to 0 but oz/acre is saved as NaN or Infinity; the per-acre trigger only checks units_direct lines).
--       Two CHECKs on public.quote_items now require oz_per_acre and price_per_acre to be blank or a finite number, so
--       such a save is refused. Validated, not NOT VALID: 20270429020000 already blanked every bad row; the preflight
--       counts any left and refuses if there are some.
--   Prepay H1: the old admin INSERT policy on public.prepay_credits (20260213100000) is dropped and INSERT is revoked
--       from PUBLIC, anon and authenticated, as 20261022040000 did for allocation_sets. Only the three SECURITY DEFINER
--       writers (allocate_payment, the prepay check split writer, record_opening_balance) create prepay credits; no
--       screen or Edge Function inserts directly. On the reviewed state no API role holds INSERT (the ACL baseline gave
--       authenticated SELECT and REFERENCES only), so the policy was already dead and the REVOKE changes nothing; the
--       preflight refuses if live differs (an API role can insert), so that state gets a re-review instead.
-- Not destructive: no row is changed. Apply after 20270429090000 in one transaction.
-- Rollback: scripts/smoke/quote-finite-and-prepay-insert-reverse.sql.
SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE quote_finite_and_prepay_insert_tx ON COMMIT DROP AS SELECT pg_current_xact_id()::text AS transaction_id;

DO $preflight$
DECLARE
  v_bad bigint;
  v_writers text;
BEGIN
  IF to_regclass('pg_temp.quote_finite_and_prepay_insert_tx') IS NULL
     OR (SELECT transaction_id FROM pg_temp.quote_finite_and_prepay_insert_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'QUOTE_FINITE_PREPAY_INSERT_PREFLIGHT: run as one transaction';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.quote_items'::regclass
                AND conname IN ('quote_items_oz_per_acre_finite_chk', 'quote_items_price_per_acre_finite_chk')) THEN
    RAISE EXCEPTION 'QUOTE_FINITE_PREPAY_INSERT_PREFLIGHT: already applied';
  END IF;

  SELECT count(*) INTO v_bad FROM public.quote_items q
   WHERE NOT (q.oz_per_acre > '-Infinity'::numeric AND q.oz_per_acre < 'Infinity'::numeric)
      OR NOT (q.price_per_acre > '-Infinity'::numeric AND q.price_per_acre < 'Infinity'::numeric);
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'QUOTE_FINITE_PREPAY_INSERT_PREFLIGHT: % quote line(s) have a NaN or Infinity oz/acre or $/acre; blank them first (as 20270429020000 did) and re-run', v_bad;
  END IF;

  -- The writers run as postgres, the table owner, so they skip row security unless it is forced.
  IF NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = 'public.prepay_credits'::regclass
                    AND c.relrowsecurity AND NOT c.relforcerowsecurity AND pg_get_userbyid(c.relowner) = 'postgres') THEN
    RAISE EXCEPTION 'QUOTE_FINITE_PREPAY_INSERT_PREFLIGHT: prepay_credits must have row security on, not forced, and be owned by postgres';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policy
                  WHERE polrelid = 'public.prepay_credits'::regclass AND polname = 'prepay_credits_insert'
                    AND polcmd = 'a' AND polpermissive AND polroles = '{0}'::oid[] AND polqual IS NULL
                    AND pg_get_expr(polwithcheck, polrelid) = 'is_admin()')
     OR (SELECT count(*) FROM pg_policy WHERE polrelid = 'public.prepay_credits'::regclass AND polcmd IN ('a', '*')) <> 1 THEN
    RAISE EXCEPTION 'QUOTE_FINITE_PREPAY_INSERT_PREFLIGHT: the prepay_credits insert policies are not the one reviewed (prepay_credits_insert, admin only)';
  END IF;
  IF has_any_column_privilege('anon', 'public.prepay_credits', 'INSERT')
     OR has_any_column_privilege('authenticated', 'public.prepay_credits', 'INSERT')
     OR EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
                 WHERE c.oid = 'public.prepay_credits'::regclass AND a.grantee = 0 AND a.privilege_type = 'INSERT')
     OR EXISTS (SELECT 1 FROM pg_attribute t, aclexplode(t.attacl) a
                 WHERE t.attrelid = 'public.prepay_credits'::regclass AND a.grantee = 0 AND a.privilege_type = 'INSERT') THEN
    RAISE EXCEPTION 'QUOTE_FINITE_PREPAY_INSERT_PREFLIGHT: an API role can insert into prepay_credits directly; live differs from the reviewed state, re-review before applying';
  END IF;

  -- The functions, in any schema, that insert prepay credits: each must run as postgres with a fixed search_path.
  SELECT string_agg(format('%s.%s', n.nspname, p.proname)
                    || CASE WHEN p.prosecdef AND pg_get_userbyid(p.proowner) = 'postgres'
                                 AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=public, pg_temp'] THEN '' ELSE '!' END,
                    ',' ORDER BY n.nspname, p.proname)
    INTO v_writers
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
     AND (coalesce(p.prosrc, '') || coalesce(p.prosqlbody::text, '')) ~* '(insert\s+into|merge\s+into)\s+("?public"?\.)?"?prepay_credits\M';
  IF v_writers IS DISTINCT FROM 'public._create_prepay_check_splits_replay_impl_20261015,public.allocate_payment,public.record_opening_balance' THEN
    RAISE EXCEPTION 'QUOTE_FINITE_PREPAY_INSERT_PREFLIGHT: the prepay credit writers are not the three SECURITY DEFINER functions reviewed (! = not definer/postgres/fixed path): %', v_writers;
  END IF;
END;
$preflight$;

-- Quote H1: blank or finite. In PostgreSQL numeric, NaN sorts above Infinity, so "< Infinity" also refuses NaN.
ALTER TABLE public.quote_items
  ADD CONSTRAINT quote_items_oz_per_acre_finite_chk
  CHECK (oz_per_acre IS NULL OR (oz_per_acre > '-Infinity'::numeric AND oz_per_acre < 'Infinity'::numeric)),
  ADD CONSTRAINT quote_items_price_per_acre_finite_chk
  CHECK (price_per_acre IS NULL OR (price_per_acre > '-Infinity'::numeric AND price_per_acre < 'Infinity'::numeric));

-- Prepay H1: no direct inserts through the Data API (a no-op REVOKE on the reviewed state, kept so it is explicit).
REVOKE INSERT ON TABLE public.prepay_credits FROM PUBLIC, anon, authenticated;
DROP POLICY prepay_credits_insert ON public.prepay_credits;

DO $postflight$
BEGIN
  IF (SELECT count(*) FROM pg_constraint
       WHERE conrelid = 'public.quote_items'::regclass AND contype = 'c' AND convalidated
         AND ((conname = 'quote_items_oz_per_acre_finite_chk'
               AND pg_get_constraintdef(oid) = 'CHECK (((oz_per_acre IS NULL) OR ((oz_per_acre > ''-Infinity''::numeric) AND (oz_per_acre < ''Infinity''::numeric))))')
           OR (conname = 'quote_items_price_per_acre_finite_chk'
               AND pg_get_constraintdef(oid) = 'CHECK (((price_per_acre IS NULL) OR ((price_per_acre > ''-Infinity''::numeric) AND (price_per_acre < ''Infinity''::numeric))))'))) <> 2 THEN
    RAISE EXCEPTION 'QUOTE_FINITE_PREPAY_INSERT_POSTFLIGHT: per-acre finite constraints missing, not validated or not the reviewed rule';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.prepay_credits'::regclass AND polcmd IN ('a', '*'))
     OR has_any_column_privilege('anon', 'public.prepay_credits', 'INSERT')
     OR has_any_column_privilege('authenticated', 'public.prepay_credits', 'INSERT')
     OR NOT has_table_privilege('authenticated', 'public.prepay_credits', 'SELECT')
     OR NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.prepay_credits'::regclass AND polname = 'prepay_credits_select') THEN
    RAISE EXCEPTION 'QUOTE_FINITE_PREPAY_INSERT_POSTFLIGHT: prepay_credits still takes direct inserts, or lost its read access';
  END IF;
END;
$postflight$;
