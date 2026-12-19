-- #3711, #3712. Keep mutations behind the existing actor-bound, keyed job RPCs.
-- The private definers still need to write the job, stock, filing and receipt together.
-- No table, row policy, client signature or invoice permission changes.
-- caller-analysis: start_job :: JobDetail, FieldView. Same public wrapper and actor-bound receipts.
-- caller-analysis: complete_job :: JobDetail, FieldView and process_offline_action. Same request and result.
-- caller-analysis: stage_offline_action :: offlineReceipts. Keep explicit acreage confirmation for jobs.
-- caller-analysis: process_offline_action :: offlineReceipts. Forward the checked job version. Same receipt and delivery contract.
-- caller-analysis: _start_job_replay_impl_20261015 :: start_job only.
-- caller-analysis: _complete_job_replay_impl_20261015 :: complete_job only.

SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF EXISTS (
    SELECT 1 FROM (VALUES
      ('public._start_job_replay_impl_20261015(uuid,uuid,text)', '31412ba33e4d6eebd145b7813878a655'),
      ('public.complete_job(uuid,jsonb,uuid,text)', 'cc89c587c8e71f1b48fe1e2c5effbc9a'),
      ('public._complete_job_replay_impl_20261015(uuid,jsonb,uuid,text)', '4341955eb2acd2815f83d0eb69ded6c1'),
      ('public.stage_offline_action(uuid,text,uuid,integer,timestamptz,jsonb,text,timestamptz)', '6459f1fc5389f2685fa1a675f6026248'),
      ('public.process_offline_action(uuid,text)', '0461eebf65f23ccc8fe3852375eb9c78'),
      ('public._enforce_job_live_on_open_booking()', '08a8fed5fb807e1763cf40886078fc4c'),
      ('public._field_work_is_office(uuid)', '5904b0c34bc4c0315c39702c20356482'),
      ('public.next_application_record_number()', '5364a8bb55fa9342d8f3c09c03de2ca7'),
      ('public.is_office()', '5303ea123e185f9571453d6bcac3a0e5')
    ) expected(signature, body_hash)
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(expected.signature)
    WHERE md5(replace(p.prosrc, chr(13), '')) IS DISTINCT FROM expected.body_hash
       OR NOT p.prosecdef OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
  ) OR has_column_privilege('authenticated', 'public.jobs', 'created_by', 'UPDATE')
    OR has_column_privilege('authenticated', 'public.quotes', 'salesman_id', 'UPDATE') THEN
    RAISE EXCEPTION 'Job routines or ownership permissions changed. Reconcile before applying #3711.';
  END IF;
END;
$preflight$;

-- Called only under existing definers. Start and Complete already hold the job lock.
-- Staging an offline receipt is preliminary. Processing checks again under the job lock.
CREATE FUNCTION public._job_staff_can_start_or_complete(p_job_id uuid, p_lock boolean)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_job record;
  v_role text;
