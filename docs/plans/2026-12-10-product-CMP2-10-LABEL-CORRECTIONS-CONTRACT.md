# CMP2-10 "correct from label": behavior contract

Written 2026-12-10 against `origin/staging` `65f734effd` and the production database (read-only). Mason's decisions CMP2-8 and CMP2-10 (2026-12-09) are recorded in `docs/plans/2026-12-09-product-CMP2A-CONTRACT.md`; D-Z is in `docs/plans/2026-10-29-product-GRAND-PLAN.md` ("Where chemistry comes from").

## Facts

| Fact | Source |
|---|---|
| D-Z gate: `_parent_chemistry_epa_refusal(parent)` returns a refusal when any registration on the parent has a usable EPA number. `_apply_parent_chemistry` checks it for every non-`epa` mode; on a gated parent a correction may only retire a typed row or do a same-name, no-CAS swap. `change` of any row refuses. | `20270105110000_epa_chemistry_proposals.sql:1086`; `20270306130000_epa_gated_same_name_swap.sql:53-330` |
| Typed rows survive EPA: in `epa` mode, a row whose `source <> 'epa_lookup'` raises `CHEMISTRY_TYPED_ROW_KEPT`; the proposal sorter classes it `differs_typed` (shown, never written). | same file; `20270107100000_epa_long_name_keeps_cas_match.sql:37` (`_epa_proposal_items`, newest body) |
| The sorter matches an EPA entry with a CAS by CAS, then (on a miss) a same-name parent row with no CAS; an entry with no CAS by name against all the parent's rows. No match → `add` / `add_name_only`, and the unmatched parent row → `missing_from_epa`. A typed row whose value EPA repeats exactly (`pct_ww`, `active_ingredient`) is `confirm`, and the commit then leaves it as it is. | same |
| Stale proposals: a proposal sorted before a chemistry change is held (`chemistry_changed`) on commit; the batch commit re-sorts with `_epa_proposal_items` at save. | `20270105110000:959-968`; `20270130100000_epa_batch_commit_checks_at_save.sql:217` |
| Halex GT (100-1282, liquid): Glyphosate `1071-83-6` 20.5 / S-Metolachlor 20.5 / Mesotrione 2.05, all `pct_ww`, `active_ingredient`, `source epa_lookup`, chemistry_version 1. | production, read 2026-12-10 |
| Roundup 5.4# (Bucc 5 Extra, 55467-15, liquid): one row, Glyphosate **acid** `1071-83-6` 53.8 % `pct_ww` `active_ingredient`, `epa_lookup`. EPA's own entry for 55467-15 carries the acid CAS. | production |
| Glyphosate, isopropylamine salt `38641-94-0` exists (used by the Roundup generic parent). Its acid link is added by `20270422190000_ingredient_acid_links_fill.sql` (staging only; production with the next release). | production; staging migration |
| Readers of `product_parent_ingredients`: Product Master chemistry screens, setup workbook, EPA proposal/batch screens, active costs (`_parent_active_cost_rows`, handles `lb_per_gal` and acid basis), the CMP-2 page (future). **No** quote, job, invoice, field-app, report or PDF reads it. Production has no view on the table; the 15 functions that mention it are all chemistry, EPA, ingredient-review or workbook functions. | grep of `src/` and migrations; production `pg_depend` / `pg_proc` read 2026-12-10 |
| `_product_parent_replay` refuses a missing key, takes an advisory lock on the key (an identical retry waits, then gets the receipt) and refuses a reused key with other content. | `20261108120000_product_parents.sql:492-507` |
| A commit refuses to accept any difference class (`EPA_DECISION_NOT_WRITABLE`). | `20270105110000:929-932` |
| Strength storage: one active row per (parent, ingredient); one value with `strength_unit` `pct_ww`/`lb_per_gal` and `strength_basis` `active_ingredient`/`acid_equivalent`. `_check_parent_chemistry` refuses lb/gal on non-liquids, acid-equivalent on a form with no acid link, and totals over 100 %/20 lb/gal. | `20261209100000_product_chemistry.sql:236-258, 789-860` |

## 1. Outcome and authority

