-- Reverse of 20270423200000_split_stock_activity_feed.sql. Run as one transaction.
-- Drops the trigger and its function. Feed lines already written stay (the feed is append-only history).
DROP TRIGGER IF EXISTS trg_product_stock_split_activity_feed ON public.product_stock_splits;
DROP FUNCTION IF EXISTS public.trg_product_stock_split_activity_feed();
