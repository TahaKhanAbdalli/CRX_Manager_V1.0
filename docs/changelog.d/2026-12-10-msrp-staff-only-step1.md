## 2026-12-10 — MSRP staff-only, step 1 of 3 (migration 20270423110000_msrp_staff_only_step1)

Mason, 2026-12-10: MSRP is staff-only; drivers must not read it at the database. Contract:
`docs/plans/2026-12-10-msrp-staff-only-CONTRACT.md`.

- New `get_product_msrp(uuid[])`: active admin, sales rep or office users read each product's MSRP with its
  inventory unit. Drivers, applicators, inactive users and anon are refused.
- An MSRP change now moves `products.pricing_version` (trigger `trigger_z_version_product_msrp`), so Product
  Detail's existing version guard protects MSRP once the screens stop reading the column.
- Product change history: MSRP rows are visible to staff only; every other row is unchanged.
- Not yet done: screens still read `products.msrp_cents` directly (step 2) and the column is still readable by
  every signed-in user until step 3 revokes it in a later release.

Proof: `node scripts/smoke/prove-msrp-staff-only-step1-real-schema.mjs` (local real-schema database; prints
`MSRP_STAFF_ONLY_STEP1_PROOF_PASS`). Not applied to staging or production.
