# Field office review/close screen (milestone 1): behavior contract

Read at `623817ff92` (lane A head, stacked on `origin/staging` `d417112a90`). Screen only: no migration, no new RPC. The database rules are the settled 2.2 contract `docs/plans/2026-11-29-field-work-entries-CONTRACT.md` (#3027, #3145, #3188, #3286); this contract covers only what the screen adds.

## Facts (with source)

- S1 Office = active admin, or active sales rep without `jobs` in `denied_pages` (`_field_work_is_office`, 20270417120000:302). Every write below re-checks it after the job lock.
- S2 `get_field_job_work(p_job_id)` (newest body 20270418030000): office or crew read; refuses non-batch jobs with `FIELD_WORK_BATCH_ONLY`. Returns `status`, `ready_for_review`, `planned_acres`, `applied_acres`, `fields[]` (planned, sprayed, closed, `acres_left` = max(0, planned − sprayed − closed), `reported_acres_left`), `passes[]` (record_id, applicator_id, vehicle_id, spray_date, start/end, entry_source, `entry_version`, `review_decision/reason`, notes, `duplicate`, field {field_id, field_name, extra_field, extra_field_note, acres_left, resume_note}, segments {load_id, applied_acres, changed}), and `close_blockers[]` (plain sentences, empty once closed). No money.
- S3 `review_field_work_pass(record, 'removed'|'kept'|'clear', reason, expected_version, key)`: office; removed needs a reason and an admin, the job's creator or whoever entered the pass (Mason 2026-12-03); stale version → `FIELD_PASS_CHANGED`. Never deletes (20270418020000:459).
- S4 `link_field_work_pass_field(record, field, expected_version, key)`: office; note-only pass only; any field (office choice, settlement 12); refuses removed passes (20270418020000:539).
- S5 `close_field_remaining_acres(job, field, acres, reason, key)`: office; acres ≥ 0 and finite, reason required, ≤ max(planned − sprayed, latest reported left); appends, latest wins, 0 reopens (20270417120000:1737).
- S6 `end_field_job_unsprayed(job, reason, key)`: office; ≥ 1 load, zero active acres → `completed`, no legal record, stock unchanged (20270417120000:1793).
- S7 `close_field_job(job, key)`: office; re-checks every blocker under the job and load locks; writes the legal `application_records` (`stock_deducted = false`), sets `completed`. Stock left at load confirm (2.1), so close moves no stock (20270417120000:2132).
- S8 Every write takes a required retry key; same key + same payload returns the saved result; a different payload is refused.
- S9 `field_loads` has an office SELECT policy (20270413210000:561): vehicle, confirmed_at, leftover disposition.
- S10 Job Detail today shows the legacy as-applied editor (`AppliedRecordsManager`) and Complete Job on every job. On a batch job the database refuses both (`_field_work_guard_old_path`, and `complete_job` refuses batch, F3), so they only produce errors there.
- S11 The tank mismatch panel (#3286) already sits in Job Detail for office roles and hides itself on non-batch jobs; an unaccepted flag is a close blocker.

## 1. Outcome and authority

The office opens a batch job in Job Detail and, in one "Field work review" panel, sees every pass, decides duplicates and mistakes, links note-only passes, sees acres left per field and closes leftover acres, and closes the job (or ends it unsprayed). Smallest change: one new component `src/components/jobs/FieldWorkReview.tsx` (+ test) mounted in `JobDetail.tsx` beside the tank flag panel; on batch jobs the legacy as-applied editor and Complete Job are hidden (they only fail there). Files: `FieldWorkReview.tsx`, its test, `JobDetail.tsx`, `PROGRESS.md`, this contract, a changelog note.

- **Who:** the panel renders only for admin and sales rep with the Jobs page allowed, on a job Job Detail read as `batch`. Applicators, drivers and others keep today's view; the database refuses their office writes anyway (S1). Remove is offered only to an admin, the job's creator, or on a pass the viewer entered (the database rule, Mason 2026-12-03).
- **Complete Job:** for office users it shows only once the job is read as `at_completion` (on a batch job it would start the job and then be refused). Crew views are unchanged.
- **Locators only:** the screen sends job id, record id, field id, acres, reason, the pass's `entry_version` it saw, and a retry key. The server derives the actor, role, job state and every total.
- **Not here:** settle a load, money, label max, waste approval (2.5); clearing Job done (follow-up); editing a pass's acres or segments (the phone and its office entry path).

## 2. State and failure

- **Display rules:** per field: planned, sprayed (active passes), closed, acres left (calculated, from the server) and "crew says left" (latest pass), as separate columns. Close acres is offered when either is above 0 or acres are already closed; the closure box says it replaces the field's closed total and shows the current total. Removed passes show struck through with their reason and do not count (the server already excludes them). Duplicate passes show a "Possible duplicate" badge until kept or removed. Blockers show as the server's sentences; Close is enabled only when the list is empty, the job is open and the job form has no unsaved edits (close works from the saved job); pressing it re-reads first and the confirmation names the pass count, acres and whether the crew marked the job done. The server re-checks everything under its locks. A Refresh button re-reads after someone acts elsewhere (tank acceptance, a phone save).
- **Automatic record changes:** none added. Close and end-unsprayed are explicit office actions behind a confirm dialog (they set `completed` and, for close, write the legal records).
- **Timing:** each action has its own retry key per (action, record or field, payload) scope, kept until a confirmed success, so a double click or lost reply replays the same operation. Buttons disable while a write is in flight. After every write (success or failure) the panel reloads from `get_field_job_work`; only the newest read may set state (as the tank panel does). Two office users: the stale one gets `FIELD_PASS_CHANGED` and the reload shows the winner's state. A changed payload under an unresolved key (e.g. closure acres edited after a lost reply): the key scope includes the payload, so it is a new operation; the server's append-only closure makes a double closure harmless (latest wins).
- **After close:** the panel shows the job as closed, the passes read-only, no blockers, and no actions.
- **Undo:** remove ↔ clear (server keeps history); closure 0 reopens; close itself has no undo here (slice 3 corrections, B12).
- **Existing rows:** at-completion jobs (all production jobs) are unchanged: the panel hides on `FIELD_WORK_BATCH_ONLY`, and the legacy editor and Complete Job stay. If the stock-path read is unavailable, office users see neither the panel nor Complete Job (the legacy as-applied list stays; its writes are refused on batch jobs); a reload retries the read.

## 3. Delivery

Screen PR only, stacked on lane A (#3331, same `JobDetail.tsx` lease); retargeted to `staging` after #3331 lands. All RPCs are already in staging. Nothing merges (Mason 2026-12-09).

## 4. Proof cases (local Docker copy, test data, browser as real roles)

1. When an admin opens a batch job with two logged passes on two fields, then both passes, per-field planned/sprayed/left and any blockers show; Close is enabled only when blockers are empty.
2. When the office closes the job, then status shows completed, one legal record per active pass exists, and stock rows for the job's products are the same before and after close (stock left once, at load confirm).
3. When a pass is a duplicate, then the badge shows and Close is blocked; Keep clears the badge; Remove (with reason) drops its acres from the field's sprayed total; Clear restores it.
4. When a field's crew reports acres left, then Close is blocked until the office closes at least that many with a reason; the blocker then clears (calculated plan acres left may stay above 0 and are shown separately).
5. When a sales rep (Jobs allowed) does 1–4 on another rep's job, then it works, except that Remove is not offered on a pass they did not enter; a direct `review_field_work_pass` 'removed' call as that rep is refused (`FIELD_WORK_REMOVE_ROLE`).
6. When an applicator opens the job, then no review panel shows, and a direct `close_field_job` call as that applicator is refused (`FIELD_WORK_OFFICE_ONLY`).
7. When a note-only pass is linked to a job field, then it moves to that field's totals.
8. When a batch job has a load and no acres, then End unsprayed (reason required) completes it with no legal record.
9. When the job is at-completion, then the panel is absent and Job Detail is unchanged (Complete Job shows once the stock path reads at-completion).
10. Double click / repeat on Close returns the same result once; a stale second tab's Keep is refused and the reload shows current state.

## Astra challenge (gpt-6.2-astra high, 2026-12-09, FINDINGS 35)

Full output: side-session notes `astra-challenge.md`. Dispositions:

- Fixed in the contract and build: 1 (Complete hidden for office until read as at-completion), 2 (Jobs page check), 3 (Remove offered by the database rule), 5 (shown in the close confirmation; closing an unmarked job stays the office's settled authority), 7 (close and end-unsprayed wait for unsaved edits), 8 and 29 (page reloads after close; Refresh button), 10 and 12 (separate columns; replacement wording with current total), 16 (link dialog shows date, acres, note and says it cannot be moved here), 22 (Close re-reads before confirming and names the count; a valid pass saved in the instant between confirm and close is real work and is filed, which is the 2.2 close rule), 27 (a failed reload replaces the panel with the error; the panel is keyed by job).
- Refuted with evidence: 4 (writes on an invoiced or cancelled job are refused by `_field_work_assert_access` with a plain sentence the panel shows; the panel offers actions only on scheduled/in-progress), 6 (crew never get the batch read, `jobStockPath` is office-only, so their view is unchanged), 11 (Close acres stays offered whenever reported acres are above 0), 13/14 (every write reloads the whole job; Clear's refusals are shown as sent), 19 (End unsprayed is its own action, shown at 0 sprayed acres and not gated by close blockers), 25 (each key is per actor and component, scoped to operation, job or pass, version and exact arguments), 28 (formatter covers every `FIELD_*` and `IDEMPOTENCY_*` code), 30 (settlement 1: a deferred constraint keeps exactly one field row per batch pass), 31 (`jobs.stock_path` is `NOT NULL DEFAULT 'at_completion'`, 20270413210000:206).
- Technical choices: 17 (row shows field or note, date, times in Central, acres, applicator, rig, phone/office, tank count and "corrected since", notes, crew-left note, decision badges), 20 (End unsprayed asks for a reason, as Remove does; the database stores it), 35 (adopted: one panel, the tank panel unchanged).
- Rare, named follow-ups (not normal work): 15 (link to a field outside the plan and eligible extras: the database allows it; the picker offers planned + eligible extras), 18 (list loads with no pass), 21 (show "ended unsprayed" vs "closed" after reload; the reader has no marker), 23/24/26 (two office users or a lost reply changing closure acres: latest closure wins and the panel shows the resulting total after reload; a key does not survive a page reload, and re-entering the same total is harmless).
- Proof notes: 9 (tank acceptance clears the close blocker: checked in the browser proof), 32 (legal record count per active pass with acres: asserted in the proof), 33 (browser proof covers admin, rep, applicator; injected lost replies are not run), 34 (PR body states the stacking and retarget).

### Targeted re-check (Astra, same day, FINDINGS 11)

Fixed: 2, 5 (contract wording), 7 (an open Close or End unsprayed confirmation closes when the job form becomes dirty), 9 (closing acres does not wait for job edits), 10 (confirmation says either way), 11 (count passes with acres). Refuted: 1 (`FIELD_SOURCED_FROM_DB_READY` is a constant `true` on this branch, lane A; with it off no stock path is read and no batch job can be told apart, the pre-lane-A state), 3 (`jobStockPath` is keyed to the current job id and reads unavailable until that job's read lands, JobDetail `jobStockPathRead.jobKey`), 4 (the reader returns `created_by` per pass; `JOB_COLUMNS` includes `jobs.created_by`; browser proof), 6 (the database re-checks removal rights on submit). Proof: 8 (browser proof of dirty edits).

## Open business decisions

None. Authority, removal rights, close rules and undo are settled in the 2.2 contract and Mason's 2026-11-30 and 2026-12-03 answers.

## Luna round 1 (gpt-6-luna xhigh, head 7d704f34f8, FINDINGS 4)

- MED dialogs editable during a save: fixed; acres, reason and field inputs are disabled while a write is in flight.
- MED dialogs closed after a refused save: fixed; the closure and link dialogs close only on success (unit test keeps the typed values after a refusal).
- MED every non-open status read "Closed": fixed; completed shows Closed, or "Closed · nothing sprayed" when no acres were sprayed; cancelled and invoiced show their own words.
- LOW e2e spec leaves test rows: refuted; the walkthrough runs on a throwaway local database rebuilt per run, every row uses a unique run suffix, and the spec never reads rows it did not create.

## Luna round 2 (gpt-6-luna xhigh, head 35fcf750f5, FINDINGS 4)

- MED withdrawn Close/End unsprayed confirm could reopen after the edit was saved: fixed; a job edit clears that pending confirmation (unit test rerenders clean and checks it stays closed).
- MED spec inserts the job without `stock_path`: refuted; the batch switch is on before the insert and the spec asserts `stock_path = 'batch'` right after it (spec line 46), which passed in the recorded run at 7d704f34f8.
- LOW Refresh left review buttons live during the read: fixed; Refresh holds the panel busy until the read lands.
- LOW spec restored the login to admin rather than its starting role: fixed; it records and restores the starting role.

## Sol round 1 (gpt-6.2-sol high, head 8aedf32b36; whole branch vs origin/staging)

Lane A code (PR #3331), not this screen:
- HIGH 1 (rep can reprice another rep's batch job, `JobDetail.tsx:3594`) and HIGH 2 (catalog cost rounded per line unit on a supplier switch, `JobDetail.tsx:3638` / `20270419210200:108`): the same two findings Mason chose to leave unfixed on #3331 (`docs/manual/decision-log.d/2026-12-09-pr3331-sol-skip-50613f89e10d.md`). Not changed here; they need Mason's own skip on this PR.
- MED `jobChemicalPayload.ts:69` (a supplier edit after the first tank strands the next tank's line id) and LOW `field-lane-a-job-save.spec.ts:496` (two editor proofs rewrite ids): lane A follow-ups, handed back to the orchestrator.

This screen:
- HIGH 3 look-alike duplicate passes hid which tank each sprayed: fixed; each pass lists its tanks (when mixed, by whom, gallons, current contents) from the office-readable load tables, and a duplicate cannot be kept or removed while those details are missing.
- HIGH 4 same-named fields were indistinguishable in the link picker: fixed; same-named fields carry farm / FSA / county tags in the picker, acres table and pass cards, and a field that still cannot be told apart is not offered (with a note saying so).
- MED Transfer to Invoice offered after a batch close: fixed; hidden on batch jobs (the legacy transfer refuses them with BATCH_JOB_BILLING_FORBIDDEN).
- MED Close could file passes added after the confirmation opened: fixed in the screen; Confirm re-reads and withdraws if any pass was added, changed or decided. Residual: `close_field_job` takes no version, so a pass saved in the moment between that re-read and the close still files; follow-up for a version parameter in a later migration.
- MED a kept retry key could replay a superseded closure: fixed; every confirmed success drops the kept keys.
- MED committed close with a lost reply left the page stale: fixed; the page reloads whenever the re-read shows the job closed.
- MED Change closed acres defaulted to the unclosed remainder: fixed; an existing closure starts from the closed total (or the crew's report if larger).
- MED the picker cannot offer every field the office RPC permits (outside the plan and not crew-eligible): deferred follow-up; rare, and the pass stays blocked (visible) rather than mis-linked.
- MED End unsprayed offered before any tank: fixed; shown only once the job has a confirmed tank.
- LOW lost-reply test missed the committed case: fixed; new unit test.

## Sol round 2 (gpt-6.2-sol high, head 193f14c408; branch round 4)

Lane A code (PR #3331), not this screen: HIGH 1 (rep reprices another rep's job) and HIGH 3 (per-unit cost rounding) repeat the two findings Mason left unfixed on #3331; HIGH 4 (`JobDetail.tsx:3638`, an admin supplier switch can keep a zero cost when the unit does not convert) is new for lane A; MED `jobChemicalPayload.ts:69` (repeat) and MED `jobSourcedFrom.ts:121` (a failed stock-path read blocks ordinary saves) also belong to lane A. Handed back to the orchestrator; not changed here.

This screen:
- HIGH 2 (any office user may link another person's note-only pass): refuted; the 2.2 rule S4 makes linking an office action on any note-only pass (settlement 12), and the screen does not widen it.
- HIGH 5 same-named fields with matching or missing tags still offered acre closure: fixed; such a row offers no closure and says why; the closure dialog names fields by their distinct label.
- HIGH 6 tank lines omitted carried-in mix: fixed; carried-in inputs are marked and the carried-in gallons are stated.
- MED confirm ignored tank corrections: fixed; the confirmation's snapshot includes each segment's tank revision and acres.
- MED Link could submit a selection no longer listed: fixed; Link is enabled only for a listed choice.
- MED a tag read failure hid the tank details and End unsprayed: fixed; tags fail on their own.
- MED a refused Remove dropped the typed reason: fixed; the dialog stays open.
- MED off-plan link choices: repeat of the deferred follow-up (Astra 15).
- LOW sales-rep proof uses the same user as the job creator: kept; the separate-user rule is the database's (Remove offered by the same rule, unit-tested); a separate-user browser run is a named follow-up.
- LOW teardown leaves rows: repeat of the refuted Luna R1 LOW (throwaway local database, unique run suffix).

## Codex GitHub review (commit 137ed477c7)

- P2 Remove/Link dialogs kept a stale pass version after a conflict: fixed; a pass whose version changed (or that vanished) withdraws its open dialog (unit test).
- P2 `jobChemicalPayload.ts:69` next tank after a supplier change: lane A's code (#3331), same as the Sol MED; logged as a lane A follow-up, not changed here.

## Sol final round (head 59ffab956c; tool round 6 on #3353) — not clean

- HIGH 5 look-alike passes hid acres per tank: fixed after the round; each tank line now starts with the acres that pass sprayed from it (unit test with two passes splitting the same two tanks 30/10 and 10/30). Needs the next Sol round, which waits for Mason.
- HIGH 2 any sales rep may link and close another rep's field work: the settled office rule (admin or sales rep with Jobs); put to Mason as a business decision.
- HIGH 1, 3, 4 and the lane A MEDs: lane A's code (#3331); 1 and 3 are the findings Mason left unfixed; 4 (rate edit keeps the old planned amount for the next tank) is being fixed in lane A.
- MEDs on this screen (customer change while Close is open, capped tank read, removed off-plan pass labels, off-plan link picker): named follow-ups.
- Codex GitHub review at c4cace6635, P2 (tank inputs could be cut off by the API row cap): fixed; inputs are read only for each tank's current revision, a read at the cap is treated as failed, and a pass whose tank is missing from the details cannot be kept or removed (also covers the Sol MED "Tank details not found still enables Keep/Remove"). Unit test.
- Codex GitHub review at e59c3dd48d, P2 (removed passes on off-plan fields ignored when telling same-named fields apart; also a Sol MED): fixed; labels are built over the acreage rows plus every field a pass names, and a pass whose field still cannot be told apart offers no actions until Refresh. Unit test.
- Codex GitHub review at 21d034cfaa, P2 (customer changed by someone else while the close confirmation is open; also a Sol MED): fixed; before closing, the panel re-reads the job's saved customer and refuses if it differs from the customer the page shows, then reloads the page. A failed re-read also refuses. Unit test.
