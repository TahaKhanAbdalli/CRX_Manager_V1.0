-- ============================================================================
-- 20270430120000_quote_first_send_check
-- KI-193 (#2182): a never-sent draft is checked before its first version is frozen (Taha 2026-12-11).
-- STATUS: NOT APPLIED. Main restamps at merge time.
-- ============================================================================
-- WHY: create_quote_version freezes whatever the quote rows hold. A duplicated quote (duplicate_quote) keeps the
--   old quote's prices; a template draft (create_quote_from_template) has rates but no acres. Emailed without the
--   save that reprices a never-sent draft (save_quote: a draft with no version follows today's tier price, Mason
--   2026-10-14) and without the screen's line checks, it went out at the old price or at $0.00, and conversion then
--   treated that as the sent price. docs/manual/KNOWN_ISSUES.md KI-193.
--
-- WHAT: trigger a_quote_first_send_ready_20270430120000, BEFORE INSERT on quote_versions, first version of a quote
--   only (no earlier version: the moment save_quote's price lock starts). It reads the version's own snapshot (the
--   exact lines being frozen) and refuses with QUOTE_FIRST_SEND_NOT_READY, naming the first line in document order:
--     - a units line with no quantity;
--     - a rate line with neither rate nor acres, a rate but no unit, a rate but no acres, or acres but no rate
--       (the screen's Save checks, now also for any other client);
--     - a line with no manual price whose price is not today's tier price for the quote's tier (save_quote's
--       expression): the draft was never saved at today's prices, so it must be saved first.
--   A manual price (price_override) is the rep's own and is kept. The app saves a never-sent draft before its
--   first send, so this only refuses what skipped that save.
--   create_quote_version is the only writer of quote_versions (20260813080000); the preflight pins its body, which
--   builds the snapshot read here.
--
-- NOT CHANGED: create_quote_version, save_quote, duplicate_quote, create_quote_from_template, prices, a re-send of a
--   quote that already has a version (its prices are locked), B7's rollover Send check (a trigger on quotes).
--
-- ROLLBACK: scripts/smoke/quote-first-send-check-reverse.sql (one transaction) drops the trigger, its function and
--   quote_is_rollover_draft.
-- ============================================================================

SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE quote_first_send_check_20270430120000_tx ON COMMIT DROP AS
SELECT pg_current_xact_id()::text AS transaction_id;

DO $preflight$
BEGIN
  IF to_regclass('pg_temp.quote_first_send_check_20270430120000_tx') IS NULL THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_PREFLIGHT: apply this file as one transaction';
  END IF;
  IF (SELECT transaction_id FROM pg_temp.quote_first_send_check_20270430120000_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_PREFLIGHT: apply this file as one transaction';
  END IF;
  IF to_regprocedure('public._quote_first_send_ready_20270430120000()') IS NOT NULL
     OR to_regprocedure('public.quote_is_rollover_draft(uuid)') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'a_quote_first_send_ready_20270430120000') THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_PREFLIGHT: already applied';
  END IF;
  -- The snapshot this trigger reads is built by the one function that inserts versions: pin it.
  IF (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
        AND p.prosrc ~* 'insert\s+into\s+(public\.)?quote_versions') <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_proc p
        WHERE p.oid = to_regprocedure('public._create_quote_version_owner_impl(uuid,uuid,text,text)')
          AND md5(replace(p.prosrc, chr(13), '')) = '2bdc517b52fcc63ac6c626449aafd43f') THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_PREFLIGHT: create_quote_version''s body is not the one staging has';
  END IF;
  IF (SELECT format_type(atttypid, atttypmod) FROM pg_attribute
       WHERE attrelid = 'public.quote_versions'::regclass AND attname = 'snapshot_data' AND NOT attisdropped) IS DISTINCT FROM 'jsonb' THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_PREFLIGHT: quote_versions.snapshot_data is not jsonb';
  END IF;
END
$preflight$;

CREATE FUNCTION public._quote_first_send_ready_20270430120000()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_tier text;
  v_bad record;
BEGIN
  -- First send only: once a quote has a version its prices are locked (save_quote) and it is not checked again.
  IF EXISTS (SELECT 1 FROM quote_versions WHERE quote_id = NEW.quote_id) THEN
    RETURN NEW;
  END IF;
  -- save_quote prices at the quote's tier, tier 1 when none is given.
  v_tier := COALESCE(NEW.snapshot_data->'quote'->>'tier', '1');

  -- The lines being frozen, as the version records them, in document order.
  SELECT q.product_name, q.section_name, COALESCE(q.line_problem, CASE WHEN q.stale THEN
           format('is at $%s, not today''s tier %s price of $%s. Save the quote to take today''s prices, check them, then send it',
             to_char(q.price, 'FM999999990.00'), v_tier, to_char(q.tier_price, 'FM999999990.00')) END) AS problem
    INTO v_bad
    FROM (
      SELECT COALESCE(NULLIF(btrim(i->>'product_name'), ''), 'A product') AS product_name,
             COALESCE(NULLIF(btrim(s->>'section_name'), ''), 'a section') AS section_name,
             CASE
               WHEN COALESCE(i->>'calc_mode', 'rate_acres') = 'units_direct' THEN
                 CASE WHEN COALESCE((i->>'total_units_needed')::numeric, 0) <= 0 THEN 'has no units needed set' END
               WHEN COALESCE((i->>'actual_rate')::numeric, 0) <= 0 AND COALESCE((i->>'acres')::numeric, 0) <= 0
                 THEN 'has no rate or acres set'
               WHEN COALESCE((i->>'actual_rate')::numeric, 0) > 0 AND NULLIF(btrim(i->>'rate_unit'), '') IS NULL
                 THEN 'has a rate but no rate unit'
               WHEN COALESCE((i->>'actual_rate')::numeric, 0) > 0 AND NOT EXISTS
                 (SELECT 1 FROM unit_conversions u WHERE lower(u.unit) = lower(i->>'rate_unit'))
                 THEN 'has an unknown rate unit; pick a unit from the list'
               WHEN COALESCE((i->>'actual_rate')::numeric, 0) > 0 AND COALESCE((i->>'acres')::numeric, 0) <= 0
                 THEN 'has a rate but no acres'
               WHEN COALESCE((i->>'acres')::numeric, 0) > 0 AND COALESCE((i->>'actual_rate')::numeric, 0) <= 0
                 THEN 'has acres but no rate'
             END AS line_problem,
             (i->>'price_override') IS NULL AND (i->>'price_per_unit')::numeric IS DISTINCT FROM t.price
               -- save_quote keeps the stored price of a line whose section has a live job, on a draft too (Mason,
               -- 2026-11-18); the same live job (not deleted, not cancelled) exempts it here.
               AND NOT EXISTS (SELECT 1 FROM quote_items qi JOIN jobs j ON j.quote_section_id = qi.section_id
                                WHERE qi.id = (i->>'quote_item_id')::uuid
                                  AND j.deleted_at IS NULL AND j.status <> 'cancelled') AS stale,
             (i->>'price_per_unit')::numeric AS price, t.price AS tier_price,
             (s->>'sort_order')::integer AS s_order, s_n, (i->>'sort_order')::integer AS i_order, i_n
        FROM jsonb_array_elements(COALESCE(NEW.snapshot_data->'sections', '[]'::jsonb)) WITH ORDINALITY AS sec(s, s_n)
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(s->'items', '[]'::jsonb)) WITH ORDINALITY AS it(i, i_n)
        LEFT JOIN products p ON p.id = (i->>'product_id')::uuid
        -- save_quote's price for a line with no manual price on a draft that was never sent.
        CROSS JOIN LATERAL (SELECT CASE v_tier
            WHEN '1' THEN COALESCE(p.tier1_price, 0)
            WHEN '2' THEN COALESCE(p.tier2_price, p.tier1_price, 0)
            ELSE COALESCE(p.tier3_price, p.tier1_price, 0) END AS price) t
    ) q
   WHERE q.line_problem IS NOT NULL OR q.stale
   ORDER BY q.s_order, q.s_n, q.i_order, q.i_n
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_NOT_READY: "%" in "%" %. Nothing was sent.', v_bad.product_name, v_bad.section_name, v_bad.problem
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public._quote_first_send_ready_20270430120000() FROM PUBLIC, anon, authenticated, service_role;

-- Read-only, for the quote screen: is this a never-sent draft made by a rollover? (Taha 2026-12-11, D1: a rolled-over
-- draft skips the screen's pre-send save, which would re-derive its copied quantities from rounded acres and slip
-- past B7's Send check; duplicates and template drafts keep the save.) Sales roles only; a boolean, no other data.
CREATE FUNCTION public.quote_is_rollover_draft(p_quote_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $rollover_draft$
DECLARE
  v_actor uuid := auth.uid();
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF NOT EXISTS (SELECT 1 FROM profiles WHERE id = v_actor AND is_active = true AND role IN ('admin', 'sales_rep')) THEN
    RAISE EXCEPTION 'INSUFFICIENT_ROLE';
  END IF;
  -- A draft made by rollover_quote_to_season (its link row), never sent: the screen sends it as rolled over,
  -- without the pre-send save that would work its quantities out again (Taha 2026-12-11, D1).
  RETURN EXISTS (SELECT 1 FROM quote_rollover_sources r JOIN quotes q ON q.id = r.quote_id
                  WHERE r.quote_id = p_quote_id AND q.deleted_at IS NULL
                    AND NOT EXISTS (SELECT 1 FROM quote_versions v WHERE v.quote_id = p_quote_id));
END;
$rollover_draft$;

REVOKE ALL ON FUNCTION public.quote_is_rollover_draft(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.quote_is_rollover_draft(uuid) TO authenticated, service_role;

CREATE TRIGGER a_quote_first_send_ready_20270430120000
  BEFORE INSERT ON public.quote_versions
  FOR EACH ROW
  EXECUTE FUNCTION public._quote_first_send_ready_20270430120000();

DO $postflight$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.quote_versions'::regclass
                  AND tgname = 'a_quote_first_send_ready_20270430120000' AND tgenabled = 'O'
                  AND tgfoid = to_regprocedure('public._quote_first_send_ready_20270430120000()')
                  AND (tgtype & 2) <> 0 AND (tgtype & 4) <> 0 AND (tgtype & 1) <> 0)  -- BEFORE, INSERT, ROW
     OR NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure('public._quote_first_send_ready_20270430120000()')
                  AND md5(replace(p.prosrc, chr(13), '')) = '4ae5f1dae2c9702c58937cd408c9fea9'
                  AND p.proowner = 'postgres'::regrole AND p.prosecdef
                  AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
                  AND ARRAY(SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                              FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE' ORDER BY 1)
                      IS NOT DISTINCT FROM ARRAY['postgres']::text[]) THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_POSTFLIGHT: the trigger, body, owner, search_path or grant drifted';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure('public.quote_is_rollover_draft(uuid)')
                  AND md5(replace(p.prosrc, chr(13), '')) = 'eaeb2a66e7ebd36a483d0756f2ee26f1'
                  AND p.proowner = 'postgres'::regrole AND p.prosecdef AND p.provolatile = 's'
                  AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
                  AND ARRAY(SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                              FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE' ORDER BY 1)
                      IS NOT DISTINCT FROM ARRAY['authenticated', 'postgres', 'service_role']::text[]) THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_POSTFLIGHT: quote_is_rollover_draft body, owner, search_path or grant drifted';
  END IF;
END
$postflight$;