**Result.** On a product whose chemistry comes from EPA (D-Z gated), an admin corrects one or more of its ingredient rows from that product's own label: the form the row points at, its strength basis, and its strength (including label lb/gal on liquids). A label link and a reason are required; the change is logged; a later EPA lookup shows the difference and never overwrites it.

**Smallest change (one migration, then one screen PR):**
1. Private writer `_apply_label_correction(parent, corrections, epa_registration, label_url, reason)` (no app grants). Not a new mode of `_apply_parent_chemistry`: that md5-pinned function and its D-Z gate stay untouched, and no client-settable flag can open the gate.
2. Admin RPCs on the existing preview → save pattern: `preview_parent_label_correction(p_parent_id, p_corrections, p_epa_registration, p_label_url)` and `correct_parent_chemistry_from_label(p_parent_id, p_expected_chemistry_version, p_expected_preview_fingerprint, p_corrections, p_epa_registration, p_label_url, p_reason, p_idempotency_key text DEFAULT NULL)`; the key is required.
3. **New column** `product_parent_ingredients.replaced_by_row_id` (nullable, only on retired rows): set by a label form move on the row it retired. Why: the EPA refresh must remember which EPA identity the admin replaced on this product; nothing stores that today, and inferring it from today's acid links would also hide genuine second forms on products nobody corrected (challenge #11).
4. Re-issue `_epa_proposal_items` with one step that only acts on recorded replacements (section 2).
5. Screen: a "Correct from label" action on the chemistry section of a gated product, admin only, opening a new modal (`src/components/products/LabelCorrectionModal.tsx`).

No new table, status, trigger or job. The log is the existing `product_chemistry_events` row: `event_type 'corrected'`, `evidence` = label link, `after_values.source_path = 'label'` and `after_values.label_correction = {epa_registration, label_url, label_accepted_on, row_ids, moves[{from_row_id, from_ingredient_id, from_name, from_cas, to_row_id, to_ingredient_id, to_name, to_cas}]}`.

**Files expected.** PR 1: `supabase/migrations/<stamp>_cmp2_label_corrections.sql`, `docs/changelog.d/…`, `docs/reference/migrations.d/…`, `docs/reference/rpc-functions.md`, a real-schema proof script under `scripts/smoke/`. PR 2: `src/components/products/LabelCorrectionModal.tsx` (+ test), `src/components/products/ProductChemistrySection.tsx`, `src/lib/productChemistry.ts`, `src/types/index.ts`, `src/types/supabase.ts`. No quote screen, no `components/ui`.

**Who may act.**

| Action | admin | sales_rep / others |
|---|---|---|
| Preview or save a label correction | yes | refused (`ADMIN_REQUIRED`) by both RPCs |
| See the button | yes (gated product, active parent) | hidden |

**What the server checks itself** (inputs are locators):
- actor = `auth.uid()` and `is_admin()`; the parent exists, is active and is D-Z gated by the server's own gate (an ungated parent is refused: "use the normal correction");
- `p_epa_registration` is one of **this** parent's registrations (generic, size, brand or legacy brand, via `_epa_find_link`). A parent is one formulation by PAR-1's rule (grand plan §13: misgrouped sizes need a reviewed move), so any of its registrations' labels describes it; the preview lists every size with its own EPA number for the admin to confirm;
- each correction states the row's **whole resulting statement** `{row_id, ingredient_id, strength_value, strength_unit, strength_basis}`, nothing else; `row_id` is an active row of this parent, at most once;
- `ingredient_id` equal to the row's own keeps the form. A different one must be active, a form of the **same chemical** by the stored one-step link (`COALESCE(canonical_ingredient_id, id)` equal on both), and not on the product **before the save** nor chosen twice (so the order of corrections never matters);
- `strength_value` is a JSON number > 0, ≤ 100 % or ≤ 20 lb/gal, ≤ 10 decimals (no "unknown"); `lb_per_gal` only on liquids and `acid_equivalent` only on an acid or a linked form (via `_check_parent_chemistry`);
- something differs per row (a changed link alone counts: correcting the citation is allowed and logged);
- `p_label_url` is an `http(s)://` link ≤ 1000 characters; reason via `_product_parent_reason`.
Source is forced to `label` and `source_note` to the link.

