-- Products added on 2026-12-14: the 7 no-return settings.
--
-- Owner decision (Mason, 2026-12-14): the 7 sizes added that day from the 2027
-- pricing sheet are all sold as no return, and 3 of them are full totes only.
-- The app has no screen for either column, so this is a reviewed migration on
-- the same locked path as 20270423210000. Rows are addressed by primary key
-- only, so no catalog names or sizes enter this public repository. The ids were
-- read back live with their names on 2026-12-14, all 7 at return_policy
-- 'unknown' and not full-tote-only.
--   * 4 products -> return_policy 'no_return'
--   * 3 products -> return_policy 'no_return' and is_full_tote_only (v_totes)
-- Nothing else changes and no other product is written. is_full_tote_only is a
-- label (see 20260729213733's record): it changes what the product badge says,
-- not what any screen allows.
--
-- The rows exist on production only, so staging and fresh databases skip.
--
-- WRITE PATH: advisory lock in UUID order -> verify the expected prior state ->
-- assert no active return -> authorize -> UPDATE -> de-authorize -> post-check.
-- Re-runnable: rows already at their final value are accepted and left alone.
--
-- REVERT (run as the migration role). It resets only rows still at the values
-- set here, so a later, different decision on any of them is left alone.
--   DO $revert$
--   DECLARE
--     v_totes uuid[] := ARRAY[
--       '262b2fe6-ffed-4101-a812-1a521302bbec',
--       '5f7d714f-a970-4013-9bd1-99517a7fcea9',
--       'c641b0d3-25ad-4d27-92a9-70216c176a9b'
--     ]::uuid[];
--     v_all uuid[] := ARRAY[
--       '262b2fe6-ffed-4101-a812-1a521302bbec',
--       '5f7d714f-a970-4013-9bd1-99517a7fcea9',
--       'c641b0d3-25ad-4d27-92a9-70216c176a9b',
--       '2d258d03-04c6-4d3d-8406-10e21a4f968f',
--       'd67ed052-ca99-43fb-887e-d330cfc3538a',
--       '3acef06d-1eb1-437e-adda-c7a2f26f2c19',
--       '13fd973b-1fd7-4871-acdc-942d168a11a0'
--     ]::uuid[];
--   BEGIN
--     PERFORM set_config('lock_timeout', '10s', true);
--     PERFORM public.lock_phase3_product_policy_products(v_all);
--     PERFORM public.assert_phase3_product_metadata_change_safe(p.id) FROM public.products p
--      WHERE p.id = ANY (v_all) AND p.return_policy = 'no_return'
--        AND p.is_full_tote_only = (p.id = ANY (v_totes));
--     PERFORM set_config('app.phase3_metadata_authorized', 'true', true);
--     UPDATE public.products SET return_policy = 'unknown', is_full_tote_only = false, updated_at = now()
--      WHERE id = ANY (v_all) AND return_policy = 'no_return'
--        AND is_full_tote_only = (id = ANY (v_totes));
--     PERFORM set_config('app.phase3_metadata_authorized', 'false', true);
--   END $revert$;

DO $$
DECLARE
  v_totes uuid[] := ARRAY[
    '262b2fe6-ffed-4101-a812-1a521302bbec',
    '5f7d714f-a970-4013-9bd1-99517a7fcea9',
    'c641b0d3-25ad-4d27-92a9-70216c176a9b'
  ]::uuid[];
  v_all uuid[] := ARRAY[
    '262b2fe6-ffed-4101-a812-1a521302bbec',
    '5f7d714f-a970-4013-9bd1-99517a7fcea9',
    'c641b0d3-25ad-4d27-92a9-70216c176a9b',
    '2d258d03-04c6-4d3d-8406-10e21a4f968f',
    'd67ed052-ca99-43fb-887e-d330cfc3538a',
    '3acef06d-1eb1-437e-adda-c7a2f26f2c19',
    '13fd973b-1fd7-4871-acdc-942d168a11a0'
  ]::uuid[];
  v_present integer;
  v_bad integer;
  v_updated integer;
BEGIN
  PERFORM set_config('lock_timeout', '10s', true);

  SELECT count(*) INTO v_present FROM public.products WHERE id = ANY (v_all);

  IF v_present = 0 THEN
    RAISE NOTICE 'dec14-new-products-no-return: no target products present; skipping.';
    RETURN;
  END IF;

  IF v_present <> array_length(v_all, 1) THEN
    RAISE EXCEPTION 'DEC14_NO_RETURN_TARGET_DRIFT: expected % target products, found %', array_length(v_all, 1), v_present;
  END IF;

  PERFORM public.lock_phase3_product_policy_products(v_all);

  -- Each target is either untouched or already final. Anything else means
  -- someone decided otherwise by another path: stop, change nothing.
  SELECT count(*) INTO v_bad
  FROM public.products p
  WHERE p.id = ANY (v_all)
    AND NOT (
      (p.return_policy = 'unknown' AND p.is_full_tote_only = false)
      OR
      (p.return_policy = 'no_return' AND p.is_full_tote_only = (p.id = ANY (v_totes)))
    );

  IF v_bad > 0 THEN
    RAISE EXCEPTION 'DEC14_NO_RETURN_UNEXPECTED_PRIOR_STATE: % target product(s) already classified differently', v_bad;
  END IF;

  -- Scoped to rows the UPDATE will change.
  PERFORM public.assert_phase3_product_metadata_change_safe(p.id)
  FROM public.products p
  WHERE p.id = ANY (v_all)
    AND (p.return_policy IS DISTINCT FROM 'no_return'
         OR p.is_full_tote_only IS DISTINCT FROM (p.id = ANY (v_totes)));

  -- Transaction-local, scoped to this UPDATE only.
  PERFORM set_config('app.phase3_metadata_authorized', 'true', true);

  UPDATE public.products
     SET return_policy     = 'no_return',
         is_full_tote_only = (id = ANY (v_totes)),
         updated_at        = now()
   WHERE id = ANY (v_all)
     AND (return_policy IS DISTINCT FROM 'no_return'
          OR is_full_tote_only IS DISTINCT FROM (id = ANY (v_totes)));
  GET DIAGNOSTICS v_updated = ROW_COUNT;

  PERFORM set_config('app.phase3_metadata_authorized', 'false', true);
  RAISE NOTICE 'dec14-new-products-no-return: % product(s) updated.', v_updated;

  IF (SELECT count(*) FROM public.products
       WHERE id = ANY (v_all)
         AND return_policy = 'no_return'
         AND is_full_tote_only = (id = ANY (v_totes))) <> array_length(v_all, 1) THEN
    RAISE EXCEPTION 'DEC14_NO_RETURN_POSTCHECK_FAILED';
  END IF;
END $$;
