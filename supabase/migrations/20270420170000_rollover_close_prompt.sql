-- ============================================================================
-- 20270420170000_rollover_close_prompt
-- ============================================================================
-- B7 close prompt (Phase B, docs/plans/2026-11-17-bookings-phases-B-C-prepay-PLAN.md; design approved by
-- Taha 2026-12-06; build plan calls 1-4 approved by Taha 2026-12-06). Builds on 20270420160000 (roll over
-- keeps levels) and closes the four gaps accepted until B7 (docs/manual/known-issues.d/2026-12-04-rollover-*.md).
--
-- WHAT:
--   1. Send check (trigger a1_rollover_send_guard_20270417 on quotes, first Send of a rolled-over booking, marked in
--      quote_rollover_sources.send_checked_at by the check itself; a later return to sent is not checked again):
--      0. ROLLOVER_SOURCE_NOT_SENT: refused while the booking it came from was itself rolled over, never sent, and is
--         still a draft or was deleted (a cancelled or finished one holds nothing; Mason's review MED 2).
--         Sent first, a chain could hold one remainder three times (Sol B7 HIGH 1).
--      a. ROLLOVER_FIRM_NEEDS_DATE: a Firm section with no need date is refused (undated-firm gap).
--      b. ROLLOVER_SOURCE_CHANGED: per product, refused while the new booking's Firm quantity is still exactly
--         what the rollover copied and that is more than the old booking's Firm remainder now (draws since the
--         copy). Compared per product across all Firm sections, so a section re-created under a new id still
--         counts (Sol round 4 HIGH 1). Any change to that product's Firm quantity or level is the rep's own
--         call and clears it (levels-stale gap). A product no longer Firm on the old booking counts as 0 left.
--      c. ROLLOVER_ALREADY_ROLLED: refused while another live booking was rolled over from the same old one.
--      d. ROLLOVER_RESTORE_REFUSED (trigger a1_rollover_restore_guard_20270417): a signed-in user can't bring back a
--         deleted rolled-over booking, so a chain (A -> B -> C) can't grow a second live branch (Luna r4 HIGH).
--   2. Rollover body (re-emitted from 20270420160000, four changes):
--      a. draws come off Firm lines first, then document order, so a copied Firm remainder is never larger
--         than what is left (draw-order gap);
--      b. one successor, ever: refused while any booking rolled over from it (or from those) exists, was sent,
--         or is gone, deleted or not: a mistaken draft is changed, not redone (Taha 2026-12-08, Sol B7 r2);
--      c. records the copied Firm quantity per product (quote_rollover_sources.copied_firm) for 1b.
--      d. stores each copied line's total, profit, margin, $ per acre and oz per acre, and the new booking's
--         totals, with save_quote's expressions from the copied price and quantity (Taha 2026-12-08): before,
--         an unedited copy showed, printed, emailed and froze $0.00 until the rep saved it. Helper
--         _rollover_store_totals_20270417, also used by 5.
--   3. close_rolled_over_source(new booking, performed_by, key): closes the rest of the old booking from the
--      new one, through close_quote_as_short (same release, activity row and receipt). Only once the new
--      booking was sent (still sent, or since accepted or closed), only its own source, and refused while the old booking has an open order or a
--      scheduled or in-progress job (ROLLOVER_SOURCE_HAS_OPEN_WORK). Ordinary Close short is unchanged.
--   4. get_rollover_close_state(booking): what the dialog, banner and old booking's "Replaced by" line show. The
--      prompt goes only to readers who may close the old booking (its own rep or an admin).
--
--   5. One-time: live, never-sent rolled-over drafts the old body left at $0.00 get their money stored (Sol B7 r5
--      HIGH 5). A re-apply after a rollback repeats it for drafts made in the meantime.
--
-- HOLDS: a close releases the old booking's crop_program holds through close_quote_as_short's status trigger,
--   exactly as Close short does (old-booking-keeps-hold gap). Nothing else changes holds.
--
-- NOT CHANGED: close_quote_as_short, the rollover wrapper, draws, save, versions, prices.
--
-- ROLLBACK: scripts/smoke/rollover-close-prompt-reverse.sql (one transaction) drops 3-4 and restores
--   20270420160000's body. It keeps the Send check, its helpers and copied_firm, so a booking rolled over before
--   the rollback is still checked (Sol round 4 HIGH 2); new rollovers then record no snapshot and get 1a only.
-- ============================================================================

SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE rollover_close_prompt_tx ON COMMIT DROP AS
SELECT pg_current_xact_id()::text AS transaction_id,
       to_regprocedure('public._rollover_quote_to_season_replay_impl_20261015(uuid,integer,uuid,text)')::oid AS impl_oid;

