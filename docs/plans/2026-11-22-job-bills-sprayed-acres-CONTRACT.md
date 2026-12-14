# A finished job bills, splits and takes stock for the acres actually sprayed (KI-185, #2176) — behavior contract

Read at `origin/staging` `d069dc004` and the unopened spray-invoice branch `claude/spray-invoice-quote-price-c2a6fc`
`dcb659acc` (2026-11-22). Status: **plan + probe only.** The build re-creates `_transfer_job_to_invoice_intent_impl_20260908`,
which the spray branch (migration `20270207130000`) rewrites, so it is built on top of that body after it lands.

## Re-check on `origin/staging` `6afad7680` (2026-12-06, before build)

Mason's recorded answers below are unchanged. What moved since 2026-11-22:

- Newest bodies: completion `_complete_job_replay_impl_20261015` is `20270410150000_job_ticket_stock_count_once`;
  `complete_job` is `20270413210000_field_loads_and_stock`; transfer `_transfer_job_to_invoice_intent_impl_20260908` is
  `20270416213000_job_invoice_kept_no_epa_prints_dash` (split cents `20270318110000`). The spray branch named below landed
  inside that chain. Line refs in the Facts section are from the 11-22 read and must be re-read.
- Slice 2.1 (`20270413210000`, switched off by `field_batch_stock_enabled`) adds a batch stock path: field loads take the
  stock and completion takes none for those jobs. Slice 3 (`docs/plans/field-application/CONTRACT-field-billing.md`)
  replaces `transfer_job_to_invoice` for batch-path jobs and bills sprayed work. So this contract covers **legacy-path
  jobs only** (today: every job, while the switch is off).
- Lane: this build re-creates `_transfer_job_to_invoice_intent_impl_20260908` and `save_field_app_invoice`, which write
  invoice lines. The 2026-12-04 ruling puts every invoice-line writer (transfer, blend-ticket invoice, field-app invoice
  save, split billing) in Taha's lane until 2026-12-15, even for field work. Build waits on Mason's call (asked 2026-12-06).