**Not allowed here:** adding or retiring an ingredient, moving to a different chemical, changing modes of action by hand, fertilizer rows. Those stay with EPA proposals (D-Z).

## 2. State and failure

**Writes (one transaction, all-or-nothing).** `_replay` on the key → `_lock_parent_chemistry` with the expected version (parent FOR UPDATE, which also blocks brand and size inserts; members FOR SHARE; ingredient-list lock) → fingerprint check → for each correction: same form → update the row (value, `strength_unknown=false`, unit, basis, `source='label'`, note = link, `row_version+1`); new form → insert the new row, retire the old one with `replaced_by_row_id` = the new row, and move each active mode-of-action row to the new form **as `typed`** (EPA confirmed it for the old form) → `_check_parent_chemistry` → `chemistry_version+1` → one event. Any refusal rolls back everything.

**EPA refresh.**
- Same-form corrections (Halex GT): the row's source is no longer `epa_lookup`, so EPA's figure is `differs_typed`, unticked; it can't be accepted (`EPA_DECISION_NOT_WRITABLE`) and the `epa` writer refuses typed rows (`CHEMISTRY_TYPED_ROW_KEPT`). If EPA ever repeats the label value exactly it is `confirm` and the commit leaves the row unchanged.
- Form moves (Roundup): one added step in `_epa_proposal_items`, run only when an entry matched no active row and is not EPA-flagged as conflicting: find this parent's retired rows of the entry's chemical (CAS, or name when EPA gives none) that carry `replaced_by_row_id`, follow the chain to the active row(s). One → `differs_identity`, unticked, never written, note "A label correction replaced <EPA name> with <form> on this product; kept"; more than one → `epa_conflict`. The row is not reported `missing_from_epa`. If another EPA entry already matched that row exactly, the existing final pass marks both as conflicts (never written).
- Products with no recorded move get exactly today's output (proved by comparing the old and new sorters).
- Proposals sorted before a correction: a manual commit returns `held` (`chemistry_changed`, or `relinked` / `registration_changed` first); the batch commit re-sorts at save. Either way nothing is written to the corrected rows; the admin runs a fresh lookup.

**Existing rows.** Nothing is changed by the migration; the new column starts NULL everywhere (postflight checks it), so every stored and future proposal sorts as today until an admin makes a form move. Read-only check on staging after apply: for each open proposal whose `chemistry_version` is still current, the new sorter's items equal the stored items.

**Readers of changed values.** Only current-work Product Master readers (list above); no past-work reader exists, so no snapshot question arises.

**Timing.** Double click / retry: same idempotency key + same request → the stored result; same key + different request → refused. Two admins: the second save fails `CHEMISTRY_STALE` or `CHEMISTRY_PREVIEW_CHANGED`. Late preview response: the save needs that preview's fingerprint; the screen keeps only the latest preview.

**Undo.** Another label correction (with a link and reason): the form can be moved back (the chain is followed, so the refresh still matches) and any figure re-entered. History keeps every event. Not offered: restoring `source='epa_lookup'` or an "unknown" strength. Retiring a corrected row with the normal correction stays possible, as for any typed row on a gated product (D-Z); a later EPA lookup then offers the chemical again as an ordinary add. A reviewer cannot accept EPA's value over a label correction (CMP2-11, Mason 2026-12-10: A).

**Rollout.** The deployed app calls none of the new RPCs; an admin could call them directly before the screen ships, which is the same authority the screen gives. The extra sorter step changes nothing until a form move exists. **Rollback:** a forward migration revoking EXECUTE on the two RPCs. It keeps the column and the new sorter: re-issuing the old sorter would offer a moved product's EPA form as an "add" and could put glyphosate on twice. Order: hide the screen first, then revoke.

## 3. Delivery

PR 1 (database) → staging, gates Luna → Sol → `/security-review`, applied on staging, merged. PR 2 (screen) merges only after PR 1 is live on staging. Production gets both with the next release; the acid-link fill must be live there first (the Roundup move needs it).

## 4. Proof cases (local real-schema database, then staging)

