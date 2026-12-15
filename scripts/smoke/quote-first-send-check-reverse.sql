-- Rollback for 20270430120000_quote_first_send_check. Run as ONE transaction:
--   psql -X -v ON_ERROR_STOP=1 -1 -f scripts/smoke/quote-first-send-check-reverse.sql
-- Drops the first-send check (trigger a_quote_first_send_ready_20270430120000, its function, and quote_is_rollover_draft): a never-sent draft
-- is again frozen as stored (KI-193 reopens; the app still saves it first). Versions already made are untouched.
-- It refuses unless the trigger and function are the ones 20270430120000 installed (a later fix is never dropped).

SET LOCAL lock_timeout = '5s';
CREATE TEMP TABLE quote_first_send_check_reverse_20270430120000_tx ON COMMIT DROP AS
SELECT pg_current_xact_id()::text AS transaction_id;

DO $pre$
BEGIN
  IF to_regclass('pg_temp.quote_first_send_check_reverse_20270430120000_tx') IS NULL THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_REVERSE: run this file as one transaction';
  END IF;
  IF (SELECT transaction_id FROM pg_temp.quote_first_send_check_reverse_20270430120000_tx) IS DISTINCT FROM pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_REVERSE: run this file as one transaction';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.quote_versions'::regclass
                  AND tgname = 'a_quote_first_send_ready_20270430120000'
                  AND tgfoid = to_regprocedure('public._quote_first_send_ready_20270430120000()'))
     OR NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure('public._quote_first_send_ready_20270430120000()')
                  AND md5(replace(p.prosrc, chr(13), '')) = '4ae5f1dae2c9702c58937cd408c9fea9')
     OR NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure('public.quote_is_rollover_draft(uuid)')
                  AND md5(replace(p.prosrc, chr(13), '')) = 'eaeb2a66e7ebd36a483d0756f2ee26f1') THEN
    RAISE EXCEPTION 'QUOTE_FIRST_SEND_CHECK_REVERSE: the check is not the one 20270430120000 installed; write a reviewed rollback for the current one instead';
  END IF;
END
$pre$;

DROP TRIGGER a_quote_first_send_ready_20270430120000 ON public.quote_versions;
DROP FUNCTION public._quote_first_send_ready_20270430120000();
DROP FUNCTION public.quote_is_rollover_draft(uuid);