- Taha's open PRs (#3146 opening balances, #2839 early-pay discount, #2537 return tax) touch none of these functions.
- S-4 stays parked (payments and prepay are Taha's area; #2265 is closed); paid or part-paid invoices keep refusing.

## Facts

- F1. Completion (`_complete_job_replay_impl_20261015`, newest `20261217100000` ~L780-813) writes one
  `application_record_fields` row per job field: the caller's `field_acres[].acres_applied` for that field, else
  `job_fields.acres_to_treat`, else `fields.total_acres`, else 0. The record header `total_acres` is the sum only
  when `field_acres` was sent. `job_fields` and `job_chemicals` are never changed.
- F2. Completion then deducts stock per company-supplied `job_chemicals` line: `field_app_priced_quantity(jc.quantity, ...)`
  in the inventory unit (~L815-869), i.e. the planned quantity.
- F3. Transfer (spray body `20270207130000` ~L1619-1624, ~L1674-1700, ~L2070, ~L2165-2215) reads only
  `job_fields.acres_to_treat`: the header acres, each owner's acre share in the multi-owner group, the single-invoice
  share acres, the per-acre application fee acres, and `total_applied`. Line money is `safe_cents_qty(price, jc.quantity)`
  (planned quantity); the single-invoice header and share use `jobs.total_price_cents` unless a quote priced a line.
- F4. Office auto-draft runs the same transfer inside completion (`20261217100000` ~L928-949), after F1's rows exist.
- F5. Who sends sprayed acres: the applicator phone screen `FieldView.tsx` ~L538-556 sends `field_acres` for every
  location with a master field, defaulting each box to the planned acres. The office Complete on `JobDetail.tsx`
  ~L3266-3271 sends no `field_acres`, so F1 falls back to the plan.
- F6. A second as-applied log exists: `job_applied_records` / `job_applied_record_fields` (entered on the job page by
  `AppliedRecordsManager`), rolled up to `jobs.applied_acres`. Transfer and completion never read it.
- F7. A chemical line with a rate per acre must already carry quantity = rate × planned acres (the save's equal-units
  and converted checks, spray body ~L996-1025), so for those lines "quantity for the acres sprayed" = rate × sprayed
  acres = planned quantity × sprayed/planned. A line with no rate is a flat quantity.
- F8. Live, read-only 2026-11-22: 1 completed/invoiced job (its unposted draft); its application record differs from the
  plan; 0 `job_applied_records` rows; 0 jobs with `applied_acres` set.
- F9. Probe (since replaced by `scripts/smoke/prove-job-sprayed-acres-real-schema.mjs`, whose BEFORE section shows the bug) (Docker, all post-baseline migrations): results in
  "Probe results" below.
- F10. PR #2239 (open) adds constraints that make `field_billing_defaults.price_override_cents` always NULL, so the
  per-acre override branches in F3 become unreachable once it lands.

## Established decisions

- Decision 33 (Mason, 2026-11-21): a finished job always bills, splits payer shares and takes stock for the acres
  actually sprayed, not the planned acres. KI-185 adds: transfer, payer shares and stock use the same figure.
- Decision 31 governs shared-field prices (A5/KI-198, separate). This change moves only acres and quantities, not
  which price a grower pays.

## Outcome

- **One figure.** The sprayed acres of a job field = its `application_record_fields.acres` on the job's application
  record (F1). Completion already writes it; nothing new is stored.
- **One quantity rule.** For each chemical line, sprayed quantity = `jc.quantity × sprayed total / planned total`
  (exact numeric; a line with a rate gets exactly rate × sprayed acres, F7). Planned total 0 → planned quantity.
- **Stock** (completion): deducts the sprayed quantity, converted as today.
- **Transfer and auto-draft:** every acre read in F3 uses sprayed acres; every line uses the sprayed quantity for price,
  cost, quote pricing and the below-cost check; the single invoice's header and share bill the sum of its lines,
  not `jobs.total_price_cents`; the per-acre fee is on each payer's sprayed acres.
- **Unchanged when nothing changed:** a job whose sprayed acres equal the plan on every field bills and deducts exactly
  as today (proof case 1). The plan (`job_fields`, `job_chemicals`) is never rewritten, so planned vs sprayed stays visible.
- Smallest change: one helper `_job_sprayed_field_acres(job_id)` (field_id, planned, sprayed), and one migration that
  re-creates completion and transfer on their newest bodies (spray branch for transfer). No new table, column or
  screen. Files: that migration, its ledger record, a real-schema prover, this contract.
- Authority: unchanged. Both functions keep their callers, grants and checks; the helper is internal
  (`REVOKE ... FROM PUBLIC, anon, authenticated`).

## State and failure

- Rules that always hold: payer acres sum to the record's sprayed total; stock taken and quantity billed come from the
  same sprayed quantity; a grower's invoice never bills acres outside their own fields.
- Existing rows: no row changes. The one live unposted draft keeps its planned figures; it is reviewed by hand before
  posting (KNOWN_ISSUES KI-185 note). Jobs completed before the migration and transferred after it bill their recorded
  acres (the record already exists), while their stock was deducted at the plan: the probe counts how many (live: the
  only completed job is already invoiced, so none).
- Timing: completion and transfer already lock the job row; the record is written in completion's transaction, before
  auto-draft. A transfer on a completed job always finds the record (UNVERIFIED: exactly one live record per job —
  proof case 6).
- Rollout: the deployed screens call the same RPCs with the same arguments; no ordering.

## Proof cases (disposable Docker Postgres, after the spray PR)

1. Sprayed = planned on every field (single and two-grower) → invoices, shares, fee and stock byte-identical to before.
2. Two growers, A planned 60 sprayed 30, B planned 40 sprayed 40, 1 Gal/ac at $15: A billed 30 ac, 30 Gal, $450;
   B billed 40 ac, 40 Gal, $600; stock taken 70 Gal in the inventory unit — through manual Transfer and auto-draft.
3. One grower, planned 100 sprayed 80: invoice 80 acres, 80 Gal, $1,200; share 80 acres; per-acre fee on 80.
4. Quoted line (spray PR path) on case 3: quote price × 80 Gal.
5. Sprayed more than planned (110 of 100): bills and takes 110 (decision 33 "always").
6. A job with no `field_acres` sent → plan stands, as today; a job whose record has two rows for one field cannot
   occur (unique key or one-record check, verified before relying on it).
7. Existing chains: transfer chains, smoke-field-invoice-loop, smoke-transfer_job_invoice_*, job completion chains.

## Probe results (2026-11-22, Docker, staging head, 338 migrations; no spray branch)

Rule expects grower A 30 ac / B 40 ac / 70 Gal taken; one grower 80 ac / 80 Gal / $1,200.

- P1 two growers, completion with 30 + 40 acres, then manual Transfer: record 30 / 40; invoices A **60 ac, $900**,
  B **40 ac, $600**; stock taken **100 Gal**.
- P2 same, office auto-draft: identical to P1.
- P3 one grower, 80 of 100 sprayed: record 80; invoice **100 ac, $1,500**; stock taken **100 Gal**.
- Caveat: the copied replay treats `20261217100000` as ledger-only, so completion ran its previous body; its acre and
  stock code (F1, F2) is unchanged in `20261217100000`. The build's prover must replay that file.

## Challenge (Astra gpt-6.2-astra high, 2026-11-22, 77 findings) — settlement

Full text: shared notes `lane-a-a4-astra-challenge.md`. Contract changes from it (these override the sections above):

- **Quantity rule corrected (#17, #18, #20, #21, #28).** F7's "rate × acres is exact" is wrong for quantity-driven
  lines (rounded derived rate). Rule: per line, sprayed quantity = `jc.quantity × sprayed total / planned total`, where
  planned total = Σ `COALESCE(job_fields.acres_to_treat, 0)` and sprayed total = Σ the record's children for the same
  job fields. Planned total 0: a line with a rate gets rate × sprayed total, else its planned quantity. Sprayed total 0:
  quantity 0, and the stock loop skips the line (no zero movement). Units unchanged: the scaled number stays in the
  line's unit and goes through the same converter stock and billing use today (#19, #25: the converter call sites
  are not changed).
- **One resolution, stored (#12, #54, #76).** Completion computes each line's sprayed quantity once, deducts it, and
  writes it into the application record's `product_data` (which today says the planned amount). Transfer reads the
  sprayed quantity and acres from the record, not by recomputing from editable job rows, so a later job edit cannot
  make stock and bill disagree.
- **Cutover (#63, #69).** Only records written by the new completion carry the sprayed quantities; a record without
  them is billed exactly as today (plan). So a job completed before the deploy and billed after keeps stock and bill
  on the same (planned) figure. Live has no completed-unbilled job (F8).
- **Payer and quote eligibility use sprayed acres (#32, #33, #44).** Every planned-acre filter in transfer (quote field
  lists, owner counting, owner field names, split validation set) reads sprayed acres > 0 instead.
- **Totals (#37)** disproved for saved jobs: `jobs.total_price_cents` is the sum of `safe_cents_qty(price, quantity)`
  over its non-customer-supplied lines (spray `_save_job_cost_step2_impl` ~L1185-1199), so the single invoice
  billing its line sum is the same number when nothing changed. Kept: when sprayed = planned everywhere, the old path runs.
- **Server validation of `field_acres` (#3, #5, #6, #7, #8, #4).** Completion refuses (does not clamp) a negative,
  null, non-finite or non-numeric `acres_applied`, an unknown or duplicate field id, and a field id appearing on two
  job locations; an omitted job field keeps today's fallback only when no `field_acres` is sent at all.
- **Header (#11):** the record header is always the children's sum.
- **Out of scope, pre-existing, named** (not changed by this PR; behavior today): #29 #30 #31 mixed defaulted and
  undefaulted fields / job-customer payer; #36 split tolerance 99.99-100.01; #38 per-acre overrides (retired by #2239);
  #39 #40 cent rounding of owner splits (unchanged helpers); #41 invoice item quantity = 1 display (KI-186, A6); #43
  fee cost; #45 customer-supplied lines (already skipped by stock; zero price/cost unchanged); #47 blend/split routes
  (the split editor takes typed applied acres already); #48 #62 auto-draft is optional by setting; #49-#53 #56 #57 #59
  completion locking, replay binding, RLS and offline replay are unchanged; #53 lock order unchanged by this PR; #58
  office Start+Complete; #60 holds are released at completion as today (overspray is #5's case); #61 legal record dates;
  #64 the one live draft is reviewed by hand (Mason) before posting; #66 #67 undo/void re-bill unchanged; #70 probe
  results below; #74 audit text.
- **Business choices raised (to the captain):** #1 #2 #9 #10 office entry and the as-applied log; #22 flat lines;
  #34 zero-acre payer; #35 a job with nothing sprayed; #65 correcting acres after completion; #55 payer at billing
  time (today: current field defaults at transfer; kept).
- **Proof cases added (#71, #72, #73):** a shared field with unequal percentages; an owner with 0 sprayed acres; a
  fractional cent; the phone payload shape (strings) and invalid entries refused; comparisons on normalized business
  rows (grower, acres, cents, stock), not raw bytes.

## Mason's answers (2026-11-22, in the bug-captain session: "I accept all except 5 we need to be able to edit")

1. The office Complete gets per-field "acres sprayed" boxes (screen PR after the database PR); the as-applied log is
   not a billing source.
2. Flat-quantity lines shrink with the acres sprayed, like rated lines.
3. A grower with 0 sprayed acres gets no invoice.
4. A job with 0 acres sprayed on every field is refused at completion; the office cancels it instead.
5. **Build a "correct sprayed acres" action after completion.** The bill and the stock both follow the corrected
   figure, through the one stored figure, so they never disagree. (Design below; its own challenge and questions.)

**Released behavior for answer 4 (verified 2026-12-10).** Completion refuses zero sprayed acres when the job
had positive planned acres. If every field has zero planned acres and the job has zero sprayed acres,
completion can still take stock from the plan. Whole-job billing can use the planned quantities. Split
invoicing still requires billable acres. Mason accepted leaving this exception in place for PR #3242.
See [the December 7 decision](../manual/decision-log.d/2026-12-07-pr3242-sol-skip-bf10b65b10c8.md).

## Correcting sprayed acres after completion (answer 5)

Facts:
- C1. Voiding a job's last live field-application invoice returns the job to `completed`, clears `jobs.invoice_id` and
  the application record's `invoice_id` (`_void_invoice_split_provenance_impl_20260719`, newest `20270116100000`
  ~L100-110, ~L310-316). Voiding a posted or paid invoice follows that function's existing rules.
- C2. Stock movements are rows in `inventory_transactions` (types include `job_applied` and `adjusted`) plus the
  `inventory` balance; completion wrote one `job_applied` row per company-supplied line.

Outcome:
- New RPC `correct_job_sprayed_acres(p_job_id, p_field_acres jsonb, p_reason text, p_performed_by, p_idempotency_key)`.
  It accepts the same per-field list completion accepts, with the same validation (all job fields, finite, ≥ 0, not
  all zero) and a required reason.
- It runs only on a job that is `completed` with **no live invoice** (every invoice for the job voided or cancelled,
  and no live blend-ticket invoice for it). An invoiced job is refused with "void the invoice first, then correct and
  transfer again". So the bill always follows the stored figure: the corrected figure feeds the next Transfer, and no
  invoice is ever edited in place.
- In one transaction, under the job row lock: it rewrites the record's field rows and header sum, recomputes each
  line's sprayed quantity by the same rule as completion, stores it in `product_data`, and posts the **difference**
  per line to stock (more used → take more; less used → return the difference) as `adjusted` rows tied to the job with
  a note naming the correction, so the original `job_applied` row stays as history.
- History: one audit row with who, when, the reason, and old → new acres per field and quantity per line; an
  activity-feed line on the job. A second correction works from the then-stored figures.
- Retry with the same key returns the first result; a different payload under the same key is refused.
- Screen: a "Correct acres sprayed" action on the job page beside Transfer, shown only when the server would allow it
  (screen PR).

Proof cases:
- R1. Completed 30 / 40 → corrected to 50 / 40: record 50 / 40, product_data 90 Gal, stock 20 Gal more taken (one
  `adjusted` row), then Transfer bills A 50 ac $750, B 40 ac $600.
- R2. Corrected down 80 → 60 on one grower: 20 Gal returned; Transfer bills 60 ac $900.
- R3. Refused while a draft, unposted, posted or paid invoice is live; after voiding it, allowed.
- R4. Refused for a non-permitted role (per the answer below), an all-zero list, a negative or missing field, an unknown field.
- R5. Same key twice → one correction; same key, different acres → refused.
- R6. Two corrections in a row: stock nets to the final figure exactly once.
- R7. A job completed before the deploy (record without stored quantities): see question C-4.

### Correction challenge (Astra gpt-6.2-astra high, 2026-11-22, 60 findings) — settlement

Full text: shared notes `lane-a-a4-correction-astra-challenge.md`. These override the correction section above:

- **Completion stores a full per-line snapshot (#1-#5, #17, #53, #54, #60).** Each `product_data` entry gains the job
  chemical line id, the planned quantity and unit, the planned and sprayed acre totals, the rule used (rated, flat,
  zero-plan), the inventory unit and the stock quantity actually booked, plus a format marker. A correction
  recomputes each line's target **from that snapshot**, never from today's job rows or product setup, and converts
  with the factor stored at completion. Stock moves by **new booked target − stored booked quantity**, computed at the
  ledger's precision (#6), and the stored booked quantity is updated. The ledger is never summed to find the baseline
  (#8), so separate stock adjustments by staff are not absorbed. Customer-supplied lines change acres and quantity
  but never stock (#14). EPA number, name and supply flag are kept from the snapshot (#17).
- **Revision (#43, #47, #60).** The record carries a sprayed-acres revision number (one new column on
  `application_records`). The form loads the record's current per-field acres and revision (#27); the RPC refuses a
  stale revision ("someone else corrected this job; reload"). The idempotency key binds job, revision, canonical field
  acres and reason; the key is required and claimed atomically (#46).
- **Field set (#15, #16, #20).** The correction edits exactly the record's own field rows (by row id), never today's job
  fields; every row must be sent once; finite, ≥ 0, no extras. Uniqueness of one job record and one row per field is
  a proof case before build.
- **Eligibility (#30-#32, #44).** Refused while ANY live invoice is tied to the job: `invoices.job_id`, `jobs.invoice_id`,
  any member of its invoice group, or a blend-ticket invoice for the job; the job must be `completed`. For a
  multi-grower job every member must be voided first (R3 now covers one voided and one still live → refused).
  Correction takes the job row lock first, the same lock Transfer, completion and the split save take.
- **Authority (#22-#25).** Its own check: active admin, signed-in caller = `p_performed_by`; not completion's applicator
  scope. The screen shows the action to admins on a completed job; when an invoice blocks it, it shows the reason
  instead of hiding it (#26).
- **Privacy (#28).** The activity feed says only "sprayed acres corrected on job X"; the reason and figures go to the
  admin-only audit log.
- **Short stock (#10).** Same as completion: an upward correction proceeds and flags the stock row for office review.
- **Dates (#51).** The application date is unchanged; the stock row is dated the correction day (Chicago).
- **Legacy (#52-#56).** Records without the format marker are not correctable (question C-4 updated).
- **Undo (#49).** No function re-opens a completed job and returns its `job_applied` stock (search of migrations,
  2026-11-22); proof case confirms. A wrong correction is fixed by another correction (#50).
- **Delivery (#57, #58).** Database PR first (completion snapshot, transfer, correction RPC), then the screen PR.
  Rollback is forward-fix only once a correction exists; stated in the migration header.
- **Out of scope, existing behavior, named:** #9 physical counts are staff reconciliation; #11 Main Warehouse row as
  completion uses; #18 printed records show the current version (audit keeps the original); #33-#37 voiding posted or
  paid invoices keeps the existing void rules (a paid invoice cannot be voided until its payments are voided by an admin; commission and period checks); #38 #41 #42 the
  re-Transfer is a normal Transfer at today's payer and price rules; #39 the re-bill is a manual Transfer with a new
  key; #40 #45 #48 #59 #29 proof cases below.
- **Proof cases added:** R8 stale revision refused; R9 multi-grower with one member still live → refused; R10
  customer-supplied line: no stock row; R11 line whose plan was edited after completion: correction uses the snapshot;
  R12 forced failure mid-correction leaves nothing changed; R13 split-save/blend route after correction bills nothing
  extra (existing guards); R14 staff stock adjustment between corrections is not absorbed.

## Correction answers (Mason, 2026-11-22, in the bug-captain session: "Reps can correct too"; C-2 to C-6 as recommended)

- **C-1 Who may correct:** an active admin, or an active sales rep whose Job Schedule page is not blocked: exactly the
  rule `edit_jobs` uses for any job write (`20270203110000_job_writes_through_rpcs.sql` ~L51-57, re-checked `FOR SHARE`
  after the job lock ~L171-178). Reps reach every job today (`jobs_update` is `is_admin() OR is_sales_rep()`;
  `edit_jobs` has no customer filter), so this neither widens nor narrows a rep's job scope. Applicators, drivers,
  inactive users and a rep with the Job Schedule page blocked are refused `INSUFFICIENT_ROLE`.
- **Voiding stays admin-only and unchanged.** A rep can correct only a completed job with no live invoice. With a live
  invoice the refusal is the same for everyone, worded for the caller:
  - rep: `JOB_HAS_LIVE_INVOICE: invoice <number> is on this job. Ask an admin to void it, then correct the acres and transfer again.`
  - admin: `JOB_HAS_LIVE_INVOICE: invoice <number> is on this job. Void it first, then correct the acres and transfer again.`
- **C-2:** refused until every invoice for the job (all members, any status) and any blend-ticket invoice is voided.
- **C-3:** no time limit.
- **C-4:** jobs completed before go-live cannot be corrected: `JOB_SPRAYED_SNAPSHOT_MISSING: this job was completed
  before sprayed-acre corrections existed. Void its invoice and fix it in the field-application invoice editor, and
  adjust stock by hand.`
- **C-5:** a correction may set every field to 0; all company stock returns; Transfer then refuses (nothing sprayed).
  Note: `edit_jobs` cancels only scheduled or in-progress jobs and only an admin may delete a completed job, so an
  all-zero completed job leaves Unbilled Jobs only when an admin deletes it.
- **C-6:** an upward correction proceeds when stock is short and flags the stock row for review, as completion does.
- Proof cases added: R15 rep corrects an unbilled job → done; R16 rep on a job with a live invoice → refused with the
  rep wording, nothing changed; R17 applicator, inactive rep, rep with Job Schedule blocked → `INSUFFICIENT_ROLE`;
  R18 rep deactivated while waiting on the job lock → refused (re-check after lock); R19 `p_performed_by` ≠ caller →
  `ACTOR_MISMATCH`; R20 direct table writes to `application_records`, `application_record_fields`,
  `inventory_transactions` by a rep cannot bypass the RPC (grants/RLS read before build).
- **Direct writes closed (security, read live 2026-11-22).** `application_record_fields` lets an active admin or sales
  rep INSERT and an admin UPDATE/DELETE directly (policies `arf_insert`, `arf_update`, `arf_delete`; `authenticated`
  holds INSERT/UPDATE/DELETE); `application_records` has the same grants but no write policy (RLS on, so denied).
  Once billing reads these rows, a direct insert would change a bill without moving stock. No screen or Edge Function
  writes either table (`git grep` of `src/`, `supabase/functions/`: reads only), so the migration revokes INSERT,
  UPDATE, DELETE on both from `anon` and `authenticated` and drops the three write policies; completion, the blend
  paths and the correction write them as owner-rights functions. R20 proves a rep's and an admin's direct insert and
  update are refused.

## C-1 challenge and security review settlement (2026-11-22)

Astra (gpt-6.2-astra high, 30 findings: shared notes `lane-a-a4-c1-astra-challenge.md`) and an Opus security review
(6 findings) challenged the rep permission. Settled:

- **Rep reach confirmed.** `jobs_select` is `is_admin() OR is_sales_rep() OR _is_job_applicator(id)`
  (`20261217100000` L1992), so a rep already reads every job; no wider and no narrower (Astra 1).
- **Invoice numbers are not shown to reps.** `invoices_select` lets a rep read only invoices they created or sell
  (`20260213100000` L256-261), so the rep refusal names no invoice: `JOB_HAS_LIVE_INVOICE: a linked invoice is still
  live. Ask an admin to review it before correcting acres.` Admin: `JOB_HAS_LIVE_INVOICE: invoice <number> (and any
  other linked invoice) must be voided before acres can be corrected.` Legacy refusal for a rep: `... ask an admin`
  (Astra 12-15, 17).
- **Eligibility adds** `deleted_at IS NULL` on the job, and counts invoices of soft-deleted blend tickets, exactly as
  `edit_jobs` does (separate lock statement, then a fresh billed check) (Astra 3, 19; security 6).
- **Order:** auth and role first (no job details to a refused caller), then lock, role re-check, deletion, live
  invoice, legacy, status. An invoiced job gives the live-invoice message, not a wrong-status one (Astra 16).
- **Retry key** is bound to operation and actor; the role is re-checked before any stored receipt is returned
  (Astra 20, 21). `p_performed_by` must equal the caller; null is refused, as `save_field_app_invoice` does (Astra 8).
- **Screen:** one server eligibility read returns unavailable / available / blocked-by-billing, with no invoice
  details for a rep; the job page shows the blocked state on completed and invoiced jobs (Astra 5, 6, 30).
- **Stock tables are already RPC-only** (`20261027080000` L63-64), so Astra 23 is refuted; the correction is still the
  first path letting a rep return company stock, which is now named (Decision S-2 below).
- **Direct writes to the record tables:** revoke from `anon`, `authenticated` and `PUBLIC` in the same migration that
  makes transfer read the record, ahead of the new bodies; all writers are owner-rights functions and
  `process-blend-ticket` uses the service role, so nothing breaks. A pre-apply read-only probe refuses to apply if any
  record child row has a field not on its job. R20 covers INSERT, UPDATE and DELETE for an admin and a rep,
  checking stored rows, not just the error (security 5; Astra 25-27, 29).
- **Proof cases added:** R21 active admin succeeds; R22 inactive admin, driver, anonymous, admin with `jobs` denied
  (admin passes, as in `edit_jobs`); R23 deleted completed job refused; R24 deleted blend ticket with a live invoice
  refuses; R25 same key by two users does not share a receipt; R26 rep demoted while waiting is refused and gets no
  receipt (Astra 18, 28).

**Open, for Mason (pre-existing rep powers the contract's promises depend on):**

- **S-1 Reps can retype a job's draft invoice.** `save_field_app_invoice` and the split editor let any active rep
  rewrite acres and quantities on any job-made draft and cancel a group payer's draft by leaving them out
  (`20270205100000` L110-148, L196-215; `20270129171000` L1265, L1389). Stock does not move. Recommended: on an invoice
  made from a job with a stored sprayed figure, both editors keep acres and chemical quantities from the record and
  refuse a payer drop; prices, notes and other lines stay editable. To change acres, void and correct.
- **S-2 Rep downward corrections return stock.** Recommended: allowed (Mason: reps can correct), each one named on the
  stock row and listed for admin review; no refusal.
- **S-3 Direct job writes (security, technical).** Reps can directly change `job_fields` on any job
  (`20260215200000` L157-171, no later revoke) and `jobs.status`, `invoice_id`, `customer_id`, `quote_id` on a
  completed job (`20261022101000` L677-684; `edit_jobs` said a later migration would remove these). A rep can set a
  completed job to `invoiced` with no invoice and it leaves Unbilled Jobs, so the C-5 note above is false today.
  Recommended: a separate database-first PR revokes direct writes to `jobs` and `job_fields` (no screen writes them;
  verify first) before A4 builds; transfer reads only the record's children, never `job_fields`.

## Invoice edits after transfer (S-1, S-2; Mason 2026-11-22; design approved by Mason 2026-11-22, "Yes, build it")

Mason: drafts and job-made field-application invoices stay editable; posted ones are editable by reps and admins
through a harder path. S-2: rep downward corrections are allowed, named on the stock row, and listed for admin review.

- **(a) Draft edits stay in step.** On an invoice made from a job that has a stored sprayed figure, the field-app
  editors (`save_field_app_invoice`, the split editor) treat any change to a field's acres or a chemical line's
  quantity as a correction of that job, in the same transaction as the save: the job's record field rows and per-line
  booked quantities take the new figures, stock moves by the snapshot difference (`adjusted` rows naming the editor),
  and the invoice lines are rebuilt from the record. A reason is required only when acres or quantities change. A new
  chemical line takes stock and joins the snapshot; a removed line returns it. A rep's downward change is listed for
  admin review (S-2). A payer may be dropped only when their fields are corrected to 0 acres. Prices, notes and
  non-chemical lines edit as today, with no stock effect. Invoices not made from a job, or from a legacy job, edit as
  today.
- **(b) Posted is harder.** No new path to change a posted bill: the user first unposts it with the existing
  `unpost_invoice` / `unpost_invoice_group` (reps and admins may already; its period, payment and commission rules
  apply unchanged), then edits the draft as in (a), then posts again. Harder means: the screen's Edit on a posted
  field-app invoice opens a confirm dialog stating the bill returns to draft and must be posted again; a reason
  (at least 10 characters) is required and stored on the activity log; the save of a previously posted invoice
  refuses without that reason; and the change is listed for admin review. Paid or part-paid invoices stay refused by
  unpost, as today. No shared office-invoice writer changes: `unpost_invoice` is called, not edited.
- **C-2 changes:** with no invoice, correct from the job (as designed). With a draft, correct from the invoice
  editor (a). With a posted invoice, unpost, then (a). Voiding is never needed to correct acres; the job-page
  refusal says "This job has an invoice; change the acres on the invoice." and names the invoice only to a user who
  can read it.

### Invoice-edit challenge settlement (Astra gpt-6.2-astra high, 62 findings: `lane-a-a4-s1-astra-challenge.md`)

Design refined (technical; Mason's outcome unchanged: acres stay editable from the invoice, stock follows, no void):

- **One action, not inferred edits (Astra 62; settles 1-4, 6-9, 14, 16-18, 25, 28, 41).** Both field-app editors get a
  "Correct application" button. It opens the whole job's recorded fields (zero-acre fields included) and its recorded
  chemical lines by line id, and calls the same correction RPC as the job page, extended so a job whose only live
  invoices are draft or unposted is allowed: in one transaction it applies the snapshot difference to stock, updates
  the record and its revision, then rebuilds those draft bills from the record (a payer whose fields all reach 0 has
  their draft cancelled; a payer restored above 0 gets a draft in the same group, with `job_id` set). The normal
  invoice save no longer accepts acres or chemical quantities on an invoice made from a job with a stored figure
  (it keeps them from the record), so a stale form or a notes-only save cannot move them; prices, notes and other
  lines save as today.
- **Authority (31-34):** the correction keeps the C-1 rule (edit_jobs rule) whether opened from the job or the
  invoice. A rep who cannot read an invoice is told only "a linked invoice is still live; ask an admin".
- **Quantities (15, 19-24):** the form edits each line's applied quantity directly; changing acres rescales every
  line by the acres ratio from its current stored quantity unless the user also edits that line. Added lines need a
  product; customer-supplied lines record usage with no stock row; replacing a product is remove plus add. Payer
  splits and rounding reuse the existing whole-cent split rules on the stored shares.
- **Locks and retries (40-44):** the correction locks the job, then every linked invoice `FOR UPDATE` in id order,
  re-checks that none is posted, and binds its key to operation, actor and payload, as settled. A forced failure at
  each step leaves stock, record and bills unchanged (one transaction).
- **Posted (45-51):** unchanged `unpost_invoice` / `unpost_invoice_group`; the editor's Correct button on a posted
  invoice runs unpost then opens the correction form; a correction on an invoice that was ever posted needs the
  reason (stored in the restricted audit, the activity feed stays generic, Astra 37). An abandoned unpost leaves
  the bill unposted and listed for admin review, as any unpost does today.
- **Routing (54-56, 60):** "live invoice" uses one resolver (job id, jobs.invoice_id, group, billing set, blend
  tickets); a live blend-ticket invoice or a posted one still blocks until unposted. R3, R9 and R16 are replaced by
  R27-R30: draft-only job corrects from the invoice and rebuilds both payers; zero-ing grower B cancels B's draft;
  restoring B creates it; a notes-only save leaves acres, quantities and stock unchanged.
- **Review list (38, 39):** a rep's correction is "downward" when any line's booked quantity falls; it appears on
  the admin activity review filter with before/after per line.

**Open, for Mason:**
- **S-4 (Astra 52) Paid or part-paid invoice.** Unpost refuses it, so acres cannot be corrected through the bill.
  Superseded: Mason (2026-11-22) wants the correction to go through with automatic return of any over-payment;
  see "S-4 design (parked)" below. (There is no refund process, and credit memos come only from product returns.)
- **S-5 (Astra 57) Jobs completed before go-live.** They have no stored figure, so a typed acres change on their
  invoice moves the bill but not stock, as today. Recommended: keep allowing it (no new block on old work) and show
  "stock was not adjusted; adjust it by hand" to admins.
- **S-6 (Astra 5) Payer shares after a correction.** Recommended: keep the shares recorded at transfer, so a later
  change to the field's billing setup does not rewrite an existing bill.

### S-4 design (parked: needs shared payment writers; Mason 2026-11-22: "if we correct it should auto refund the money if has been paid")

Facts (migrations, latest bodies): `allocate_payment` is the only payment writer and turns any amount beyond an
invoice's balance into a customer prepay credit (source 'overpayment') (20261103220000 L300-315); `invoices.balance_cents`
is generated and may not go below 0 (20260609130744 L36); unpost refuses paid and part-paid invoices, and counts payment
allocations without excluding voided ones (20260711050000 L657-678), so even a voided payment blocks unposting;
`void_invoice` refuses an invoice with payments (20260718221505 L126-136); `void_payment` is admin-only and removes the
payment without re-banking it; no refund table or RPC exists; credit memos come only from returns; field-app invoices
carry no sales tax; commission is billed-profit based and paid commissions are never clawed back (KI-184).

Design:
1. **"Refund" = a credit on the grower's prepay balance**, the same record `allocate_payment` makes for an over-payment
   today (a `prepay_credits` row, source 'correction', plus `customers.prepay_balance_cents`). It is applied to the
   grower's next bill with the existing apply-prepay action; paying cash back stays a manual office step, recorded the
   way they record it today. The app moves no real money.
2. **Down on a paid invoice:** the correction lowers the bill; payment allocated above the new total moves off the
   invoice into that prepay credit, line by line, in the same transaction; the invoice stays paid.
3. **Up on a paid invoice:** the bill rises and the invoice returns to posted with the difference as a balance due.
4. **Commission:** pending commission is recomputed from the corrected lines; if it is already paid out, admins get the
   same notification `void_invoice` sends today (no clawback, KI-184).
5. **Closed months:** the correction and its prepay credit are dated today (Chicago), checked with `check_period_open`;
   the original invoice and payment dates are not rewritten. A payment dated in a closed month is not re-dated.
6. **Tax:** none on field-app invoices.
7. **Split bills:** each payer's bill is handled on its own; one payer's credit never goes to another payer.

Why it parks: it cannot reuse existing actions as-is. Moving paid money off an invoice needs a new write to
`invoice_line_allocations`, `invoices.paid_amount_cents` and `prepay_credits` beside `allocate_payment`; the
as-is workaround (admin voids the payment, unposts, corrects, re-records the payment so the excess becomes prepay) is
blocked by the unpost check above (#2265, owner Taha). Payment and invoice records are Taha's area until 2026-12-15 (DECISION_LOG), so
S-4 waits; until then a paid or part-paid invoice keeps refusing the correction with a message to see an admin. The
A4 PR lists S-4 under "## Follow-ups" when it ships.
rest of A4 goes ahead. Astra and /security-review run on this design when it is unparked.
