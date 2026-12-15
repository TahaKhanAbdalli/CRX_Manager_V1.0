-- Invented CMP-2 fixture for a disposable local database only.
-- Requires one active admin profile. Never run against staging or production.
-- Browser walkthrough: apply this file to local Supabase after `supabase db reset`, then sign in locally.
BEGIN;
SET LOCAL session_replication_role = replica;

DO $fixture$
DECLARE
  v_admin uuid;
BEGIN
  SELECT id INTO v_admin FROM public.profiles WHERE role = 'admin' AND is_active ORDER BY id LIMIT 1;
  IF v_admin IS NULL THEN RAISE EXCEPTION 'CMP2_FIXTURE_ADMIN_REQUIRED'; END IF;
  IF EXISTS (SELECT FROM public.product_parents WHERE id BETWEEN
      '7c7a0000-0000-4000-8000-000000000101'::uuid AND '7c7a0000-0000-4000-8000-000000000120'::uuid) THEN
    RAISE EXCEPTION 'CMP2_FIXTURE_ALREADY_INSTALLED: use a fresh local database';
  END IF;

  INSERT INTO public.active_ingredients
    (id, name, canonical_ingredient_id, canonical_fraction, fraction_basis, is_parent_form, created_by, updated_by)
  VALUES
    ('7c7a0000-0000-4000-8000-000000000001', 'CMP2 Proof Glyphosate', NULL, NULL, NULL, true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000002', 'CMP2 Proof S-Metolachlor', NULL, NULL, NULL, true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000003', 'CMP2 Proof Mesotrione', NULL, NULL, NULL, true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000004', 'CMP2 Proof Dry Active', NULL, NULL, NULL, true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000005', 'CMP2 Proof Single Active', NULL, NULL, NULL, true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000006', 'CMP2 Proof Glyphosate Salt', '7c7a0000-0000-4000-8000-000000000001', 0.741, 'acid_equivalent', false, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000007', 'CMP2 Proof Other Active', NULL, NULL, NULL, true, v_admin, v_admin);

  INSERT INTO public.epa_registrations (epa_registration, registration_status, source, created_by, updated_by)
  SELECT reg, 'active', 'Invented CMP-2 local proof fixture', v_admin, v_admin
  FROM (VALUES
    ('90000-1001'), ('90000-1002'), ('90000-1003'), ('90000-1004'), ('90000-1005'),
    ('90000-1006'), ('90000-1007'), ('90000-1008'), ('90000-1009'), ('90000-1010'),
    ('90000-1011'), ('90000-1012'), ('90000-1013'), ('90000-1014'), ('90000-1015'), ('90000-1016')
  ) r(reg);

  INSERT INTO public.product_parents
    (id, name, product_form, formulation_type, generic_epa_registration, category, is_active, created_by, updated_by)
  VALUES
    ('7c7a0000-0000-4000-8000-000000000101', '[CMP2 PROOF] Three-active brand', 'liquid', 'SC', '90000-1001', 'Herbicide', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000102', '[CMP2 PROOF] Exact generic copy one', 'liquid', 'SC', '90000-1002', 'Herbicide', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000103', '[CMP2 PROOF] Exact generic copy two', 'liquid', 'SC', '90000-1003', 'Herbicide', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000104', '[CMP2 PROOF] Glyphosate reference', 'liquid', 'SL', '90000-1004', 'Herbicide', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000105', '[CMP2 PROOF] S-Metolachlor reference', 'liquid', 'SL', '90000-1005', 'Herbicide', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000106', '[CMP2 PROOF] Mesotrione reference', 'liquid', 'SL', '90000-1006', 'Herbicide', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000107', '[CMP2 PROOF] Alternate glyphosate reference', 'liquid', 'SL', '90000-1007', 'Herbicide', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000108', '[CMP2 PROOF] Wrong-chemical generic', 'liquid', 'SL', '90000-1008', 'Herbicide', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000109', '[CMP2 PROOF] Premix generic', 'liquid', 'SC', '90000-1009', 'Herbicide', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000110', '[CMP2 PROOF] Single-active brand', 'liquid', 'SL', '90000-1010', 'Herbicide', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000111', '[CMP2 PROOF] Single-active generic', 'liquid', 'SL', '90000-1011', 'Herbicide', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000112', '[CMP2 PROOF] Dry brand', 'dry', 'WDG', '90000-1012', 'Herbicide', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000113', '[CMP2 PROOF] Dry generic', 'dry', 'WDG', '90000-1013', 'Herbicide', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000114', '[CMP2 PROOF] Salt-form brand', 'liquid', 'SL', '90000-1014', 'Herbicide', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000115', '[CMP2 PROOF] Incomplete premix brand', 'liquid', 'SC', '90000-1015', 'Herbicide', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000116', '[CMP2 PROOF] Empty category row', 'liquid', 'SC', NULL, 'Herbicide', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000117', '[CMP2 PROOF] Truncated premix brand', 'liquid', 'SC', '90000-1016', 'Herbicide', true, v_admin, v_admin);

  INSERT INTO public.products
    (id, product_name, sku, category, manufacturer, container_size, unit_size, current_cost,
     tier1_price, tier2_price, tier3_price, is_active, epa_registration, product_form,
     inventory_unit, container_unit, container_type, rate_per_acre, rate_unit)
  VALUES
    ('7c7a0000-0000-4000-8000-000000000301', '[CMP2 PROOF] Brand 1 gal', 'CMP2-B-1', 'Herbicide', 'CMP2', 1, 'Gal', 8, 20, 22, 7, true, '90000-1001', 'liquid', 'Gal', 'Gal', 'Jug', 64, 'fl oz'),
    ('7c7a0000-0000-4000-8000-000000000302', '[CMP2 PROOF] Brand 2.5 gal', 'CMP2-B-25', 'Herbicide', 'CMP2', 2.5, 'Gal', 8, 24, 25, 6, true, '90000-1001', 'liquid', 'Gal', 'Gal', 'Jug', 64, 'fl oz'),
    ('7c7a0000-0000-4000-8000-000000000303', '[CMP2 PROOF] Brand unpriced size', 'CMP2-B-0', 'Herbicide', 'CMP2', 1, 'Gal', 8, NULL, 25, 6, true, '90000-1001', 'liquid', 'Gal', 'Gal', 'Jug', 64, 'fl oz'),
    ('7c7a0000-0000-4000-8000-000000000304', '[CMP2 PROOF] Brand bulk', 'CMP2-B-BULK', 'Herbicide', 'CMP2', NULL, 'Gal', 8, 18, 21, 6, true, '90000-1001', 'liquid', 'Gal', 'Gal', 'Mini-Bulk', 64, 'fl oz'),
    ('7c7a0000-0000-4000-8000-000000000311', '[CMP2 PROOF] Copy one 1 gal', 'CMP2-C1-1', 'Herbicide', 'CMP2', 1, 'Gal', 17, 18, 20, 22, true, '90000-1002', 'liquid', 'Gal', 'Gal', 'Jug', 64, 'fl oz'),
    ('7c7a0000-0000-4000-8000-000000000312', '[CMP2 PROOF] Copy one inactive size', 'CMP2-C1-X', 'Herbicide', 'CMP2', 2.5, 'Gal', 17, NULL, 18, 20, false, '90000-1002', 'liquid', 'Gal', 'Gal', 'Jug', 64, 'fl oz'),
    ('7c7a0000-0000-4000-8000-000000000321', '[CMP2 PROOF] Copy two 1 gal', 'CMP2-C2-1', 'Herbicide', 'CMP2', 1, 'Gal', 17, 17, 19, 21, true, '90000-1003', 'liquid', 'Gal', 'Gal', 'Jug', 64, 'fl oz'),
    ('7c7a0000-0000-4000-8000-000000000331', '[CMP2 PROOF] Glyphosate ref', 'CMP2-G-GLY', 'Herbicide', 'CMP2', 1, 'Gal', 20, 5, 6, 4, true, '90000-1004', 'liquid', 'Gal', 'Gal', 'Jug', NULL, NULL),
    ('7c7a0000-0000-4000-8000-000000000341', '[CMP2 PROOF] S-Metolachlor ref', 'CMP2-G-SMET', 'Herbicide', 'CMP2', 1, 'Gal', 20, 20, 21, 8, true, '90000-1005', 'liquid', 'Gal', 'Gal', 'Jug', NULL, NULL),
    ('7c7a0000-0000-4000-8000-000000000351', '[CMP2 PROOF] Mesotrione ref', 'CMP2-G-MESO', 'Herbicide', 'CMP2', 1, 'Gal', 20, 10, 11, 7, true, '90000-1006', 'liquid', 'Gal', 'Gal', 'Jug', NULL, NULL),
    ('7c7a0000-0000-4000-8000-000000000361', '[CMP2 PROOF] Alternate glyphosate ref', 'CMP2-G-GLY-ALT', 'Herbicide', 'CMP2', 2.5, 'Gal', 20, 6, 7, 5, true, '90000-1007', 'liquid', 'Gal', 'Gal', 'Jug', NULL, NULL),
    ('7c7a0000-0000-4000-8000-000000000371', '[CMP2 PROOF] Wrong chemical', 'CMP2-G-WRONG', 'Herbicide', 'CMP2', 1, 'Gal', 10, 8, 9, 7, true, '90000-1008', 'liquid', 'Gal', 'Gal', 'Jug', NULL, NULL),
    ('7c7a0000-0000-4000-8000-000000000381', '[CMP2 PROOF] Premix generic', 'CMP2-G-PREMIX', 'Herbicide', 'CMP2', 1, 'Gal', 10, 8, 9, 7, true, '90000-1009', 'liquid', 'Gal', 'Gal', 'Jug', NULL, NULL),
    ('7c7a0000-0000-4000-8000-000000000391', '[CMP2 PROOF] Single brand', 'CMP2-SB', 'Herbicide', 'CMP2', 1, 'Gal', 4, 10, 10, 7, true, '90000-1010', 'liquid', 'Gal', 'Gal', 'Jug', 1, 'Gal'),
    ('7c7a0000-0000-4000-8000-000000000392', '[CMP2 PROOF] Single brand genuine zero tier', 'CMP2-SB-ZERO', 'Herbicide', 'CMP2', 1, 'Gal', 4, 0, 10, 8, true, '90000-1010', 'liquid', 'Gal', 'Gal', 'Jug', 1, 'Gal'),
    ('7c7a0000-0000-4000-8000-000000000401', '[CMP2 PROOF] Single generic', 'CMP2-SG', 'Herbicide', 'CMP2', 1, 'Gal', 9, 8, 10, 8, true, '90000-1011', 'liquid', 'Gal', 'Gal', 'Jug', NULL, NULL),
    ('7c7a0000-0000-4000-8000-000000000411', '[CMP2 PROOF] Dry brand', 'CMP2-DB', 'Herbicide', 'CMP2', 1, 'Lb', 4, 10, 10, 7, true, '90000-1012', 'dry', 'Lb', 'Lb', 'Bag', 1, 'lb'),
    ('7c7a0000-0000-4000-8000-000000000421', '[CMP2 PROOF] Dry generic', 'CMP2-DG', 'Herbicide', 'CMP2', 1, 'Lb', 9, 8, 10, 8, true, '90000-1013', 'dry', 'Lb', 'Lb', 'Bag', NULL, NULL),
    ('7c7a0000-0000-4000-8000-000000000431', '[CMP2 PROOF] Salt brand', 'CMP2-SALT', 'Herbicide', 'CMP2', 1, 'Gal', 4, 10, 10, 7, true, '90000-1014', 'liquid', 'Gal', 'Gal', 'Jug', 64, 'fl oz'),
    ('7c7a0000-0000-4000-8000-000000000441', '[CMP2 PROOF] Incomplete premix', 'CMP2-INCOMPLETE', 'Herbicide', 'CMP2', 1, 'Gal', 4, 10, 10, 7, true, '90000-1015', 'liquid', 'Gal', 'Gal', 'Jug', 64, 'fl oz'),
    ('7c7a0000-0000-4000-8000-000000000451', '[CMP2 PROOF] Empty category row', 'CMP2-EMPTY', 'Herbicide', 'CMP2', 1, 'Gal', NULL, NULL, NULL, NULL, true, NULL, 'liquid', 'Gal', 'Gal', 'Jug', NULL, NULL),
    ('7c7a0000-0000-4000-8000-000000000461', '[CMP2 PROOF] Truncated premix', 'CMP2-TRUNCATED', 'Herbicide', 'CMP2', 1, 'Gal', 4, 10, 10, 7, true, '90000-1016', 'liquid', 'Gal', 'Gal', 'Jug', 64, 'fl oz');

  INSERT INTO public.product_parent_members (product_id, parent_id, size_role, added_by)
  VALUES
    ('7c7a0000-0000-4000-8000-000000000301', '7c7a0000-0000-4000-8000-000000000101', 'package', v_admin),
    ('7c7a0000-0000-4000-8000-000000000302', '7c7a0000-0000-4000-8000-000000000101', 'package', v_admin),
    ('7c7a0000-0000-4000-8000-000000000303', '7c7a0000-0000-4000-8000-000000000101', 'package', v_admin),
    ('7c7a0000-0000-4000-8000-000000000304', '7c7a0000-0000-4000-8000-000000000101', 'bulk', v_admin),
    ('7c7a0000-0000-4000-8000-000000000311', '7c7a0000-0000-4000-8000-000000000102', 'package', v_admin),
    ('7c7a0000-0000-4000-8000-000000000312', '7c7a0000-0000-4000-8000-000000000102', 'package', v_admin),
    ('7c7a0000-0000-4000-8000-000000000321', '7c7a0000-0000-4000-8000-000000000103', 'package', v_admin),
    ('7c7a0000-0000-4000-8000-000000000331', '7c7a0000-0000-4000-8000-000000000104', 'package', v_admin),
    ('7c7a0000-0000-4000-8000-000000000341', '7c7a0000-0000-4000-8000-000000000105', 'package', v_admin),
    ('7c7a0000-0000-4000-8000-000000000351', '7c7a0000-0000-4000-8000-000000000106', 'package', v_admin),
    ('7c7a0000-0000-4000-8000-000000000361', '7c7a0000-0000-4000-8000-000000000107', 'package', v_admin),
    ('7c7a0000-0000-4000-8000-000000000371', '7c7a0000-0000-4000-8000-000000000108', 'package', v_admin),
    ('7c7a0000-0000-4000-8000-000000000381', '7c7a0000-0000-4000-8000-000000000109', 'package', v_admin),
    ('7c7a0000-0000-4000-8000-000000000391', '7c7a0000-0000-4000-8000-000000000110', 'package', v_admin),
    ('7c7a0000-0000-4000-8000-000000000392', '7c7a0000-0000-4000-8000-000000000110', 'package', v_admin),
    ('7c7a0000-0000-4000-8000-000000000401', '7c7a0000-0000-4000-8000-000000000111', 'package', v_admin),
    ('7c7a0000-0000-4000-8000-000000000411', '7c7a0000-0000-4000-8000-000000000112', 'package', v_admin),
    ('7c7a0000-0000-4000-8000-000000000421', '7c7a0000-0000-4000-8000-000000000113', 'package', v_admin),
    ('7c7a0000-0000-4000-8000-000000000431', '7c7a0000-0000-4000-8000-000000000114', 'package', v_admin),
    ('7c7a0000-0000-4000-8000-000000000441', '7c7a0000-0000-4000-8000-000000000115', 'package', v_admin),
    ('7c7a0000-0000-4000-8000-000000000451', '7c7a0000-0000-4000-8000-000000000116', 'package', v_admin),
    ('7c7a0000-0000-4000-8000-000000000461', '7c7a0000-0000-4000-8000-000000000117', 'package', v_admin);

  UPDATE public.products SET pricing_version = 2
   WHERE id = '7c7a0000-0000-4000-8000-000000000392';

  INSERT INTO public.product_parent_chemistry_state (parent_id, chemistry_version, updated_by)
  SELECT id, 1, v_admin FROM public.product_parents WHERE id BETWEEN
    '7c7a0000-0000-4000-8000-000000000101'::uuid AND '7c7a0000-0000-4000-8000-000000000117'::uuid;

  INSERT INTO public.product_parent_ingredients
    (parent_id, ingredient_id, strength_value, strength_unit, strength_basis, source, source_note, created_by, updated_by)
  VALUES
    ('7c7a0000-0000-4000-8000-000000000101', '7c7a0000-0000-4000-8000-000000000001', 2.09, 'lb_per_gal', 'acid_equivalent', 'label', 'invented CMP2 proof label', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000101', '7c7a0000-0000-4000-8000-000000000002', 2.09, 'lb_per_gal', 'active_ingredient', 'label', 'invented CMP2 proof label', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000101', '7c7a0000-0000-4000-8000-000000000003', 0.209, 'lb_per_gal', 'active_ingredient', 'label', 'invented CMP2 proof label', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000102', '7c7a0000-0000-4000-8000-000000000001', 2.09, 'lb_per_gal', 'acid_equivalent', 'label', 'invented CMP2 proof label', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000102', '7c7a0000-0000-4000-8000-000000000002', 2.09, 'lb_per_gal', 'active_ingredient', 'label', 'invented CMP2 proof label', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000102', '7c7a0000-0000-4000-8000-000000000003', 0.209, 'lb_per_gal', 'active_ingredient', 'label', 'invented CMP2 proof label', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000103', '7c7a0000-0000-4000-8000-000000000001', 2.09, 'lb_per_gal', 'acid_equivalent', 'label', 'invented CMP2 proof label', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000103', '7c7a0000-0000-4000-8000-000000000002', 2.09, 'lb_per_gal', 'active_ingredient', 'label', 'invented CMP2 proof label', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000103', '7c7a0000-0000-4000-8000-000000000003', 0.209, 'lb_per_gal', 'active_ingredient', 'label', 'invented CMP2 proof label', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000104', '7c7a0000-0000-4000-8000-000000000001', 4, 'lb_per_gal', 'acid_equivalent', 'label', 'invented CMP2 proof label', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000105', '7c7a0000-0000-4000-8000-000000000002', 7.64, 'lb_per_gal', 'active_ingredient', 'label', 'invented CMP2 proof label', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000106', '7c7a0000-0000-4000-8000-000000000003', 4, 'lb_per_gal', 'active_ingredient', 'label', 'invented CMP2 proof label', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000107', '7c7a0000-0000-4000-8000-000000000001', 4, 'lb_per_gal', 'acid_equivalent', 'label', 'invented CMP2 proof label', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000108', '7c7a0000-0000-4000-8000-000000000007', 4, 'lb_per_gal', 'active_ingredient', 'label', 'invented CMP2 proof label', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000109', '7c7a0000-0000-4000-8000-000000000001', 7.64, 'lb_per_gal', 'acid_equivalent', 'label', 'invented CMP2 proof label', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000109', '7c7a0000-0000-4000-8000-000000000002', 4, 'lb_per_gal', 'active_ingredient', 'label', 'invented CMP2 proof label', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000110', '7c7a0000-0000-4000-8000-000000000005', 4, 'lb_per_gal', 'active_ingredient', 'label', 'invented CMP2 proof label', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000111', '7c7a0000-0000-4000-8000-000000000005', 4, 'lb_per_gal', 'active_ingredient', 'label', 'invented CMP2 proof label', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000112', '7c7a0000-0000-4000-8000-000000000004', 50, 'pct_ww', 'active_ingredient', 'label', 'invented CMP2 proof label', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000113', '7c7a0000-0000-4000-8000-000000000004', 50, 'pct_ww', 'active_ingredient', 'label', 'invented CMP2 proof label', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000114', '7c7a0000-0000-4000-8000-000000000006', 2.09, 'lb_per_gal', 'acid_equivalent', 'label', 'invented CMP2 proof label', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000114', '7c7a0000-0000-4000-8000-000000000003', 0.209, 'lb_per_gal', 'acid_equivalent', 'label', 'invented CMP2 proof label', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000115', '7c7a0000-0000-4000-8000-000000000001', 2.09, 'lb_per_gal', 'acid_equivalent', 'label', 'invented CMP2 proof label', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000115', '7c7a0000-0000-4000-8000-000000000002', 2.09, 'lb_per_gal', 'active_ingredient', 'label', 'invented CMP2 proof label', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000117', '7c7a0000-0000-4000-8000-000000000001', 2.09, 'lb_per_gal', 'acid_equivalent', 'label', 'invented CMP2 proof label', v_admin, v_admin);

  INSERT INTO public.product_parent_modes_of_action (parent_id, ingredient_id, scheme, group_code, source, created_by, updated_by)
  VALUES
    ('7c7a0000-0000-4000-8000-000000000101', '7c7a0000-0000-4000-8000-000000000001', 'HRAC', '9', 'typed', v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000114', '7c7a0000-0000-4000-8000-000000000006', 'HRAC', '2', 'typed', v_admin, v_admin);

  INSERT INTO public.product_rates
    (parent_id, basis, source, low, recommended, high, unit, is_quoting_default, status, approved_by,
     approved_at, origin, basis_confirmed, created_by, updated_by)
  VALUES
    ('7c7a0000-0000-4000-8000-000000000101', 'per_acre', 'house_standard', 64, 64, 64, 'fl_oz', true, 'approved', v_admin, now(), 'manual', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000104', 'per_acre', 'house_standard', 1, 1, 1, 'fl_oz', true, 'approved', v_admin, now(), 'manual', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000105', 'per_acre', 'house_standard', 1, 1, 1, 'pt', true, 'approved', v_admin, now(), 'manual', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000106', 'per_acre', 'house_standard', 1, 1, 1, 'fl_oz', true, 'approved', v_admin, now(), 'manual', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000107', 'per_acre', 'house_standard', 1, 1, 1, 'fl_oz', true, 'approved', v_admin, now(), 'manual', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000110', 'per_acre', 'house_standard', 1, 1, 1, 'gal', true, 'approved', v_admin, now(), 'manual', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000111', 'per_acre', 'house_standard', 1, 1, 1, 'gal', true, 'approved', v_admin, now(), 'manual', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000112', 'per_acre', 'house_standard', 1, 1, 1, 'lb', true, 'approved', v_admin, now(), 'manual', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000113', 'per_acre', 'house_standard', 1, 1, 1, 'lb', true, 'approved', v_admin, now(), 'manual', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000114', 'per_acre', 'house_standard', 64, 64, 64, 'fl_oz', true, 'approved', v_admin, now(), 'manual', true, v_admin, v_admin),
    ('7c7a0000-0000-4000-8000-000000000115', 'per_acre', 'house_standard', 64, 64, 64, 'fl_oz', true, 'approved', v_admin, now(), 'manual', true, v_admin, v_admin);

  -- Governed, current-revision evidence for a genuine zero tier price. The evening change is already December 14 in UTC.
  INSERT INTO public.cost_history
    (product_id, changed_by, old_cost, new_cost, old_tier1_price, new_tier1_price,
     change_note, change_source, change_reason, old_pricing_version, new_pricing_version, price_source, changed_at)
  VALUES
    ('7c7a0000-0000-4000-8000-000000000392', v_admin, 4, 4, 10, 0,
     'Invented CMP2 proof change', 'products_inline', 'Invented CMP2 proof governed zero', 1, 2,
     'Invented CMP2 proof data', '2026-12-13 20:00:00-06'::timestamptz);

  INSERT INTO public.epa_lookups
    (parent_id, epa_registration, link_kind, link_id, registration_version, chemistry_version, status, requested_by, recorded_at)
  SELECT pp.id, pp.generic_epa_registration, 'parent', pp.id, 1, 1, 'recorded', v_admin, clock_timestamp()
  FROM public.product_parents pp WHERE pp.id BETWEEN
    '7c7a0000-0000-4000-8000-000000000101'::uuid AND '7c7a0000-0000-4000-8000-000000000115'::uuid
    UNION ALL
  SELECT pp.id, pp.generic_epa_registration, 'parent', pp.id, 1, 1, 'recorded', v_admin, clock_timestamp()
  FROM public.product_parents pp WHERE pp.id = '7c7a0000-0000-4000-8000-000000000117';

  INSERT INTO public.epa_chemistry_proposals
    (lookup_id, parent_id, epa_registration, link_kind, link_id, registration_version, chemistry_version,
     status, epa_input, items, epa_summary, decided_by, decided_at, created_by)
  SELECT l.id, l.parent_id, l.epa_registration, l.link_kind, l.link_id, 1, 1, 'committed',
    jsonb_build_object('ingredients', CASE l.parent_id
      WHEN '7c7a0000-0000-4000-8000-000000000101'::uuid THEN jsonb_build_array(
        jsonb_build_object('key','name:CMP2 Proof Glyphosate','name','CMP2 Proof Glyphosate','cas',NULL,'strength',2.09,'conflict',false,'ambiguous',false,'cas_note',NULL),
        jsonb_build_object('key','name:CMP2 Proof S-Metolachlor','name','CMP2 Proof S-Metolachlor','cas',NULL,'strength',2.09,'conflict',false,'ambiguous',false,'cas_note',NULL),
        jsonb_build_object('key','name:CMP2 Proof Mesotrione','name','CMP2 Proof Mesotrione','cas',NULL,'strength',0.209,'conflict',false,'ambiguous',false,'cas_note',NULL))
      WHEN '7c7a0000-0000-4000-8000-000000000102'::uuid THEN jsonb_build_array(
        jsonb_build_object('key','name:CMP2 Proof Glyphosate','name','CMP2 Proof Glyphosate','cas',NULL,'strength',2.09,'conflict',false,'ambiguous',false,'cas_note',NULL),
        jsonb_build_object('key','name:CMP2 Proof S-Metolachlor','name','CMP2 Proof S-Metolachlor','cas',NULL,'strength',2.09,'conflict',false,'ambiguous',false,'cas_note',NULL),
        jsonb_build_object('key','name:CMP2 Proof Mesotrione','name','CMP2 Proof Mesotrione','cas',NULL,'strength',0.209,'conflict',false,'ambiguous',false,'cas_note',NULL))
      WHEN '7c7a0000-0000-4000-8000-000000000103'::uuid THEN jsonb_build_array(
        jsonb_build_object('key','name:CMP2 Proof Glyphosate','name','CMP2 Proof Glyphosate','cas',NULL,'strength',2.09,'conflict',false,'ambiguous',false,'cas_note',NULL),
        jsonb_build_object('key','name:CMP2 Proof S-Metolachlor','name','CMP2 Proof S-Metolachlor','cas',NULL,'strength',2.09,'conflict',false,'ambiguous',false,'cas_note',NULL),
        jsonb_build_object('key','name:CMP2 Proof Mesotrione','name','CMP2 Proof Mesotrione','cas',NULL,'strength',0.209,'conflict',false,'ambiguous',false,'cas_note',NULL))
      WHEN '7c7a0000-0000-4000-8000-000000000115'::uuid THEN jsonb_build_array(
        jsonb_build_object('key','name:CMP2 Proof Glyphosate','name','CMP2 Proof Glyphosate','cas',NULL,'strength',2.09,'conflict',false,'ambiguous',false,'cas_note',NULL),
        jsonb_build_object('key','name:CMP2 Proof S-Metolachlor','name','CMP2 Proof S-Metolachlor','cas',NULL,'strength',2.09,'conflict',false,'ambiguous',false,'cas_note',NULL),
        jsonb_build_object('key','name:CMP2 Proof Mesotrione','name','CMP2 Proof Mesotrione','cas',NULL,'strength',0.209,'conflict',false,'ambiguous',false,'cas_note',NULL))
      WHEN '7c7a0000-0000-4000-8000-000000000117'::uuid THEN jsonb_build_array(
        jsonb_build_object('key','name:CMP2 Proof Glyphosate','name','CMP2 Proof Glyphosate','cas',NULL,'strength',2.09,'conflict',false,'ambiguous',false,'cas_note',NULL),
        jsonb_build_object('key','name:CMP2 Proof S-Metolachlor','name','CMP2 Proof S-Metolachlor','cas',NULL,'strength',2.09,'conflict',false,'ambiguous',false,'cas_note',NULL))
      ELSE (SELECT COALESCE(jsonb_agg(jsonb_build_object('key','name:' || ai.name,'name',ai.name,'cas',NULL,
          'strength',ppi.strength_value,'conflict',false,'ambiguous',false,'cas_note',NULL) ORDER BY ai.name), '[]'::jsonb)
        FROM public.product_parent_ingredients ppi JOIN public.active_ingredients ai ON ai.id = ppi.ingredient_id
        WHERE ppi.parent_id = l.parent_id AND ppi.status = 'active') END,
      'label', '{}'::jsonb), '[]'::jsonb, '{}'::jsonb, v_admin, clock_timestamp(), v_admin
  FROM public.epa_lookups l
  WHERE l.parent_id BETWEEN '7c7a0000-0000-4000-8000-000000000101'::uuid AND '7c7a0000-0000-4000-8000-000000000115'::uuid
     OR l.parent_id = '7c7a0000-0000-4000-8000-000000000117';
END;
$fixture$;
COMMIT;
