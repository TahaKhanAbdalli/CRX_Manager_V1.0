# Behavior contract: merge the duplicate Zeta-Cypermethrin ingredient records (#2515)

Read at `origin/staging` d417112a90; live facts from read-only queries on 2026-12-09.

## Outcome and authority

- **Result:** live has one active Zeta-Cypermethrin ingredient record instead of three, so a later group fill (IRAC 3A) can match it by name. Nothing on any product changes except which record its Zeta-Cypermethrin row points at.
- **Smallest change:** one data-only migration that calls the app's own reviewed functions, the same ones the admin "Chemistry correction" screen uses for a same-name swap (PR #2523, applied live 2026-11-28) and the ingredient screen uses to retire a record. No new function, table, column, lock or flag.
  1. `preview_parent_chemistry_correction` + `correct_parent_chemistry` with one change `{kind: ingredient, action: swap, row_id, ingredient_id: <kept>}` on Hero and on Gen Mustang Maxx.
  2. `retire_active_ingredient` on the two emptied records (refuses if anything still uses them).
- **Files:** `supabase/migrations/<stamp>_merge_zeta_cypermethrin_duplicates.sql`, its `docs/reference/migrations.d/` note, `docs/changelog.d/` record, a real-schema prover under `scripts/smoke/`, this contract.
- **Who acts:** the migration runs as the database owner and sets the signed-in user, for this transaction only, to Mason's admin profile (`22c1fc50…`), who approves the merge. That is a record of who approved, the same as the MOA-1 loads' fixed actor, not a permission grant; the called functions still run their admin check (`is_admin()` on that profile) and every refusal. Nothing the screen sends is involved.
- **Records (live, 2026-12-09):**

  | Record | Product row | Strength | Source | Ingredient groups | Product groups |
  |---|---|---|---|---|---|
  | `adbebef3` **kept** | Mustang Maxx `5116346f` | 9.15 % w/w | epa_lookup | none | none |
  | `44eeb632` merged | Hero `cf843e34` (Hero has 2 active rows) | 3.75 % w/w | epa_lookup | none | none |
  | `8f53f9ff` merged | Gen Mustang Maxx `6e64d860` | 9.15 % w/w | epa_lookup | none | none |

  All three: no CAS, no acid-form link, not a parent form, status active, one product row each (active and total). Kept record: the one on the brand product the issue names (`adbebef3`, per the #2523 follow-up order).

## State and failure

- **Automatic record changes:** none at run time beyond this one-off merge, which Mason approves explicitly before the live apply (D-AA: merges are queued for Mason, never automatic).
- **Rules that always hold (one transaction, all or nothing):**
  - The swap's own checks: same name, neither record has a CAS, same acid-form settings, same ingredient-level groups. Any difference refuses the whole file.
  - Each product keeps exactly its ingredient rows, strengths, units, basis, source and note; the old product row is retired (kept as history), a new active row points at the kept record; product groups move with their own source (none exist today).
  - Hero's and Gen Mustang Maxx's chemistry versions go from 1 to 2 with one `corrected` chemistry event each (reason + evidence) by Mason; Mustang Maxx and its row are not touched (version 1, row unchanged).
  - Each merged record is retired with a reason naming the kept record, one `retired` ingredient event; never deleted.
- **Preflight (refuses, changes nothing):** the three records (full IDs in the migration header: no CAS, no acid link either way, no groups, record version 1, exactly three records with that name), their product rows (by row ID: strength, unit, basis, source), all three chemistry versions = 1, Hero 2 / Gen Mustang Maxx 1 active rows, both products EPA-numbered, approver an active admin; otherwise `ZETA_MERGE_PREFLIGHT`. After signing in it checks `auth.uid()` is Mason. Each preview must have no refusal, a fingerprint, `changed`, version 1 and no created ingredient. Versions passed to the saves are the reviewed ones (1), never re-read.
- **Staging and fresh databases:** none of the three records present -> skip with a NOTICE (the precedent of `20270419130000`); some present in another state -> refuse.
- **Already merged:** both duplicates retired, one active Zeta record (the kept one), all three products on it, no active row on a duplicate, and the two `corrected` events with this reason -> `already merged`, nothing written.
- **Postflight:** exactly one active record with name_key `zeta-cypermethrin`; Hero, Gen Mustang Maxx and Mustang Maxx each have one active row on it with the old strength, unit, basis, source and note; Mustang Maxx's row untouched (version 1); the two old rows retired (not deleted); Hero 2 and Gen Mustang Maxx 1 active rows; chemistry versions 2, 2, 1. The prover also checks the total row count (old + 2) and every event.
- **Existing rows / readers:** retired product rows and retired ingredients are already handled by every reader (statuses `active`/`retired` exist and are used by the swap path today). Only the five chemistry tables hold ingredient IDs by foreign key (live FK list); `ingredient_map` and `product_families` hold names as text. Live jsonb scan for the two merged IDs: 2 past `product_chemistry_events` (history, stays as written) and 0 EPA proposals or lookups; the one EPA proposal naming the kept ID is `committed` for Mustang Maxx and stays valid. SQL readers (`_parent_active_cost_rows`, `_parent_mode_groups`, workbook/worklist readers) read active rows only, and the name, strength and unit are identical, so no past or current output changes except that the three products now share one ingredient record (the purpose).
- **Timing:** the migration first locks the three products' chemistry rows (in ID order), then the shared ingredient lock, the chemistry editor's order; `lock_timeout` 5 s. An admin edit at the same moment waits, or the file stops (timeout or deadlock) and nothing is written; re-run it. A screen opened before the apply that still names an old product row gets the existing `CHEMISTRY_ROW_NOT_FOUND ... reload`.
- **Undo:** a later reviewed migration reactivates the two records (`reactivate_active_ingredient`) and swaps each product back. It only works while all three records still have no CAS and the same groups, so before the CAS or IRAC 3A fill. The reverse adds new product rows (the old ones stay as history); edits made to these products after the merge would carry over, so such an undo is reviewed on its own.

## Delivery

Database-only; no screen change. One PR into `staging`; the live apply needs Mason's explicit yes and the normal apply gate. CMP-2's filter reads groups, not records, so it is unaffected until the group is filled.

## Proof cases (real-schema prover, network-off Docker database, never live)

1. When the live-shaped fixture is migrated, then one active Zeta-Cypermethrin record remains, all three products point at it with unchanged strength/unit/basis/source/note, the two old product rows are retired (not deleted), two `corrected` chemistry events and two `retired` ingredient events by Mason exist, and Hero still has its second ingredient.
2. When the file runs a second time, then it writes nothing and reports already merged.
3. When one merged record has a CAS (or a group, or a different acid form), then the file refuses and nothing changed.
4. When a product row's strength differs from the recorded preflight, then the file refuses (live drifted since review).
5. When the last step fails (after both swaps and the first retirement ran), then everything is undone (one `DO` block, all or nothing).
6. When the approver profile is not an active admin, a product has no EPA number, a record was renamed or a chemistry version moved, then it refuses and nothing changed.
7. When the session already names another signed-in user, then the merge is still recorded under Mason.
8. When the database has none of the records (staging, fresh), then it skips.

## Cold challenge (Astra, gpt-6.2-astra high, 2026-12-09: 36 findings)

Fixed in the contract and file: 16 (a null key is refused by these wrappers: each call passes a fixed key, `zeta-merge-2515:correct:<product>` / `zeta-merge-2515:retire:<record>`, stored in `idempotency_keys`), 1 (actor: both claim settings set, `auth.uid()` asserted, proof 7), 5 (full IDs and pinned versions), 7 (EPA number required on both products), 8 (preview result checked field by field), 10-12 (exact state of all three records, incoming acid links, product groups on any product), 13-14 (row-by-ID and per-product checks; Mustang Maxx untouched), 17 (tight already-merged test), 20 (lock order), 23 (late-failure proof), 30-31 (undo wording), 34 (staging skip).
Disproved: 22 (one `DO` block is one statement, atomic in any mode; proof 5), 33 (stamp 20270422120000 sorts after the swap function's 20270306130000), 15 (live columns read: the swap copies every business column).
Evidence, not changes: 2 (each record came from the EPA lookup of the product's own registration, 279-3426 / 279-3315 / 91234-259, all naming zeta-cypermethrin; Mason's yes is the approval), 9 (sizes share their parent's chemistry; that is the point), 25-27 (old row IDs and history are kept as retired rows; readers read active rows; past events keep their JSON as written).
Process, not code: 3, 4, 35 (Mason's yes in his session before the apply; the apply script records the ledger; read-only post-apply check). 28-29 belong to the IRAC 3A fill follow-up, which re-checks the single-record match before it writes. 18, 21, 24, 32, 36: declined as rare or already met (feedback: fix normal-work findings, name rare ones).

## Out of scope (follow-ups)

- Filling the kept record's CAS (1315501-18-8, check against the EPA label) and IRAC 3A.
- The D747 duplicate pair (same mechanism).