DO $preflight$
BEGIN
  IF to_regclass('pg_temp.rollover_close_prompt_tx') IS NULL THEN
    RAISE EXCEPTION 'ROLLOVER_CLOSE_PROMPT_PREFLIGHT: apply this file as one transaction';
  END IF;
  IF (SELECT transaction_id FROM pg_temp.rollover_close_prompt_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'ROLLOVER_CLOSE_PROMPT_PREFLIGHT: apply this file as one transaction';
  END IF;
  IF (SELECT count(*) FROM pg_proc o WHERE o.pronamespace = 'public'::regnamespace
          AND o.proname = '_rollover_quote_to_season_replay_impl_20261015') <> 1
     OR NOT EXISTS (
       SELECT 1 FROM pg_proc p
        WHERE p.oid = to_regprocedure('public._rollover_quote_to_season_replay_impl_20261015(uuid,integer,uuid,text)')
          AND md5(replace(p.prosrc, chr(13), '')) = '4c5a52c759756d300b4f1ee3fdfcea90'
          AND p.proowner = 'postgres'::regrole AND p.prosecdef AND p.provolatile = 'v'
          AND p.prorettype = 'jsonb'::regtype
          AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
          AND ARRAY(SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                      FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE' ORDER BY 1)
              IS NOT DISTINCT FROM ARRAY['postgres']::text[]) THEN
    RAISE EXCEPTION 'ROLLOVER_CLOSE_PROMPT_PREFLIGHT: the rollover body is not the one 20270417160000 installed';
  END IF;
  IF to_regprocedure('public.close_quote_as_short(uuid,uuid,text)') IS NULL
     OR to_regclass('public.quote_rollover_sources') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.quotes'::regclass
                     AND tgname = 'z_quotes_rollover_rep_20270125' AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'ROLLOVER_CLOSE_PROMPT_PREFLIGHT: close_quote_as_short, quote_rollover_sources or its trigger is missing';
  END IF;
  -- A rollback keeps the Send check; a re-apply finds it and replaces it in place.
  -- By name, not signature: an overload left behind would make the screen's named-argument call ambiguous.
  IF EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace
              AND proname IN ('close_rolled_over_source', 'get_rollover_close_state')) THEN
    RAISE EXCEPTION 'ROLLOVER_CLOSE_PROMPT_PREFLIGHT: already applied, or a function by one of its names exists';
  END IF;
END
$preflight$;

-- IF NOT EXISTS: the rollback keeps the column, so a re-apply keeps the snapshots already taken.
ALTER TABLE public.quote_rollover_sources ADD COLUMN IF NOT EXISTS copied_firm jsonb NULL;
COMMENT ON COLUMN public.quote_rollover_sources.copied_firm IS
  'What the rollover put in Firm sections, per product (product id -> quantity). NULL: a finished source (nothing carried) or a rollover made before 20270417170000. Read by the Send check.';

-- The first-Send mark (Sol B7 HIGH 4): set by the Send check itself, so a re-entry into sent is told apart from a
-- first Send without trusting quotes.sent_at, which a rep may write on their own quote. The table denies every
-- client (RLS deny_all); only the SECURITY DEFINER check writes it. A booking already sent before B7 counts as
-- checked, judged by Send history (a sent status or a quote version), never sent_at, which a rep can set on a draft
-- (Luna r7 HIGH): a cancelled booking that was sent counts; a booking closed by application that never sent does not
-- (Sol B7 r2 MED 6). IF NOT EXISTS: the rollback keeps the column.
ALTER TABLE public.quote_rollover_sources ADD COLUMN IF NOT EXISTS send_checked_at timestamptz NULL;
COMMENT ON COLUMN public.quote_rollover_sources.send_checked_at IS
  'When the Send check passed this rolled-over booking''s first Send (20270417170000). NULL: never sent through the check.';
UPDATE public.quote_rollover_sources r
   SET send_checked_at = COALESCE(q.sent_at, now())
  FROM public.quotes q
 WHERE q.id = r.quote_id AND r.send_checked_at IS NULL
   AND (q.status IN ('sent', 'revised', 'accepted', 'closed_short')
        OR EXISTS (SELECT 1 FROM public.quote_versions v WHERE v.quote_id = q.id));

-- Firm quantity of a booking, per product (product id -> sum of total_units_needed over Firm sections).
CREATE OR REPLACE FUNCTION public._rollover_firm_qty_20270417(p_quote_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT COALESCE(jsonb_object_agg(x.product_id::text, x.qty), '{}'::jsonb)
    FROM (SELECT qi.product_id, SUM(COALESCE(qi.total_units_needed, 0)) AS qty
            FROM quote_items qi
            JOIN quote_sections qs ON qs.id = qi.section_id
           WHERE qi.quote_id = p_quote_id AND qs.confidence = 'firm' AND qi.product_id IS NOT NULL
           GROUP BY 1) x;
$function$;

-- The Firm remainder a rollover of this booking would copy now, per product: Firm booked minus every draw of the
-- product (order and job draws), never below 0 (draws come off Firm lines first, as the rollover body does). A
-- booking that is deleted or no longer open (closed, accepted, cancelled) has nothing left (Sol B7 r2 HIGH 3).
CREATE OR REPLACE FUNCTION public._rollover_firm_remainder_20270417(p_quote_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT COALESCE(jsonb_object_agg(f.key, GREATEST(f.value::numeric - COALESCE(d.qty, 0), 0)), '{}'::jsonb)
    FROM jsonb_each_text(public._rollover_firm_qty_20270417(p_quote_id)) f
    LEFT JOIN (SELECT x.product_id::text AS product_id, SUM(x.q) AS qty
                 FROM (SELECT product_id, COALESCE(quantity_drawn, 0) AS q FROM quote_product_draws WHERE quote_id = p_quote_id
                       UNION ALL
                       SELECT product_id, COALESCE(quantity_drawn, 0) FROM job_product_draws WHERE quote_id = p_quote_id) x
                GROUP BY 1) d ON d.product_id = f.key
   WHERE EXISTS (SELECT 1 FROM quotes s WHERE s.id = p_quote_id AND s.deleted_at IS NULL AND s.status IN ('draft', 'sent', 'revised'));
$function$;

-- Drafts rolled over before this snapshot existed (between 20270417160000 and this file, or while B7 was rolled
-- back) get today's Firm quantity as their copy (Sol B7 HIGH 3), so they are checked on Send like any other. Every
-- unsent live draft, whatever its source's state now (Sol B7 r2 HIGH 3): a source closed or deleted since has no
-- Firm left. A rep's own Firm change made before B7 is treated as the copy, so a value above what is left is refused
-- until changed, as a fresh copy would be.
UPDATE public.quote_rollover_sources r
   SET copied_firm = public._rollover_firm_qty_20270417(r.quote_id)
  FROM public.quotes q
 WHERE q.id = r.quote_id
   AND r.copied_firm IS NULL AND r.send_checked_at IS NULL AND q.deleted_at IS NULL;

-- A booking's line money and totals the way save_quote stores them, from each line's stored price and quantity
-- (quantities are not recomputed). Called by the rollover body for the copy it just made (2d) and once below for
-- drafts the old body left at $0.00 (5). Owner only.
CREATE OR REPLACE FUNCTION public._rollover_store_totals_20270417(p_quote_id uuid)
 RETURNS void
 LANGUAGE sql
 SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH base AS (
    SELECT
      qi.id AS item_id,
      COALESCE(qi.calc_mode, 'rate_acres') AS calc_mode,
      COALESCE(qi.actual_rate, 0) AS ar,
      COALESCE(qi.acres, 0) AS ac,
      COALESCE(qi.total_units_needed, 0) AS units,
      COALESCE(qi.price_per_unit, 0) AS ppu,
      (qi.cost_at_quote_cents / 100.0) AS cc,
      COALESCE(rate_conv.factor_oz, 1) AS rate_oz,
      COALESCE(inv_conv.factor_oz, 1) AS inv_oz
    FROM quote_items qi
    JOIN products p ON p.id = qi.product_id
    LEFT JOIN unit_conversions rate_conv
      ON LOWER(rate_conv.unit) = LOWER(qi.rate_unit)
    LEFT JOIN unit_conversions inv_conv
      ON LOWER(inv_conv.unit) = LOWER(COALESCE(p.inventory_unit, p.unit_size, 'Ea'))
    WHERE qi.quote_id = p_quote_id
  )
  UPDATE quote_items qi SET
    oz_per_acre = CASE
      WHEN b.calc_mode = 'units_direct' AND b.ac > 0 AND b.inv_oz > 0 THEN ROUND((b.units * b.inv_oz) / b.ac, 2)
      WHEN b.calc_mode = 'rate_acres' THEN ROUND(b.ar * b.rate_oz, 2)
      ELSE 0
    END,
    price_per_acre = CASE
      WHEN b.calc_mode = 'units_direct' AND b.ac > 0 THEN ROUND(b.ppu * b.units / b.ac, 2)
      WHEN b.calc_mode = 'rate_acres' AND b.inv_oz > 0 THEN ROUND(b.ppu * (b.ar * b.rate_oz / b.inv_oz), 2)
      ELSE 0
    END,
    total_price = ROUND(b.ppu * b.units, 2),
    profit = ROUND(b.ppu * b.units, 2) - ROUND(b.cc * b.units, 2),
    net_margin = CASE
      WHEN ROUND(b.ppu * b.units, 2) > 0
        THEN ROUND((ROUND(b.ppu * b.units, 2) - ROUND(b.cc * b.units, 2)) / ROUND(b.ppu * b.units, 2) * 100, 2)
      ELSE 0
    END
  FROM base b
  WHERE qi.id = b.item_id;

  UPDATE quotes q SET
    total_price = t.total_price,
    total_cost = t.total_cost,
    total_profit = t.total_profit,
    total_margin_pct = CASE WHEN t.total_price > 0 THEN ROUND(t.total_profit / t.total_price * 100, 2) ELSE 0 END
  FROM (SELECT COALESCE(SUM(total_price), 0) AS total_price,
               COALESCE(SUM(ROUND(current_cost * total_units_needed, 2)), 0) AS total_cost,
               COALESCE(SUM(profit), 0) AS total_profit
          FROM quote_items
         WHERE quote_id = p_quote_id) t
  WHERE q.id = p_quote_id;
$function$;
REVOKE ALL ON FUNCTION public._rollover_store_totals_20270417(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- 5. Drafts the old body rolled over (from 3 Dec, or while B7 was rolled back) were stored at $0.00 and still email
-- and freeze $0.00 if sent with no save (Sol B7 r5 HIGH 5). Every live, never-sent rolled-over draft whose total is
-- $0.00 while a line has a price and a quantity gets its money stored. A saved draft already has it (save_quote);
-- a sent booking keeps what its version froze.
SELECT public._rollover_store_totals_20270417(q.id)
  FROM public.quotes q
  JOIN public.quote_rollover_sources r ON r.quote_id = q.id
 WHERE q.deleted_at IS NULL AND q.status = 'draft' AND r.send_checked_at IS NULL
   AND COALESCE(q.total_price, 0) = 0
   AND EXISTS (SELECT 1 FROM public.quote_items qi
                WHERE qi.quote_id = q.id AND ROUND(COALESCE(qi.price_per_unit, 0) * COALESCE(qi.total_units_needed, 0), 2) > 0);

CREATE OR REPLACE FUNCTION public._rollover_send_guard_20270417()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_src quote_rollover_sources%ROWTYPE;
  v_section text;
  v_bad record;
  v_parent record;
BEGIN
  SELECT * INTO v_src FROM quote_rollover_sources WHERE quote_id = NEW.id;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  -- First Send only: a booking that already passed this check and goes back to sent later (an order cancelled, a
  -- status reverted) is not checked again (attack HIGH 1; Taha 2026-12-08).
  IF v_src.send_checked_at IS NOT NULL THEN
    RETURN NEW;
  END IF;

  -- The booking this came from was itself rolled over and never sent (Sol B7 HIGH 1): sending this one first would
  -- let three bookings hold one remainder, with no close offered for the unsent middle one. Only while that booking is
  -- still a draft (it could still be sent and hold) or was deleted: one cancelled, expired or otherwise finished
  -- unsent holds nothing and can't be sent, and this booking was copied from it blank (Mason's review MED 2).
  SELECT q.quote_number, q.deleted_at IS NOT NULL AS gone INTO v_parent
    FROM quote_rollover_sources r
    JOIN quotes q ON q.id = r.quote_id
   WHERE r.quote_id = v_src.source_quote_id AND r.send_checked_at IS NULL
     AND (q.deleted_at IS NOT NULL OR q.status = 'draft');
  IF FOUND THEN
    IF v_parent.gone THEN
      RAISE EXCEPTION 'ROLLOVER_SOURCE_NOT_SENT: % (the booking this was rolled over from) was deleted before it was sent, so this booking can''t be sent (a booking rolls over only once). Delete this one.', v_parent.quote_number
        USING ERRCODE = 'P0001';
    END IF;
    RAISE EXCEPTION 'ROLLOVER_SOURCE_NOT_SENT: % (the booking this was rolled over from) hasn''t been sent yet. Send it first, then send this one.', v_parent.quote_number
      USING ERRCODE = 'P0001';
  END IF;

  -- a. A Firm section needs a need date before a rolled-over booking is sent (its hold expires from it).
  SELECT COALESCE(NULLIF(btrim(section_name), ''), 'A Firm section') INTO v_section
    FROM quote_sections
   WHERE quote_id = NEW.id AND confidence = 'firm' AND needed_by_date IS NULL
   ORDER BY sort_order, id
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'ROLLOVER_FIRM_NEEDS_DATE: % has no need date. Give each Firm section a need date before sending.', v_section
      USING ERRCODE = 'P0001';
  END IF;

  -- One successor per old booking (attack MED; Sol B7 r2 HIGH 1 and 4): another booking rolled over from the same one
  -- stops this Send while it is live, or if it was ever sent, checked or drawn on, even after a delete. Such siblings
  -- come only from before B7 or from a rollback window (B7 rolls a booking over once); a deleted, never-sent,
  -- undrawn draft is ignored.
  SELECT q.quote_number, q.deleted_at IS NOT NULL AS gone INTO v_parent
    FROM quote_rollover_sources r
    JOIN quotes q ON q.id = r.quote_id
   WHERE r.source_quote_id = v_src.source_quote_id AND r.quote_id <> NEW.id
     AND (q.deleted_at IS NULL
          OR r.send_checked_at IS NOT NULL
          OR q.status NOT IN ('draft', 'cancelled')
          OR EXISTS (SELECT 1 FROM quote_versions v WHERE v.quote_id = q.id)
          OR EXISTS (SELECT 1 FROM quote_product_draws d WHERE d.quote_id = q.id)
          OR EXISTS (SELECT 1 FROM job_product_draws d WHERE d.quote_id = q.id))
   ORDER BY q.deleted_at IS NOT NULL, q.quote_number
   LIMIT 1;
  IF FOUND THEN
    IF v_parent.gone THEN
      RAISE EXCEPTION 'ROLLOVER_ALREADY_ROLLED: last season''s booking was already rolled over to %, which was sent or drawn on before it was deleted. This booking can''t be sent; delete it.', v_parent.quote_number
        USING ERRCODE = 'P0001';
    END IF;
    RAISE EXCEPTION 'ROLLOVER_ALREADY_ROLLED: last season''s booking was also rolled over to %. Delete one of the two, then send.', v_parent.quote_number
      USING ERRCODE = 'P0001';
  END IF;

  -- Mark the first Send now: if a check below refuses, the whole update rolls back with the mark.
  UPDATE quote_rollover_sources SET send_checked_at = now() WHERE quote_id = NEW.id;

  -- b. Nothing was carried (a finished source): nothing to compare.
  IF v_src.copied_firm IS NULL THEN
    RETURN NEW;
  END IF;
  -- Draw writers lock the old booking's row: wait for one in flight before reading its draws.
  PERFORM 1 FROM quotes WHERE id = v_src.source_quote_id FOR SHARE;
  SELECT p.product_name, COALESCE(p.inventory_unit, '') AS unit, c.value::numeric AS copied, COALESCE(r.value::numeric, 0) AS left_now
    INTO v_bad
    FROM jsonb_each_text(v_src.copied_firm) c
    -- LEFT JOIN: a product no longer Firm on the old booking (section removed or moved to Maybe) has 0 Firm left.
    LEFT JOIN jsonb_each_text(public._rollover_firm_remainder_20270417(v_src.source_quote_id)) r ON r.key = c.key
    JOIN products p ON p.id::text = c.key
   WHERE c.value::numeric > COALESCE(r.value::numeric, 0)
     AND (public._rollover_firm_qty_20270417(NEW.id)->>c.key)::numeric IS NOT DISTINCT FROM c.value::numeric
   ORDER BY p.product_name
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'ROLLOVER_SOURCE_CHANGED: Check %: last season''s booking now has % % Firm left (drawn on or changed since you rolled it over), but this booking still holds the % it copied. Change the Firm quantity, then send.',
      v_bad.product_name, trim_scale(v_bad.left_now), v_bad.unit, trim_scale(v_bad.copied)
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public._rollover_firm_qty_20270417(uuid), public._rollover_firm_remainder_20270417(uuid),
  public._rollover_send_guard_20270417() FROM PUBLIC, anon, authenticated, service_role;

-- Any move into sent or revised; the function returns at once unless it is a rolled-over booking's first Send
-- (quote_rollover_sources.send_checked_at empty).
DROP TRIGGER IF EXISTS a1_rollover_send_guard_20270417 ON public.quotes;
CREATE TRIGGER a1_rollover_send_guard_20270417
  BEFORE UPDATE OF status ON public.quotes
  FOR EACH ROW
  WHEN (OLD.status NOT IN ('sent', 'revised') AND NEW.status IN ('sent', 'revised'))
  EXECUTE FUNCTION public._rollover_send_guard_20270417();

-- A deleted rolled-over booking can't be brought back by a signed-in user (Luna r4 HIGH). The app has no restore for
-- quotes, but a rep may write their own quote rows: a restored draft, or one further down a chain (A -> B -> C), could
-- otherwise sit beside a newer rollover and hold the same stock. Operators (no signed-in user) may still repair data.
CREATE OR REPLACE FUNCTION public._rollover_restore_guard_20270417()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF auth.uid() IS NOT NULL AND EXISTS (SELECT 1 FROM quote_rollover_sources WHERE quote_id = NEW.id) THEN
    RAISE EXCEPTION 'ROLLOVER_RESTORE_REFUSED: % was rolled over from last season''s booking and was deleted, so it can''t be brought back.',
      NEW.quote_number USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public._rollover_restore_guard_20270417() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS a1_rollover_restore_guard_20270417 ON public.quotes;
CREATE TRIGGER a1_rollover_restore_guard_20270417
  BEFORE UPDATE OF deleted_at ON public.quotes
  FOR EACH ROW
  WHEN (OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL)
  EXECUTE FUNCTION public._rollover_restore_guard_20270417();

CREATE OR REPLACE FUNCTION public._rollover_quote_to_season_replay_impl_20261015(p_quote_id uuid, p_new_season integer, p_performed_by uuid, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor uuid;
  v_old_quote quotes%ROWTYPE;
  v_new_quote_id uuid;
  v_new_quote_number text;
  v_section RECORD;
  v_new_section_id uuid;
  v_item RECORD;
  v_tier_price numeric;
  v_current_cost numeric;
  v_has_draws boolean := false;
  v_total_remainder numeric;
  v_drawn numeric;
  v_cum_before numeric;
  v_item_tun numeric;
  v_new_tun numeric;
  v_new_acres numeric;
  v_year_shift integer;
  v_carry boolean;
  v_successor text;
BEGIN
  v_actor := auth.uid();
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN RAISE EXCEPTION 'ACTOR_MISMATCH'; END IF;
  IF NOT EXISTS (SELECT 1 FROM profiles WHERE id = v_actor AND is_active = true AND role IN ('admin', 'sales_rep')) THEN RAISE EXCEPTION 'INSUFFICIENT_ROLE'; END IF;
  IF p_new_season IS NULL THEN
    RAISE EXCEPTION 'ROLLOVER_SEASON_REQUIRED: choose the season to roll this booking over to' USING ERRCODE = '22023';
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM idempotency_keys
      WHERE idempotency_key = p_idempotency_key AND operation = 'rollover_quote_to_season' AND created_at > now() - interval '24 hours'
    ) THEN
      RETURN jsonb_build_object('status', 'duplicate', 'message', 'Already processed');
    END IF;
    INSERT INTO idempotency_keys (idempotency_key, operation, result)
    VALUES (p_idempotency_key, 'rollover_quote_to_season', to_jsonb(p_quote_id));
  END IF;

  SELECT * INTO v_old_quote FROM quotes WHERE id = p_quote_id AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Quote not found: %', p_quote_id; END IF;

  -- ONCE, EVER (Taha 2026-12-08, after Sol B7 r2): a booking is rolled over once. Any booking ever rolled over
  -- from it, deleted or not, sent or not, stops a new rollover; a mistaken draft is edited, not deleted and redone.
  -- The source row lock above serializes two rollovers of one booking.
  SELECT COALESCE(q.quote_number, 'a booking that was removed')
         || CASE WHEN q.id IS NULL OR q.deleted_at IS NOT NULL THEN ' (since deleted)' ELSE '' END
    INTO v_successor
    FROM quote_rollover_sources r
    LEFT JOIN quotes q ON q.id = r.quote_id
   WHERE r.source_quote_id = p_quote_id
   ORDER BY q.deleted_at IS NOT NULL, q.quote_number NULLS FIRST
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'ROLLOVER_ALREADY_ROLLED: This booking was already rolled over to %. A booking can be rolled over only once; change the new booking instead.', v_successor
      USING ERRCODE = 'P0001';
  END IF;

  -- A5 draw-awareness, GATED to OPEN bookings. LAYER2: "draws" now means BOTH order
  -- draws (quote_product_draws) AND job draws (job_product_draws) — a booking consumed
  -- by a job rolls over only its truly-undrawn remainder (§6.5). The gate includes
  -- 'draft' because a job can be scheduled from a DRAFT planned quote (A4 gates the
  -- reserve on is_planned + non-terminal, which includes draft), so a draft with a live
  -- job draw must NOT clone the job-consumed units into the next season (Codex round-3
  -- P2). Order draws only ever exist on sent/revised, so adding 'draft' only affects
  -- job-draw detection.
  IF v_old_quote.status IN ('draft', 'sent', 'revised') THEN
    SELECT
      EXISTS (SELECT 1 FROM quote_product_draws WHERE quote_id = p_quote_id AND quantity_drawn > 0)
      -- LAYER2<<< job draws also count as "drawn"
      OR EXISTS (SELECT 1 FROM job_product_draws WHERE quote_id = p_quote_id AND quantity_drawn > 0)
      -- >>>LAYER2
    INTO v_has_draws;
    IF v_has_draws THEN
      -- LAYER2<<< remainder subtracts order + job draws per product
      SELECT COALESCE(SUM(GREATEST(b.booked - COALESCE(d.quantity_drawn, 0) - COALESCE(jd.qty, 0), 0)), 0)
      INTO v_total_remainder
      FROM (
        SELECT product_id, SUM(COALESCE(total_units_needed, 0)) AS booked
        FROM quote_items WHERE quote_id = p_quote_id
        GROUP BY product_id
      ) b
      LEFT JOIN quote_product_draws d
        ON d.quote_id = p_quote_id AND d.product_id = b.product_id
      LEFT JOIN (
        SELECT product_id, SUM(quantity_drawn) AS qty
        FROM job_product_draws WHERE quote_id = p_quote_id
        GROUP BY product_id
      ) jd ON jd.product_id = b.product_id;
      -- >>>LAYER2
      IF v_total_remainder <= 0 THEN
        RAISE EXCEPTION 'BOOKING_FULLY_DRAWN: quote % has no undrawn balance to roll over — every booked quantity is already on orders or jobs', v_old_quote.quote_number;
      END IF;
    END IF;
  END IF;

  SELECT generate_quote_number() INTO v_new_quote_number;

  -- Own name (Mason, 2026-10-15): the new season's quote keeps the original rep. The quote
  -- salesperson guard accepts another rep's name only while this transaction-local marker names
  -- the source quote, and only that quote's salesperson; it is cleared right after the insert.
  PERFORM set_config('crx.quote_rollover_source', p_quote_id::text, true);
  INSERT INTO quotes (
    quote_number, customer_id, created_by, tier, status, is_planned,
    commission_split, valid_days, header_notes, footer_notes, season, salesman_id
  ) VALUES (
    v_new_quote_number, v_old_quote.customer_id, v_actor, v_old_quote.tier,
    'draft', v_old_quote.is_planned, v_old_quote.commission_split,
    v_old_quote.valid_days, v_old_quote.header_notes, v_old_quote.footer_notes,
    p_new_season, v_old_quote.salesman_id
  ) RETURNING id INTO v_new_quote_id;
  PERFORM set_config('crx.quote_rollover_source', '', true);

  -- ROLLOVER KEEPS LEVELS (Mason's booking rules 2026-11-20, rule 9: "Roll over keeps the level"; Phase B
  -- B7: need dates move to the target season, Feb 29 becomes Feb 28). Each section keeps its level and
  -- its "set at switch-on" tag, and its need date moves by whole years: from the booking's season, or,
  -- when it has none (the screen sets none), from the season of its earliest need date. The new booking
  -- is a draft, so it holds nothing until it is sent (C2). Each kept level is logged (rule 6).
  -- Only an OPEN source (draft, sent, revised: rule 9's "the old booking stays open and counted until the new
  -- one is sent") carries levels and need dates. A finished booking is renewed in full (the 2026-06-10
  -- open-only draw rule) and starts blank, like Duplicate, so nothing it already delivered is held twice
  -- (Taha, 2026-12-04).
  v_carry := v_old_quote.status IN ('draft', 'sent', 'revised');
  v_year_shift := p_new_season - COALESCE(v_old_quote.season,
    (SELECT compute_season(MIN(qs.needed_by_date)) FROM quote_sections qs WHERE qs.quote_id = p_quote_id));

  FOR v_section IN
    SELECT * FROM quote_sections WHERE quote_id = p_quote_id ORDER BY sort_order
  LOOP
    INSERT INTO quote_sections (quote_id, section_name, sort_order, section_notes, section_header_notes,
      needed_by_date, confidence, confidence_set_at_switch_on)
    VALUES (v_new_quote_id, v_section.section_name, v_section.sort_order,
      v_section.section_notes, v_section.section_header_notes,
      CASE WHEN v_carry THEN (v_section.needed_by_date + make_interval(years => v_year_shift))::date END,
      CASE WHEN v_carry THEN v_section.confidence END,
      v_carry AND v_section.confidence_set_at_switch_on)
    RETURNING id INTO v_new_section_id;
    IF v_carry AND v_section.confidence IS NOT NULL THEN
      INSERT INTO quote_section_confidence_changes (quote_id, section_id, section_name, from_level, to_level, changed_by, source)
      VALUES (v_new_quote_id, v_new_section_id, COALESCE(v_section.section_name, 'Section'), NULL, v_section.confidence, v_actor, 'rollover');
    END IF;

    FOR v_item IN
      SELECT * FROM quote_items WHERE section_id = v_section.id ORDER BY sort_order
    LOOP
      v_drawn := 0;
      v_new_tun := NULL;
      v_new_acres := NULL;
      IF v_has_draws THEN
        -- LAYER2<<< consumed quantity = order draws + job draws for this product
        SELECT
          COALESCE((SELECT quantity_drawn FROM quote_product_draws
                    WHERE quote_id = p_quote_id AND product_id = v_item.product_id), 0)
          + COALESCE((SELECT SUM(quantity_drawn) FROM job_product_draws
                      WHERE quote_id = p_quote_id AND product_id = v_item.product_id), 0)
        INTO v_drawn;
        v_drawn := COALESCE(v_drawn, 0);
        -- >>>LAYER2
        IF v_drawn > 0 THEN
          v_item_tun := COALESCE(v_item.total_units_needed, 0);
          SELECT COALESCE(SUM(COALESCE(qi2.total_units_needed, 0)), 0) INTO v_cum_before
          FROM quote_items qi2
          JOIN quote_sections qs2 ON qs2.id = qi2.section_id
          WHERE qi2.quote_id = p_quote_id
            AND qi2.product_id = v_item.product_id
            -- B7: draws come off Firm lines first, then document order, so a Firm remainder is never larger
            -- than what is left (draws are recorded per product, not per line).
            AND (CASE WHEN qs2.confidence = 'firm' THEN 0 ELSE 1 END, qs2.sort_order, qs2.id, qi2.sort_order, qi2.id)
              < (CASE WHEN v_section.confidence = 'firm' THEN 0 ELSE 1 END, v_section.sort_order, v_section.id, v_item.sort_order, v_item.id);
          v_new_tun := LEAST(v_item_tun, GREATEST(v_cum_before + v_item_tun - v_drawn, 0));
          IF v_new_tun <= 0 THEN
            CONTINUE;
          END IF;
          IF v_new_tun = v_item_tun THEN
            v_new_acres := v_item.acres;
          ELSIF v_item.acres IS NOT NULL AND v_item_tun > 0 THEN
            v_new_acres := ROUND(v_item.acres * v_new_tun / v_item_tun, 2);
          ELSE
            v_new_acres := v_item.acres;
          END IF;
        END IF;
      END IF;

      SELECT CASE v_old_quote.tier
        WHEN 1 THEN COALESCE(p.tier1_price, 0)
        WHEN 2 THEN COALESCE(p.tier2_price, p.tier1_price, 0)
        WHEN 3 THEN COALESCE(p.tier3_price, p.tier1_price, 0)
        ELSE COALESCE(p.tier1_price, 0)
      END, p.current_cost
      INTO v_tier_price, v_current_cost
      FROM products p WHERE p.id = v_item.product_id;

      IF v_has_draws AND v_drawn > 0 THEN
        INSERT INTO quote_items (
          quote_id, section_id, product_id, sort_order, notes,
          price_per_unit, current_cost, suggested_rate, actual_rate, rate_unit,
          acres, calc_mode, price_unit, total_units_needed
        ) VALUES (
          v_new_quote_id, v_new_section_id, v_item.product_id, v_item.sort_order,
          v_item.notes, v_tier_price, v_current_cost, v_item.suggested_rate,
          v_item.actual_rate, v_item.rate_unit, v_new_acres,
          v_item.calc_mode, v_item.price_unit, v_new_tun
        );
      ELSE
        INSERT INTO quote_items (
          quote_id, section_id, product_id, sort_order, notes,
          price_per_unit, current_cost, suggested_rate, actual_rate, rate_unit,
          acres, calc_mode, price_unit, total_units_needed
        ) VALUES (
          v_new_quote_id, v_new_section_id, v_item.product_id, v_item.sort_order,
          v_item.notes, v_tier_price, v_current_cost, v_item.suggested_rate,
          v_item.actual_rate, v_item.rate_unit, v_item.acres,
          -- ROLLOVER KEEPS LEVELS: an undrawn line keeps its quantity too (B7: "plus quantities"); without it a
          -- units_direct line (quantity typed, no rate) came over empty and a Firm section held nothing.
          v_item.calc_mode, v_item.price_unit, v_item.total_units_needed
        );
      END IF;
    END LOOP;
  END LOOP;

  -- B7 (Taha 2026-12-08): store each copied line's money and the booking's totals (2d).
  PERFORM public._rollover_store_totals_20270417(v_new_quote_id);

  -- B7 Send check: record what this copy put in Firm, per product, for an open source.
  IF v_carry THEN
    UPDATE quote_rollover_sources
       SET copied_firm = public._rollover_firm_qty_20270417(v_new_quote_id)
     WHERE quote_id = v_new_quote_id AND source_quote_id = p_quote_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'ROLLOVER_SOURCE_LINK_MISSING: the new booking was not linked to %', v_old_quote.quote_number;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'status', 'created',
    'quote_id', v_new_quote_id,
    'quote_number', v_new_quote_number,
    'season', p_new_season,
    'remainder_rollover', v_has_draws
  );
END;
$function$;


-- Unchanged grants (batch 4e left EXECUTE to the owner only), restated so the file shows them.
REVOKE ALL ON FUNCTION public._rollover_quote_to_season_replay_impl_20261015(uuid, integer, uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;

-- What the dialog, the banner and the old booking's "Replaced by" line show. Same readers as quotes
-- (quotes_select: an active admin or sales rep).
CREATE FUNCTION public.get_rollover_close_state(p_quote_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_new quotes%ROWTYPE;
  v_src quotes%ROWTYPE;
  v_link quote_rollover_sources%ROWTYPE;
  v_lines jsonb;
  v_blockers jsonb;
  v_succ record;
  v_replaced boolean;
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF NOT EXISTS (SELECT 1 FROM profiles WHERE id = v_actor AND is_active = true AND role IN ('admin', 'sales_rep')) THEN
    RAISE EXCEPTION 'INSUFFICIENT_ROLE';
  END IF;

  -- This booking as an old booking: replaced by a sent booking and still open. Read first, so a booking in the middle
  -- of a chain (A -> B -> C) shows both sides (Sol B7 MED 12).
  SELECT q.id, q.quote_number INTO v_succ
    FROM quote_rollover_sources r
    JOIN quotes q ON q.id = r.quote_id
    JOIN quotes s ON s.id = r.source_quote_id
   WHERE r.source_quote_id = p_quote_id AND q.deleted_at IS NULL AND r.send_checked_at IS NOT NULL
     AND q.status IN ('sent', 'revised', 'accepted', 'closed_short', 'closed_by_application')
     AND s.deleted_at IS NULL AND s.status IN ('sent', 'revised')
     -- Only to whoever may close it, as on the new booking.
     AND (s.created_by = v_actor OR EXISTS (SELECT 1 FROM profiles WHERE id = v_actor AND role = 'admin'))
   ORDER BY r.created_at
   LIMIT 1;
  v_replaced := FOUND;

  SELECT * INTO v_link FROM quote_rollover_sources WHERE quote_id = p_quote_id;
  IF FOUND THEN
    SELECT * INTO v_new FROM quotes WHERE id = p_quote_id AND deleted_at IS NULL;
    SELECT * INTO v_src FROM quotes WHERE id = v_link.source_quote_id AND deleted_at IS NULL;
    -- The new booking was sent (still sent, or since drawn on in full or closed); the old one is still open; and the
    -- reader may close it (its own rep or an admin, as close_quote_as_short's BOOKING_NOT_YOURS rule allows).
    -- Sent means the server's first-Send mark, never quotes.sent_at, which a rep can set on a draft (Sol B7 r2 HIGH 2).
    IF v_new.id IS NULL OR v_src.id IS NULL OR NOT (v_link.send_checked_at IS NOT NULL AND v_new.status IN ('sent', 'revised', 'accepted', 'closed_short', 'closed_by_application'))
       OR v_src.status NOT IN ('sent', 'revised')
       OR (v_src.created_by IS DISTINCT FROM v_actor
           AND NOT EXISTS (SELECT 1 FROM profiles WHERE id = v_actor AND role = 'admin')) THEN
      -- Nothing to close from here; the booking may itself have been replaced (A -> B -> C), checked below.
      v_link := NULL;
    END IF;
  END IF;
  IF v_link.quote_id IS NOT NULL THEN
    -- Per product on the old booking: booked, drawn (orders + jobs), and what a close releases (its active
    -- crop_program holds, exactly what close_quote_as_short releases).
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'product_id', b.product_id, 'product_name', p.product_name, 'unit', p.inventory_unit,
             'booked', b.booked, 'drawn', COALESCE(d.qty, 0), 'held', COALESCE(h.qty, 0))
           ORDER BY p.product_name), '[]'::jsonb)
      INTO v_lines
      FROM (SELECT product_id, SUM(COALESCE(total_units_needed, 0)) AS booked
              FROM quote_items WHERE quote_id = v_src.id AND product_id IS NOT NULL GROUP BY 1) b
      JOIN products p ON p.id = b.product_id
      LEFT JOIN (SELECT x.product_id, SUM(x.q) AS qty
                   FROM (SELECT product_id, COALESCE(quantity_drawn, 0) AS q FROM quote_product_draws WHERE quote_id = v_src.id
                         UNION ALL
                         SELECT product_id, COALESCE(quantity_drawn, 0) FROM job_product_draws WHERE quote_id = v_src.id) x
                  GROUP BY 1) d ON d.product_id = b.product_id
      LEFT JOIN (SELECT product_id, SUM(quantity) AS qty FROM inventory_holds
                  WHERE source_id = v_src.id AND is_active AND hold_type = 'crop_program' GROUP BY 1) h
             ON h.product_id = b.product_id;

    v_blockers := public._rollover_open_work_20270417(v_src.id);

    RETURN jsonb_build_object(
      'role', 'successor',
      'state', CASE WHEN jsonb_array_length(v_blockers) > 0 THEN 'blocked' ELSE 'ready' END,
      'source', jsonb_build_object('id', v_src.id, 'quote_number', v_src.quote_number, 'season', v_src.season,
                                   'status', v_src.status,
                                   'farm_name', (SELECT farm_name FROM customers WHERE id = v_src.customer_id)),
      'open_since', v_link.send_checked_at,
      'lines', v_lines,
      'blockers', v_blockers,
      'replaced_by', CASE WHEN v_replaced THEN jsonb_build_object('id', v_succ.id, 'quote_number', v_succ.quote_number) END);
  END IF;

  IF v_replaced THEN
    RETURN jsonb_build_object('role', 'source', 'state', 'replaced',
      'successor', jsonb_build_object('id', v_succ.id, 'quote_number', v_succ.quote_number));
  END IF;
  RETURN jsonb_build_object('role', 'none', 'state', 'none');
END;
$function$;

-- Open work on a booking that stops the rollover close: an order not yet fulfilled, cancelled or voided, and a
-- scheduled or in-progress job.
CREATE FUNCTION public._rollover_open_work_20270417(p_quote_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT COALESCE(jsonb_agg(w.item ORDER BY w.kind, w.num), '[]'::jsonb)
    FROM (SELECT 'order' AS kind, o.order_number AS num,
                 jsonb_build_object('kind', 'order', 'id', o.id, 'number', o.order_number, 'status', o.status) AS item
            FROM orders o
           WHERE o.quote_id = p_quote_id AND o.deleted_at IS NULL AND o.status IN ('confirmed', 'partially_fulfilled')
          UNION ALL
          SELECT 'job', j.job_number,
                 jsonb_build_object('kind', 'job', 'id', j.id, 'number', j.job_number, 'status', j.status,
                                    'date', COALESCE(j.schedule_date, j.job_date))
            FROM jobs j
           WHERE j.quote_id = p_quote_id AND j.deleted_at IS NULL AND j.status IN ('scheduled', 'in_progress')) w;
$function$;

-- Close the rest of the old booking from the new one (B7). The close itself is close_quote_as_short's.
CREATE FUNCTION public.close_rolled_over_source(p_new_quote_id uuid, p_performed_by uuid DEFAULT NULL::uuid,
                                                p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_link quote_rollover_sources%ROWTYPE;
  v_new quotes%ROWTYPE;
  v_src quotes%ROWTYPE;
  v_work jsonb;
  v_result jsonb;
BEGIN
  IF p_idempotency_key IS NULL OR btrim(p_idempotency_key) = '' THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED: close_rolled_over_source requires p_idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF v_actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
  IF p_performed_by IS NOT NULL AND p_performed_by IS DISTINCT FROM v_actor THEN RAISE EXCEPTION 'ACTOR_MISMATCH'; END IF;
  IF NOT EXISTS (SELECT 1 FROM profiles WHERE id = v_actor AND is_active = true AND role IN ('admin', 'sales_rep')) THEN
    RAISE EXCEPTION 'INSUFFICIENT_ROLE';
  END IF;

  SELECT * INTO v_link FROM quote_rollover_sources WHERE quote_id = p_new_quote_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ROLLOVER_CLOSE_NOT_ROLLED: this booking was not rolled over from another one';
  END IF;
  -- New booking first, then the old one: the same order as its first Send (the Send check locks the old booking
  -- after the new one's row), so the two cannot deadlock.
  SELECT * INTO v_new FROM quotes WHERE id = p_new_quote_id FOR SHARE;
  SELECT * INTO v_src FROM quotes WHERE id = v_link.source_quote_id FOR UPDATE;
  -- Owner first, before naming any open work or replaying: the same rule and words as the quotes close guard
  -- (_enforce_booking_live_job_rules), which still runs on the close itself.
  IF v_src.id IS NOT NULL AND NOT public.is_admin()
     AND (NOT public.is_sales_rep() OR v_src.created_by IS DISTINCT FROM v_actor) THEN
    RAISE EXCEPTION 'BOOKING_NOT_YOURS: booking % is another rep''s, so only that rep or an admin can close it short.',
      v_src.quote_number USING ERRCODE = 'P0001';
  END IF;
  -- Already closed short: close_quote_as_short replays this key's receipt or answers already_closed, even if the new
  -- booking, or the old one, has since been deleted (a retry after a lost reply; Sol B7 MED 11, r2 MED 8).
  IF v_src.id IS NOT NULL AND v_src.status = 'closed_short' THEN
    v_result := public.close_quote_as_short(v_src.id, v_actor, 'rollover-close:' || p_idempotency_key);
    RETURN v_result || jsonb_build_object('new_quote_id', p_new_quote_id);
  END IF;
  IF v_new.id IS NULL OR v_new.deleted_at IS NOT NULL OR NOT (v_link.send_checked_at IS NOT NULL AND v_new.status IN ('sent', 'revised', 'accepted', 'closed_short', 'closed_by_application')) THEN
    RAISE EXCEPTION 'ROLLOVER_CLOSE_NOT_SENT: send this booking before closing the rest of the one it came from';
  END IF;
  IF v_src.id IS NULL OR v_src.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'ROLLOVER_SOURCE_NOT_OPEN: the booking this came from was removed';
  END IF;
  IF v_src.status NOT IN ('sent', 'revised') THEN
    RAISE EXCEPTION 'ROLLOVER_SOURCE_NOT_OPEN: % is % and has nothing left to close', v_src.quote_number, v_src.status;
  END IF;
  IF v_src.status <> 'closed_short' THEN
    v_work := public._rollover_open_work_20270417(v_src.id);
    IF jsonb_array_length(v_work) > 0 THEN
      RAISE EXCEPTION 'ROLLOVER_SOURCE_HAS_OPEN_WORK: % still has open work: %. Finish or cancel it, then close the rest.',
        v_src.quote_number,
        (SELECT string_agg((w->>'number') || ' (' || (w->>'kind') || ', ' || replace(w->>'status', '_', ' ') || ')', ', ')
           FROM jsonb_array_elements(v_work) w)
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  v_result := public.close_quote_as_short(v_src.id, v_actor, 'rollover-close:' || p_idempotency_key);
  RETURN v_result || jsonb_build_object('new_quote_id', p_new_quote_id);
END;
$function$;

REVOKE ALL ON FUNCTION public._rollover_open_work_20270417(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.get_rollover_close_state(uuid), public.close_rolled_over_source(uuid, uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_rollover_close_state(uuid), public.close_rolled_over_source(uuid, uuid, text)
  TO authenticated, service_role;

DO $postflight$
BEGIN
  IF to_regprocedure('public._rollover_quote_to_season_replay_impl_20261015(uuid,integer,uuid,text)')::oid
       IS DISTINCT FROM (SELECT impl_oid FROM pg_temp.rollover_close_prompt_tx) THEN
    RAISE EXCEPTION 'ROLLOVER_CLOSE_PROMPT_POSTFLIGHT: the replace must keep the function OID';
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM pg_proc p
        WHERE p.oid = to_regprocedure('public._rollover_quote_to_season_replay_impl_20261015(uuid,integer,uuid,text)')
          AND md5(replace(p.prosrc, chr(13), '')) = '211e0475c5d11cad15596f8b4cc2ee90'
          AND p.proowner = 'postgres'::regrole AND p.prosecdef
          AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
          AND ARRAY(SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                      FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE' ORDER BY 1)
              IS NOT DISTINCT FROM ARRAY['postgres']::text[]) THEN
    RAISE EXCEPTION 'ROLLOVER_CLOSE_PROMPT_POSTFLIGHT: the rollover body, owner, search_path or grants drifted';
  END IF;
  IF (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = 'public.quotes'::regclass AND t.tgname = 'a1_rollover_send_guard_20270417'
        AND t.tgenabled = 'O' AND t.tgfoid = to_regprocedure('public._rollover_send_guard_20270417()')) <> 1
     OR (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = 'public.quotes'::regclass AND t.tgname = 'a1_rollover_restore_guard_20270417'
           AND t.tgenabled = 'O' AND t.tgfoid = to_regprocedure('public._rollover_restore_guard_20270417()')) <> 1
     OR EXISTS (SELECT 1
                  FROM unnest(ARRAY['public._rollover_send_guard_20270417()', 'public._rollover_restore_guard_20270417()', 'public._rollover_firm_qty_20270417(uuid)',
                                    'public._rollover_firm_remainder_20270417(uuid)', 'public._rollover_open_work_20270417(uuid)',
                                    'public._rollover_store_totals_20270417(uuid)']) f(sig),
                       unnest(ARRAY['anon', 'authenticated', 'service_role']) r(role)
                 WHERE has_function_privilege(r.role, f.sig, 'EXECUTE'))
     OR has_function_privilege('anon', 'public.close_rolled_over_source(uuid,uuid,text)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.get_rollover_close_state(uuid)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.close_rolled_over_source(uuid,uuid,text)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.get_rollover_close_state(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'ROLLOVER_CLOSE_PROMPT_POSTFLIGHT: the Send check trigger or a grant is wrong';
  END IF;
END
$postflight$;
