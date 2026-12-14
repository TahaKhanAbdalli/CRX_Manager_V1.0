-- Rollback for 20270428170000_quote_per_acre_from_rate. Run as ONE transaction (psql -1).
-- Removes the per-acre trigger and its function: hand-typed quantity lines go back to the save_quote
-- figure (quantity ÷ acres) at their next save. Values stored meanwhile stay (valid values). Deletes no rows.
SET LOCAL lock_timeout = '5s';

DROP TRIGGER IF EXISTS trigger_d_quote_item_per_acre_from_rate ON public.quote_items;
DROP FUNCTION IF EXISTS public._quote_item_per_acre_from_rate_20270428();