Script: `scripts/smoke/prove-cmp2-label-corrections-real-schema.mjs` (`CMP2_LABEL_CORRECTIONS_PROOF_PASS`). Expected values come from the labels (worksheet part B) and Mason's rules.

| # | When … | Then … | Proof |
|---|---|---|---|
| P1 | admin corrects Halex GT: glyphosate 2.09 lb/gal `acid_equivalent`, S-metolachlor 2.09 lb/gal, mesotrione 0.209 lb/gal, with the 100-1282 label link and a reason | three rows updated, `source='label'`, note = link; version +1; one `corrected` event with link, registration, label date, row ids | SQL as admin (harness); screen on staging |
| P2 | admin moves Roundup 5.4# Glyphosate 53.8 % → "Glyphosate, isopropylamine salt" | old row retired with `replaced_by_row_id`; salt row active; HRAC row moved as `typed`; move in the event | same |
| P3 | sales rep calls preview or save; anon; anyone calls the writer | `ADMIN_REQUIRED` / permission denied; nothing written | harness as each role; staging as a rep login |
| P4 | EPA lookup of 100-1282 after P1 | three `differs_typed`, none ticked; accepting one refused; commit keeps the label values | harness |
| P5 | EPA lookup of 55467-15 after P2, with and without CAS | `differs_identity` against the salt row, not `add`; commit leaves one glyphosate row | harness |
| P6 | form move to another chemical, to another chemical's salt, onto another row's form | refused | harness |
| P7 | lb/gal on dry; acid basis on an unlinked form; 0, > limit, > 10 decimals, unknown, numeric string; extra field; no / non-http link; blank reason; another product's registration; another product's row; same row twice; no change; empty | refused, nothing written | harness |
| P8 | ungated or inactive parent | refused | harness |
| P9 | same key + same request twice; same key + other content; stale version; changed preview; no key | one change, receipt returned; mismatch, stale, changed and missing key refused | harness |
| P10 | proposal sorted before P1, committed after | held (`chemistry_changed`) | harness |
| P11 | active-cost reader on corrected Halex GT | runs, no error | harness |
| P12 | second move (IPA → potassium salt) then EPA lookup | EPA's acid follows the chain to the current row | harness |
| P13 | no move recorded | new sorter output = old sorter output on every fixture; a genuine second form (acid on a potassium-salt premix) is still an `add` | harness |
| P14 | a two-row save whose second row fails; A→B with B→C in either order | nothing changes; refused in both orders | harness |
| P15 | staging: exact IDs before P1/P2 | Halex GT's glyphosate record is the acid (`is_parent_form`), the IPA salt links to it (fraction 0.741) | read-only query on staging |

## Open business decisions

- **CMP2-11 "accept EPA over a label correction":** when a refresh shows EPA's figure against a label correction, may the reviewer accept EPA's figure there?
  - **A (recommended):** no button. The difference stays visible; to change it, an admin does another label correction, citing the label. Smallest, nothing can silently undo a correction.
  - **B:** add an "accept EPA's value" choice on those rows, recorded as an EPA decision (source back to `epa_lookup`). One more database change and screen.
  - **Mason, 2026-12-10: A.** No accept-EPA button; another label correction is the only way to change a corrected row.

## Challenge round 1 (Astra, high, 2026-12-10): 65 findings, settled

Full output kept outside the repo. Contract changes above settle: #1 (registration chosen and checked against the product; PAR-1 one-formulation rule), #2 (server gate decides; screen shows the action only when the server preview allows), #4 (registration + label date logged), #7 (P15), #9/#10 (P11, production dependency read), #11-#19, #21, #57, #64 (recorded replacements instead of a family rule; precedence after the existing branches; chain for repeat moves; rollback keeps the sorter), #15 (facts corrected), #20 (confirm stated), #22 (note on the item), #23 (P4/P5 commit cases), #24 (hold paths stated), #26/#27/#29/#30/#31 (writer rules and P7/P14), #34 (modes move as typed), #36/#37 (whole statement per row; link-only fix allowed), #38 (event JSON path), #40 (P14), #41 (preview takes the link and registration), #43/#44 (registration re-checked at save under the parent lock), #48/#49 (key required; replay helper locks on the key, cited), #50 (postflight checks owner, SECURITY DEFINER, search_path, grants), #54/#55 (undo stated), #58/#59 (new column starts empty; staging compares stored proposals), #60 (rollback order).

