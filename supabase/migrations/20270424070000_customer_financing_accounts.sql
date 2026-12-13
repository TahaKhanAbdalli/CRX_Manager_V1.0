-- Store lenders' account references separately from ordinary customer records.
-- The existing Customer Setup roles apply. Office always has this page.
-- Match the screen's trim for edge spaces. The control-character checks also forbid pasted line breaks,
-- and the format checks refuse invisible zero-width characters anywhere in a value.
-- Sales reps reach only their own customers (named in the customer's commission split, the statement rule);
-- Admin and Office reach every customer (Mason, 13 Dec).
-- ROLLBACK: a reviewed forward migration. Keep the table out of the in-app snapshot while it exists.
SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  -- Replace only the reviewed weekly-backup body (live, as in the 20260727174805 baseline); drift means someone changed it since.
  IF (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc
       WHERE oid = to_regprocedure('public.run_weekly_db_backup()')) IS DISTINCT FROM 'c2200a856f451f8210a22a5ba167dfa2' THEN
    RAISE EXCEPTION 'CUSTOMER_FINANCING_PREFLIGHT: run_weekly_db_backup body drifted';
  END IF;
  IF to_regclass('public.customer_financing_accounts') IS NOT NULL THEN
    RAISE EXCEPTION 'CUSTOMER_FINANCING_PREFLIGHT: table already exists';
  END IF;
END
$preflight$;

CREATE TABLE public.customer_financing_accounts (
  customer_id uuid PRIMARY KEY REFERENCES public.customers(id) ON DELETE RESTRICT,
  cfa_account_number text CHECK (
    char_length(cfa_account_number) BETWEEN 1 AND 128
    AND cfa_account_number = btrim(cfa_account_number, U&'\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')
    AND cfa_account_number !~ '[[:cntrl:]]'
    AND cfa_account_number !~ '[\u200B-\u200D\u2060\u180E\uFEFF]'
  ),
  john_deere_financial_account_number text CHECK (
    char_length(john_deere_financial_account_number) BETWEEN 1 AND 128
    AND john_deere_financial_account_number = btrim(john_deere_financial_account_number, U&'\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')
    AND john_deere_financial_account_number !~ '[[:cntrl:]]'
    AND john_deere_financial_account_number !~ '[\u200B-\u200D\u2060\u180E\uFEFF]'
  ),
  dll_account_number text CHECK (
    char_length(dll_account_number) BETWEEN 1 AND 128
    AND dll_account_number = btrim(dll_account_number, U&'\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')
    AND dll_account_number !~ '[[:cntrl:]]'
    AND dll_account_number !~ '[\u200B-\u200D\u2060\u180E\uFEFF]'
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  row_version bigint NOT NULL DEFAULT 1
);

ALTER TABLE public.customer_financing_accounts ENABLE ROW LEVEL SECURITY;

-- Whether the signed-in rep is named in this customer's commission split (get_customer_statement's own-customer check).
-- Runs as the caller, under the customers read rule.
CREATE FUNCTION public.customer_financing_rep_owns(p_customer_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, pg_temp
AS $function$
  SELECT EXISTS (
    SELECT 1
      FROM public.customers c
     CROSS JOIN LATERAL jsonb_array_elements(
             CASE WHEN jsonb_typeof(c.default_commission_split -> 'splits') = 'array'
                  THEN c.default_commission_split -> 'splits' ELSE '[]'::jsonb END) AS s(elem)
     WHERE c.id = p_customer_id
       AND jsonb_typeof(s.elem) = 'object'
       AND lower(btrim(s.elem ->> 'recipient_user_id')) = (SELECT auth.uid())::text
  );
$function$;

REVOKE ALL ON FUNCTION public.customer_financing_rep_owns(uuid) FROM PUBLIC, anon, service_role, metabase_ro;
GRANT EXECUTE ON FUNCTION public.customer_financing_rep_owns(uuid) TO authenticated;

REVOKE ALL ON TABLE public.customer_financing_accounts
  FROM PUBLIC, anon, authenticated, service_role, metabase_ro;
REVOKE ALL (customer_id, cfa_account_number, john_deere_financial_account_number, dll_account_number, created_at, updated_at, row_version)
  ON TABLE public.customer_financing_accounts
  FROM PUBLIC, anon, authenticated, service_role, metabase_ro;

GRANT SELECT ON TABLE public.customer_financing_accounts TO authenticated;
GRANT INSERT (customer_id, cfa_account_number, john_deere_financial_account_number, dll_account_number)
  ON TABLE public.customer_financing_accounts TO authenticated;
GRANT UPDATE (cfa_account_number, john_deere_financial_account_number, dll_account_number)
  ON TABLE public.customer_financing_accounts TO authenticated;

CREATE POLICY customer_financing_accounts_select ON public.customer_financing_accounts
  FOR SELECT TO authenticated USING (
    (SELECT public.is_billing_staff())
    OR ((SELECT public.is_sales_rep()) AND (SELECT public.caller_page_allowed('customers'))
        AND public.customer_financing_rep_owns(customer_financing_accounts.customer_id))
  );

CREATE POLICY customer_financing_accounts_insert ON public.customer_financing_accounts
  FOR INSERT TO authenticated WITH CHECK (
    (SELECT public.is_billing_staff())
    OR ((SELECT public.is_sales_rep()) AND (SELECT public.caller_page_allowed('customers'))
        AND public.customer_financing_rep_owns(customer_financing_accounts.customer_id))
  );

CREATE POLICY customer_financing_accounts_update ON public.customer_financing_accounts
  FOR UPDATE TO authenticated USING (
    (SELECT public.is_billing_staff())
    OR ((SELECT public.is_sales_rep()) AND (SELECT public.caller_page_allowed('customers'))
        AND public.customer_financing_rep_owns(customer_financing_accounts.customer_id))
  );

-- Refuse a bad value with fixed text before the column checks run: a failed CHECK would list the whole row,
-- every account number included, in the error detail and the database log. The checks stay as a backstop.
CREATE FUNCTION public.validate_customer_financing_accounts() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_value text;
BEGIN
  FOREACH v_value IN ARRAY ARRAY[NEW.cfa_account_number, NEW.john_deere_financial_account_number, NEW.dll_account_number] LOOP
    IF v_value IS NOT NULL AND (
         char_length(v_value) NOT BETWEEN 1 AND 128
         OR v_value <> btrim(v_value, U&'\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')
         OR v_value ~ '[[:cntrl:]]'
         OR v_value ~ '[\u200B-\u200D\u2060\u180E\uFEFF]') THEN
      RAISE EXCEPTION 'FINANCING_ACCOUNT_NUMBER_INVALID' USING ERRCODE = '23514';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.validate_customer_financing_accounts()
  FROM PUBLIC, anon, authenticated, service_role, metabase_ro;

CREATE TRIGGER customer_financing_accounts_validate
  BEFORE INSERT OR UPDATE ON public.customer_financing_accounts
  FOR EACH ROW EXECUTE FUNCTION public.validate_customer_financing_accounts();

CREATE TRIGGER customer_financing_accounts_updated_at
  BEFORE UPDATE ON public.customer_financing_accounts
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

CREATE TRIGGER customer_financing_accounts_row_version
  BEFORE UPDATE ON public.customer_financing_accounts
  FOR EACH ROW EXECUTE FUNCTION public.bump_record_row_version();

-- Table writes and their activity entries commit together with the same actor. The owner writes the entry, so the
-- save never depends on the client-facing activity_feed insert rule.
CREATE FUNCTION public.log_customer_financing_accounts_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_actor uuid := (SELECT auth.uid());
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'AUTH_REQUIRED';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF num_nonnulls(NEW.cfa_account_number, NEW.john_deere_financial_account_number, NEW.dll_account_number) = 0 THEN
      RETURN NEW;
    END IF;
  ELSIF (NEW.cfa_account_number, NEW.john_deere_financial_account_number, NEW.dll_account_number)
      IS NOT DISTINCT FROM (OLD.cfa_account_number, OLD.john_deere_financial_account_number, OLD.dll_account_number) THEN
    RETURN NEW;
  END IF;

  INSERT INTO public.activity_feed (
    event_type, description, performed_by, related_entity_type, related_entity_id, customer_id
  ) VALUES (
    'customer_updated', 'Financing account details updated', v_actor, 'customer', NEW.customer_id, NEW.customer_id
  );
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.log_customer_financing_accounts_change()
  FROM PUBLIC, anon, authenticated, service_role, metabase_ro;

CREATE TRIGGER customer_financing_accounts_activity
  AFTER INSERT OR UPDATE ON public.customer_financing_accounts
  FOR EACH ROW EXECUTE FUNCTION public.log_customer_financing_accounts_change();

-- Lender numbers stay out of the general in-app snapshots. Recover from the existing encrypted dump.
-- Keep the backup job, owner, grants, retention and behavior for all other tables.
CREATE OR REPLACE FUNCTION public.run_weekly_db_backup()
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ts        timestamptz := now();
  v_tbl       text;
  v_tables    integer := 0;
  v_rows      bigint  := 0;
  v_failed    text[]  := '{}';
  v_succeeded boolean;
BEGIN
  FOR v_tbl IN
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'public'
      AND tablename NOT IN ('backup_snapshots', 'backup_runs', 'customer_financing_accounts')
    ORDER BY tablename
  LOOP
    -- Each table is isolated: if ONE table fails (e.g. a future giant table
    -- exceeds the ~1GB single-jsonb ceiling, or any other error) it is recorded
    -- in v_failed and the backup CONTINUES with the rest, so one bad table can
    -- never silently kill the whole safety net.
    -- to_jsonb(t.*) is lossless for every column type (geometry etc. serialize
    -- to their exact text form); empty tables store an empty array.
    BEGIN
      EXECUTE format(
        'INSERT INTO public.backup_snapshots (taken_at, table_name, row_count, data) '
        'SELECT $1, $2, count(*)::int, COALESCE(jsonb_agg(to_jsonb(t.*)), ''[]''::jsonb) '
        'FROM public.%I t',
        v_tbl
      ) USING v_ts, v_tbl;
      v_tables := v_tables + 1;
    EXCEPTION WHEN OTHERS THEN
      v_failed := array_append(v_failed, v_tbl || ': ' || SQLERRM);
    END;
  END LOOP;

  SELECT COALESCE(sum(row_count), 0)
    INTO v_rows
    FROM public.backup_snapshots
   WHERE taken_at = v_ts;

  -- A run only counts as succeeded if EVERY table was captured AND at least one
  -- table actually was — a zero-table run must never count as success (else the
  -- prune below would delete older good snapshots while backing up nothing).
  v_succeeded := (array_length(v_failed, 1) IS NULL) AND v_tables > 0;

  -- Persist + expose the outcome of every run (pg_cron only records that the
  -- SELECT returned, not whether tables failed, so this is the real audit).
  INSERT INTO public.backup_runs (ran_at, tables_backed_up, rows_backed_up, failed, succeeded)
  VALUES (v_ts, v_tables, v_rows, to_jsonb(v_failed), v_succeeded);

  -- Retention: keep 8 weeks — but ONLY prune after a FULLY successful run, so a
  -- broken/partial backup can never delete older good snapshots.
  IF v_succeeded THEN
    DELETE FROM public.backup_snapshots
     WHERE taken_at < now() - interval '56 days';
    DELETE FROM public.backup_runs
     WHERE ran_at < now() - interval '56 days';
  END IF;

  RETURN json_build_object(
    'taken_at',  v_ts,
    'succeeded', v_succeeded,
    'tables',    v_tables,
    'rows',      v_rows,
    'failed',    to_jsonb(v_failed)
  );
END;
$$;

DO $postflight$
DECLARE
  v_table regclass := 'public.customer_financing_accounts'::regclass;
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = v_table) THEN
    RAISE EXCEPTION 'CUSTOMER_FINANCING_POSTFLIGHT: row level security is off';
  END IF;
  IF (SELECT string_agg(polname::text || ':' || polcmd::text, ',' ORDER BY polname) FROM pg_policy WHERE polrelid = v_table)
     IS DISTINCT FROM 'customer_financing_accounts_insert:a,customer_financing_accounts_select:r,customer_financing_accounts_update:w' THEN
    RAISE EXCEPTION 'CUSTOMER_FINANCING_POSTFLIGHT: unexpected policies';
  END IF;
  IF has_table_privilege('authenticated', v_table, 'DELETE') OR has_table_privilege('authenticated', v_table, 'TRUNCATE')
     OR has_column_privilege('authenticated', v_table, 'customer_id', 'UPDATE')
     OR has_column_privilege('authenticated', v_table, 'row_version', 'INSERT')
     OR has_any_column_privilege('anon', v_table, 'SELECT,INSERT,UPDATE,REFERENCES')
     OR has_any_column_privilege('service_role', v_table, 'SELECT,INSERT,UPDATE,REFERENCES')
     OR has_any_column_privilege('metabase_ro', v_table, 'SELECT,INSERT,UPDATE,REFERENCES')
     OR has_function_privilege('authenticated', 'public.log_customer_financing_accounts_change()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.validate_customer_financing_accounts()', 'EXECUTE')
     OR has_function_privilege('anon', 'public.customer_financing_rep_owns(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'CUSTOMER_FINANCING_POSTFLIGHT: unexpected privilege';
  END IF;
  IF (SELECT count(*) FROM pg_trigger WHERE tgrelid = v_table AND NOT tgisinternal) <> 4 THEN
    RAISE EXCEPTION 'CUSTOMER_FINANCING_POSTFLIGHT: unexpected triggers';
  END IF;
  IF position('''customer_financing_accounts''' IN
       (SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('public.run_weekly_db_backup()'))) = 0 THEN
    RAISE EXCEPTION 'CUSTOMER_FINANCING_POSTFLIGHT: weekly snapshot does not exclude the table';
  END IF;
END
$postflight$;
