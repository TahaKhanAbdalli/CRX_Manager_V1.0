-- Reverse of 20270423110000_msrp_staff_only_step1.sql: restores the pre-step-1 state exactly.
-- No data moves: the function and trigger move no stored value, and MSRP values and history rows are untouched.
BEGIN;
SET LOCAL lock_timeout = '5s';
DROP FUNCTION IF EXISTS public.get_product_msrp(uuid[]);
DROP TRIGGER IF EXISTS trigger_z_version_product_msrp ON public.products;
DROP FUNCTION IF EXISTS public.version_product_msrp();
DROP POLICY product_change_history_select ON public.product_change_history;
CREATE POLICY product_change_history_select ON public.product_change_history
  FOR SELECT TO authenticated USING ((SELECT public.is_active_profile()));
COMMIT;
