-- #3271: return the version alongside the shown acres and reject stale online phone completion.
-- Old app requests remain valid without the optional expected_job_updated_at precondition.
-- Existing dispatch visibility, completion grants, and offline receipt and retry rules are preserved.
-- caller-analysis: get_dispatched_list :: same dispatch/FieldView callers; additive JSON field only.
-- caller-analysis: complete_job :: same signature and receipts; excludes only the optional precondition from the fingerprint.
-- caller-analysis: _complete_job_replay_impl_20261015 :: internal; only the complete_job wrapper is API-executable.
-- caller-analysis: _dispatch_job_locations_replay_impl_20261015 :: same public dispatch routes; advances job version on an assignment change.
-- caller-analysis: _undispatch_job_locations_replay_impl_20261015 :: same public removal route; advances job version on a removal.
-- Recovery: revert the phone change first, then restore the prior function definitions and job timestamp trigger in a reviewed forward migration.

SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM (VALUES
        ('public.get_dispatched_list(uuid,uuid)', '4aa483b79727c0cafd883ba8ec73fb4b'),
        ('public.complete_job(uuid,jsonb,uuid,text)', '67d2097296ec0be89b809a921abc141b'),
        ('public._complete_job_replay_impl_20261015(uuid,jsonb,uuid,text)', 'c8e0d353ffcae81edf647ee226a4d525'),
        ('public._dispatch_job_locations_replay_impl_20261015(jsonb,uuid,text,boolean)', '0cea17840a2d04c414fa0acf136da817'),
        ('public._undispatch_job_locations_replay_impl_20261015(uuid[],uuid,text)', 'e16d9f0119e83b33b2550de73c48b094')
      ) expected(signature, body_hash)
      LEFT JOIN pg_proc p ON p.oid = to_regprocedure(expected.signature)
     WHERE md5(replace(p.prosrc, chr(13), '')) IS DISTINCT FROM expected.body_hash
  ) THEN
    RAISE EXCEPTION 'Reviewed dispatch or completion function body changed; reconcile before applying #3271.';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgrelid = 'public.jobs'::regclass
       AND tgname = 'set_jobs_updated_at'
       AND tgfoid = 'public.update_updated_at()'::regprocedure
       AND tgtype = 19
       AND tgenabled = 'O'
       AND tgattr::text = ''
       AND tgqual IS NULL
  ) THEN
    RAISE EXCEPTION 'Reviewed job timestamp trigger changed; reconcile before applying #3271.';
  END IF;
END;
$preflight$;

