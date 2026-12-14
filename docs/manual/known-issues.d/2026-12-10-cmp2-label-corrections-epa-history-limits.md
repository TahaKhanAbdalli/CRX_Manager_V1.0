## 2026-12-10 — CMP2-10 label corrections: EPA-history known limits

**Severity:** LOW. **Area:** Product chemistry (EPA lookups after a label form move). **Status:** ACCEPTED (rare; reviewed in the CMP2-10 contract, Astra round 2 and Luna round 1).
**Owner:** Mason (product master). **Tracked:** `docs/plans/2026-12-10-product-CMP2-10-LABEL-CORRECTIONS-CONTRACT.md` (round 2 settlement, "Settled for Luna"); migration `20270423120000_cmp2_label_corrections`.

Each case fails safe: an EPA item the history cannot place shows unticked, or as an add the reviewer sees before saving.

1. **History is matched by today's catalog CAS and name.** If someone later edits the CAS or name of the replaced ingredient record, a later EPA lookup may offer the old form again as an add. Fix later: match against the CAS and name recorded in the move's event.
2. **Duplicate no-CAS namesakes.** When two ingredient records share a name and have no CAS, an active namesake can take precedence over the recorded move.
3. **A later label genuinely listing both the old and the new form** shows both as conflicts; there is no "add as a separate ingredient" path yet.
4. **Every intermediate form counts as replaced.** After A→B→C, an EPA entry for B is treated as the move, not as a new ingredient.
5. **A same-name no-CAS swap after a label move** (normal correction) breaks the chain; EPA may then offer the old form as an add.
