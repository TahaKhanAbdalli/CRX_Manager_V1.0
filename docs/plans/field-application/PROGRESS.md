# Field application: progress

Each lane writes only its own section; a slice 2 or 3 lane adds its own section when it starts. The shared lines (lease, Mason batches, release state) are written by the database lane. States (`BUILD-PLAN.md` › Rules 5): NOT STARTED, IN PROGRESS, IN REVIEW (PR open), MERGED (in staging), VERIFIED (applied on staging, scenarios re-run there), READY FOR RELEASE, LIVE, PARKED (reason), BLOCKED (on what), WAITING ON MASON.

**Current plan:** `NEXT-STEPS-2026-12-07.md` (lanes, pass criteria, build/review split, release checklist, 12-20 target).

`JobDetail.tsx` lease: HELD by lane A (job editor save fix), taken 2026-12-07; released when the lane A PR merges into staging. The office close screen waits for it. (The paperwork lane released it 2026-11-24 when #2458 merged into staging.)

## Kit

| Item | State | Note |
|---|---|---|
| Master copies (SPEC, contracts, scenarios, build plan) | IN REVIEW | Draft PR #2415; Sol rounds 1 and 2 and the Opus buildability review resolved 2026-11-24 |
| Mason's go-ahead to start slice 0 / 1 | GO (staging only) | Mason 2026-11-24: "Yes, all four" (slice 0–1 batch). Slices 2–3 need their own go; nothing goes live without his yes at that time |
| Chem Man import | DEFERRED until the field build is done (Mason, 2026-11-24) | Mason: not doing the export now; wait until the build is done. Do not ask for the export file until then |
| Test data | 10 TEST fields on staging | Testing uses the 10 fake TEST fields set up on staging (2026-11-24), not a Chem Man import |

## Mason batches (one message per slice; Claude's recommendation first)

Every slice batch also asks, for its release: the merge into `main` (Taha or Mason), each live migration apply, any production smoke write, and who watches errors the first day (`BUILD-PLAN.md` › Release owner).

| Slice | Ask | Recommendation | Answer |
|---|---|---|---|
| 0–1 | Go for slices 0 and 1 (M7) | Yes, once the kit is merged into staging | **Yes** (2026-11-24): kit merge, tooling PR, FP-1, into staging only |
| 0–1 | Date for Taha's live reset (#2407), and the yes to fill, re-stamp and apply it | A date before mid-December, agreed with Taha | **Done**: already applied live 2026-11-24 07:09 UTC (see Slice 0) |
| 0–1 (added later) | Any staging-only migration that changes today's live billing (only if slice 0 finds one; asked before the release that carries it, not before the go) | Per slice 0 step 3, with the before-and-after customer effect | |
| 0–1 | Drop the kit's extra `I approve` for non-destructive field migrations (FP-1, FP-3, FP-4, engine grants) | Yes | **Yes** (2026-11-24). Mason 2026-11-24 (slice 0–1 batch): no extra kit `I approve` for non-destructive field migrations; they apply under AGENTS.md › Autonomous landing (Taha's `Ready to merge`, the migration-apply proof gate). Mason's yes stays for anything the repo's guard classes as destructive (it asks him itself), Taha's reset, logins and roles, Edge Function deploys, production switches, `field_billing_start_date` and the live Chem Man import. |
| 0–1 | Where the Chem Man export file lives (private, outside the repo), and the yes for the one live import after the reset | A private folder Mason names | **Deferred** until the field build is done (Mason, 2026-11-24; see Chem Man import above) |
| 0–1 | Staging test login for any role missing from `docs/reference/qa-testing.md` | Create only what is missing | **Yes** (2026-11-24): missing roles only, staging only |
| 2 | Go for slice 2's database work into staging | Yes | **Yes** (2026-11-25, "Yes, split it"): database work into `staging` only. Codex owns the Google Maps build (design steps 0–1, `docs/research/2026-11-24-google-maps-design.md`); slice 2's dispatch and phone map screens wait for that engine swap. No slice 2 migration merges until the applicator data-access fix (database half of #2574, Field Setup lane) is in staging |
| 2 | Applicator extra-field permission; the mix-site account; Taha's reviews booked after 12-15 | Yes to each (asked 2026-11-25) | **Yes, all three** (Mason, 2026-11-25): extra field allowed (field name and acres only, flagged for the office); one applicator-role mix-site account; Taha's reviews of FP-4, FP-3 and the posting window booked for the week of 12-15. **Extra-field permission reconfirmed: "Yes, allow it" (2026-11-29).** |
| 2 (at release) | `field_batch_stock_enabled` on in production; the `main` merge; each live apply; any production smoke write; who watches errors the first day | Asked at release, not before | |
| 2 (2026-12-07) | Next-steps batch (`NEXT-STEPS-2026-12-07.md`) | Yes to each | **Mason 2026-12-07:** (1) a sales rep MAY change who supplied a product line on any job, no ownership check on line suppliers; (2) staging field loading on only in short test windows, with a Slack heads-up to Taha before each, switched off after ("yes, short windows and tell taha"); (3) #2620's "never merge" hold lifted for staging ("yes, lift the hold"); (4) thin staging test run target 2026-12-20 ("yes, keep december 20"); (5) every Codex build uses `gpt-6.2-sol`, with an Opus review of each ("use Sol 6.2 on all codex builds"); (6) #3188 goes live only in the same release as #3286 or after it ("Yes, go live together") |
| 3 | Go for slice 3; Edge Function deploy; at release, in order: the billing switch-on date and the pilot job (chosen from the open-job list), the pilot draft checked by hand, posting on for the pilot set only, then (after the pilot is checked on statements) posting on for everyone | Yes to each, in that order | |

## Slice 0

| Item | State | Note |
|---|---|---|
| Kit merged into staging (pre-build checklist, before any session) | MERGED | #2415 merged 2026-11-24 (head `dfe7837fd`) |
| Tooling: registry and types from staging | MERGED | #2439 (`b47e63c9e`): `regenerate-schema-registry.mjs --live --staging [--types]` writes `.claude/schema-registry.staging.json`; the live registry stays live. Follow-up (other lanes): staging-generated `src/types/supabase.ts` breaks 45 call sites (invoices, reports, orders, cockpit), so it is not committed yet; migrations add their own type entries until that drift is fixed |
| Taha's live reset (#2407) | LIVE | `20270301100000_live_test_data_reset` applied live 2026-11-24 07:09 UTC (ledger version `20261124070916`). Read-only check that day: live has 0 jobs, 0 invoices, 5 fields; no `field_billing_defaults.price_override_cents` set; none of the six staging-only migrations applied live |
| Read-only facts in the contracts | VERIFIED | Read-only 2026-11-24. `field_billing_defaults`: live 5 fields / 6 rows, staging 0; 0 per-acre prices or notes; every primary payer is the field owner; save_field is its only database writer and the app never writes it directly. Readers: 18 database functions live (+ `_job_transfer_shares_20270207` on staging); screens `SelectLocationsModal`, applicator sheet, billed-customers lookup, chemical application report, loader worksheet, Field Setup, Job Detail, Order Detail. `fields.customer_id` ON DELETE CASCADE on both; no customer-delete flow in the app. `jobs` triggers: 17 live, 18 staging (`zz_inactive_customer_new_work_20270129`). `complete_job` differs (staging carries `20270227170000`). 9 pg_cron jobs on each |

**Staging-only migrations** (slice 0 step 3):

| Migration | In source | Applied on staging | Applied live | Fits the kit? | Action |
|---|---|---|---|---|---|
| `20270224110000_retire_per_acre_field_pricing` | yes | yes (20261123031639) | no | yes (FP-1 relies on it) | ships in the next release |
| `20270224130000_split_save_refuses_blend_billed_job` | yes | yes (20261123053153) | no | yes | ships in the next release |
| `20270226150000_job_transfer_below_cost_whole_line` | yes | yes (20261123153401) | no | yes (changes live transfer quantities; Mason decided 2026-11-21/22) | ships in the next release; no new ask |
| `20270205100000_field_app_refuses_payer_change` | yes | yes (20261121221854) | no | yes | ships in the next release |
| `20270228200000_field_app_save_refuses_other_editors` | yes | yes (20261124080322) | no | yes | ships in the next release |
| `20270227170000_job_completion_missing_stock_rows` | yes | yes (20261124042000) | no | yes | ships in the next release |

## Slice 1 · DB

| Item | State | Proof / link | Note |
|---|---|---|---|
| FP-1 field splits + payer notes | MERGED | #2487 (`20270305190000_field_split_versions`), follow-up #2539 (`20270307150000_field_owner_change_refreshes_copy`); staging applies passed (db-apply runs 45629192766, 45672118827) | Screen half #2498 + #2558 merged. VERIFIED waits on the scenario re-run on staging (thin end-to-end check, slice 2 database lane) |
| Chem Man field import | DEFERRED | | until the field build is done (Mason, 2026-11-24); then his export (private folder he names), a trial on a local copy, live after his yes. Testing meanwhile uses the 10 TEST fields on staging |
| FP-2 billable acres | PARKED (Mason 2026-11-27, orchestrator chat: "hold off on that work"; it edits Taha's writers, against the 11-22 promise to Taha) | | until after 2026-12-15 (its quote-to-job change is in Taha's quotes area); then with Taha's review |

## Slice 1 · paperwork

| Item | State | Proof / link | Note |
|---|---|---|---|
| 1 Safety sheet (off by default) | MERGED | #2468 (fd3206e53); rendered: off (no safety page), on with 3 products, on with 38 products (all 38 rows, flowing onto a second safety page) | **Mason decision 2026-11-24:** "were not going to print safety info by defualt it will normally be off but if selected it all print on its own sheet". Replaces "safety on every page". New print option "Print safety sheet" (off); a saved preference from before reads as off. Lists exactly the job order's product lines; every safety value (EPA no., signal word, REI, PHI) read at print time from that line's own product record (by id; Job Detail now passes the line's product id, orchestrator 2026-11-24). **Mason 2026-11-24, "Yes, today's records":** the safety sheet shows today's product records and says "From product records on <print date>"; the job order itself keeps its own saved REI/PHI; a # column gives each row's job order line; a missing value prints "See label"; a failed read prints "could not be loaded". Touches `JobDetail.tsx` (Sol). The Enhanced/Custom tank-mix table keeps its existing REI/PHI columns. **Mason 2026-11-24, "Today's only, no flag":** no flag when a job's saved interval is longer than today's record (Sol finding skipped by Mason; `docs/manual/decision-log.d/2026-11-24-pr2468-*`) |
| 2 Map pages only print | MERGED | #2458 (652da1d25) | Maps only; a job with no maps refuses plainly. `JobDetail.tsx` lease released on merge |
| 3 Spray-order numbers on maps | MERGED | #2455 (5f375e8be) | Overview labels `N · acres`; per-field page title `Stop N`; numbers restart per job (test) |
| 4 Directions link per field | MERGED | #2456 (66061d332) | Tappable Google Maps link per mapped field, in stop order, under the field table |
| 5 Loader water to add + finished gallons | MERGED | #2466 (b634db721); rendered: tank loads, condensed, one batch, overfill, and a dash with its note for a form not on file, a liquid sold by weight, and a missing amount | **Mason 2026-11-24: "Yes, only when known".** Water to add shows only when every product record says liquid or dry and every liquid sizes to gallons; otherwise a dash and "set liquid/dry on the product" (or the amount/unit reason). No guessing from the unit |
| 6 EPA dash / Unknown | PARKED ("Unknown" half) | dash: already prints for any blank number (`applicatorSheetPdf.test.ts`, blank and null rows) | No product value says a product is EPA-registered (`products.epa_registration` is the number only; `epa_registrations` is keyed by the number). "Unknown" needs that flag: asked below |

Staging check 2026-11-24 (staging.croprxsolutions.app, test job JOB-2026-0016 on two TEST fields; downloads approved by Mason):

- PASS 1 safety sheet: the option is off by default. Turned on, page 2 reads "Safety — Signal Word, REI, PHI · From product records on 11/24/2026", with "See label" for blank values. Turned off, there is no safety page.
- PASS 4 directions: "Directions to each field", Stop 1 and Stop 2 with "Open directions", in route order.
- PASS 5 loader panel: 300 gal finished and 295 gal water to add per tank (2,4-D at 640 fl oz = 5 gal), plus "Dry products are not counted as volume in water to add."
- PASS 2 refusal: on a job with no maps, Map pages only says "This job has no field maps to print."
- NOT SEEN 2 and 3 map pages: staging has no `VITE_MAPBOX_TOKEN` (the console says it skips maps), so no map page renders on staging. Proven by local renders before merge. Needs the staging map token (environment setting, Mason's call).

Paperwork follow-ups (logged, not fixed; none touches money, stock or data):

- Map pages only is hidden on a saved job that has mapped fields but no chemical lines yet (the button sits in the chemical-gated print group). Codex P2 on #2458.
- #2468 MED: a tab left open across the deploy can save print options without the safety choice (reads as off, the safe default).
- #2468 MED: in a batch print, a failed safety read shows only inside that job's PDF, not as a toast.
- #2468 LOW: safety continuation pages don't repeat the record date.
- #2468 LOW: the 40-row test checks table rows, not a rendered page 2 (covered by a render before merge).

## Slice 1 · Field Setup screen

| Item | State | Proof / link | Note |
|---|---|---|---|
| FP-1 screen half (split versions, history, payer notes, retry key) | BUILT, WAITING ON FP-1 | Luna clean of BLOCKER/HIGH at `8c46c5094` (round 7) | Branch `feat/field-1.1-setup-screen`, not pushed. Next: stack on the FP-1 branch once pushed, Sol, browser proof on staging. Merges only after FP-1 is VERIFIED on staging, rebased on fresh `origin/staging` and re-proved in the browser |
| Set Primary removed; main payer is the database rule (owner if paying, else largest share) | DONE (Mason, 2026-11-24) | | PR body must say it reaches live in the SAME release as FP-1 |
| Split changes start today; start-date picker removed | DONE (Mason, 2026-11-24) | | Until FP-4; payer notes are office only (read from `field_payer_notes`) |
| Save locks the page and reloads fresh | DONE (Mason, 2026-11-24) | | Replaced keep-editing-and-merge after the save/reload logic drew a HIGH in Luna rounds 2, 4 and 5 |
| Different product and application shares | DEFERRED to FP-4 | | Screen shows both columns but refuses unequal shares with the database's plain message until FP-4 |
| Note edited on a payer then removed before save | DONE | | Sent when that payer already has a saved note on the field (FP-1 keeps those editable) |

## Slice 2

Briefs (2026-11-25, from the merged slice 1 code): `docs/loops/field-app-s2-db.md`, `field-app-s2-crew.md`, `field-app-s2-office.md`. No lane is running yet.

| Item | State | Note |
|---|---|---|
| Start gate: applicator data-access fix (database half of #2574) | MERGED | #2602 merged into staging 2026-11-26 (crew read views, step 1 of 3); every slice 2 applicator read follows its safe-column shape. The app half (#2574) and the step-3 lockdown are separate |
| 2.1 Loads and stock | MERGED (#2769, 2026-12-03, `20270413210000_field_loads_and_stock`; switch off) | Must be live and verified before lane A's job editor fix reaches `main`. Merged on the rule that `jobs.stock_path` is set by a `jobs` insert trigger (no quote or booking writer edited). Non-Customer vendor job lines stay `customer_supplied = false` and count as CRX demand; Customer lines derive true and are already skipped by existing holds, purchasing-plan and booking-draw paths, so no Taha skip change is needed for 2.1 job lines. Customer drop-off stock remains Part B and outside `inventory` (2026-11-29 #2738) |
| 2.2 Work entries and statuses | MERGED into staging (#3027, 2026-12-06) | Contract `docs/plans/2026-11-29-field-work-entries-CONTRACT.md`; D5c keeps stored status `in_progress` and uses `field_work_done_at` for “Ready for review”; no `ready_for_review` status. Extra-field permission: “Yes, allow it” (2026-11-29). |
| 2.3 Application services | MERGED (#3150, 2026-12-07, `20270419180000_field_application_services`) | Must not change commission writers (Taha's #2525). Migration: service flag + outside company, rig carrier default, job copy trigger, office reports, including the parts that read 2.2's work-pass links (products in the tank per entry, each load's linked work, review-removed passes left out) |
| Unbilled-service invoice fee (follow-up to 2.3) | PARKED (Mason, 2026-12-04: "Yes, park it") | Branch `claude/field-unbilled-service-fee` (`f2a40c6ce`), not a PR. Re-emits invoice writers in Taha's lane, so it waits until after 2026-12-15 and goes through Taha's review. The [parked fee contract](https://github.com/croprxsolutions/CRX_Manager_V1.0/blob/f2a40c6ce2adfa7ee2612a87b52e54c99dbbc34c/docs/plans/2026-12-04-unbilled-service-fee-CONTRACT.md) records the early Sol result and resume steps. Open Mason question: fuel surcharge when CRX does not bill the service |
| 2.4 FP-4 jobs carry splits | PARKED (Mason 2026-11-27, orchestrator chat: "hold off on that work"; it edits Taha's writers, against the 11-22 promise to Taha) | Quote-to-job writer and `transfer_job_to_invoice` (Taha); needs FP-2 |
| 2.2 follow-up: pass save vs office closure race, crew restricted-use questions | MERGED (#3145, 2026-12-07) | |
| 2.2 tank check flags a mismatch instead of refusing work | MERGED (#3188, 2026-12-07, `20270419170000_field_tank_flag_not_refuse`) | Goes live only in the same release as #3286 or after it (Mason 2026-12-07); a release cut at or after `56f77d57a` satisfies it |
| Gram/mg pricing, split acres add up (#1933) | MERGED (#3204, 2026-12-07, `20270419190000`, `20270419190100`, `20270419190200`) | |
| 2.5 Review checks | CONTRACT v55 FROZEN | Lane C contract `CONTRACT-review-checks.md` (2026-12-07): `field_job_usage`, review actions, close decision table, #3242 boundary. Astra rounds 1–3 NEEDS-WORK. Mason answered Q1–Q4 2026-12-07 (unallocated product resolved before close; any office user; one-step add product, no typed increase; exact fractions); v4 Astra round 4 NEEDS-WORK 44 (26 of 36 fixed); v5 Astra round 5 NEEDS-WORK 44 (28 fixed); Mason answered Q5 (reopen, fix, re-close) and Q6 (no-acres product holds the invoice, not the close); v6 Astra round 6 NEEDS-WORK 47 (24 fixed); v7 Astra round 7 NEEDS-WORK 40 (34 fixed); stopped by the three-round rule on the after-final-billing fix → Mason answered Q7 "7A" (a fix after the bill is final never changes the posted bill; it marks it for correction); v8 Astra round 8 NEEDS-WORK 35 (26 fixed); v9 Astra round 9 NEEDS-WORK 37 (3 BLOCKERs, all in the one-click tank fix); stopped by the three-round rule → Mason answered Q8: keep the full one-click fix ("fix anything and everything"); v10 fixes all 37 round-9 findings (R9-16 repair moved to Follow-ups, R8-17 and N22 moved to proofs under Mason's finish line); Astra round 10 NEEDS-WORK 35 (1 new BLOCKER R10-01: open jobs missing from the fix's internal permission); v11 fixes round 10 (R10-20 moved to Follow-ups); Astra round 11 NEEDS-WORK 23 (no BLOCKER); v12 fixes round 11; Astra round 12 NEEDS-WORK 20 (no BLOCKER); v13 fixes round 12; Astra round 13 NEEDS-WORK 21 (BLOCKER in the new pass split); v14 fixes round 13; Astra round 14 NEEDS-WORK 20 (no BLOCKER); v15 fixes round 14 and moves the cross-rig pass split to the work-entries lane (Follow-ups); Astra round 15 NEEDS-WORK 15 (no BLOCKER); v16 fixes round 15; Astra round 16 NEEDS-WORK 18 (no BLOCKER); v17 rewrites the price rule as one resolver rule and fixes round 16; Astra round 17 NEEDS-WORK 18 (no BLOCKER); Astra round 18 NEEDS-WORK 18 (no BLOCKER, 4 HIGH); Astra round 19 NEEDS-WORK 22 (no BLOCKER, 7 HIGH); Astra round 20 NEEDS-WORK 18 (no BLOCKER, 7 HIGH); v21 fixed round 20 (pass-acre correction moved to the work-entries lane as a release dependency); Astra round 21 NEEDS-WORK 13 (no BLOCKER, 5 HIGH); v22 fixed round 21; Astra round 22 NEEDS-WORK 16 (no BLOCKER, 7 HIGH): the mixer suggestion and price evidence hit the three-round stop, so v23 fixed the rest; Mason answered Questions 9 and 10 A on 2026-12-08 (a changed price date goes to the office; the mixer screen computes no fresh amount), written in v24; Astra round 23 NEEDS-WORK 23 (no BLOCKER, 14 HIGH, mostly the first draft of the Question 9 rule), fixed in v25 with a stored price basis per line; Astra round 24 NEEDS-WORK 22 (9 HIGH; 19 of round 23's 20 fixed); Mason: only normal-work findings are fixed from now on, rare ones move to Follow-ups by name; v26 fixes 10 and moves 11; Astra round 25 NEEDS-WORK 15 (6 HIGH), v27 fixes 14 and moves 1; Astra round 26 NEEDS-WORK 10 (6 HIGH), v28 fixes all 10 and asks Question 11 (grower's own jug at loading; recommended A); Mason answered Question 11 A; Astra round 27 NEEDS-WORK 10 (6 HIGH), v29 fixes all 10; Astra round 28 NEEDS-WORK 14 (6 HIGH); Mason answered Question 12 A (reopen, edit, re-close a closed job's pass records); v30 fixes the rest; Astra round 29 NEEDS-WORK 15 (8 HIGH), all fixed in v31; reviews move to Sol 6.2 high from round 30 (Mason); Sol round 30 NEEDS-WORK 15 (10 HIGH), v32 makes the reopen staged and one-transaction like the tank fix and fixes the rest; Sol round 31 NEEDS-WORK 15 (9 HIGH, 8 on the reopen); Mason answered Question 13 A (the reopen gets its own work-entries contract, a 2.5 release dependency); v33; Sol round 32 NEEDS-WORK 12 (5 HIGH); Mason answered Question 14 A (one mixer row per job line every fill); v34; Sol round 33 NEEDS-WORK 10 (7 HIGH), v35 fixes all 10; Sol round 34 NEEDS-WORK 11 (6 HIGH), v36 fixes all 11; Sol round 35 NEEDS-WORK 12 (6 HIGH, 4 mixer screen); Mason answered Question 15 A (mixer screen gets its own contract); v37; Sol round 36 NEEDS-WORK 11 (2 HIGH); v38; Sol round 37 NEEDS-WORK 11 (2 HIGH); v39; Sol round 38 NEEDS-WORK 6 (3 HIGH); v40; Sol round 39 NEEDS-WORK 9 (5 HIGH); v41; Sol round 40 NEEDS-WORK 9 (5 HIGH); Mason answered Questions 16 A and 17 A; v42; Sol round 41 NEEDS-WORK 10 (4 HIGH, Q16 check tightened); v43; Sol round 42 NEEDS-WORK 8 (5 HIGH); Mason answered Question 18 A (duplicate void: show all, office decides); v44; Sol round 43 NEEDS-WORK 5 (4 HIGH); v45; Sol round 44 NEEDS-WORK 8 (6 HIGH); Mason answered Question 19 A (duplicate-tank cancelling gets its own contract); v46; Sol round 45 NEEDS-WORK 7 (3 HIGH); v47; Sol round 46 NEEDS-WORK 8 (3 HIGH); Mason answered Question 20 A (one custody hold over the carry chain); v48; Sol round 47 NEEDS-WORK 13 (7 HIGH, first round of the Question 20 hold); v49; Sol round 48 NEEDS-WORK 11 (7 HIGH); v50; Sol round 49 NEEDS-WORK 11 (5 HIGH; stop rule: Mason Q21 A, narrow hold); v51; Sol round 50 NEEDS-WORK 9 (4 HIGH, 2 already fixed by the Codex P2 commit); v52; Sol round 51 NEEDS-WORK 7 (4 HIGH; stop rule: Mason Q22 A, reading saved on its own); v53; Sol round 52 NEEDS-WORK 9 (4 HIGH); v54; Sol round 53 NEEDS-WORK 11 (4 HIGH); Mason froze the contract after round 53 (2026-12-08): v55 folds round 53 in once, and what is still open is a required build-time proof (§7); database build (Codex Sol 6.2, Opus review, Sol gate) starts after his answers |
| 2.6 FP-3 archive fields | PARKED (Mason 2026-11-27, orchestrator chat: "hold off on that work"; it edits Taha's writers, against the 11-22 promise to Taha) | Quote, blend-ticket and order writers (Taha) |
| 2.7 Mixer account | NOT STARTED | Mason said yes 2026-11-25; created after loads and stock is on staging |
| Office job screen on the 2.1 schema | MERGED (#3029, 2026-12-04; flags off) | |
| Office tank mismatch flag list + admin Accept | MERGED (#3286, 2026-12-07) | For issue #3206 (the issue was still open on GitHub at this update) |
| Office review/close screen; billing and rig controls; season reports | NOT STARTED | Planned in `NEXT-STEPS-2026-12-07.md`, after lane A |
| Applicator phone screens | ON STAGING (#2620, merged 2026-12-07 as `01b407c5e`) | Sol r22: Mason skipped 4 tank-check HIGHs (#3291, #3292); acreage and leftover-acres checks warn and confirm (Mason "A"). Saving a pass not yet walked on staging: first field window (thin test run 2026-12-20). Follow-ups #3291-#3296 |
| Phone polish lane (#3294, #3296; #3295 left out) | IN REVIEW (PR #3334 open into `staging`, not merged: Mason 2026-12-09 nothing merges) | Kept drafts, exact Now times, one-at-a-time save hint, paged job list; local test removes its rows plus a restore command. #3295 needs a database change (applicators cannot read the batch switch). Luna x2 done; Sol r1-r3 clean, r4 HIGH (draft expiry) fixed at `7f504df973`; Codex App P2 (receipt key across reload) fixed at `692ad49b3e`; Sol r5 CLEAN at `43086c05a9` after Mason's decision; follow-ups in PR #3340 (built on #3334; Luna x2 done; Sol r6 found 2 HIGH in the resend-after-reload feature, which Mason chose to remove (2026-12-09, option A); Sol r7 CLEAN at `10d9536314`, MED/LOW listed on #3294; not merged) |
| Map screens (crew and office) | NOT STARTED | Unblocked once the map engine swap (design step 1, engine part) merges into staging; Google pictures and search come in a later step and do not block these screens |

Release dependency from settlement 25: `field_batch_stock_enabled` remains off in production until slice 2.5 review checks, the slice 3 billing engine, and the corrections route are live.

## Slice 2 · crew

| Item | State | Proof / link | Note |
|---|---|---|---|
| Mixer tablet (`/mixer`) | MERGED (#3155 recipe read 2026-12-06; #3169 screens and #3202 recipe on the tablet 2026-12-07) | Local browser proof `scripts/local-app/e2e/mixer-tablet.spec.ts` (applicator on the job, applicator not on the job, admin office entry, inactive applicator) | Calls only the 2.1/2.2 load functions; no migration. No menu link. Switching field loading off stops new batch jobs; batch jobs already open stay on the list and can still be mixed. Add to a load is not offered: the database refuses every add since Mason's 2026-12-06 "Block adds after mixing" (mix a new tank; its leftover carries in). Gap sent to the orchestrator: a mixer not on a job cannot read that job's plan, so a first load for such a job needs the office or the job's applicator (later loads reuse the last load) |

## Slice 2 · lane A (job editor save fix)

| Item | State | Note |
|---|---|---|
| `JobDetail.tsx` lease | HELD by lane A (taken 2026-12-07) | Released when the lane A PR merges into staging |
| Send `chemicals_source_aware`; `FIELD_SOURCED_FROM_DB_READY` on | IN REVIEW (PR into staging; not merged) | Contract `docs/plans/2026-12-07-field-lane-a-job-save-CONTRACT.md`. Migration `20270422230000_job_lines_saved_at` (job line save time for the mixer's fresh-tank rule, Mason 2026-12-10 option A); `20270413210000` and `20270419210200` must be live and verified before this reaches `main` |

## Slice 2 · office close screen (milestone 1)

| Item | State | Note |
|---|---|---|
| Office review/close panel in Job Detail (2.2 functions only) | IN REVIEW (#3353, stacked on lane A #3331; not merged; Sol proof at 476afe26a4: final round with its 4 HIGHs skipped by Mason 2026-12-09) | Contract `docs/plans/2026-12-09-field-office-close-screen-CONTRACT.md`. No migration. Shares lane A's `JobDetail.tsx` lease; opened into `staging` (the guard refuses a PR into a feature branch), lands only after #3331. Not a "settled for billing" screen (2.5) |

## Needs another lane

| Asked by | Owning lane | What | Done? |
|---|---|---|---|
| Paperwork (group 6) | Database | A product value that says "this product is EPA-registered" (so a registered product with no number prints "Unknown" and an unregistered one prints a dash, KI-206). Today nothing tells the two apart | |

## Disputed review findings (for the slice batch)

The repo is public: one-line summaries only, no customer data, and no exploit detail for an open access bug (AGENTS.md › Public security write-ups).

| PR | Sol run (head sha) | Finding | Lane's position | Disposition / follow-up |
|---|---|---|---|---|
| 2.3 (pre-PR) | early advisory Sol on the stacked fee branch (176c54f69), 2026-12-04 | MED: clearing the rig on a new job (or with a newly picked service) is refilled from the service on save | Database rule of slice 2.3: an empty rig takes the service's active rig when the service is set or changed; the screen shows the saved rig after the save | By design. Fixed alongside: Save waits for the service-rig lookup; a later service pick replaces a rig the earlier pick filled in; a hand-picked rig is never replaced |
| 2.3 (pre-PR) | same run | MED: a create-service retry under the same key with different settings returns the first service | Pre-existing design (20260729035923): one create key makes at most one service; 2.3 only adds arguments | Follow-up candidate: hash the create payload like edits do |
| 2.3 (pre-PR) | same run | MED: the season report reads the older applied records, not 2.2's work-pass links or review removals | Added after #3027 merged: spray day, tank products per pass, note-only passes, review-removed passes left out, linked work per load (proof R20, R21; both fail on the earlier report code) | Fixed |
| 2.3 (pre-PR) | same run | LOW: the blend report repeats job lookups per product row on a large date range | Office-only, per-season report; no timeout seen in the proof | Deferred: add a per-load job list CTE if it is ever slow |
| 2.3 (pre-PR) | same run | LOW: new service and job fields typed as always present during the staged rollout | Readers already check the rollout flags and the separate-read fallback before using them | Deferred to the type regeneration after the live apply |
| 2.3 (PR) | Luna whole-branch, head a2f4740c7, 2026-12-06 | MED: a create retry under the same key with changed settings returns the first service | Same as the early-Sol row above: pre-existing create-key design (20260729035923) | Deferred: PR Follow-ups (hash the create payload like edits do) |
| 2.3 (PR) | same run | MED: the service screen does not yet send the billing flag or outside company | Database slice only; `ApplicationServices.tsx` / `ApplicationServiceDetail.tsx` belong to the office screens lane (BUILD-PLAN). Until then a screen save omits them: a new service bills (the old behaviour), an edit keeps the saved values | Deferred to the office screens lane |
| 2.3 (PR) | same run | MED: no vehicle screen control for the rig carrier default | Same office screens lane; the column is nullable and no existing screen or writer depends on it | Deferred to the office screens lane |
| 2.3 (PR) | same run | LOW: no screen calls the season acres or blend report | Same office screens lane (S34 screens) | Deferred to the office screens lane |
| 2.3 (PR) | Sol gate r2, head d65e2812d, 2026-12-06 | HIGH 1: a sales rep can set another rep's job service, and the trigger copies its billing flag and fills the rig, with no ownership check | Existing rule: `save_job` already lets any office user (admin, or a sales rep with Jobs allowed) set any job's `application_service_id` and `vehicle_id`; the trigger only derives from that choice and adds no new write power | Business rule for Mason: whether reps may edit each other's jobs is the existing jobs rule, not this slice |
| 2.3 (PR) | same run | MED: a job marked not billed by CRX is still charged the application fee by the invoice writer | The billing controls stay off until the parked fee change; invoice writers are Taha's lane until after 2026-12-15 | Deferred: PARKED unbilled-service fee branch |
| 2.3 (PR) | same run | MED: the service-rig prefill does not run while `VEHICLE_CARRIER_DEFAULT_DB_READY` is false | Staged rollout by design: the flag flips after the live apply; until then the database still fills the rig on save | By design |
| 2.3 (PR) | same run | MED: a service with no rig cleared the filled rig but kept its default rate | Real | Fixed: the rate leaves with the rig, as on a manual clear (screen test fails before, passes after) |
| 2.3 (PR) | same run | MED: the billing flag and outside company are readable by every signed-in role | Not price, cost, memo, commission or split (the applicator-readable rule); same visibility as the service's other columns | Refuted |
| 2.3 (PR) | same run | MED: create retry with changed settings returns the first service | Pre-existing create-key design | Deferred: PR Follow-ups |
| 2.3 (PR) | same run | MED: the season report dropped older entries that stored acres on the record only | Real | Fixed: one row with no field (proof R22 fails on the prior head's code) |
| 2.3 (PR) | same run | MED: a load carrying jobs of two seasons shows its full amount in both seasons' blend reports | Rare (one tank across the season boundary); the report lists each load's jobs, so the overlap is visible | Deferred: PR Follow-ups |
| 2.3 (PR) | same run | MED: rollback note did not drop the 11-argument save | Real | Fixed in the migration header and migrations.d |
| 2.3 (PR) | same run | LOW: fail-before counts any earlier failure; LOW: "no network" wording | New report parts were also run against the earlier report code (R20, R21, R22 fail for the right reason); wording fixed | Fixed / deferred |
| 2.3 (PR) | Sol gate r3, head 64988bc41, 2026-12-06 | HIGH 1: a sales rep can clear or change another rep's job service and its billing snapshot | Same mechanism as r2 HIGH 1: the existing jobs rule lets any office user edit any job's service | Business rule for Mason (same as r2 HIGH 1) |
| 2.3 (PR) | same run | HIGH 2: a retired service still fills the job's rig | Real | Fixed: only an active service fills a rig, in the trigger and the screen lookup (proof R23; loader test) |
| 2.3 (PR) | same run | MED: switching to a service whose rig's rate lookup fails kept the previous rig's default rate | Real | Fixed: the previous rig's default rate is cleared when the service fills a new rig (screen test fails before, passes after) |
| 2.3 (PR) | same run | MED: a product line corrected to zero was listed on the blend report | Real | Fixed: zero lines left out, as on the spray record (proof R24) |
| 2.3 (PR) | same run | MED: a service linked to an archived company still copies it onto new jobs | The service setting is the office's record of who does the work; refusing would block the job save. Archiving the company is the cue to edit the service | Deferred: PR Follow-ups (warn on the service when its company is archived) |
| 2.3 (PR) | same run | MED: reuse mode can drop a local database | Opt-in only (`F23_REUSE=1`), and only on a network-less `crx-f23-*` container from the pinned proof image | Refuted for normal runs; deferred hardening |
| 2.3 (PR) | same run | LOW: rollback left the two helper functions | Real | Fixed in the migration header and migrations.d |
| 2.3 (PR) | same run | LOW: the job-copy proof writes as the database owner | The trigger runs for every writer; the rep path is the existing `save_job` rule (HIGH 1) | Noted |
| 2.3 (PR) | same run; Luna r2 at 64988bc41 | Unbilled flag vs invoice writer; create retry key; load across two seasons | Same as r2 rows above | Deferred (same) |
| 2.3 (PR) | Luna r2, head 64988bc41 | MED: a note-only row could take its record's acres | Real | Fixed: only a record with no per-field rows uses the record's acres |
| 2.3 (PR) | same run | MED: blend work list is not filtered to the current revision | A correction replaces the load's mix; 2.2's spray record also reads the latest correction (`_field_work_effective_revision`), so listing work under the corrected mix is right | Refuted |
| 2.3 (PR) | same run | MED: a cleared rig can be refilled from the service on save; a reopened job's rig is treated as chosen | Database rule of slice 2.3 (early-Sol row above): an empty rig takes the service's rig; a saved rig is the job's own and is never replaced | By design |
| 2.3 (PR) | same run | LOW: a failed service-rig lookup leaves no carrier prefill while the database can still fill the rig | The screen still saves; the rate can be entered by hand and the job shows the saved rig after save | Deferred |
| 2.3 (PR) | Luna r3 + Sol gate r4, head 9eb1aa3aa, 2026-12-06 | Luna HIGH (Sol MED): a service saved as not billed can still be charged the application fee by the invoice writer | Business choice put to Mason | Fixed per Mason 2026-12-06 ("Yes, block it"): the save refuses `bills_customer = false` until the parked fee change (proof R25). Office screens must keep "CRX bills the customer" locked on until then |
| 2.3 (PR) | Sol gate r4 | HIGH 1: a rep can change another rep's job service (billing copy, rig fill) | Same as r2/r3 HIGH 1 (existing `save_job` rule) | Skip request shown to Mason (reference 701142) |
| 2.3 (PR) | Sol gate r4 | MED: changing an open job's service re-attributes its sprayed acres in the season report | The report reads the job's current service by design; the job's own copy follows the service the office chose | Deferred: PR Follow-ups |
| 2.3 (PR) | Luna r3 / Sol r4 | Repeats: create retry key, archived company, two-season load, rig clear refilled, failed rig lookup, proof reuse, fail-before cause, type optionality, blend report per-row lookups | Same as earlier rows | Same dispositions |
| 2.3 (PR) | Sol gate r5, head bfa6fd309, 2026-12-06 | HIGH 1 (r2-r5): a rep can change another rep's job service | Mason 2026-12-06: "fix it" | Fixed: only the job's own rep (`created_by`) or an admin changes an existing job's service (proof R26). Follow-up: the office screen locks the service picker on other reps' jobs |
| 2.3 (PR) | Sol gate r5 | MED: a rig retired while a save assigns it can end up on the job | Narrow race (rig retired in the same instant as a save); the office sees the rig on the job and can change it | Deferred: PR Follow-ups (lock the rig row on fill) |
| 2.3 (PR) | Sol gate r5 | MED: older entries show no products in the season report | Older entries have no 2.2 load segments, so no tank record exists to read | Deferred: PR Follow-ups (label "no tank record") |
| 2.3 (PR) | Sol gate r5 | LOW: rollback leaves rigs the trigger already filled | Those rigs are ordinary job data the office can change | Noted in follow-ups |
| 2.3 (PR) | Taha review at bfa6fd309, 2026-12-06 | LOW 1: rig fill applies to quote and booking jobs and shows on invoice headers; LOW 2: no one-transaction guard around the trigger pause; LOW 3: heavy locks at apply | Real | LOW 1 and 3 stated in the PR text; LOW 2 fixed (guard, checked by the proof) |
| 2.3 (PR) | Luna r7 (after Mason's answers), head 0b096150d | HIGH: the owner check only covered sales reps, so another signed-in role could change a job's service | Real | Fixed: any signed-in non-admin who did not create the job is refused (proof R26 adds an applicator) |
| 2.3 (PR) | same run | MED: blend report could list an unconfirmed load | `field_loads.confirmed_at` is NOT NULL, so every load is confirmed | Refuted |
| 2.3 (PR) | same run | MED: create retry key; load across two seasons | Same as earlier rows | Deferred (same) |
| 2.3 (PR) | Luna r8, head c46610916 | HIGH: the trigger checks the job's creator, not whether the caller's role may change a service, and skips inserts | Signed-in users cannot write `jobs` directly (`20270303110000_close_direct_job_writes`); every writer that sets a service (`save_job`, `edit_jobs`, job creation) already requires an active admin or a sales rep with Jobs access. The trigger is the owner check layered on that | Refuted |
| 2.3 (PR) | same run | LOW: the service picker is not locked on another rep's job, so the save is refused after the edit | The database refusal is the guard; locking the picker is a visible screen change | Deferred: office screens follow-up (already in the PR) |
| 2.3 (PR) | Taha re-review at 3b9e7f856, 2026-12-06 | MED: the one-transaction guard compared `transaction_timestamp()` with `statement_timestamp()`, which are equal when the apply script sends `BEGIN; ... COMMIT;` as one message, so the real apply would be refused | Real | Fixed: an `ON COMMIT DROP` marker holding the transaction id (the 20270417180000 pattern), checked at the top of the file; the proof now applies the file in one message as the apply script does, and checks autocommit still refuses |
| 2.3 (PR) | Luna r9, head 549eecf48 | MED: create retry key; MED: load across two seasons; LOW: rig fill on quote and booking jobs | Same as earlier rows; no new finding, no BLOCKER or HIGH | Deferred (MEDs, in Follow-ups); LOW stated in the PR text (Taha LOW 1) |
| 2.3 (PR) | Luna r10 (whole branch after the staging merge and restamp to 20270419180000), head 2d9ac4cd2 | MED: under autocommit `psql -f` without ON_ERROR_STOP, statements after the refused guard still run | Every repo apply path keeps the file in one transaction: `apply-migration-file.mjs` sends one `BEGIN ... COMMIT` message (any error aborts it all), the Supabase CLI wraps each file, and the proof uses `ON_ERROR_STOP`. A migration cannot set client options (a psql meta-command would break the apply script); the guard refuses before any change, the 20270417180000 pattern | Refuted |
| 2.3 (PR) | same run | MED: create retry key; MED: load across two seasons | Same as earlier rows | Deferred (same, in Follow-ups) |
| 2.3 (PR) | same run | LOW: the SQL header and a column comment still named 20270417170000 | Real | Fixed: both name 20270419180000 |
