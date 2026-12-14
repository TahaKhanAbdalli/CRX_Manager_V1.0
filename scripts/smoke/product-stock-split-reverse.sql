-- Reverse of 20270416060000_product_stock_split.sql. Run last, in the same transaction as
-- product-stock-split-followups-reverse.sql and product-stock-split-products-page-reverse.sql (in that order).
-- Drops the Split stock functions and record table ONLY while no split has been recorded. Once a split exists,
-- undo it by splitting back (the record and both ledger rows stay); never delete product_stock_splits rows.
-- Lock before any query, so even a REPEATABLE READ snapshot is taken after every earlier split has committed.
-- Receipt, return and count tables first: a reversal or cancel locks its table, then reads the split
-- table in its guard trigger, so the same order here means rollback waits instead of deadlocking.
LOCK TABLE public.receiving_records, public.returns, public.cycle_counts IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.product_stock_splits IN ACCESS EXCLUSIVE MODE;
DO $reverse$
BEGIN
  IF EXISTS (SELECT 1 FROM public.product_stock_splits) THEN
    RAISE EXCEPTION 'PRODUCT_STOCK_SPLITS_EXIST: splits are recorded; split back instead of reversing the migration';
  END IF;
END;
$reverse$;
DROP TRIGGER product_stock_split_guard_count_reversal ON public.cycle_counts;
DROP TRIGGER product_stock_split_guard_return_cancel ON public.returns;
DROP TRIGGER product_stock_split_guard_receipt_reversal ON public.receiving_records;
DROP FUNCTION public._product_stock_split_guard_count_reversal();
DROP FUNCTION public._product_stock_split_guard_return_cancel();
DROP FUNCTION public._product_stock_split_guard_receipt_reversal();
DROP FUNCTION public._product_stock_split_still_out(uuid, timestamptz);
DROP FUNCTION public.split_product_stock(uuid, uuid, integer, text, text, jsonb, text);
DROP FUNCTION public.preview_product_stock_split(uuid, uuid, integer);
DROP FUNCTION public._product_stock_split_receipt(public.product_stock_splits);
DROP FUNCTION public._product_stock_split_preview(uuid, uuid, integer);
DROP FUNCTION public._product_stock_split_history(uuid);
DROP FUNCTION public._product_stock_split_pair_refusal(uuid, uuid);
DROP FUNCTION public._product_stock_split_brands(uuid);
DROP FUNCTION public._product_stock_split_actor();
DROP TABLE public.product_stock_splits;
DROP FUNCTION public.refuse_product_stock_split_mutation();
NOTIFY pgrst, 'reload schema';
