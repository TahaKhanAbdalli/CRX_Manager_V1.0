# Field 2.2 work entries and statuses: behavior contract (v2, after Astra challenge)

Read at `624d609fb` (2.1 head). Sources: `docs/plans/field-application/SPEC.md` stages 6–8 and §5, `BUILD-PLAN.md` "Work entries and statuses", `CONTRACT-batch-stock.md` D4/D5/D5a/D5c, `CONTRACT-field-billing.md` B2/B5/B6/B12, `SCENARIOS.md` S4b, S20, S21, S27, S35. Challenge: `C:\CRX_wt\field-db-proof\2.2\astra-challenge.md` (41 findings; dispositions at the end). Migration stamp after 2.1's `20270316160000`.

## Facts (with source)

- F1 `job_applied_records` (JAR) / `job_applied_record_fields` (JARF) / `job_applied_record_crew`: JAR per job + applicator + rig + `application_date`; JARF per field, `field_id NOT NULL`, `UNIQUE(record, field)` (20260624170000:38-58, 20260624180000:45-64, 20260624210000:48-96). No soft delete. `save_job_applied_record` is SECURITY INVOKER, RLS-only, replaces children wholesale (20260712120000:72-250). Billed immutability blocks only invoiced/cancelled (20270308040000:318-437). `recompute_job_applied_acres` sums every JAR of the job (20260624181000:71-80).
- F2 `application_records`: SELECT-only RLS; RPC writers only (20261217100000:745-814; 2.1:2129-2378); one date, applicator, vehicle per row (20260214220000:23-37).
- F3 2.1 refuses new batch `complete_job` (2.1:2107) and batch `open → completed|invoiced` without `crx.field_review_close` (2.1:2049-2072); `completed → invoiced` is allowed.
- F4 `transfer_job_to_invoice` accepts any `completed` job (20270303100000:181-188) and the Unbilled Applications panel offers it (`UnbilledApplicationsPanel.tsx:185-193,246-255`).
- F5 `jobs.status` CHECK has five values (20260215200000:23); Taha's `_sync_job_holds` holds only for scheduled/in_progress (20261206110000:88) → D5c.
- F6 `save_job` deletes and reinserts `job_fields` and `job_chemicals` (20260904185900:1225-1231,1286), so their row ids are not stable.
- F7 Applicator access (#1650): open status, or completed/invoiced within 7 days of `completed_at` (20261217100000:249-326).
- F8 2.1 load tables; revisions hold the fresh inputs only; carried-in chemical is stored on the load (`carried_in_from_load_id`, `carried_in_gallons`) and read through `_field_load_carried_mix` (2.1 never writes `is_carried_in=true`; corrected in Sol round 7); a correction is a new revision naming `corrects_revision_id`; nothing links work to loads; `confirm_field_load` leaves the job `scheduled`; `get_mixable_jobs` returns sprayed = 0 (2.1:1883).
- F9 Cancel and soft delete are `edit_jobs` actions (20270203110000:190-210); 2.1 refuses both with any load (2.1:2029-2047).
- F10 Prices: `job_chemicals.price_per_unit_cents`; products carry tier prices; customers carry `tier`; resolver `resolve_field_app_chemical_price` can raise on ambiguous quotes (20270129180000:283-328). `customer_application_rates` else `application_services.default_rate_per_acre_cents`.
- F11 RUP: `products.is_rup`; no per-state settings; `fields.state`.

## Established decisions

- **D5c:** stored status stays `in_progress` until office close. "Ready for review" = `in_progress` + `jobs.field_work_done_at` set. No new status value.
- **Mason 2026-11-29 (via orchestrator): "Yes, allow it"** — applicators may add an extra field (GR6).
- Mason field rule: flags and notes, not blocks; no extra crew/office steps.
- Answered by Mason "Yes, as recommended" (orchestrator chat, 2026-11-30): Q1 only the office may undo an accidental Job done; Q2 job payers for the extra-field picker = job customer + anyone with a share on the job's original planned fields, and with no split on the spray date the field bills 100% to the job's customer if they pay on that field, else the field's owner; Q3 the named applicator, or whoever typed it, may edit an office-typed entry until office close.
- **Mason 2026-12-01 (orchestrator chat): "A: No, review first"** — once a crew has recorded spraying on a planned field, the office cannot remove that field from the job until that pass is removed in review; adding fields stays allowed. Enforced by a deferred check on the job field list (no change to the job-save writer); restoring a removed pass on a field no longer planned is refused. Closes Luna r2/r3/r5/r6 plan-edit findings.

## 1. Outcome and authority

Applicators log per-field passes on batch-path jobs; the office reviews and closes; the legal spray record is written at close; catalog prices are captured on the first spray day. Batch-path jobs only; `at_completion` jobs (all production jobs; the switch is off there) keep today's paths exactly.

**Unit of work = one pass:** for a batch job, one JAR holds exactly one JARF (one field or one note-only extra) plus its load segments and crew. Duplicate, remove, keep and edit act on that pass.

Schema (batch-only invariants enforced by trigger on `stock_path = 'batch'`):

- **JAR adds:** `start_at`, `end_at` timestamptz (ISO with offset required); `spray_date` date = Central date of `start_at`, server-set (legacy rows left NULL; readers use `coalesce(spray_date, application_date)`); `entry_source` ('phone' | 'office'); `entry_version` int; `review_decision` ('removed' | 'kept') with `review_by/at/reason`; `notes`.
- **JARF adds:** `field_id` nullable (CHECK field or `extra_field_note`); `extra_field` bool; `extra_field_note`; `extra_added_under_customer_id`; `acres_left`, `resume_note`; `rup_values` jsonb array `[{prompt_id, field_key, label, product_id, value}]` as entered.
- **New `job_applied_record_segments`** (record_field_id, load_id, sprayed_revision_id, acres > 0). With segments, JARF acres = their sum (server-set).
- **`jobs` adds:** `field_work_done_at/by`; `field_price_captured_on` date; `field_ended_unsprayed_at/by/reason`.
- **New `field_job_acre_closures`** (job_id, field_id, acres_closed ≥ 0, reason, by/at), append-only, latest per (job, field) wins; keyed by field, not `job_fields.id` (F6).
- **New `field_job_price_snapshots`** (job_id, product_id, tier1/2/3 cents nullable = unpriced, captured_on, source 'first_spray' | 'load_add') plus `field_job_service_rate_snapshots` (job_id, service_id, rate cents, basis 'customer_season' | 'service_default', captured_on); one row per (job, product) / job, never overwritten. Locked quote/booking deals are not resolved here: the slice 3 engine applies them from their own source rows first and uses these snapshots only for unlocked products (B6). No resolver call, so a pricing ambiguity can never roll back an applicator's work (Astra 29–31, 33).
- **New `restricted_use_state_prompts`** (state, field_key, label, sort_order, is_active), admin-written, crew-readable.
- New tables: RLS on, office SELECT policy, crew reads only through DEFINER readers, no direct writes.

RPCs: all `SECURITY DEFINER`, `SET search_path = public, pg_temp`, `p_idempotency_key` required. Order inside each: actor + current access → keyed replay (actor/operation/payload bound) → lock job row, then loads in id order → re-check state → write (Astra 35). Office = admin, or sales_rep without `jobs` in `denied_pages`. Crew = active applicator who is the job's `applicator_id` or dispatched to it, on an **open** job (scheduled/in_progress, not deleted, no invoice); the 7-day window grants reads only.

| RPC | Who | Rules |
|---|---|---|
| `save_field_work_pass(p_job_id, p_pass jsonb, p_record_id NULL, p_expected_version NULL, p_load_finished jsonb NULL, key)` | office, crew | New or edit. Edit needs `p_expected_version` = current (`FIELD_PASS_CHANGED` otherwise) and caller = office, `created_by`, or the pass's `applicator_id` (Q3). Field = a job field, or an eligible extra (below), or a note. Each segment: load linked to this job, `sprayed_revision_id` belongs to that load, and the sent `observed_revision_id` = load's current revision (`FIELD_LOAD_CHANGED` otherwise). `p_load_finished` {load_id, observed_revision_id, leftover_gallons, disposition} records the gauge through 2.1's leftover logic in the same transaction. **From 2.5 (review-checks contract 1.12, Question 22):** the crew's phone sends its finish as its own `record_field_load_leftover` save, queued apart from the pass, so a refused pass never holds back the reading; `p_load_finished` stays for the office's online entry and runs the same keep-then-decide finish logic in the pass's transaction (a valid pass commits with a disagreeing finish kept as evidence); from the production cutover a crew-role caller's bundled finish on a batch job is refused whole with "update the app". Advances `scheduled → in_progress`. First non-removed pass with acres > 0 captures price snapshots (idempotent). |
| `set_field_job_done(p_job_id, p_done bool, key)` | crew/office set; office clears (Q1) | Advances `scheduled → in_progress` when set; later passes never clear it. |
| `review_field_work_pass(p_record_id, p_decision 'removed'|'kept'|'clear', p_reason, p_expected_version, key)` | office | Open job; reason required for removed; removed only by an admin, the job's creator or whoever entered the pass (Mason 2026-12-03, Sol r7); reversible by `clear`. Never deletes. |
| `link_field_work_pass_field(p_record_id, p_field_id, p_expected_version, key)` | office | Open job; turns a note-only pass into a real field (job field or eligible extra); keeps note and acres. A named eligible extra needs no office action (flag only). |
| `close_field_remaining_acres(p_job_id, p_field_id, p_acres, p_reason, key)` | office | Open batch job; appends a closure (0 reopens). |
| `end_field_job_unsprayed(p_job_id, p_reason NULL, key)` | office | Open batch job, ≥ 1 load, zero active acres; sets marker → `completed`; no legal record; loads, stock and leftover recording unchanged. |
| `close_field_job(p_job_id, key)` | office | Needed-to-close (SPEC stage 8): each job field has an active pass (0 counts) and no outstanding reported `acres_left` on its latest pass unless closed; every active pass with acres has a real field **and** ≥ 1 segment; every load on the job has a leftover disposition. Then writes legal records, sets marker → `completed`. Returns `{success, job_id, status:'completed'}`. 2.5 adds label-max, settle, waste and 5% checks into this function. |
| `get_field_job_work(p_job_id)` | office, crew (scope incl. 7-day read) | Passes, segments, derived state (`ready_for_review` when `field_work_done_at` set and open), per-field planned/sprayed/closed/reported-left, duplicate flags, extra flags, close blockers. No money. |
| `get_field_extra_field_choices(p_job_id)` | office, crew | Eligible fields: id, name, acres only (Astra 22). |
| `get_field_spray_record(p_job_id, p_field_id)` | office, crew | Open job: preview built by the same builder close uses. Closed: the stored legal records. |
| `save_restricted_use_state_prompt(...)` | admin | Per-state RUP prompts. |

- **Extra-field eligibility (Mason's 2026-11-30 Q2 answer; re-check 12):** job payer set = job customer ∪ customers with a product or application share > 0 on the job's original planned (`job_fields`) fields. The picker evaluates that set and target-field shares as of today; a target with no split today qualifies only when its owner is in the set. Pass attach and field changes evaluate against the pass spray date. If no target split is in force then, use the job customer when they pay on the field; otherwise use the field owner. Never use today's `field_billing_defaults` copy to resolve a past spray date. Not added to `job_fields` (F6); provenance and `extra_added_under_customer_id` live on the JARF.
- **Effective revision contents** (one helper, used by preview and close): the sprayed revision's inputs, or the newest revision whose `corrects_revision_id` chain leads to it; carried-in chemical comes from `_field_load_carried_mix` (F8).
- **Legal record writer:** one `application_records` row per active pass with acres > 0 (field, spray date, applicator, rig, start/end, weather, crew, RUP values), products and actual rate from its segments' effective revisions (vendor-sourced included, product source kept), `stock_deducted = false`.
- **Guards on old paths (batch jobs only):** a trigger on JAR, JARF, crew and segments refuses writes unless `crx.field_work_entry` = job id (set by the 2.2 RPCs); old `save_job_applied_record`, the office editor's direct delete, and direct table writes are refused for batch jobs. `edit_jobs` cancel **and** delete refused when the job has any active acres (S21, Astra 8). `completed → invoiced` on a batch job refused unless `crx.field_billing` = job id (set only by the slice 3 engine); `void_invoice` return unchanged (Astra 3).
- **`correct_field_load`:** once any segment has ever linked the load (removed passes included), admin only (Astra 17). Admin moves work to another load by editing the pass's segments while the job is open.
- **First load:** a `field_load_jobs` insert advances its job `scheduled → in_progress` (Astra 5).
- **Readers fixed for removed passes:** `recompute_job_applied_acres` and the customer job-proof reader skip `review_decision = 'removed'` (Astra 10). `get_mixable_jobs` returns real sprayed and left acres. `jobs_crew` gains `field_work_done_at` (Astra 6).
- **Acres left (display):** calculated = planned − active sprayed − closed, always shown; reported = the latest pass's `acres_left` on that field (by spray date, then save time), shown beside it.

## 2. State and failure

- **Rules that always hold:** a pass, its segments, crew, gauge, status advance and price capture commit together; segment acres sum to pass acres; a segment's load is linked to its job; five stored statuses only; batch `completed` only via close or unsprayed end; batch `invoiced` only via the slice 3 engine; removed passes never count.
- **Automatic record changes:** first load or pass advances to `in_progress` (SPEC §5); first acres capture catalog prices (B6); an eligible extra is recorded on the pass (GR6). The EPA freeze trigger already fires at `in_progress`/`completed` and snapshots recipe products; a substitute's EPA comes from its load input product in the legal record (proof 17).
- **Existing rows:** no backfill; new columns nullable for legacy; batch invariants only. Read-only check at apply: `SELECT count(*) FROM jobs WHERE stock_path = 'batch'` (expected 0 live).
- **Timing:** job row lock first, then loads by id; close re-reads under lock. Same key + same payload → saved result (even after close, access re-checked first); different payload → refused. Stale `entry_version` or load revision → refused, nothing saved (the phone's finish is its own save from 2.5, review-checks 1.12). Two devices logging one field/day → two passes + duplicate flag.
- **Undo and history:** review decisions reversible with who/when/why; closures superseded by a newer row; Job done clearable by the office; nothing hard-deleted on batch jobs. After close: applicators cannot edit; office edits refused until slice 3 corrections (B12).
- **Rollback:** the flag only affects new jobs; in-flight batch jobs finish through these RPCs with the flag off (proof 16).

## 3. Delivery

One database PR stacked on 2.1, merged after it; no screens. Release dependency (PROGRESS.md): `field_batch_stock_enabled` stays off in production until 2.5 review checks, the slice 3 engine and the corrections route are live (Astra 39).

## 4. Proof cases (local real-schema prover, test data only)

1. Crew saves A 49 ac, one segment on L1 r1 → pass + segment, job `in_progress`, snapshots once, `get_mixable_jobs` sprayed 49.
2. S4b: B from L1 40 + L2 70 one day → one pass, two segments, 110 acres counted once (product allocation is 2.5's `field_job_usage`).
3. Correct L1 after a linked pass: applicator refused, admin allowed, segment keeps r1; still admin-only after that pass is removed.
4. Office enters A's paper pass for r1 after an add made r2 (observed r2, sprayed r1) → saved; observed r1 → `FIELD_LOAD_CHANGED`.
5. Retry same key → same pass, also after close; same key different acres refused; stale `entry_version` refused.
6. S27: phone + paper on A Tuesday → both count, flag; remove → 49 in job total, mixer and proof reader; clear restores; kept → both count, flag gone.
7. Roles: out-of-scope, inactive applicator, driver, entity_recipient, anon, rep without jobs page → every write refused; applicator editing another's pass refused; named applicator editing office-typed pass allowed; any edit after close refused.
8. Extra field: eligible saves flagged; ineligible refused; chained extra not eligible; note-only saves; office links it; choices reader returns no shares.
9. Close blockers each refuse plainly: missing field, unrecorded leftover, pass with acres but no segment, pass with no field, reported acres left; clean job closes in one call, one legal record per pass with effective products and rate, `completed_at` set, hold released as today.
10. S20: C 69 with 2 reported left blocks; closing 2 passes; missing / 0 / closed distinct.
11. S21: cancel/delete with no acres and no load passes; with acres refused; rained out → `end_field_job_unsprayed` completes, no legal record, stock unchanged, leftover still recordable; transfer of that job refused.
12. Job done: job stays `in_progress`, hold held, later passes save; office clears it; done on a scheduled job advances it.
13. Gauge: a pass with `p_load_finished` saves both or neither; retry returns both.
14. Old path: `save_job_applied_record`, direct JAR/JARF/crew writes on a batch job refused; at_completion unchanged (existing suites).
15. S35: office-entered dry load, `none` leftover, pass links it, close passes, product prints.
16. In-flight batch job finishes with the flag off.
17. Booking-linked batch job: record hold, draw and sibling balance after close and after unsprayed end (expected: same as today's completion; a difference is reported to Taha, not patched).
18. Races (two sessions, real entry points): pass save vs close (both orders); pass save vs load correction; close vs first load confirm; close vs leftover; close vs Job done; pass vs cancel/delete; shared-load pass on job X vs close on job Y; close vs a legacy `complete_job` taking the record-number lock. No deadlock; each ends whole.

## Astra dispositions

Fixed in this version: 1, 2, 3, 5, 6, 8, 9, 10, 11, 12, 13, 15, 16, 17, 18, 19, 20, 22, 24, 25, 27 (reader + names to lanes), 28, 29–33 (price capture redesigned), 34, 35, 36, 37 (asserts acres; product allocation in 2.5), 38, 39. To Mason: 7 (Q1), 23 (Q2), 26 (Q3). Technical choice: 14 (display rule above). Proof case: 4 (17), 21 (9/legal record). Not verifiable here: 40 (staging tree; live count checked at apply). Adopted: 41.

## Re-check settlements (v3; override anything above that conflicts)

Re-check: `C:\CRX_wt\field-db-proof\2.2\astra-recheck.md` (25 findings). No further challenge rounds (plan-contract cap).

1. **One child per batch pass:** a deferred constraint trigger (checked at commit) requires exactly one JARF per batch JAR, including after links and moves.
2. **Recompute on review:** remove/keep/clear recompute `jobs.applied_acres` under the job lock; proof asserts the stored total right after each.
3. **Customer proof reader, batch jobs:** recorded active acres only (no planned-acre fallback when any pass exists for the field), named extras included with their own payer scope; at_completion unchanged.
4. **Review history:** append-only `job_applied_record_reviews` (decision, reason, by, at); the JAR keeps the latest. Every write (save, link, review) bumps `entry_version`. Changing a pass's field, spray date or acres clears its decision.
5. **Selected price:** the snapshot also stores `unit_price_cents` = the job customer's tier price that day, plus `customer_tier`; NULL = unpriced (never 0). Vendor-sourced zero is the engine's (B2).
6. **Substitute capture:** an AFTER INSERT trigger on `field_load_inputs` captures, for each job on the load, any product not in that job's recipe (`substitute_for` set or no `originating_job_chemical_id`) and not yet snapshotted, source `load_add`, dated the load's confirmation. Recipe products are captured only at first spray.
7. **Locked deals:** follow-up for the slice 3 engine (stable quote/booking source); off the crew path. Listed in the PR Follow-ups.
8. **Fully closed field:** a closure of all planned acres answers a field with no pass.
9. **Outstanding acres:** per field, the latest active pass by (`start_at`, id) gives `acres_left`; outstanding = max(0, that − closures created after that pass's last save). Close needs outstanding = 0.
10. **Close scope:** planned fields ∪ fields of active named extras.
11. **Ordinary close needs active acres > 0**; a zero-acre job uses `end_field_job_unsprayed`.
12. **Extra-field picker:** needs a payer share today (Q2 set); the office link may link any field (office choice); the no-split fallback applies only on the spray date.
13. **Eligibility at attach only:** checked when a pass first names a field or changes field; editing other values keeps an accepted association; `extra_added_under_customer_id` fixed at attach.
14. **Add-then-correct:** 2.1 corrections always target the head (`_field_load_create_revision`, 2.1:1203-1212). A pass keeps its sprayed revision's direct correction chain; a correction made after a later add does not rewrite earlier passes (documented limit; corrections after use are on Mason's too-strict list, SPEC §11 Sol round 2 #38–45).
15. **Ever linked:** `field_loads.work_ever_linked_at` is stamped when a segment is first written and never cleared; correction is admin-only once stamped. Repair order: move the segments to the real load first, then correct the mistaken load.
16. **Legal rate:** per segment, per product of the effective revision: rate = amount ÷ ((load finished gallons + carried in) ÷ the pass's carrier rate, snapshotted from the job when the pass is first saved and never re-read from the job, even when NULL), else the input's `rate_per_acre` when the carrier rate is missing; inputs corrected to zero are skipped; chemical carried in from the previous load is added the same way from `_field_load_carried_mix`; amount = rate × segment acres. Per pass, same product + source rows sum amounts; rate = amount ÷ pass acres. Proof asserts S4b numbers.
17. **Pass link:** `application_records.job_applied_record_id` (unique when set); one original per pass.
18. **Billing exclusivity proofs:** legacy transfer refuses a sprayed and an unsprayed completed batch job (no invoice rows); 2.1's `_refuse_batch_blend_ticket_direct_invoice` (2.1:222) proven for a closed batch job.
19. **Guard ownership:** the old-path guard checks OLD and NEW parents; a cascade with no parent job row left passes.
20. **Replay scope:** replay needs actor = receipt actor and current read scope (7-day included); new writes need open-job write scope.
21. **Concurrent same key:** replay is checked again after the job lock, before version and state checks; proof races two identical requests.
22. **Lock set:** lock every affected job (the pass's job and all jobs on every referenced load, gauge load included; the gauge load must be linked to this job) in id order, then loads in id order.
23. **Booking balance (proof 17):** record actual hold, draw and sibling numbers for an unsprayed and a sprayed close; send them to Taha for expected values (his code; no patch here). Release dependency, not a 2.2 build blocker.
24. **EPA:** the legal record uses the job's kept EPA number (`job_product_epa`, frozen when the job starts; a kept blank too) and the catalog EPA only for a product the job kept none for (a substitute); preview and stored match at close; a later catalog change does not alter the stored row (Codex GitHub App, #3027, 2026-12-03).
25. **PROGRESS.md:** this PR adds the release-dependency line (switch stays off in production until 2.5, the slice 3 engine and corrections are live).

## Settled for Luna

- `correct_field_load` lets any active applicator correct an unlinked open load: deliberate 2.1 rule (CONTRACT-batch-stock D4: any active mixer while the load is open); 2.2 makes correction admin-only once work links to the load.
- `get_job_proof_data` does not check `denied_pages`: pre-existing live gate (20270225193000 checks admin/sales_rep only, unchanged here); field invoice page callers are not the jobs page. Deferred as a separate follow-up, not 2.2 scope.
- `correct_field_load` amounts of NaN/Infinity: already refused by 2.1's `_field_load_store_inputs` (`FIELD_LOAD_INPUT_AMOUNT_INVALID`, 20270413210000), which `_field_load_create_revision` calls for every correction.
- Extra-field eligibility reads the job's current `job_fields`: "original planned fields" (Q2) means the job's planned fields as opposed to extras, as the office currently plans them; each saved extra stores its payer (`extra_added_under_customer_id`) at save, so a later plan edit never re-bills a saved extra.
- `crx.field_work_entry` / `crx.field_review_close` / `crx.field_billing` session settings as write gates: app users reach the database only through the API, which runs functions in `public` and cannot set `crx.*` settings or run `SET`; `jobs`/`job_fields` direct writes are revoked (20270303110000). Same established gate pattern as the slice 1 and settlement 18 billing marker; not a new trust boundary.
- `get_job_proof_data` batch products/weather come from the job plan, not pass records: settlement 3 scopes 2.2's proof-reader change to recorded acres and extras; the legal pass record is `get_field_spray_record`. Batch-job product billing and proof lines belong to the slice 3 billing engine, and batch job creation stays off in production until then. Deferred to slice 3.
- Legacy `appliedRecords.ts` draft drops `extra_field_note` (Luna r8 LOW): refuted for 2.2. Note-only rows exist only on batch jobs, and `_field_work_guard_old_path` refuses every legacy-editor write on a batch job, so no note can be lost; hiding the legacy editor on batch jobs belongs to the office screen lane.
- Batch proof reader "counts extra passes twice" (Luna r10 HIGH 1): refuted. The planned-field pass sum filters `AND NOT rf.extra_field`, so a saved extra's acres appear only in the extras branch under its stored payer; a later plan edit leaves the planned row at planned or closed acres, never the extra's applied acres.
- Office pass save may name any extra field (Luna r10 HIGH 2): refuted. Settlement 12 lets the office link any field (`link_field_work_pass_field`, same `_field_work_extra_payer` payer); allowing the same office choice when the office types the pass grants nothing the two-step note-then-link path does not, and crew saves still require eligibility.
- A split-job crew may name an eligible extra field outside its own assigned fields (Luna r22 HIGH 1): refuted. An extra is not on the job plan, so no crew is assigned to it; Mason's 2026-11-29 "Yes, allow it" (GR6) lets any crew with an open assignment on the job add one, subject to payer eligibility; planned fields stay limited to their own crew (Sol r16 HIGH 1).
- Prover `created` flag (Luna r10 LOW): refuted. The harness's `removeContainer()` checks its own `created` flag, set only after this run's `docker run` succeeds; the prover's unused local flag was removed.
- `_field_work_extra_payer` uses the owner when no split is in force (Luna r11 HIGH): refuted. Since `20270305190000_field_split_versions`, `field_billing_defaults` is a read-only copy of the version in force today and every field that had defaults was backfilled to version 1 from 1900-01-01, so "the job customer pays on the field" with no split in force cannot occur; the only payer then is the owner, and the ordering already prefers the job customer when they are the owner.
