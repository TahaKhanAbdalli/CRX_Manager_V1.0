-- #3636: delivery remainder rows are added and changed only through the delivery and follow-up functions.
-- The sales-rep half of the direct UPDATE and INSERT policies let any active rep write a remainder row (status
-- included), even with both Deliveries and Remainders denied. No app screen writes this table directly: every writer
-- (follow-up scheduling, delivery completion, cancel, void, order-line edits, reminders) is a SECURITY DEFINER
-- function owned by the table owner, so it is unaffected by these policies. Those functions carry their own role
-- checks; the follow-up page rule is #3557 (20270424060000). Admin direct writes are unchanged.
-- ROLLBACK: a reviewed forward migration restoring (is_admin() OR is_sales_rep()) on both policies.
SET LOCAL lock_timeout = '5s';

DO $preflight$
DECLARE
  v_pol record;
BEGIN
  -- Replace only the reviewed policies (20260511060000); refuse if any write policy drifted or another one exists.
  -- The admin-only DELETE policy is pinned too, so no rep write path survives the apply unnoticed.
  FOR v_pol IN
    SELECT e.policyname, e.cmd, e.reviewed_md5,
           md5(coalesce(p.qual, '') || '|' || coalesce(p.with_check, '') || '|' || array_to_string(p.roles, ',') || '|' || p.permissive) AS live_md5
    FROM (VALUES
        ('del_rem_update', 'UPDATE', '2b8f43c7a00b7548793bc3ac1a8ea09d'),
        ('del_rem_insert', 'INSERT', 'ee7c54839ccebc1970829f682374c2ba'),
        ('del_rem_delete', 'DELETE', '8541f0991b28d512dc95b423500ca491')
    ) AS e(policyname, cmd, reviewed_md5)
    LEFT JOIN pg_catalog.pg_policies p
      ON p.schemaname = 'public' AND p.tablename = 'delivery_remainders' AND p.policyname = e.policyname AND p.cmd = e.cmd
  LOOP
    IF v_pol.live_md5 IS DISTINCT FROM v_pol.reviewed_md5 THEN
      RAISE EXCEPTION 'REMAINDER_WRITE_PREFLIGHT: % differs from its reviewed definition', v_pol.policyname;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_catalog.pg_policies
       WHERE schemaname = 'public' AND tablename = 'delivery_remainders' AND cmd <> 'SELECT') <> 3 THEN
    RAISE EXCEPTION 'REMAINDER_WRITE_PREFLIGHT: unexpected extra write policy on delivery_remainders';
  END IF;
END;
$preflight$;

ALTER POLICY del_rem_update ON public.delivery_remainders
  USING (is_admin())
  WITH CHECK (is_admin());

ALTER POLICY del_rem_insert ON public.delivery_remainders
  WITH CHECK (is_admin());

DO $postflight$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policies
                  WHERE schemaname = 'public' AND tablename = 'delivery_remainders' AND policyname = 'del_rem_update'
                    AND cmd = 'UPDATE' AND permissive = 'PERMISSIVE' AND roles = '{authenticated}'
                    AND qual = 'is_admin()' AND with_check = 'is_admin()')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policies
                  WHERE schemaname = 'public' AND tablename = 'delivery_remainders' AND policyname = 'del_rem_insert'
                    AND cmd = 'INSERT' AND permissive = 'PERMISSIVE' AND roles = '{authenticated}'
                    AND qual IS NULL AND with_check = 'is_admin()')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policies
                  WHERE schemaname = 'public' AND tablename = 'delivery_remainders' AND policyname = 'del_rem_delete'
                    AND cmd = 'DELETE' AND permissive = 'PERMISSIVE' AND roles = '{authenticated}'
                    AND qual = 'is_admin()' AND with_check IS NULL)
     OR (SELECT count(*) FROM pg_catalog.pg_policies
          WHERE schemaname = 'public' AND tablename = 'delivery_remainders' AND cmd <> 'SELECT') <> 3 THEN
    RAISE EXCEPTION 'POSTFLIGHT_REMAINDER_WRITE_POLICY_CHANGED';
  END IF;
END;
$postflight$;
