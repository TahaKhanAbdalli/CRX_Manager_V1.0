-- Products added on 2026-12-10: the 19 no-return settings.
--
-- Owner decision (Mason, 2026-12-10): of the 26 new sizes added that day from
-- the 2027 pricing sheet, 19 are sold as no return and 11 of those are full totes
-- only. The app has no screen for either column, so this is a reviewed
-- migration on the same locked path as 20270419130000. Rows are addressed by
-- primary key only, so no catalog names or sizes enter this public repository.
-- The ids were read back live with their names on 2026-12-10, all 19 at
-- return_policy 'unknown' and not full-tote-only.
--   * 8 products -> return_policy 'no_return'
--   * 11 products -> return_policy 'no_return' and is_full_tote_only (v_totes)
-- Nothing else changes and no other product is written; the other 7 new
-- products stay 'unknown'. is_full_tote_only is a label (see 20260729213733's
-- record): it changes what the product badge says, not what any screen allows.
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
--       'd0b00411-6f0a-433f-82dd-6f15b4ad6ef4',
--       '4fc02ae2-73bd-4525-bfa7-f4e1cf7a496e',
--       'b3bf1562-1a0d-4f72-ad2f-dfa5297e33c0',
--       'bef26ef5-becf-42d5-9323-fb2a53abb357',
--       '7db7a012-c835-408f-9c7f-0ff7b2f052c9',
--       '0066cd31-943f-4ad6-92e6-27ebe066717b',
--       '037633d7-ad30-4238-af15-e03e1f7a4198',
--       '33207b74-efe6-43dd-a263-bd584575e8cd',
--       '1b484ce7-950b-4697-bbfe-69861a90256d',
--       '5b09df1c-072c-41b0-a03c-93dbfd73aa94',
--       'cbfbac69-5295-46ed-a066-5bcd5184f11e'
--     ]::uuid[];
--     v_all uuid[] := ARRAY[
--       'd0b00411-6f0a-433f-82dd-6f15b4ad6ef4',
--       '4fc02ae2-73bd-4525-bfa7-f4e1cf7a496e',
--       'b3bf1562-1a0d-4f72-ad2f-dfa5297e33c0',
--       'bef26ef5-becf-42d5-9323-fb2a53abb357',
--       '7db7a012-c835-408f-9c7f-0ff7b2f052c9',
--       '0066cd31-943f-4ad6-92e6-27ebe066717b',
--       '037633d7-ad30-4238-af15-e03e1f7a4198',
--       '33207b74-efe6-43dd-a263-bd584575e8cd',
--       '1b484ce7-950b-4697-bbfe-69861a90256d',
--       '5b09df1c-072c-41b0-a03c-93dbfd73aa94',
--       'cbfbac69-5295-46ed-a066-5bcd5184f11e',
--       '4071422b-0109-48fe-81f2-66146704d4e2',
--       'f793f9ff-0922-42ce-8a01-e4f37e8eea4c',
--       '74eeac2c-fb91-470f-ab0c-8272a0d8f73f',
--       'a314ae7b-b9cf-4ce9-aa35-3e4eef019a4f',
--       '60b0adb0-bb50-43c9-976b-cb191de14353',
--       '2c06c43e-31aa-47d4-a265-ac8ced7faa0a',
--       '01afe582-c5ff-4ab5-9c6d-544c7bbd14f8',
--       '1d2417de-5912-4ecc-a87d-8b5e98382a10'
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
    'd0b00411-6f0a-433f-82dd-6f15b4ad6ef4',
    '4fc02ae2-73bd-4525-bfa7-f4e1cf7a496e',
    'b3bf1562-1a0d-4f72-ad2f-dfa5297e33c0',
    'bef26ef5-becf-42d5-9323-fb2a53abb357',
    '7db7a012-c835-408f-9c7f-0ff7b2f052c9',
    '0066cd31-943f-4ad6-92e6-27ebe066717b',
    '037633d7-ad30-4238-af15-e03e1f7a4198',
    '33207b74-efe6-43dd-a263-bd584575e8cd',
    '1b484ce7-950b-4697-bbfe-69861a90256d',
    '5b09df1c-072c-41b0-a03c-93dbfd73aa94',
    'cbfbac69-5295-46ed-a066-5bcd5184f11e'
  ]::uuid[];
  v_all uuid[] := ARRAY[
    'd0b00411-6f0a-433f-82dd-6f15b4ad6ef4',
    '4fc02ae2-73bd-4525-bfa7-f4e1cf7a496e',
    'b3bf1562-1a0d-4f72-ad2f-dfa5297e33c0',
    'bef26ef5-becf-42d5-9323-fb2a53abb357',
    '7db7a012-c835-408f-9c7f-0ff7b2f052c9',
    '0066cd31-943f-4ad6-92e6-27ebe066717b',
    '037633d7-ad30-4238-af15-e03e1f7a4198',
    '33207b74-efe6-43dd-a263-bd584575e8cd',
    '1b484ce7-950b-4697-bbfe-69861a90256d',
    '5b09df1c-072c-41b0-a03c-93dbfd73aa94',
    'cbfbac69-5295-46ed-a066-5bcd5184f11e',
    '4071422b-0109-48fe-81f2-66146704d4e2',
    'f793f9ff-0922-42ce-8a01-e4f37e8eea4c',
    '74eeac2c-fb91-470f-ab0c-8272a0d8f73f',
    'a314ae7b-b9cf-4ce9-aa35-3e4eef019a4f',
    '60b0adb0-bb50-43c9-976b-cb191de14353',
    '2c06c43e-31aa-47d4-a265-ac8ced7faa0a',
    '01afe582-c5ff-4ab5-9c6d-544c7bbd14f8',
    '1d2417de-5912-4ecc-a87d-8b5e98382a10'
  ]::uuid[];
  v_present integer;
  v_bad integer;
  v_updated integer;
BEGIN
  PERFORM set_config('lock_timeout', '10s', true);

  SELECT count(*) INTO v_present FROM public.products WHERE id = ANY (v_all);

  IF v_present = 0 THEN
    RAISE NOTICE 'new-products-no-return: no target products present; skipping.';
    RETURN;
  END IF;

  IF v_present <> array_length(v_all, 1) THEN
    RAISE EXCEPTION 'NEW_PRODUCTS_NO_RETURN_TARGET_DRIFT: expected % target products, found %', array_length(v_all, 1), v_present;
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
    RAISE EXCEPTION 'NEW_PRODUCTS_NO_RETURN_UNEXPECTED_PRIOR_STATE: % target product(s) already classified differently', v_bad;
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
  RAISE NOTICE 'new-products-no-return: % product(s) updated.', v_updated;

  IF (SELECT count(*) FROM public.products
       WHERE id = ANY (v_all)
         AND return_policy = 'no_return'
         AND is_full_tote_only = (id = ANY (v_totes))) <> array_length(v_all, 1) THEN
    RAISE EXCEPTION 'NEW_PRODUCTS_NO_RETURN_POSTCHECK_FAILED';
  END IF;
END $$;
