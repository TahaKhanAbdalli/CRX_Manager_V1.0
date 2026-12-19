-- Reverse of 20270429100200_quote_finite_and_prepay_insert: drops the two per-acre finite CHECKs on quote_items and
-- re-creates the admin INSERT policy on prepay_credits exactly as 20260213100000 made it. No INSERT grant is restored:
-- the migration's preflight refused unless no API role held INSERT, so none was taken away.
-- Run in one transaction (psql -1) as postgres, only while the preflight matches.
SET LOCAL lock_timeout = '5s';
DO $preflight$
BEGIN
  IF (SELECT count(*) FROM pg_constraint
       WHERE conrelid = 'public.quote_items'::regclass
         AND conname IN ('quote_items_oz_per_acre_finite_chk', 'quote_items_price_per_acre_finite_chk')) <> 2
     OR EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.prepay_credits'::regclass AND polcmd IN ('a', '*')) THEN
    RAISE EXCEPTION 'QUOTE_FINITE_PREPAY_INSERT_REVERSE_PREFLIGHT: 20270429100200 is not in place as applied';
  END IF;
END;
$preflight$;

ALTER TABLE public.quote_items
  DROP CONSTRAINT quote_items_oz_per_acre_finite_chk,
  DROP CONSTRAINT quote_items_price_per_acre_finite_chk;
CREATE POLICY prepay_credits_insert ON public.prepay_credits FOR INSERT
  WITH CHECK (is_admin());

DO $postflight$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policy
                  WHERE polrelid = 'public.prepay_credits'::regclass AND polname = 'prepay_credits_insert'
                    AND polcmd = 'a' AND polpermissive AND polroles = '{0}'::oid[] AND polqual IS NULL
                    AND pg_get_expr(polwithcheck, polrelid) = 'is_admin()')
     OR EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.quote_items'::regclass
                   AND conname IN ('quote_items_oz_per_acre_finite_chk', 'quote_items_price_per_acre_finite_chk')) THEN
    RAISE EXCEPTION 'QUOTE_FINITE_PREPAY_INSERT_REVERSE_POSTFLIGHT: not restored';
  END IF;
END;
$postflight$;