BEGIN
  IF v_actor IS NULL THEN RETURN false; END IF;
  IF (public.is_office() OR public._field_work_is_office(v_actor)) IS NOT TRUE THEN RETURN false; END IF;

  SELECT created_by, quote_id, quote_section_id, customer_id INTO v_job
    FROM public.jobs WHERE id = p_job_id AND deleted_at IS NULL;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT role INTO v_role FROM public.profiles WHERE id = v_actor AND is_active;
  IF NOT FOUND THEN RETURN false; END IF;

  -- Mason, Dec 13: the seller owns a booking job, even when someone else scheduled it.
  -- Match the lock strength of the later reservation sync. Never take these
  -- locks while staging, which still has to wait for the online receipt.
  IF p_lock AND v_role = 'sales_rep' AND v_job.quote_id IS NOT NULL THEN
    PERFORM 1 FROM public.quotes WHERE id = v_job.quote_id AND salesman_id = v_actor FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    IF v_job.quote_section_id IS NOT NULL THEN
      PERFORM 1 FROM public.quote_sections WHERE id = v_job.quote_section_id FOR SHARE;
      IF NOT FOUND THEN RETURN false; END IF;
    END IF;
  END IF;
  IF p_lock THEN
    -- A role or page grant may have changed while waiting for this booking.
    PERFORM 1 FROM public.profiles WHERE id = v_actor AND is_active AND role = v_role FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
  END IF;
  IF v_role IN ('admin', 'office') THEN RETURN true; END IF;
  IF v_role <> 'sales_rep' OR public._field_work_is_office(v_actor) IS NOT TRUE THEN RETURN false; END IF;
  IF v_job.quote_id IS NULL THEN
    RETURN v_job.quote_section_id IS NULL AND v_job.created_by IS NOT DISTINCT FROM v_actor;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM public.quotes q
    LEFT JOIN public.quote_sections s ON s.id = v_job.quote_section_id AND s.quote_id = q.id
    WHERE q.id = v_job.quote_id AND q.customer_id = v_job.customer_id
      AND q.deleted_at IS NULL AND q.salesman_id = v_actor
      AND (v_job.quote_section_id IS NULL OR s.id IS NOT NULL)
  );
