-- Reverse of 20270422180000_m15_chemical_sale_history.sql (M15). Ship as its own reviewed migration if needed.
-- Read-only report: dropping it changes no data. Revert the app's Sales view in the same step (it calls this function).
SET LOCAL lock_timeout = '5s';
DROP FUNCTION public.get_chemical_sale_history(date, date, uuid, uuid, text, text, text);
