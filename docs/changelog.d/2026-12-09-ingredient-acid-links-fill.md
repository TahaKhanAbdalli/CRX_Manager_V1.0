## 2026-12-09 - salt and ester ingredients linked to their acid (CMP-2 data job)

`20270422190000_ingredient_acid_links_fill.sql` (data only). Approved by Mason 2026-12-09 (CMP2-9 "one time update", "worksheet yes").

**What changes:**
- The 31 salt and ester ingredient forms now point at their acid, with the acid share. Examples: glyphosate isopropylamine salt → glyphosate, 0.741; 2,4-D choline salt → 2,4-D, 0.6818.
- 16 acid records are created, and the five existing ones (glyphosate, clopyralid, imazamox, imazethapyr, indole-3-butyric acid) are marked as acids.
- The record named "Glufosinate", which carries the glufosinate-ammonium CAS, becomes "Glufosinate-ammonium" and links to a new "Glufosinate" acid.

**Why:** acid-equivalent amounts can now be computed, which the Brand vs Generic comparison needs.

**What does not change:** no product's ingredient rows. Each affected product gets a chemistry version bump and a 'corrected' event, like the admin screen's own edit.

**Shares:** acid molecular weight ÷ form molecular weight (PubChem), spot-checked against label acid-equivalent statements.

**Proof:** `node scripts/smoke/prove-ingredient-acid-links-fill-real-schema.mjs` prints `INGREDIENT_ACID_LINKS_FILL_PROOF_PASS`.

**Rollback:** a reviewed migration that clears the links, un-flags the five acids, renames the record back and retires the 16 created acids.
