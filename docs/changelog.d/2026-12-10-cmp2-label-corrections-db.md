## 2026-12-10 - label corrections on EPA products (CMP2-10, database half)

`20270423120000_cmp2_label_corrections.sql`. Decisions: Mason 2026-12-09 (CMP2-10, CMP2-8) and 2026-12-10 (CMP2-11: A). Contract: `docs/plans/2026-12-10-product-CMP2-10-LABEL-CORRECTIONS-CONTRACT.md`.

**What changes:**
- An admin can correct an ingredient row on a product whose chemistry comes from EPA, from that product's own label: the strength (including lb/gal on liquids), the basis (a.i. or acid equivalent), and the salt or ester form of the same chemical. The label link, the EPA number it is for, and a reason are required; one `corrected` event records them.
- New admin RPCs `preview_parent_label_correction` and `correct_parent_chemistry_from_label` (idempotency key required); private writer `_apply_label_correction`.
- New column `product_parent_ingredients.replaced_by_row_id`: set only on the row a label form move retired.
- The EPA proposal sorter follows those recorded moves: a later EPA lookup shows EPA's form as a difference against the corrected row (never written), instead of offering it as a new ingredient. Corrected strengths already show as differences and are never overwritten.

**What does not change:** no existing rows; the new column starts empty, so every proposal sorts as before until an admin makes a form move. No quote, invoice, field or report reads these rows.

**Proof:** `node scripts/smoke/prove-cmp2-label-corrections-real-schema.mjs` prints `CMP2_LABEL_CORRECTIONS_PROOF_PASS`.

**Rollback:** a reviewed migration revoking EXECUTE on the two RPCs. The column and sorter stay, so moved products never get their EPA form added twice.
