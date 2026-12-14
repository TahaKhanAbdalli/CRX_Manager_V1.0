# Field lane A: job editor saves batch jobs (behavior contract, 2026-12-07)

Read at `origin/staging` `fa847c88d`. Acceptance test: `docs/plans/field-application/NEXT-STEPS-2026-12-07.md` › "Lane A pass criteria".

## 1. Outcome and authority

- **Result.** With the field loading switch on, the office job screen can create and edit batch jobs. Each product line keeps its supplier (CRX stock, Customer, or another vendor). Only a Customer line is $0 and draws no CRX stock. With the switch off, ordinary jobs save exactly as today.
- **Smallest change.** Screen only; no migration. Two edits:
  1. `src/lib/jobSourcedFrom.ts`: `FIELD_SOURCED_FROM_DB_READY = true` (turns on the reads, the supplier picker and `source_vendor_id` on payload lines; all already built and tested behind the flag).
  2. `src/pages/JobDetail.tsx` `performSave`: add `chemicals_source_aware: true` to the job payload only when `vendorSourcingOn && chemicalSourceDataAvailable`. That is the same condition that already decides whether lines carry `source_vendor_id`. Tests: the flag test in `jobSourcedFrom.test.ts`, plus a payload test.
- **Who may act.** Admin, or an active sales rep without "jobs" denied (fact: `save_job` 20270413210000 lines 3901–3906, 3950–3952). Mason 2026-12-07: a rep may change any line's supplier on any job, including another rep's; no ownership check is added.
- **Server enforcement (already live on staging, unchanged).** `save_job` (SECURITY DEFINER, 20270413210000, its newest definition):
  - Batch path: refuses without an idempotency key, without `chemicals_source_aware = true` (`BATCH_SOURCE_AWARE_SAVE_REQUIRED: reload…`), on an existing job without `expected_version`, and on any line missing the `source_vendor_id` key ("This screen is out of date. Reload the page").
  - It derives `customer_supplied` and $0 cost and price from the vendor itself (lines 3977–3998); the trigger `_guard_batch_job_chemical_source` does the same on every write.
  - Archived vendors are allowed only when already on that job.
  - At-completion path: refuses any non-null `source_vendor_id`.
- **Values the screen sends that are only locators:** `source_vendor_id` per line. The server decides customer-supplied, the $0 line, the stock path (from the job row, or the switch for a new job), and the actor.

## 2. State and failure

- **When the marker is sent.** Both of these hold:
  - the stock path read says `batch` (the job row, or `get_new_job_stock_path` for a new job);
  - the line sources were read: for a new job, the column read succeeds and every form line carries `source_vendor_id` (null = CRX); for an existing job, `loadJobChemicalSources` returns a row for every saved line (`sourceReadCoversJobChemicalRows`).
- **Failed or late lookup.** `sourceReadBlocksJobSave` stops the save before any write with "The job sourcing details could not be loaded. Nothing was saved. Reload the job before saving again." The save never falls back to CRX: without the marker the server refuses every batch save, and a line without the key is refused too.
- **Existing rows.**
  - At-completion jobs (every job today) keep `stock_path = 'at_completion'`, are never marked, and their lines omit `source_vendor_id` (R4).
  - Batch jobs exist only where the switch was on (staging windows).
