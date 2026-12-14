# Field lane A, database part: batch save keeps its lines (behavior contract addendum, 2026-12-07)

Addendum to the Lane A job save work in the [Field Application next steps](field-application/NEXT-STEPS-2026-12-07.md) (screen branch `claude/field-lane-a-job-save`). Sol round 1 on the screen branch found three faults in the unreleased batch save from `20270413210000`; the orchestrator widened lane A to fix them in one new migration, shipped first as its own PR into `staging`.

## 1. Outcome and authority

One new migration redefines `_cost_step2_job_chemicals` and `_save_job_cost_step2_batch_impl`. The ordinary (at-completion) save, `save_job` itself, grants and every other rule are unchanged.

1. **A line keeps its id through a save.** Today a batch save deletes every chemical line and inserts new ones, so the mixer's next tank names line ids that no longer exist and is refused (`FIELD_LOAD_JOB_LINE_INVALID`). After: a payload line whose `id` was a line of this same job before the save, with the same product and the same supplier, is re-inserted under that id. A product or supplier change on the line gets a new id, so a tank's id never comes to mean another chemical or another source: a mixer working from an older tank is refused (`FIELD_LOAD_JOB_LINE_INVALID`) instead of drawing CRX product under a line that is now Customer (Luna DB R1 HIGH, Sol DB R1 HIGH). In the cost lookup a repeated id is used only for its first row, as only that row keeps it (Sol DB R1 MED). Any other `id` (missing, not a uuid, another job's line, or a later repeat within the payload; the first eligible occurrence in payload order, same product and supplier, keeps it) gets a new id. Lines left out of the payload are still removed.
2. **A line's cost follows the line, then its supplier, never another supplier's line.** For a non-admin batch save (the cost is hidden from reps), the stored cost comes from, in order: the same line (same id, product, unit and supplier, not customer-supplied); otherwise a line of this job with the same product, unit and supplier (the one at the same `sort_order` first, else the lowest `sort_order`); otherwise the product's catalogue cost. A Customer line is $0 for everyone (`save_job` zeroes it before either writer). Other admin lines keep the cost they send.
3. **The customer may still change after a tank is mixed** (Mason, 2026-12-07, decision log `2026-12-07-field-job-customer-change-after-tank.md`: quoted exactly: "a3: no office and admin and reps need to be able to edit all pf that plans chsbge and need to be able to edit"). No lock is added; the save behaves as before. Sol's screen-branch item 3 (the tank was mixed for the old farm) is accepted. Downstream reads the job's current customer: the tank screens (`get_field_load`, the mixer job list), the spray record filed at close (`close_field_job`, except an extra field filed under its stored payer) and the job invoice. What stays with the old farm in practice: a line marked Customer counts as the new farm's own product, and a `VENDOR_USED_FOR_ANOTHER_CUSTOMER` flag stored on an earlier tank input is not recomputed.

Who may do it: unchanged (active admin, or active sales rep with the jobs page). The rep-edits-another-rep's-prices finding is pre-existing and shared with the at-completion path (same role check); it is a follow-up, not part of this change.

## 2. State and failure

- No new table, column, grant or status. No row is rewritten by the migration itself.
- Ids: kept only from this job's own lines read inside the same transaction, under the job row lock `save_job` already takes, so a caller cannot move another job's line or a deleted line into this job.
- Replays: unchanged. The `id` key is part of the payload, so a replay of the same request has the same fingerprint.
- Live: `20270413210000` is not live; this migration must go live with it, in the same release, after it.

## 3. Proof cases (local database, rolled back or invented data)

1. Batch job with two lines, a confirmed tank from them, then an office notes-only save: both line ids are unchanged, and a second tank naming those ids confirms.
2. Payload with another job's line id, a repeated id, and a non-uuid id: each gets a new id; the other job's line is untouched.
3. Same herbicide on two lines, CRX $10 and vendor $16 cost, rep removes the CRX line: the vendor line keeps $16.
4. Rep switches a line's supplier: cost comes from another line of that supplier, else the catalogue; never from the old supplier's line.
5. Job on a tank, customer changed: saves, and the next tank for it still confirms.
6. At-completion job: save behaves exactly as before (lines replaced, cost by product, unit and position).
7. Admin batch save: sent cost kept.

## Open business decisions

- None. Item 3 answered by Mason 2026-12-07 (no lock); decision 37 (share customers) is moot.

## Cold challenge (Astra `gpt-6.2-astra` high, 2026-12-07, FINDINGS 57) and settlement

Fixed in the contract wording: 17 (first occurrence keeps a repeated id), 25 (position rule matches the SQL), 29 (Customer line $0 wins over an admin's sent cost), 40 (rollback, not "before any write").

Disproved with evidence:
- 15 (BLOCKER, no screen id round trip): the office rows keep `id` from the load (`JobDetail.tsx` row type `id?`, set from `c.id`), and the screen branch sends it on every source-aware batch line (`buildJobChemicalsPayload`); the browser proof starts from the real screen.
- 20 (delete and reinsert breaks relations): no foreign key references `job_chemicals`; its triggers (invoiced lock, EPA lock) ran on the same delete and insert before this change.
- 22 (new ids not returned): the screen reloads the job (`fetchJob`) after every save, so the next save sends the stored ids and version.
- 27, 28 (legacy rows on the batch path): only jobs created after `20270413210000` are batch jobs, and every batch save since has carried `source_vendor_id`; no legacy-shaped batch row exists.
- 38 (BLOCKER, tank and customer change ordering): `confirm_field_load` takes the job rows `FOR NO KEY UPDATE` (line 1466) before it inserts `field_load_jobs` (line 1547); `save_job` takes the job `FOR UPDATE` first (line 3929). The two conflict, so one waits for the other and the save sees any tank committed first.
- 41 (customer input ordering): the payload customer is read with `NULLIF(..., '')::uuid` as the existing UPDATE already does; a malformed value fails the cast exactly as before.
- 47, 48 (replay): a replay returns the saved receipt (`check_idempotency_intent`, before the new checks), so a retry after a later tank returns its original result.

Declined or out of scope (follow-ups, not this fix):
- 4, 5, 6, 7, 9, 11, 13, 57 (what the mixer proposes after the office changes, removes or adds lines, and draft review): pre-existing 2.1 mixer design; this fix only stops a notes-only save from breaking the next tank. Follow-up for the field mixer lane.
- 16, 52 (an id-less screen): the only screens that send `chemicals_source_aware` are this lane's, which send ids; no released screen sends the marker.
- 18 (ids swapped on reorder): ids travel with the row objects the editor reorders.
- 23 (already-orphaned history): nothing is live; staging batch jobs are test data.
- 26, 30, 31, 32 (cost donor sharing, null vs zero, unit conversion, totals): unchanged catalogue and totals logic from `20270413210000`; only the supplier filter is new.
- 33, 34 (inactive vendor reuse, vendor re-read): unchanged `save_job` rules.
- 39, 43, 44, 45, 46 (other writers, cross-rep edits, role parity, completed-job identity, cost-only stale edits): pre-existing; cross-rep editing is a named follow-up.
- 3, 8, 10, 12, 14, 21, 24, 42, 49, 50, 51, 53, 54, 55 (more proof): covered where in scope by the proof cases below; the rest follow the mixer follow-up.
- 56 (update in place instead of reinsert): equivalent here because nothing references the rows; kept as the smaller change.

Decisions passed to the orchestrator: 35 (customer lock) — Mason chose no lock; 37 (share customers) — moot. Findings 36 and 38 concerned the removed lock and no longer apply.

## Settled for Luna

- Luna DB R1 MED "repeated id: fingerprint sorts rows, the save keeps the first in payload order": declined. Only a client that sends one saved line id on two rows can reach it, and the office screen sends each loaded row's own id once (new rows carry none). A replay is by definition the same request; a different request reusing a key is the caller's fault and the fingerprint logic is unchanged from `20270413210000`.
- Luna DB R1 MED "the customer lock skips per-field share customers": moot. Mason chose no customer lock (2026-12-07); the lock was removed.
- Luna DB R4 HIGH "line identity omits customer_supplied, so a CRX line switched to customer supplied keeps its id": refuted. On a batch job `customer_supplied` is not an input: the `_guard_batch_job_chemical_source` trigger (`20270413210000` line 439) sets it from the supplier's `vendors.is_customer_source` on every insert and update, and to false when there is no supplier. Same product and same `source_vendor_id` therefore means the same customer-supplied value; switching to Customer means picking the customer-source vendor, which changes `source_vendor_id` and gives a new id (browser proof, case 9).
- Luna DB R5 HIGH "the trigger re-reads a mutable vendor flag, so a reclassified vendor flips customer_supplied under a kept id": refuted. The flag cannot change on an existing vendor: `_protect_customer_source_vendor` (`20270413210000` lines 119-127) refuses setting `is_customer_source` on any vendor (only the migration seeds the one Customer vendor) and refuses clearing it, renaming or archiving the Customer vendor; a unique index allows only one. A given `source_vendor_id` therefore always yields the same `customer_supplied`.
- Luna DB R1 LOW "batch save does not set jobs.updated_at": unchanged copy. The `UPDATE jobs` block is byte-identical to `20270413210000`'s batch body (drift review), so this is not new here.
- Luna DB R2 HIGH "NULL field or chemical arrays erase the job": refuted. A NULL or non-array `p_chemicals` never reaches the changed body: `save_job` raises `BATCH_CHEMICALS_INVALID` on the batch path, first save and replay alike (`20270413210000` lines 3965-3967), and the impl is callable only through `save_job` (execute revoked from every API role). The fields handling is byte-identical to `20270413210000`'s batch body (drift review), so a NULL `p_fields` behaves exactly as it does today; it is a pre-existing question, not part of this fix.
- Sol DB R1 MED "a supplier change can fall to a wrong-unit catalogue cost": declined as unchanged. The catalogue fallback and its unit conversion are byte-identical to `20270413210000`; before this change the same rep switch picked another supplier's line cost instead, which the Sol screen-branch round named a HIGH. Follow-up: refuse or flag a catalogue cost whose unit cannot be converted.
- Sol DB R1 MED "an added customer-supplied gallon makes a tank uncorrectable": fixed by the same supplier rule; the switched line gets a new id, so the revision never holds two sources under one line id.
- Sol DB R1 MED "retry fingerprint ignores the order of rows sharing an id": declined (see Luna DB R1 above); the screen never sends one saved id on two rows.
- Sol DB R1 LOW "the cited proof is outside the packet; the field-loads smoke case sends no id": the field-loads real-schema proof is bound to `20270413210000` alone and refuses other migration changes, so it cannot carry this proof. Its case R6 sends no id and still holds after this migration (a line without an id gets a new one). This migration's proof is the local browser spec on the screen branch, run on a database rebuilt from every migration including this one.

## Sol round 2 (gpt-6.2-sol high, head 39491b51a, CLEAN) — MED and LOW dispositions

- MED 1, 2 (catalogue fallback in a unit it cannot convert, or rounding a small per-unit cost to zero): deferred. The catalogue fallback and conversion are byte-identical to `20270413210000`; this change only sends more supplier switches to it instead of borrowing another supplier's line cost. Follow-up: refuse or flag a rep's batch line whose catalogue cost cannot be converted to the line unit, and keep sub-cent unit costs from rounding to $0.
- MED 3, 4 (an open mixer draft confirmed after an office rate or customer edit, before any tank exists): deferred to the mixer follow-up already named above (a tank draft bound to the recipe version it was opened on). Before this change any office save happened to break such drafts by renaming every line; that was the bug this migration fixes, not a designed guard.
- MED 5, 6 (one saved id on two payload rows: cost consumption, retry fingerprint order): declined. Only a caller sending one saved id on two rows reaches either; the office screen sends each loaded row's own id once.
- LOW 7 (browser proof outside the packet): as Sol DB R1 LOW above.

## Sol round 3 (gpt-6.2-sol high, head b13ac02e4, CLEAN, after Mason's no-lock answer) — MED and LOW dispositions

- MED 1, 2 (catalogue fallback in a unit it cannot convert; a sub-cent unit cost rounding to $0): deferred, as Sol round 2 MED 1, 2. Logged in `docs/manual/known-issues.d/2026-11-29-field-loads-2-1-followups.md` (Field lane A section).
- MED 3, 4 (a repeat tank proposes the previous tank's rate or warehouse after an office edit to the same line): deferred to the mixer follow-up. Before this change every office save renamed the lines, so a repeat tank failed outright; the repeat form's hints are 2.1 mixer design. Logged in the same known-issues section.
- MED 5 (an open first-tank draft confirms after the office changes the customer): accepted under Mason's 2026-12-07 no-lock decision (decision log `2026-12-07-field-job-customer-change-after-tank.md`); the draft-bound-to-recipe-version follow-up covers refreshing an open draft. Logged in the same section.
- MED 6 (a top-up after an office warehouse edit leaves a tank whose correction is ambiguous): deferred to the mixer follow-up; warehouse is not part of a line's identity by design (a warehouse move is not a new chemical or source). Logged in the same section.
- MED 7, 8 (one saved id on two payload rows: cost reader vs writer, retry fingerprint order): declined, as Sol round 2 MED 5, 6; the office screen sends each loaded row's own id once.
- LOW 1 (contract said "first occurrence"): fixed above ("first eligible occurrence").
- LOW 2 (a copied comment says authenticated users can execute the private helper): declined. The comment is copied verbatim from `20270413210000`'s body (the preflight pins that body), and the REVOKE and postflight grant check right after it are authoritative.
- LOW 3 (browser proof outside the packet): as Sol DB R1 LOW.