CREATE OR REPLACE FUNCTION public.get_dispatched_list(p_applicator_id uuid DEFAULT NULL::uuid, p_crew_id uuid DEFAULT NULL::uuid)
 RETURNS SETOF jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT jsonb_build_object(
    'dispatch_id',     d.id,
    'job_field_id',    d.job_field_id,
    'job_id',          d.job_id,
    'job_number',      j.job_number,
    'job_status',      j.status,
    -- U12 addition: the job's scheduled date, so the FieldView card shows it
    -- and can sort Today-first / group a Done section without an extra fetch.
    'job_date',        j.job_date,
    'job_updated_at',  CASE WHEN (is_admin() OR is_sales_rep() OR is_applicator()) THEN j.updated_at ELSE NULL END,
    -- U12 addition (Codex R1 P1): the underlying fields.id, so the FieldView
    -- completion form can send per-field applied acres keyed by the REAL field id
    -- (job_field_id is the join-row id — application_record_fields.field_id
    -- references fields.id, so the client needs this to build 'field_acres').
    -- Gated to the same role set as field_name (RLS R2 M3): the only consumer
    -- (the completion form) requires is_applicator() anyway, and a dispatched
    -- non-applicator crew member shouldn't get a dereferenceable fields.id when
    -- field_name is deliberately withheld from them.
    'field_id',        CASE WHEN (is_admin() OR is_sales_rep() OR is_applicator())
                            THEN jf.field_id ELSE NULL END,
    'dispatch_status', d.dispatch_status,
    'dispatched_at',   d.dispatched_at,
    'assignee_kind',   CASE WHEN d.applicator_id IS NOT NULL THEN 'applicator' ELSE 'crew' END,
    'applicator_id',   d.applicator_id,
    'crew_id',         d.crew_id,
    -- assignee NAME resolved server-side. field_name gated to the fields_select roles
    -- (admin/sales_rep/applicator) so a dispatched crew member whose role is not
    -- applicator never receives a field name they couldn't read under RLS (null ->
    -- the client falls back to 'Field'). Customer name gated likewise.
    'assignee_name',   CASE WHEN d.applicator_id IS NOT NULL
                            THEN (SELECT p.full_name FROM profiles p WHERE p.id = d.applicator_id)
                            ELSE (SELECT g.name FROM ground_crews g WHERE g.id = d.crew_id) END,
    'field_name',      CASE WHEN (is_admin() OR is_sales_rep() OR is_applicator())
                            THEN (SELECT f.field_name FROM fields f WHERE f.id = jf.field_id)
                            ELSE NULL END,
    'customer_name',   CASE WHEN (
                              is_admin()
                              OR is_sales_rep()  -- any customer since 20261013220000 (Mason, 2026-10-13)
                              OR (is_applicator() AND EXISTS (
                                    SELECT 1 FROM public.jobs j2
                                     WHERE j2.customer_id = c.id
                                       AND public._is_job_applicator(j2.id)  -- KI-73 part C: access ends when the job ends
                                       AND j2.job_date >= ((now() AT TIME ZONE 'America/Chicago')::date - interval '7 days')))
                              OR EXISTS (
                                    SELECT 1 FROM public.jobs j3
                                     WHERE j3.customer_id = c.id
                                       AND public._is_dispatched_to_me(j3.id))
                            ) THEN c.farm_name ELSE NULL END,
    'location_acres',  jf.acres_to_treat,
    'job_applied_acres', j.applied_acres,
    'job_total_acres',   j.total_acres
  )
    FROM public.job_location_dispatches d
    JOIN public.jobs j        ON j.id = d.job_id AND j.deleted_at IS NULL AND j.status <> 'cancelled'  -- KI-73 part C
                             AND (is_admin() OR is_sales_rep() OR j.status IN ('scheduled', 'in_progress') OR j.completed_at >= now() - interval '7 days')  -- KI-73 part C: for field callers, a finished job's dispatch ends 7 days after the job (office staff still see a row left open)
    JOIN public.job_fields jf ON jf.id = d.job_field_id
    JOIN public.customers c   ON c.id = j.customer_id
   WHERE (
       d.dispatch_status = 'dispatched'
       -- A1: also return RECENTLY-completed dispatch rows (the job-terminal trigger
       -- flips rows to 'completed' when the job completes) so a just-finished job
       -- moves to the FieldView "Done" section instead of vanishing. 7-day window
       -- bounds the tail; 'cancelled' rows stay EXCLUDED — an undispatched
       -- applicator must not keep seeing the job (undispatch_job_locations also
       -- writes 'cancelled').
       OR (d.dispatch_status = 'completed' AND d.updated_at >= now() - interval '7 days')
     )
     AND (p_applicator_id IS NULL OR d.applicator_id = p_applicator_id)
     AND (p_crew_id IS NULL OR d.crew_id = p_crew_id)
     -- VISIBILITY GATE — mirrors job_location_dispatches_select, with ONE deliberate
     -- A1 relaxation: the table policy's assignee/crew branches require
     -- dispatch_status='dispatched', but this gate intentionally does NOT — otherwise
     -- a per-location assignee's just-completed rows would never reach their Done
     -- section (the whole point of the 7-day completed tail). The rows are still
     -- bounded to the caller's OWN dispatches (or their active crew's) — data they
     -- could already read while the row was 'dispatched'. is_admin()/is_sales_rep()/
     -- is_applicator() each re-check profiles.is_active internally, BUT the bare
     -- `applicator_id = auth.uid()` and crew-member branches must ALSO re-check is_active
     -- — this is a SECURITY DEFINER read that bypasses RLS, so without the re-check a
     -- DEACTIVATED user with a still-valid token would keep seeing their dispatch rows
     -- (the #36 policy includes this active-profile guard for exactly this reason —
     -- Codex #37 P1).
     AND (
       is_admin()
       OR is_sales_rep()
       OR public._is_job_applicator(j.id)  -- KI-73 part C: access ends when the job ends
       OR (
         d.applicator_id = (select auth.uid())
         AND EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = (select auth.uid()) AND p.is_active)
       )
       OR (
         d.crew_id IS NOT NULL
         AND EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = (select auth.uid()) AND p.is_active)
         AND EXISTS (
           SELECT 1 FROM public.ground_crew_members gcm
             JOIN public.ground_crews gc ON gc.id = gcm.crew_id
            WHERE gcm.crew_id = d.crew_id
              AND gcm.profile_id = (select auth.uid())
              AND gcm.is_active
              AND gc.is_active
         )
       )
     )
   -- d.id is the UNIQUE tiebreaker that makes this a TOTAL order — without it two
   -- same-job/same-transaction rows (equal dispatched_at) can be skipped/duplicated
   -- across a .range() page boundary (Codex #37 follow-up LOW).
   ORDER BY j.job_number, d.dispatched_at DESC, d.id;
$function$;
REVOKE ALL ON FUNCTION public.get_dispatched_list(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_dispatched_list(uuid, uuid) TO authenticated, service_role;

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
    IF NOT (public.is_admin() OR public.is_sales_rep() OR public.is_applicator()) THEN
      RAISE EXCEPTION 'Not authorized to complete this job';
    END IF;
    PERFORM 1 FROM public.jobs j WHERE j.id = p_job_id FOR NO KEY UPDATE;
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
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor          uuid := auth.uid();
  v_existing       jsonb;
  v_job            record;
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

  -- U12: widened with an OR branch — but NARROWER than start_job's (Codex R1 P1,
  -- tightened again R2 P1): complete_job stamps application records + acres for
  -- EVERY field and deducts inventory for EVERY chemical on the job, so a
  -- location-only dispatchee may complete it ONLY when BOTH hold:
  --   (1) EVERY job_fields row on the job is covered by an ACTIVE dispatch owned
  --       by the caller (directly, or via active membership in the dispatched
  --       crew) — an undispatched field means someone's work isn't even assigned
  --       yet, so the whole-job close stays with the office / whole-job assignee;
  --   (2) no OTHER party holds an ACTIVE dispatch anywhere on the job.
  -- On any split/partial-dispatch job this branch stays closed — admin/sales_rep
  -- or jobs.applicator_id complete those, exactly as before this migration.
  -- Still a strict superset of live behavior.
  IF NOT (
    is_admin() OR is_sales_rep()
    -- NULL-SAFE (U12 live-verify finding): when jobs.applicator_id IS NULL this
    -- comparison yielded NULL, and IF NOT (NULL) skips the RAISE — any active
    -- applicator could start/complete a NULL-applicator job. Wrap it so the
    -- branch is FALSE, not NULL, and authorization falls through to the
    -- dispatch-based branch (which is already null-safe).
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
    v_job.vehicle_id, v_weather, v_job.notes, v_job.season,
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
  IF v_field_count > 0 AND v_acres_sum = 0 AND v_planned > 0 THEN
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
          'Job ' || v_job.job_number || ' completed by an applicator — automatic draft '
            || 'invoice skipped (auto-draft only runs for office completions). '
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

-- A dispatch can start before an office save and acquire the job lock after it.
-- Keep the job version moving forward in lock order, including updates in one transaction.
CREATE FUNCTION public._advance_job_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  NEW.updated_at := greatest(now(), OLD.updated_at + interval '1 microsecond');
  RETURN NEW;
END;
$function$;

ALTER FUNCTION public._advance_job_updated_at() OWNER TO postgres;
REVOKE ALL ON FUNCTION public._advance_job_updated_at() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE TRIGGER set_jobs_updated_at
BEFORE UPDATE ON public.jobs
FOR EACH ROW EXECUTE FUNCTION public._advance_job_updated_at();

CREATE OR REPLACE FUNCTION public._dispatch_job_locations_replay_impl_20261015(p_assignments jsonb, p_performed_by uuid DEFAULT NULL::uuid, p_idempotency_key text DEFAULT NULL::text, p_license_override boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor        uuid;
  v_role         text;
  v_existing     jsonb;
  v_assignment   jsonb;
  v_job_field    uuid;
  v_applicator   uuid;
  v_crew         uuid;
  v_job_id       uuid;
  v_job_status   text;
  v_assignment_changed boolean;
  v_has_licenses boolean;
  v_latest_expiry date;
  v_count        int := 0;
  v_override_used int := 0;   -- # of expired-license applicators dispatched via override
  v_this_override boolean := false;  -- did THIS location use the license override?
  v_job_cust     uuid;
  v_assignee_label text;
  v_field_label  text;
  v_result       jsonb;
BEGIN
  -- actor / strict-actor / role gate (mirrors jobs_update RLS)
  v_actor := auth.uid();
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'ACTOR_MISMATCH';
  END IF;

  SELECT role INTO v_role FROM profiles WHERE id = v_actor AND is_active = true;
  IF v_role IS NULL OR v_role NOT IN ('admin', 'sales_rep') THEN
    RAISE EXCEPTION 'INSUFFICIENT_ROLE: admin or sales_rep required';
  END IF;
  -- The license-override hatch is admin-only (mirrors assign_job_applicator).
  IF p_license_override AND v_role <> 'admin' THEN
    RAISE EXCEPTION 'OVERRIDE_REQUIRES_ADMIN';
  END IF;

  -- idempotency: return the cached result if this key already ran for THIS op.
  IF p_idempotency_key IS NOT NULL THEN
    v_existing := check_idempotency(p_idempotency_key, 'dispatch_job_locations');
    IF v_existing IS NOT NULL THEN RETURN v_existing; END IF;
  END IF;

  IF p_assignments IS NULL OR jsonb_typeof(p_assignments) <> 'array' THEN
    RAISE EXCEPTION 'INVALID_PAYLOAD: p_assignments must be a JSON array';
  END IF;
  IF jsonb_array_length(p_assignments) = 0 THEN
    RAISE EXCEPTION 'NO_ASSIGNMENTS: at least one assignment required';
  END IF;

  -- Reject a payload that lists the same location twice: each job_field_id maps to
  -- exactly ONE current dispatch, so a duplicate would upsert the same row twice and
  -- over-count the {dispatched} total + write a duplicate activity row (Codex
  -- re-review-9 P3). The wizard already de-dups via a selection Set; this guards a
  -- direct RPC caller.
  IF (SELECT count(*) FROM jsonb_array_elements(p_assignments) e) <>
     (SELECT count(DISTINCT nullif(e->>'job_field_id','')) FROM jsonb_array_elements(p_assignments) e) THEN
    RAISE EXCEPTION 'DUPLICATE_LOCATION: each job_field_id may appear at most once per dispatch';
  END IF;

  FOR v_assignment IN SELECT * FROM jsonb_array_elements(p_assignments)
  LOOP
    v_job_field  := nullif(v_assignment->>'job_field_id', '')::uuid;
    v_applicator := nullif(v_assignment->>'applicator_id', '')::uuid;
    v_crew       := nullif(v_assignment->>'crew_id', '')::uuid;

    IF v_job_field IS NULL THEN
      RAISE EXCEPTION 'INVALID_ASSIGNMENT: job_field_id is required';
    END IF;

    -- EXACTLY ONE assignee.
    IF (v_applicator IS NOT NULL) = (v_crew IS NOT NULL) THEN
      RAISE EXCEPTION 'ONE_ASSIGNEE_REQUIRED: each location needs exactly one of applicator_id / crew_id (job_field %)', v_job_field;
    END IF;

    -- Derive the real job for this location (never trust a client job_id).
    SELECT jf.job_id INTO v_job_id FROM job_fields jf WHERE jf.id = v_job_field;
    IF v_job_id IS NULL THEN
      RAISE EXCEPTION 'LOCATION_NOT_FOUND: job_field % does not exist', v_job_field;
    END IF;

    -- Only dispatch locations of a DISPATCHABLE job: a LIVE (not soft-deleted)
    -- job in scheduled/in_progress. This RPC is SECURITY DEFINER and bypasses RLS,
    -- so it must enforce deleted_at IS NULL itself — the board filters deleted_at,
    -- but a direct caller would otherwise dispatch a soft-deleted job (Codex #36 P2).
    -- FOR UPDATE locks the job row so a concurrent complete/cancel can't slip the
    -- job into a non-dispatchable status between this check and the upsert — the
    -- status-transition enforcer takes the same row lock, so they serialize and we
    -- never leave a dispatch row on a job that just became completed/cancelled
    -- (Codex re-review-8 P2 TOCTOU).
    SELECT status INTO v_job_status FROM jobs WHERE id = v_job_id AND deleted_at IS NULL FOR UPDATE;
    IF v_job_status IS NULL THEN
      RAISE EXCEPTION 'JOB_NOT_FOUND: job % missing or deleted', v_job_id;
    END IF;
    IF v_job_status NOT IN ('scheduled', 'in_progress') THEN
      RAISE EXCEPTION 'JOB_NOT_DISPATCHABLE: job % is % (must be scheduled or in_progress)', v_job_id, v_job_status;
    END IF;

    -- Validate the assignee.
    IF v_applicator IS NOT NULL THEN
      PERFORM 1 FROM profiles
        WHERE id = v_applicator AND is_active = true AND role = 'applicator';
      IF NOT FOUND THEN
        RAISE EXCEPTION 'INVALID_APPLICATOR: % is not an active applicator', v_applicator;
      END IF;

      -- LICENSE GATE (Codex re-review P1): dispatching a location to an applicator
      -- whose tracked active licenses are ALL expired is blocked, mirroring the
      -- enforce_applicator_license trigger that guards jobs.applicator_id (this RPC
      -- writes the new table, never jobs, so that trigger does NOT fire — replicate
      -- it here). No license on file = allowed (gate only applies once licenses are
      -- tracked). p_license_override is the admin-only hatch (checked above) and any
      -- ACTUAL override (expired license dispatched anyway) is logged below (P2).
      SELECT count(*) > 0, max(expiry_date)
        INTO v_has_licenses, v_latest_expiry
        FROM applicator_licenses
       WHERE profile_id = v_applicator
         AND is_active = true;
      v_this_override := false;
      IF v_has_licenses AND v_latest_expiry < (now() AT TIME ZONE 'America/Chicago')::date THEN
        IF NOT p_license_override THEN
          RAISE EXCEPTION 'LICENSE_EXPIRED: applicator % license expired %', v_applicator, v_latest_expiry;
        END IF;
        v_this_override := true;          -- override actually exercised on this loc
        v_override_used := v_override_used + 1;
      END IF;
    ELSE
      v_this_override := false;
      PERFORM 1 FROM ground_crews WHERE id = v_crew AND is_active = true;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'INVALID_CREW: % is not an active crew', v_crew;
      END IF;
    END IF;

    -- The job lock also serializes writers of this location's dispatch.
    v_assignment_changed := NOT EXISTS (
      SELECT 1 FROM job_location_dispatches d
       WHERE d.job_field_id = v_job_field
         AND d.dispatch_status = 'dispatched'
         AND d.applicator_id IS NOT DISTINCT FROM v_applicator
         AND d.crew_id IS NOT DISTINCT FROM v_crew
    );

    -- UPSERT: one current dispatch per location; re-dispatch replaces assignee.
    INSERT INTO job_location_dispatches
      (job_field_id, job_id, applicator_id, crew_id, dispatched_at, dispatch_status, dispatched_by)
    VALUES
      (v_job_field, v_job_id, v_applicator, v_crew, now(), 'dispatched', v_actor)
    ON CONFLICT (job_field_id) DO UPDATE
      SET applicator_id   = EXCLUDED.applicator_id,
          crew_id         = EXCLUDED.crew_id,
          job_id          = EXCLUDED.job_id,
          dispatched_at   = now(),
          dispatch_status = 'dispatched',
          dispatched_by   = v_actor;

    IF v_assignment_changed THEN
      UPDATE jobs SET updated_at = now() WHERE id = v_job_id;
    END IF;

    -- ACTIVITY LOG (Codex re-review-5 P2): every location dispatch lands on the
    -- job/customer timeline (the replaced assign_job_applicator flow logged each
    -- assignment; keep that audit trail). One row per location, with the assignee
    -- name, the field, and an override note when applicable.
    SELECT customer_id INTO v_job_cust FROM jobs WHERE id = v_job_id;
    IF v_applicator IS NOT NULL THEN
      SELECT full_name INTO v_assignee_label FROM profiles WHERE id = v_applicator;
      v_assignee_label := 'applicator ' || coalesce(v_assignee_label, v_applicator::text);
    ELSE
      SELECT name INTO v_assignee_label FROM ground_crews WHERE id = v_crew;
      v_assignee_label := 'crew ' || coalesce(v_assignee_label, v_crew::text);
    END IF;
    SELECT f.field_name INTO v_field_label
      FROM job_fields jf JOIN fields f ON f.id = jf.field_id WHERE jf.id = v_job_field;
    INSERT INTO activity_feed (event_type, description, performed_by, related_entity_type, related_entity_id, customer_id)
    VALUES (
      'job_location_dispatched',
      'Location ' || coalesce(v_field_label, '') || ' dispatched to ' || v_assignee_label
        || CASE WHEN v_this_override
                THEN ' with EXPIRED license (' || v_latest_expiry || ') — admin license override'
                ELSE '' END,
      v_actor, 'job', v_job_id, v_job_cust
    );

    v_count := v_count + 1;
  END LOOP;

  v_result := jsonb_build_object('dispatched', v_count, 'license_overrides', v_override_used);

  IF p_idempotency_key IS NOT NULL THEN
    PERFORM save_idempotency(p_idempotency_key, 'dispatch_job_locations', v_result);
  END IF;

  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public._undispatch_job_locations_replay_impl_20261015(
  p_job_field_ids   uuid[],
  p_performed_by    uuid DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor      uuid;
  v_role       text;
  v_existing   jsonb;
  v_count      int := 0;
  v_row        record;
  v_assignee   text;
  v_field      text;
  v_result     jsonb;
  v_dispatchable_jobs uuid[];  -- the locked, dispatchable parent jobs (TOCTOU guard)
BEGIN
  -- actor / strict-actor / role gate (mirrors dispatch_job_locations).
  v_actor := auth.uid();
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'ACTOR_MISMATCH';
  END IF;

  SELECT role INTO v_role FROM profiles WHERE id = v_actor AND is_active = true;
  IF v_role IS NULL OR v_role NOT IN ('admin', 'sales_rep') THEN
    RAISE EXCEPTION 'INSUFFICIENT_ROLE: admin or sales_rep required';
  END IF;

  -- idempotency: return the cached result if this key already ran for THIS op.
  IF p_idempotency_key IS NOT NULL THEN
    v_existing := check_idempotency(p_idempotency_key, 'undispatch_job_locations');
    IF v_existing IS NOT NULL THEN RETURN v_existing; END IF;
  END IF;

  IF p_job_field_ids IS NULL OR array_length(p_job_field_ids, 1) IS NULL THEN
    RAISE EXCEPTION 'NO_LOCATIONS: at least one job_field_id required';
  END IF;

  -- LOCK the distinct DISPATCHABLE parent jobs of the target locations BEFORE touching
  -- their dispatch rows. A bare EXISTS on jobs only reads a snapshot, so a concurrent
  -- complete/cancel of the same job could slip its status out of scheduled/in_progress
  -- between the check and the UPDATE — cancelling a dispatch on a now-finished job
  -- (TOCTOU). The status-transition enforcer takes a FOR UPDATE row lock on the job, so
  -- locking the same rows here serializes against it: any in-flight transition either
  -- already committed (and we skip a non-dispatchable job) or waits behind us (and sees
  -- our cancel). Mirrors dispatch_job_locations's FOR UPDATE guard (Codex #37 final-2 P2).
  -- We lock each job individually in a deterministic (id-ordered) loop — FOR UPDATE cannot
  -- be combined with array_agg in one statement — collecting the dispatchable ids; the
  -- id ORDER avoids deadlocks with a concurrent dispatch over an overlapping job set.
  v_dispatchable_jobs := '{}';
  FOR v_row IN
    SELECT j.id
      FROM jobs j
     WHERE j.deleted_at IS NULL
       AND j.status IN ('scheduled', 'in_progress')
       AND j.id IN (
         SELECT DISTINCT d.job_id
           FROM job_location_dispatches d
          WHERE d.job_field_id = ANY(p_job_field_ids)
            AND d.dispatch_status = 'dispatched'
       )
     ORDER BY j.id
     FOR UPDATE
  LOOP
    v_dispatchable_jobs := array_append(v_dispatchable_jobs, v_row.id);
  END LOOP;

  -- Cancel each CURRENT ('dispatched') dispatch for the given locations whose parent job
  -- is in the LOCKED dispatchable set. A location whose job is not dispatchable (or got
  -- finished by a transaction that beat our lock) matches nothing and is silently skipped
  -- (reflected in the undispatched count), consistent with the no-op semantics. This RPC
  -- is SECURITY DEFINER and bypasses RLS, so this lifecycle gate is the real write
  -- boundary (the UI hiding the controls is not enough). RETURNING drives the per-row
  -- activity log + the accurate undispatched count.
  FOR v_row IN
    UPDATE job_location_dispatches d
       SET dispatch_status = 'cancelled',
           updated_at = now()
     WHERE d.job_field_id = ANY(p_job_field_ids)
       AND d.dispatch_status = 'dispatched'
       AND d.job_id = ANY(v_dispatchable_jobs)
     RETURNING d.job_id, d.job_field_id, d.applicator_id, d.crew_id
  LOOP
    UPDATE jobs SET updated_at = now() WHERE id = v_row.job_id;

    -- Resolve the assignee + field label for the audit row.
    IF v_row.applicator_id IS NOT NULL THEN
      SELECT full_name INTO v_assignee FROM profiles WHERE id = v_row.applicator_id;
      v_assignee := 'applicator ' || coalesce(v_assignee, v_row.applicator_id::text);
    ELSE
      SELECT name INTO v_assignee FROM ground_crews WHERE id = v_row.crew_id;
      v_assignee := 'crew ' || coalesce(v_assignee, v_row.crew_id::text);
    END IF;
    SELECT f.field_name INTO v_field
      FROM job_fields jf JOIN fields f ON f.id = jf.field_id WHERE jf.id = v_row.job_field_id;

    INSERT INTO activity_feed (event_type, description, performed_by, related_entity_type, related_entity_id, customer_id)
    SELECT
      'job_location_undispatched',
      'Location ' || coalesce(v_field, '') || ' undispatched from ' || v_assignee,
      v_actor, 'job', v_row.job_id, j.customer_id
    FROM jobs j WHERE j.id = v_row.job_id;

    v_count := v_count + 1;
  END LOOP;

  v_result := jsonb_build_object('undispatched', v_count);

  IF p_idempotency_key IS NOT NULL THEN
    PERFORM save_idempotency(p_idempotency_key, 'undispatch_job_locations', v_result);
  END IF;

  RETURN v_result;
END;
$$;