END;
$function$;
REVOKE ALL ON FUNCTION public._job_staff_can_start_or_complete(uuid, boolean) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public._start_job_replay_impl_20261015(p_job_id uuid, p_performed_by uuid, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = public, pg_temp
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
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Job not found: %', p_job_id;
  END IF;

  IF NOT (
    public._job_staff_can_start_or_complete(p_job_id, v_job.status = 'scheduled')
    OR public._is_job_applicator(p_job_id)  -- KI-73 part C: access ends when the job ends
    OR (is_applicator() AND public._is_dispatched_to_me(p_job_id))
  ) THEN
    RAISE EXCEPTION 'Not authorized to start this job';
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
    IF public.is_office() THEN RAISE EXCEPTION 'Not authorized to start this job'; END IF;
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

CREATE OR REPLACE FUNCTION public.complete_job(
  p_job_id uuid, p_applied_info jsonb, p_performed_by uuid,
  p_idempotency_key text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_fingerprint text;
  v_replay jsonb;
  v_result jsonb;
BEGIN
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED: complete_job requires p_idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF v_actor IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  IF p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'p_performed_by does not match authenticated user';
  END IF;
  v_fingerprint := public._replay_fingerprint_20261015(jsonb_build_object(
    'actor_id', v_actor, 'job_id', p_job_id, 'applied_info',
    -- The precondition is not part of the filed work. The offline copy retains its original fingerprint.
    CASE WHEN jsonb_typeof(p_applied_info) = 'object' THEN p_applied_info - 'expected_job_updated_at'
         ELSE p_applied_info END));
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

CREATE OR REPLACE FUNCTION public._complete_job_replay_impl_20261015(p_job_id uuid, p_applied_info jsonb, p_performed_by uuid, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = public, pg_temp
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

  SELECT j.*, c.farm_name AS customer_name
    INTO v_job
    FROM jobs j
    JOIN customers c ON c.id = j.customer_id
   WHERE j.id = p_job_id
   FOR UPDATE OF j;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Job not found: %', p_job_id;
  END IF;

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
        RAISE EXCEPTION 'FIELD_ACRES_TOO_LARGE: % acres sprayed is more than field % has (% acres). Check the number. Nothing was completed.',
          v_acres_txt::numeric, v_field_name, v_field_size USING ERRCODE = '22023';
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
  -- A job planned at 0 (blank) acres on every field is not a short spray: it completes and bills its plan, as today (Taha, 2026-12-07).
  IF v_acres_sum = 0 AND (v_confirm_acres OR (v_field_count > 0 AND v_planned > 0)) THEN
    RAISE EXCEPTION 'NOTHING_SPRAYED: every field on this job has 0 acres sprayed. Nothing was completed; cancel the job instead.' USING ERRCODE = 'P0001';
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

CREATE OR REPLACE FUNCTION public.stage_offline_action(p_client_action_id uuid, p_operation text, p_entity_id uuid, p_schema_version integer, p_client_created_at timestamp with time zone, p_payload jsonb, p_idempotency_key text DEFAULT NULL::text, p_entity_snapshot_at timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = public, pg_temp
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
    v_authorized := v_target_exists AND (
      v_actor_role IN ('admin', 'sales_rep')
      OR (v_actor_role = 'driver' AND v_assigned_driver IS NOT NULL AND v_assigned_driver = v_actor)
    );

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

    IF p_payload ? 'field_acres' AND p_payload->'field_acres' <> 'null'::jsonb THEN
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

    v_authorized := v_target_exists AND (v_actor_role <> 'office' OR EXISTS (
      SELECT 1 FROM public.jobs WHERE id = p_entity_id AND stock_path = 'at_completion' AND deleted_at IS NULL
    )) AND (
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
    );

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
    v_fingerprint := public._replay_fingerprint_20261015(jsonb_build_object(
      'actor_id', v_actor, 'job_id', p_entity_id, 'applied_info', p_payload));
    SELECT k.result INTO v_replay
      FROM public.idempotency_keys k
     WHERE k.idempotency_key = p_idempotency_key
       AND k.operation = 'complete_job'
       AND k.request_actor_id = v_actor
       AND k.request_fingerprint = v_fingerprint
       AND k.expires_at >= now()
       AND jsonb_typeof(k.result) = 'object'
       AND k.result->'success' = 'true'::jsonb
       AND k.result->>'job_id' = p_entity_id::text
       AND jsonb_typeof(k.result->'record_number') = 'string'
       AND (k.result->>'record_number') ~ '[[:alnum:]]';
  END IF;

  IF v_replay IS NOT NULL THEN
    v_initial_status := 'succeeded';
  ELSIF NOT v_target_exists THEN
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
    status, failure_code, failure_summary, needs_review_at, result, succeeded_at
  ) VALUES (
    p_client_action_id, v_actor, p_operation, p_entity_id, p_schema_version,
    p_client_created_at, p_entity_snapshot_at, v_canonical, p_idempotency_key,
    v_initial_status, v_failure_code, v_failure_summary,
    CASE WHEN v_initial_status = 'needs_review' THEN v_now ELSE NULL END,
    v_replay, CASE WHEN v_initial_status = 'succeeded' THEN v_now ELSE NULL END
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
      WHERE r.idempotency_key = p_idempotency_key
    ) THEN
      RAISE EXCEPTION 'IDEMPOTENCY_KEY_REUSE';
    END IF;
    RAISE EXCEPTION 'OFFLINE_STAGE_CONFLICT';
  END IF;

  IF v_existing.actor_id IS DISTINCT FROM v_actor
     OR v_existing.operation IS DISTINCT FROM p_operation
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

CREATE OR REPLACE FUNCTION public._enforce_job_live_on_open_booking()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = public, pg_temp
AS $function$
DECLARE
  v_section_quote_id uuid;
  v_quote record;
  v_hide boolean;
BEGIN
  -- Mason 2026-11-18 ("A"): a job's booking links are fixed once set, whatever its status, so a job cannot be
  -- cancelled, re-pointed and revived on another booking. Nothing in the app changes them; both FKs are NO ACTION.
  IF TG_OP = 'UPDATE' AND (OLD.quote_id IS NOT NULL OR OLD.quote_section_id IS NOT NULL)
     AND (NEW.quote_id IS DISTINCT FROM OLD.quote_id OR NEW.quote_section_id IS DISTINCT FROM OLD.quote_section_id) THEN
    RAISE EXCEPTION 'BOOKING_HAS_JOB: spray job % stays linked to the booking it was scheduled from. To move it, cancel it and schedule a new one.',
      NEW.job_number
      USING ERRCODE = 'P0001';
  END IF;
  -- PR-D1 (#1990 Sol 3; Mason 2026-11-19): a completed job holds its booking open until an admin clears it, and
  -- any sales rep may update any job (jobs_update), so a rep could block another rep's booking. Once a job is
  -- linked to a booking, only that booking's rep or an
  -- admin moves it out of a live status into completed (or invoiced, reachable from there only by an override).
  -- completed -> invoiced is billing: the job already holds the booking, so that move is not checked (Luna r1).
  -- Applicators get here only through complete_job, which already limits them to their own job, so only sales
  -- reps are checked; system sessions (no auth.uid()) stay exempt. Checked before the deleted/cancelled return, so
  -- completing and soft-deleting in one statement is refused too (attack F1).
  IF TG_OP = 'UPDATE' AND NEW.status IN ('completed', 'invoiced') AND OLD.status NOT IN ('completed', 'invoiced')
     AND (NEW.quote_id IS NOT NULL OR NEW.quote_section_id IS NOT NULL)
     AND auth.uid() IS NOT NULL AND NOT public.is_admin() AND public.is_sales_rep() THEN
    -- Both links are checked (Sol HIGH r1): a legacy row whose quote_id and section disagree is refused unless the
    -- caller is the rep of every booking it names. The bookings are locked first (Sol MED r2), so an owner change
    -- committed meanwhile is waited for, or at REPEATABLE READ fails to serialize, rather than read stale.
    PERFORM 1 FROM public.quotes q
    WHERE q.id IN (NEW.quote_id, (SELECT qs.quote_id FROM public.quote_sections qs WHERE qs.id = NEW.quote_section_id))
    ORDER BY q.id
    FOR SHARE;
    SELECT q.quote_number INTO v_quote
    FROM public.quotes q
    WHERE q.id IN (NEW.quote_id, (SELECT qs.quote_id FROM public.quote_sections qs WHERE qs.id = NEW.quote_section_id))
      -- Only the at-completion RPC uses the selling rep. Keep the existing batch and override rules.
      AND (CASE WHEN NEW.status = 'completed' AND OLD.stock_path = 'at_completion'
                  AND current_setting('crx.complete_job_rpc', true) = NEW.id::text
                THEN q.salesman_id ELSE q.created_by END) IS DISTINCT FROM auth.uid()
    ORDER BY q.quote_number
    LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'BOOKING_NOT_YOURS: spray job % comes from booking %, which is another rep''s, so only that rep or an admin can mark it %.',
        NEW.job_number, v_quote.quote_number, NEW.status
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  -- Sol HIGH r2, r3; Luna HIGH r9 (Taha 2026-11-20, "refuse all closed"): a booking can be deleted or closed once its
  -- job is completed; an override that reopens that job (completed or invoiced back to scheduled or in progress, and
  -- not deleted) must not leave live work on it. Same closed statuses the scheduler refuses.
  -- The bookings are locked first (in id order), so a delete or close running at the same time is waited for, and
  -- then refused because the job is live.
  IF TG_OP = 'UPDATE' AND OLD.status IN ('completed', 'invoiced') AND NEW.status IN ('scheduled', 'in_progress')
     AND NEW.deleted_at IS NULL AND (NEW.quote_id IS NOT NULL OR NEW.quote_section_id IS NOT NULL) THEN
    PERFORM 1 FROM public.quotes q
    WHERE q.id IN (NEW.quote_id, (SELECT qs.quote_id FROM public.quote_sections qs WHERE qs.id = NEW.quote_section_id))
    ORDER BY q.id
    FOR SHARE;
    SELECT q.quote_number, CASE WHEN q.deleted_at IS NOT NULL THEN 'deleted' ELSE q.status END AS state INTO v_quote
    FROM public.quotes q
    WHERE q.id IN (NEW.quote_id, (SELECT qs.quote_id FROM public.quote_sections qs WHERE qs.id = NEW.quote_section_id))
      AND (q.deleted_at IS NOT NULL
           OR q.status IN ('accepted', 'declined', 'expired', 'cancelled', 'closed_by_application', 'closed_short'))
    ORDER BY q.quote_number
    LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'BOOKING_CLOSED: booking % is %, so spray job % cannot be reopened.',
        v_quote.quote_number, v_quote.state, NEW.job_number
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF NEW.deleted_at IS NOT NULL OR NEW.status = 'cancelled' THEN
    RETURN NEW;
  END IF;
  -- Sol HIGH r5: this trigger runs before the jobs row policy, so for a signed-in caller who is neither admin
  -- nor sales rep (who cannot read bookings) every refusal below is replaced by the row policy's own refusal,
  -- revealing no booking number or status. The checks still run for them (fail closed).
  v_hide := auth.uid() IS NOT NULL AND NOT (public.is_admin() OR public.is_sales_rep());
  BEGIN
  -- A live job that stays live with the same links and customer needs no re-check; one first gaining a link does (Luna HIGH).
  IF TG_OP = 'UPDATE' AND OLD.deleted_at IS NULL AND OLD.status <> 'cancelled'
     AND NEW.quote_id IS NOT DISTINCT FROM OLD.quote_id AND NEW.quote_section_id IS NOT DISTINCT FROM OLD.quote_section_id
     AND NEW.customer_id IS NOT DISTINCT FROM OLD.customer_id THEN
    RETURN NEW;
  END IF;
  -- Sol HIGH r6: a job first becoming live on a booking (inserted, linked, un-cancelled or un-deleted) starts as
  -- scheduled, as the scheduler makes it, so any sales rep can cancel it; a rep cannot plant a job in a later
  -- status that holds another rep's booking open. Admins (who restore jobs) and system sessions are exempt.
  IF (NEW.quote_id IS NOT NULL OR NEW.quote_section_id IS NOT NULL) AND NEW.status <> 'scheduled'
     AND (TG_OP = 'INSERT' OR OLD.deleted_at IS NOT NULL OR OLD.status = 'cancelled'
          OR (OLD.quote_id IS NULL AND OLD.quote_section_id IS NULL))
     AND auth.uid() IS NOT NULL AND NOT public.is_admin() THEN
    RAISE EXCEPTION 'JOB_NEEDS_BOOKING: spray job % must start as scheduled to be linked to a booking. Schedule it from the booking.',
      NEW.job_number
      USING ERRCODE = 'P0001';
  END IF;
  IF NEW.quote_id IS NOT NULL THEN
    SELECT q.quote_number, q.status, q.customer_id, q.deleted_at INTO v_quote FROM public.quotes q WHERE q.id = NEW.quote_id FOR SHARE;
    -- Sol MED r6: a booking not visible yet (a concurrent insert) or soft-deleted cannot take a live job.
    IF NOT FOUND THEN
      RAISE EXCEPTION 'JOB_NEEDS_BOOKING: spray job % names a booking that does not exist.', NEW.job_number
        USING ERRCODE = 'P0001';
    END IF;
    IF v_quote.deleted_at IS NOT NULL THEN
      RAISE EXCEPTION 'BOOKING_CLOSED: booking % is deleted, so a spray job cannot be scheduled from it.',
        v_quote.quote_number
        USING ERRCODE = 'P0001';
    END IF;
    IF v_quote.status IN ('accepted', 'declined', 'expired', 'cancelled', 'closed_by_application', 'closed_short') THEN
      RAISE EXCEPTION 'BOOKING_CLOSED: booking % is %, so a spray job cannot be scheduled from it.',
        v_quote.quote_number, v_quote.status
        USING ERRCODE = 'P0001';
    END IF;
    -- Sol HIGH r5: a live job is for its booking's customer, as the scheduler always sets it, so another
    -- customer's job cannot hold someone else's booking open.
    IF NEW.customer_id IS DISTINCT FROM v_quote.customer_id THEN
      RAISE EXCEPTION 'JOB_NEEDS_BOOKING: spray job % is for a different customer than booking %.',
        NEW.job_number, v_quote.quote_number
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  -- Mason 2026-11-18 ("Require both"): a job made from a section also names that section's booking, as the
  -- scheduler always does. The section row is checked under a lock taken after the booking's (the order
  -- save_quote locks in), so a section moving at the same moment is waited for, then refused (Luna HIGH).
  IF NEW.quote_section_id IS NOT NULL THEN
    SELECT qs.quote_id INTO v_section_quote_id FROM public.quote_sections qs WHERE qs.id = NEW.quote_section_id;
    PERFORM 1 FROM public.quote_sections qs
    WHERE qs.id = NEW.quote_section_id AND qs.quote_id = NEW.quote_id
    FOR SHARE;
    IF NOT FOUND THEN
      IF NEW.quote_id IS NOT NULL AND v_section_quote_id IS NOT DISTINCT FROM NEW.quote_id THEN
        RAISE EXCEPTION 'BOOKING_CLOSED: the booking section changed while this spray job was being scheduled. Try again.'
          USING ERRCODE = 'P0001';
      END IF;
      RAISE EXCEPTION 'JOB_NEEDS_BOOKING: spray job % comes from a booking section, so it must also name that section''s booking.',
        NEW.job_number
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  EXCEPTION WHEN raise_exception THEN
    IF v_hide THEN
      RAISE EXCEPTION 'new row violates row-level security policy for table "jobs"' USING ERRCODE = '42501';
    END IF;
    RAISE;
  END;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public._enforce_job_live_on_open_booking() FROM PUBLIC, anon, authenticated, service_role;

-- caller-analysis: next_application_record_number :: private to trusted callers. Office only during job completion.
CREATE OR REPLACE FUNCTION public.next_application_record_number()
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_actor uuid;
  v_year text;
  v_max_num int;
  v_next text;
BEGIN
  v_actor := auth.uid();
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
     WHERE id = v_actor
       AND is_active = true
       AND (role IN ('admin', 'sales_rep', 'applicator')
            OR (role = 'office' AND nullif(current_setting('crx.complete_job_rpc', true), '') IS NOT NULL))
  ) THEN RAISE EXCEPTION 'INSUFFICIENT_ROLE'; END IF;

  v_year := extract(year FROM (now() AT TIME ZONE 'America/Chicago')::date)::text;
  PERFORM pg_advisory_xact_lock(hashtext('next_application_record_number'));
  SELECT COALESCE(
    MAX(
      CASE
        WHEN record_number ~ ('^APP-' || v_year || '-\d+$')
        THEN CAST(split_part(record_number, '-', 3) AS int)
        ELSE 0
      END
    ),
    0
  )
  INTO v_max_num
  -- Retired numbers count too: an undone filing's number is never reused.
  FROM (SELECT ar.record_number FROM public.application_records ar
        UNION ALL
        SELECT rn.record_number FROM public.application_record_numbers_retired rn) n;
  -- At least four digits; lpad alone would cut 10000 down to 1000 (Sol r8).
  v_next := 'APP-' || v_year || '-' || lpad((v_max_num + 1)::text, greatest(4, length((v_max_num + 1)::text)), '0');
  RETURN v_next;
END;
$fn$;
REVOKE ALL ON FUNCTION public.next_application_record_number() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.next_application_record_number() TO service_role;

-- 20260714203709. Only the job path and its refusal message change.
CREATE OR REPLACE FUNCTION public.process_offline_action(
  p_client_action_id uuid,
  p_idempotency_key text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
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


REVOKE ALL ON FUNCTION public.process_offline_action(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.process_offline_action(uuid, text)
  TO authenticated, service_role;