- **Rollout.** Production runs the pre-2.1 `save_job`, so the release that carries this needs `20270413210000` and `20270419210200` (batch saves keep line ids, #3303) live first; without the second, an office save gives batch lines new ids and the mixer's next tank is refused. The PR body carries that release note.

### Timing

| Case | Server | Screen |
|---|---|---|
| Double click / lost reply retry, new job | One key ("new" scope) until confirmed; a replay returns the first job and resolves its path from the receipt (3941–3949), even if the switch flipped | Opens the committed job ("page reloaded it") |
| Two editors | `expected_version` mismatch → `JOB_CHANGED_SINCE_LOADED`; the winner's changes are kept | Error toast; nothing saved |
| Switch flips on mid-edit (new job read `at_completion`) | Inserts as batch, no marker → refused, reload | Error toast with the reload message |
| Switch flips off mid-edit (new job read `batch`) | Saves as at_completion; lines with a non-null vendor → `FIELD_VENDOR_OLD_PATH_NOT_ALLOWED` | Error; all-CRX lines save normally |
| Stale tab (old app without the key) | Refused: line key missing / marker missing | n/a |

### Supplier change after mixing

Expected; proved on the local database.
- The job line's supplier, tick and price change.
- The confirmed load's revision, its inputs (source snapshot) and its stock movements are untouched.
- Work entries linked to the load are untouched.
- Switching Customer back to a chargeable supplier restores the typed price. The screen keeps the typed amounts in its rows, and the server bills what is sent.

## 3. Delivery

Screen-only PR into `staging`. The database is already in staging, and the release note goes in the PR. Holds the `JobDetail.tsx` lease until the staging merge.

## 4. Proof cases

Run on the local Docker app and database with test data, as admin and as a sales rep, switch on unless stated.

1. Create a job with three lines (CRX, Customer, another vendor) → reopen → unrelated edit (notes) → save → reopen. Then every line keeps its supplier, the Customer line is $0 and ticked, and the totals bill the other two. Admin and rep.
2. Retry after a lost reply (the same key replayed), with the switch flipped between. Then one job, on its original path.
3. Two editors: B saves after A. Then B is refused and A's change is kept.
4. Switch off: an ordinary job creates and saves. An existing batch job reopens and saves (its path is fixed per job).
5. Stock path or line-source lookup fails (request blocked in the browser). Then save is refused with the reload message and no request reaches `save_job`.
6. New job payload: every line has `source_vendor_id` (null for CRX) and `chemicals_source_aware: true`. On an at-completion job: no marker and no `source_vendor_id` key on any line (R4).
7. Supplier change after a confirmed load and a work entry. Then the load rows, the stock movements and the work are unchanged, and the line changes. Customer → CRX restores the price.
8. Quote-converted job, then switch a line to Customer. Then it saves and that line is $0.
9. Archived vendor already on a line: the job saves (no change); picking a newly archived vendor is refused.
10. No-change save, and the `edit_jobs` bulk edit on a batch job: the stock path is unchanged.
11. Booking refusals documented (whatever the 2.1 booking-draw rules refuse on a batch job, written down as observed).

## Cold challenge (Astra `gpt-6.2-astra` high, 2026-12-07, FINDINGS 32) and settlement

Changes to the rules above (they win over the earlier text):

- **R1 (Astra 1, BLOCKER).** With the flag on, an office save of any job whose stock path is unknown (failed or pending read) is blocked. Before, only a new job or one with vendor lines was blocked. Consequence: until `20270413210000` is live, every office save is blocked; the release note already requires that migration first.
- **R2 (Astra 4).** "Complete source result" means the source rows' ids equal the loaded job's chemical ids, both ways, and a missing chemical list counts as not read.
- **R3 (Astra 9).** On a known batch job with any saved vendor line, a failed saved-vendor-name lookup marks the sources as not read, so the save is blocked.
- **R4 (Astra 3, 22).** On an at-completion job the screen omits `source_vendor_id` and the marker; it does not send `null`. The server's marker check covers fresh batch saves; a replay takes the receipt path.
- Proof cases 1–11 are extended with Astra 13, 15, 17–21, 23, 25–28 (listed below).

Disproved with evidence:

| Astra | Evidence |
|---|---|
| 2, 6 (missing value becomes CRX) | Saved rows always get an explicit value when sources are read (`JobDetail.tsx:2831`). Edits spread the row (`setChemSupplied` 4577, `updateChemRow` → `applyChemEdit`). New lines (Add line 4561, recipe 4252, crop program 4334) have no supplier yet, and the business default for a new line is CRX stock (null), which the user can change before saving |
| 5, 10, 11 (rep sees fewer rows or vendors) | `job_chemicals_select` is `is_admin() OR is_sales_rep()` (20270314160000:156); `vendors_select` is any active admin/sales rep (20260727145843:388). The proof still runs as a rep on another rep's job |
| 7 (other payload callers) | `buildJobChemicalsPayload` has one caller (`JobDetail.tsx:3620`), which passes the argument explicitly |
| 14 (version vs source read) | `_job_edit_version` core hashes every `job_chemicals` row including `source_vendor_id` (20270413210000). It is read before and after the main read (`JobDetail.tsx:600–614`). A change before the later source read fails the save with `JOB_CHANGED_SINCE_LOADED` |
| 15 (override paths skip the guard) | Both the license override and the label override reach `performSave`, which runs the same guard (3527) |
| 31 (reload after an uncertain create) | The reads run once per route (effects keyed on id/isNew/isCrew). A lost-reply retry finds the same reads, so the guard passes and the same "new" key is resent. A guard block means the first save never ran |

Declined, technical (not for Mason):
- 8, 12: a pending read and a failed one get the same message. The reads take under a second. Reload is safe on an existing job, and on a new job the block means nothing was sent.
- 16: the source read also delays opening an ordinary job, as every other load read does.
- 30: rollback is "switch off". This build still edits existing batch jobs. Batch jobs exist only on staging until the production switch-on blockers clear.
- 32: adopted in part (R1–R3).
- 24 (price restoration): settled 2026-12-02 (`docs/plans/2026-12-02-field-billing-vendor-decides-CONTRACT.md`). Switching back before Save restores the typed amounts. After a save as Customer and reopening, switching back fills the catalog price (`amountsWhenBillableAgain`; test "fills a $20/gal catalog price").
- 29: release note plus a release check: an ordinary job save on the new screen after the live apply.

Added proof cases:
12. Existing all-CRX job with its stock-path read blocked: no `save_job` request; the message is shown. Then a recovery reload saves (17, R1).
13. A source read missing one saved line, or returning an extra one: blocked (R2).
14. Delayed read then navigation A→B: the old response does not unlock B (13).
15. A lost reply after a real commit, with the switch flipped: the browser sends the same key and opens the one job (21).
16. First save after the switch turns on (form read at-completion) and after it turns off (form read batch, all-CRX and with a vendor) (20).
17. A pre-2.1 job with a ticked customer-supplied line, switch on: a notes edit keeps the tick and the amounts (23).
18. Supplier change on a completed job: refused, the line is unchanged (26). An archived vendor newly picked, as distinct from one already on the job (25).
19. A refusal message reaches the user and the draft stays editable (28).

## Re-check of the built code (Astra high, FINDINGS 13) and settlement

- Fixed: 4 (the vendor-name lookup now blocks only when the job has vendor ids; R3); 12 and 13 (tests now read the wire JSON and assert zero `save_job` calls).
- Disproved: 1 and 3 (PostgREST always returns an array for the `job_chemicals` embed; unchanged behavior); 2 (duplicate line ids are impossible, primary key); 5 (`loadFieldVendorNames` returns available only when every requested id comes back); 7 (the path loaders return available only with `batch` or `at_completion`).
- Declined: 6, 8, 9 (fail-closed: the save is blocked and a remount mints a new key); 10 (wording); 11 (the release check is the migration apply proof plus one ordinary job save after it).

Browser proof (local Docker walkthrough, `scripts/local-app/e2e/field-lane-a-job-save.spec.ts`, 10 of 10 pass, admin and sales rep): cases 1, 2/15, 3, 4, 5/12, 9 (archived vendor kept; a new pick is not offered), 16, 18. Case 7 partly: a confirmed tank load (no work entry) keeps its load, inputs and stock rows, and Customer → vendor bills again once priced. Case 6 and 13 and 17 by unit tests (wire JSON). Not run, follow-ups: 8 (quote-converted job), 10 (`edit_jobs` bulk edit), 11 (booking refusals), 14 (delayed read then navigation), 19's "draft stays editable".

## Open business decisions

None. Mason settled supplier ownership 2026-12-07.

## Settled for Luna

- Luna R1 HIGH "screen release before the migration blocks every office save" (jobSourcedFrom.ts:4): refuted. `20270413210000` is on `origin/staging` and not on `origin/main`; this change lands on `staging` after it, so the release PR into `main` carries both, and `ship.md` release-day applies (enforced by the migration landing gate) apply the release's migrations live before that merge, oldest first. The staging database gets it from the `Database` workflow on its staging merge. Only a revert that holds the migration back while shipping this code would break the order; the PR's release note names that case.

- Luna (option A, 2026-12-10) MED "the saved_at trigger omits quantity": refuted. The tablet never reads a line's quantity; the next tank's plan comes from the rate (`get_mixable_job_recipe` does not return quantity), so a quantity-only edit changes nothing the mixer is shown or sends.
- Luna (option A, 2026-12-10) LOW "a $0 catalog cost is blanked like a failed conversion" (jobChemicalPayload.ts:60): declined. A $0 `current_cost` usually means no cost was entered, and the admin path deliberately asks rather than saving a silent $0 (`dcef5de1b0`); an admin can type 0 when the product really is free.
- Luna (option A, 2026-12-10) HIGH "a save time can precede the confirm of a tank mixed from the old plan": fixed for rate, product and supplier changes (a rate that differs from what the last tank sent starts fresh; a product or supplier change gives the line a new id, which starts fresh). Deferred, named in the PR's Follow-ups: a warehouse-only office edit made while a tank form is open can be repeated in the next tank. That next tank shows the warehouse on its row, and it is the warehouse the crew actually drew from.

- Luna (option A, 2026-12-10) HIGH "a product the office adds while a tank form is open is missed by the next tank": fixed. The tablet keeps the plan the form opened on and re-reads it at Confirm; a changed plan refuses the confirm before anything is sent (mixer walkthrough step 9b). Deferred, named in the PR's Follow-ups: an office save that commits in the milliseconds between that re-read and the confirm's database write. This covers every edit in that window, including a rate change on a line the last tank swapped for a substitute: a substitute's rate is the crew's own, so it cannot be compared with the plan's, and only that window lets the change escape both the re-read and the save time.
- Luna (option A, 2026-12-10) MED "get_mixable_job_recipe lets an applicator who is not on the job read its recipe": refuted as Mason's rule. Any active applicator may mix for any open batch job (Mason 2026-12-06, "Any active applicator"), and the function exists to give exactly that mixer the recipe (Mason 2026-12-06, "Yes, add it"; 20270417200000). This migration only adds the save time to the same rows.

## Sol round 5 (gpt-6.2-sol high, head `7407481090`, 2026-12-10) settlement

- HIGH 1, 2: Mason's earlier skips (2026-12-09), unchanged code. HIGH 3 (cost when units cannot convert): staging code from #3303, fixed in #3330. HIGH 4 (a customer change re-labels a confirmed tank): Mason's rule 2026-12-07, a customer change after a tank stays allowed. HIGH 5 (an old customer-supplied tank entered after the office switched the product to CRX stock): goes to Mason.
- MED failed opening read leaves Confirm unchecked: fixed (Confirm refuses once the plan can be read). MED stale acres on restart: fixed (a refused Confirm reloads the job list). LOW recipe panel contradicted the fresh-tank note: fixed. LOW walkthrough set saved_at itself: fixed (only the real trigger runs, and the test checks it stamped). LOW comments named the old stamp: fixed.
- MED confirm-window race: deferred above. MED a failed stock-path read blocks a notes-only save: declined above (Astra 8, 12). MED a missing catalog cost becomes $0 when an admin moves a line off Customer: deferred to #3330 (the cost rules there), named in the PR's Follow-ups.

## Sol round 1 (gpt-6.2-sol high, head `1d67f7d65f`, 2026-12-09) settlement

- HIGH 1 (a rep can change another rep's batch job, e.g. a line to Customer at $0): this is Mason's settled rule (2026-12-07, `NEXT-STEPS-2026-12-07.md` and `PROGRESS.md` Mason batches): a sales rep may change who supplied a line on any job, including another rep's; no ownership check. Ordinary jobs already let a rep tick "Customer supplied" ($0) on any job. Goes to Mason as a Sol skip, not code.
- MED (mixer repeat-load starts from the old tank's line id after an office supplier change): the database refuses that tank (`FIELD_LOAD_JOB_LINE_INVALID`), so no wrong stock or money; the mixer screen is another lane. Follow-up in the PR.
- MED (a pending stock-path read gives the same reload message as a failed one): already declined above (Astra 8, 12); the read takes under a second and the block happens before anything is sent.
- LOW teardown left stock changed: fixed (restores the two invented products' stock on hand).
- LOW tank test input named no line: fixed (the input names the vendor line, so its source snapshot is checked through the supplier change).
- LOW completed-job test may skip the save when the picker is disabled: refuted for the database lock, which `scripts/smoke/prove-job-save-version-real-schema.mjs` proves on the real schema (`JOB_COMPLETED_CHEMICALS_LOCKED`, version unchanged); this browser case proves the screen.
- LOW rollout named only `20270413210000`: fixed (names `20270419210200` too).