Declined with reason: #3 (any active row on a gated product may be corrected from its label; zero rows: nothing to correct, button hidden); #5 (EPA label links are dated per label; retaining copies is out of scope); #6 (the label figures are Mason's worksheet part B, read from the labels; entering live values is his data step); #8 (settled by CMP2-8: label lb/gal replaces the stored %); #25/#53 (existing EPA screens already handle held proposals with a fresh lookup); #28 (a label states the figure; no unknowns); #32 (the per-unit lower-bound total is DM-1's settled rule); #33 (one-hop link is conservative: a chained link is refused, never widened); #35 (retiring a typed row on a gated product is D-Z's existing rule; a later lookup offers it back); #39 (mode-of-action rows on parents are empty live; the event records them); #42/#45/#46/#47/#52 (screen PR requirements: save enabled only after a current, unrefused preview of that exact draft; responses bound to parent and draft; original row ids used); #51 (harness calls run as `authenticated` with real JWT claims; staging check uses real logins); #56 → CMP2-11; #61/#62/#63 (delivery: staging first; production after the release that carries the acid-link fill); #65 (adopted as the staging checks).

## Challenge round 2 (Astra, high, targeted re-check, 2026-12-10): 40 findings, settled

Fixed: #14/#15 (the preview fingerprint now also binds the EPA number, the label link and each size's name, role, active flag and EPA number: `_label_correction_fingerprint`; a swapped link is refused `CHEMISTRY_PREVIEW_CHANGED`, proof P9); #19 (the link needs a host; a query or fragment may follow it directly, Luna r1 #3); #20 (IDs must be the canonical lowercase spelling, so the fingerprint covers exactly what is written); #1/#11/#12 (the chain only follows rows of the same product, up to 1000 moves, and history that never ends (a loop or over 1000 moves) is an unticked `epa_conflict`, never an `add`; a chain whose last row was retired on purpose counts as no history, so EPA offers the chemical again as an add (Luna r1 #2), proof P12); #17/#18 (wording: the event's `label_accepted_on` is the registration's recorded label date at save, and the label link is the admin's attestation that it is this product's label; the server checks only that the EPA number belongs to the product).

Refuted by the run or the code: #24/#25 (preview succeeds with a null reason and rolls everything back, P1/P9; like the existing chemistry preview it skips event ID numbers, which carry no meaning); #31 (the table has RLS with SELECT-only policies: no client can write the column); #32 (`is_admin()` returns a boolean from `EXISTS`, never null; a signed-in non-admin is refused, P3); #26 (a target form cannot already be on the product, so it has no mode rows to collide with); #37 (478 live ingredient rows).

Declined as rare, named follow-ups (only reachable after repeated or unusual corrections, catalog renames, or duplicate no-CAS namesakes; each fails safe as an unticked, unwritable item or a refusal): #2/#3/#9 (history matched by today's catalog CAS/name), #4/#5/#6/#10 (precedence between active no-CAS namesakes and history), #7 (a later label genuinely listing both the old and new form: both show as conflicts; resolving needs an "add separately" path), #8 (intermediate forms act as EPA aliases), #13 (a same-name no-CAS swap after a label move), #16 (brand-row locks), #27 (correcting only the cited registration), #28 (50 rows per save; products carry at most a handful), #21/#22/#23/#29/#30/#33/#34 (existing DM-1 preview/replay patterns), #35/#36 (rollback: if the sorter step itself is faulty, a forward migration amends it; revoking first stops new moves), #38/#39/#40 (P13 compares old and new sorters on the same snapshot; staging adds the live checks).

## Coordination

- CMP-2 package A (Brand vs Generic) was not started (2026-12-10). When it is, its reader must use active rows only: a row with `replaced_by_row_id` is always `retired` (CHECK).

## Settled for Luna

- Luna r1 #1 (history matched by the replaced ingredient's current CAS; a later catalog CAS edit of that unused record loses the match): deferred, rare. Same as Astra round 2 #2/#3/#9. Follow-up: match history against the CAS and name recorded in the move's event.
