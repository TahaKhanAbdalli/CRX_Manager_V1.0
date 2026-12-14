# Field 2.2 tank check: flag, never refuse — behavior contract

Read at `origin/staging` 24393dce9 (== this branch's base). Business source: Mason, 2026-12-06 (his words: "we need to not refuse any work ... if it refuses the applicator will just type a number in"; "or offer 10% just incase"; base "Yes, gallons used" on #3145; answers A/A/A in the design talk).

## 1. Outcome and authority

**Outcome.** A crew's save is never refused because a tank does not add up. A mismatch becomes a flag for the office. The office must fix the numbers or accept the mismatch before closing. After a job is closed, a later change that makes its tank mismatch shows a flag on that closed job; nothing is rewritten.

**Rule (after Astra challenge, 2026-12-06).** For a tank: `used = finished_gallons + carried_in_gallons - COALESCE(leftover_gallons,0)`; `sprayed = sum(applied_acres * carrier_rate_gpa)` over active (not removed) pass segments. **Mismatch when `sprayed > used * 1.10`** (overstatement only; 10% of gallons used). A pass with no carrier rate IS a mismatch (flagged; see 2 and "Settled"), and so is leftover greater than what the tank held (`used < 0`).

**Smallest change / files.**
- New migration `20270419170000_field_tank_flag_not_refuse.sql` (sorts after #3145's 160000).
- `save_field_work_pass`, `review_field_work_pass`: re-emitted from their 120000 bodies with only the `FIELD_LOAD_FILED_TANK_OVERDRAWN` refusal removed.
- `_field_work_load_overdrawn(uuid)`: same name and signature, new meaning "this job has a tank mismatch nobody accepted". It is used by `close_field_job` (refuses `FIELD_JOB_CLOSE_LEFTOVER_TOO_LARGE`) and by `get_field_job_work`'s blocker list, so **`get_field_job_work` is not re-emitted** (avoids clobbering #3145's 160000 version). The blocker's wording stays the 120000 text until a follow-up.
- `_field_work_filed_tank_overdrawn(uuid[])`: kept but re-emitted as `SELECT false` (save and review still call it; removal is a follow-up when they are next edited).
- New table `field_tank_mismatch_acceptances` (who/when/the numbers accepted). Reason it is new: nothing stores a per-job, per-tank, per-numbers acknowledgment; the load `requires_review` flag is per tank and is not job-scoped, and has no clear action.
- New RPCs: `accept_field_tank_mismatch(job, load, idempotency key)` (office only) and `get_field_job_tank_flags(job)` (reader; works for open and closed jobs).
- Prover `scripts/smoke/prove-field-work-entries-real-schema.mjs`, migration doc, changelog record.

**As built (note added 2026-12-08, PR #3302):** `accept_field_tank_mismatch` is **admin-only** (Sol round 2 HIGH on #3188): it checks an active admin before its replay and again under lock, so where this contract says the office accepts, read an admin.

**Who may act.** Crew (any caller `save_field_work_pass` allows today): saves always succeed. Office (`_field_work_is_office`): accepts a mismatch and closes. The server derives the tank, the numbers and the actor; the screen sends the job id, tank id, the `state_hash` it displayed and a retry key; the RPC checks the tank belongs to the job (or a tank upstream in its carry chain).

## 2. State and failure

- **Rules that always hold.** Close still refuses an unaccepted mismatch; every other close refusal is unchanged (including no carrier rate, `FIELD_JOB_CLOSE_MEASURED_DOSE_REQUIRED` and `..._CARRIER_RATE_REQUIRED`, and leftover required). Dose filing is unchanged: the legal record is still built from acres x rate; acceptance only records that the office saw the mismatch.
- **Acceptance goes stale on any change.** An acceptance stores a `state_hash`: a content hash of the tank's inputs (finished, carried-in, carry source, leftover, and every active segment's load, acres and carrier rate, sorted, never row ids). It counts only while the tank's current hash equals the stored one, so different inputs that happen to give the same totals do not match. A return to exactly the accepted inputs is the same state the office reviewed and counts as accepted again (Astra #3 disputed: nothing unseen is accepted).
- **Tanks in scope for a job:** the tanks its active passes sprayed plus tanks upstream in their carry chain (as today). A tank shared with another job: acceptance is per (job, tank), so each job's office must accept for its own close.
- **After close.** A closed job's flags are derived live from the same test (no stored flag). Accepting after close is allowed (office) and only records the acknowledgment.
- **Existing rows.** No data migration. Existing mismatching jobs are mismatching under the new rule only above 10% of gallons used; they simply need acceptance at close. Read-only check: count open field jobs with a mismatch before/after.
- **Rollout / deployed app.** The old screen still receives the old error text on close and none on save; no code path the app calls disappears (`save_field_work_pass`, `review_field_work_pass`, `close_field_job` keep their signatures). The accept button and flag display are a follow-up screen change; until then close behaves as today for mismatches.
- **Timing.** Accept is idempotent by key and by (job, load, numbers); two offices accepting at once -> one row. Accept vs a crew save changing the tank: the accept locks the tank row, so a save before it changes the numbers and the acceptance records the new numbers; a save after it voids the acceptance (stale).
- **Undo.** No undo of an acceptance; changing the numbers voids it. The acceptance row keeps who/when for audit.

## 3. Delivery

Database change only, backward compatible with the deployed app, in one PR to `staging`. The screen (flag list and Accept button) is a separate follow-up PR after the database is live. Batch switch `field_batch_stock_enabled` stays off. No live apply by this session.

## 4. Proof cases (real migrated database, fail on 120000-only, pass after)

1. When a crew saves a pass that makes a tank's sprayed gallons 115% of gallons used, then the save succeeds (before: `FIELD_LOAD_FILED_TANK_OVERDRAWN` only if shared with a closed job; before for open job: save already succeeded, so the failing "before" case is the closed-job one).
2. When a job is closed and a second job's save pushes the shared tank to 115% of gallons used, then the save succeeds and `get_field_job_tank_flags` on the closed job lists the tank (before: refused).
3. When an office user restores a removed pass that overdraws a filed tank, then it succeeds (before: refused).
4. When sprayed is 109% of used, then no flag and close succeeds; at 111%, flag and close refuses `FIELD_JOB_CLOSE_LEFTOVER_TOO_LARGE`.
5. When the office accepts the mismatch, then close succeeds; when acres, rate or leftover change afterwards, then the flag is back and close refuses again.
6. When a non-office user (crew, other roles) calls accept, then it is refused; when the tank is not on the job or its carry chain, then refused; a repeat with the same key returns the first result.
7. When leftover is not recorded yet, `used` counts leftover as 0 (same as today).
8. A pass with no carrier rate IS a mismatch (see "Unrated" below); close also refuses it for its own reason.
9. When used is 0 or negative and sprayed > 0, then flagged.
10. Direct table access: authenticated users cannot write `field_tank_mismatch_acceptances` (RLS/grants), crew cannot read it.

## Open business decisions

None open: Mason answered (2026-12-06): crews never refused; close allowed after the office accepts; flag at 10% of gallons used; closed jobs get a review flag. UNVERIFIED and checked before building: nothing else in `src/` or SQL calls the two helper functions (grep showed only the 120000 migration and the prover).


## Settled after the cold challenge (Astra, gpt-6.2-astra high, 2026-12-06; 49+ findings, full text in the session scratchpad)

- **Accept binds to what the office saw (#1,2,3,5,6,7,8).** `accept_field_tank_mismatch(p_job_id, p_load_id, p_state_hash, p_idempotency_key)`: the server recomputes the hash under the job and tank locks; if it differs from `p_state_hash` it raises `FIELD_TANK_STATE_CHANGED` (refresh and look again); if the tank has no mismatch it raises `FIELD_TANK_NOTHING_TO_ACCEPT`; a tank not in the job's scope raises `FIELD_TANK_NOT_ON_JOB`. One row per (job, tank, hash): a second accept of the same state returns the first receipt (original actor and time), never overwrites. Retries use the shared idempotency receipt (`check_idempotency_intent`), as `close_field_job` does.
- **Hash content, not totals (#2,4).** Segment row ids are never hashed, so a note-only save that recreates rows keeps the accepted state.
- **Unrated is kept inside the same test (#10,11,12).** A tank is a mismatch when `sprayed_known > 0 AND sprayed_known > used*1.10`, OR any active positive-acre segment on it (any job) has a carrier rate <= 0. `sprayed_known` sums only positive-rate segments. Acceptance covers both; own-job unrated passes still stop close through the existing dose-measured and carrier-rate checks, which are untouched.
- **Negative or zero used (#13):** flagged only if known sprayed > 0 (used*1.10 <= 0 < sprayed); a tank with no spray is never a mismatch here (the existing excess-leftover flag on the load is unchanged).
- **Scope (#15,16,17):** the same as today's close test: the job's active positive-acre segment tanks plus carry-chain upstream tanks; sprayed totals every job's active segments on the tank (shared tanks flagged for each job separately; acceptance per job). Listing, accepting and the close block all use the one scope function.
- **Who may read/accept (#37,38):** office only (`_field_work_is_office` + job access, re-checked after the lock wait); the reader returns only that tank's figures (held, carried-in, leftover, used, sprayed, percent over, hash, accepted status), never other jobs' identities. Crew and others get FIELD_WORK_OFFICE_ONLY.
- **Audit table (#40):** `accepted_by` and `accepted_at` required, exact numerics, FK RESTRICT, no update or delete by clients, RLS office-select only.
- **Promise narrowed (#31):** a crew save or restore is never refused *because of the tank check*; other validation errors are unchanged.
- **Delivery (#32,33,34):** database first. Until the office screen PR lands, the Accept button and closed-job flag list are not visible and a mismatching job cannot be closed (the same as today for the office, but crews are no longer blocked). The close message wording is not reworded here (re-emitting `get_field_job_work` would clobber #3145); the screen follow-up and wording are tracked as a follow-up. Completion paths other than `close_field_job` are unchanged (Astra #29: pre-existing, not widened).
- **Proof changes (#14,22,26,27,28,43):** boundary cases at exactly 110%, substantial leftover (100 held, 80 left, 22 sprayed ok, above flagged), different inputs same totals, accept-then-change-then-close on an open job, accept-close-change then reader on the closed job, two jobs on a shared tank, carry chain upstream, same-hash second accept, stale hash, the non-office denial, the filed record unchanged after a post-close save. Before-state is staging's 120000 schema.
- **Not done here (declined):** capacity tuning (#47: the chain walk already exists and is capped at 100), a live-history lineage inventory (#18,19,21,46: read-only live check is Mason-gated and the apply is not mine), rollback beyond a reverse SQL file (#48).
