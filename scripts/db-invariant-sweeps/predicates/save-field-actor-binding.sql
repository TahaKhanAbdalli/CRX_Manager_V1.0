-- predicate: save-field-actor-binding
-- Fail closed unless the exact reviewed save_field body from migration
-- 20261107140000 (20260729222311's actor binding plus the KI-31 FIELD_NOT_FOUND
-- check) is installed. Any body change requires a fresh security
-- review and an intentional fingerprint update.
-- Two accepted shapes: that body as public.save_field itself (before KI-10
-- batch 4d), or that body renamed unchanged to _save_field_replay_impl_20261015
-- behind the exact reviewed batch 4d wrapper (20261114200000, live 2026-11-06),
-- or that wrapper in front of the field application FP-1 impl body
-- (20270303120000_field_split_versions: splits saved through the versioned writer),
-- or that same body plus two refusals (20270413110000_field_split_refuses_zero_share_and_odd_primary),
-- or that body writing only the listed changed details (20270417075000_save_field_writes_only_changed_details,
-- #3076, live 2026-12-10; same actor gate, p_performed_by unused after it).

WITH pins AS (
  SELECT '1db4e4fe60469c50dcb4ae5ae892fb0781919422f8624cc3626368195f1850cf'::text AS reviewed_body,
         '54bc2ac100ec93402ce3990b387b8b7f2bd2549e7746dfe2d72162ceaba345c7'::text AS batch4d_wrapper,
         '3eecc3b2332ddf224dd1bb75e7a58871c75375d7c3e5f2104f002d4791d52fe0'::text AS fp1_impl,
         '670d16f4b8299ea3fd9b1b14b67a7364a5253c68383673af9be0f7b6ef29adb5'::text AS fp1_refusals_impl,
         '6255aa839883b4340936b9b79b04019ed43f2d7c5032d8b021844fc7d914486a'::text AS changed_details_impl
), installed AS (
  SELECT p.proname, encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex') AS body_sha
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname IN ('save_field', '_save_field_replay_impl_20261015')
    AND oidvectortypes(p.proargtypes) = 'uuid, jsonb, jsonb, uuid, text'
)
SELECT 'save_field(uuid, jsonb, jsonb, uuid, text)' AS violation_key
FROM pins
WHERE NOT EXISTS (
  SELECT 1 FROM installed
  WHERE proname = 'save_field' AND body_sha = pins.reviewed_body
)
AND NOT (
  EXISTS (SELECT 1 FROM installed WHERE proname = 'save_field' AND body_sha = pins.batch4d_wrapper)
  AND EXISTS (SELECT 1 FROM installed WHERE proname = '_save_field_replay_impl_20261015'
              AND body_sha IN (pins.reviewed_body, pins.fp1_impl, pins.fp1_refusals_impl, pins.changed_details_impl))
);
