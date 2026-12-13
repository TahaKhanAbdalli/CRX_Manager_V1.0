# Quote Page Upgrades: run ledger

> Scope and order: [master list v3](../plans/2026-12-07-quote-page-master-list.md) (the only authority). Per-item conditions: [action plan](../plans/2026-12-07-quote-builder-action-plan.md). Live `origin/staging`, merged PRs and the code win over any row here.

**Orchestrator:** Opus. **Started:** 2026-12-10. **Mason's setup (2026-12-10):** Sol 6.2 builds; Opus plans, reviews section by section, and runs compliance, proof and other checks in subagents.
**Ledger checkout:** the orchestrator session's own app worktree (the app's file guard refuses Opus writes in `C:\CRX_wt\quote-orchestrator`; that folder is left unused). Pushed as `claude/quote-upgrades-orchestrator` when the first PR opens.
**Roles per PR:** plan-contract (money, stock, data or lifecycle PRs) → Sol 6.2 xhigh build (`scripts/codex-build.mjs`, own worktree `C:\CRX_wt\quote-prN` from current `origin/staging`) → Opus section reviews (data/save, money, UI, tests) until clean → compliance-reviewer + UI/PDF/security checks → proof on the private test copy → Luna xhigh (max 2 rounds) → one fresh independent Sol high on the final commit → PR READY into `staging` → Merge Captain lands. Opus never merges; Codex never merges or applies.

## Pre-checks (2026-12-10)

| Check | Result |
|---|---|
| Taha's rollover fix #3305 in staging | Merged 2026-12-10 05:48 UTC into `staging`. |
| Open PRs editing `src/pages/QuoteBuilder.tsx` | #3447 (Mason, template pick), #3403 and #3409 (Taha). No PR of ours edits `QuoteBuilder.tsx` until they land or we rebase on them; new files first, the page hook last. |
| Release freeze | #3453 (v0.4.0) is a draft: staging not frozen. Re-check before each landing. |
| Staging head at start | `4027407cd2` |
| Check with Taha (KI-193 #2182, B6) | Sent as a Slack DM on Mason's yes (2026-12-10). PR 4 waits on the answer. |

## Status board

| PR | Items | Taha gate | Branch | Start commit | Builder rounds | Opus section review | Luna | Sol | Proof | PR | State |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2 | F1 add a crop program (preview, Just quoting) | n | `claude/quote-pr2-crop-program` (`C:\CRX_wt\quote-pr2`) | `4027407cd2` | Sol phase A, 6 rounds: `362ede5fb2` → `def589dbf4` → `e1838df9cb` → `a152cad49f` → `56d0d211d9` → `9eb0bd350c` (119 tests, typecheck + lint clean, `components/ui` untouched) | Opus per round: r1 money 5 / dialog 21 / tests 15 / compliance 1; r2 16 + compliance 3; r3 8; r4 3; r5 2 LOW; no BLOCKER at any round; r6 checked by tests | not yet | not yet | not yet | | MERGED 2026-12-12 as #3507 (squash `196b429125`) |
| 1 | B3 remove-section confirm, B4 block rollover/template while unsaved | y (rollover part) | `claude/quote-pr1-lose-work` (`C:\CRX_wt\quote-pr1-lose-work`) | `7ac90f6a77` | Opus build, head `7195c93e56` | UI 4 MED/11 LOW, timing 1 MED/9 LOW, tests 1 HIGH/2 MED/8 LOW, compliance 0: HIGH and fixable MEDs fixed | 1 round: 1 LOW fixed | round 1 CLEAN at `7195c93e56` | vitest 341/341; browser lose-work 3/3, passes 11/11, polish 1/1, rate switch 3/3, crop program 9/9; staging checked | #3657 | MERGED 2026-12-13 (squash `aa416dddde`) ([contract](../plans/2026-12-13-quote-pr1-lose-work-CONTRACT.md)) |
| 3 | B1 sales rep box | Taha reviews before merge | | | | | | | | | BLOCKED: `save_quote` never writes `quotes.salesman_id` (newest body `20270407100000`), so saving the rep inside the normal save needs a `save_quote` migration, now ours (Mason 12-10). Facts being gathered for plan-contract. `/security-review` required. |
| 4 | 14-day offer #3288 | y | | | | | | | | | WAITING (Taha answer on KI-193) |
| 4b | What changed since last sent | y | | | | | | | | | NOT STARTED (after PR 4) |
| 5 | E4 shared Save-check | n | | | | | | | | | NOT STARTED |
| 6 | Auto-save #3285 | n | | | | | | | | | NOT STARTED (after PR 5) |
| 7 | E3, E2, E1, F2 building passes fast | n | `claude/quote-pr7-building-passes` (`C:\CRX_wt\quote-pr7-passes`) | `62b43d2cd1` | Opus build `ad1294836a`, Dec 12 contract revision `27cc623d7f`, head `cf2ed765c6` | save/data, money, UI, tests + compliance: 0 open BLOCKER/HIGH | 2 rounds (1 MED deferred #3575; 1 MED + 2 LOW: 2 fixed, 1 refuted) | rounds 1-4: 5 HIGH fixed; round 5 CLEAN at `cf2ed765c6` | vitest 365/365; browser passes 10/10, crop program 9/9 | #3592 | MERGED 2026-12-13 (squash `0f78f320a6`) ([contract](../plans/2026-12-11-quote-building-passes-CONTRACT.md)) |
| 8 | B7 rate on product switch | y | `claude/quote-pr8-rate-switch` | `196b429125` (rebased) | | Opus 6 fixed | CLEAN r2 | CLEAN `7b89152367` | browser spec `quote-rate-switch.spec.ts` | #3567 | MERGED 2026-12-13 (squash `ab92b5f48b`) |
| 9 | E9, B5, P2, E5 step 1 | n | `claude/quote-pr9-polish-v2` | `196b429125` (rebased) | | | | CLEAN `1ee8bc9703` | browser spec `quote-polish.spec.ts` | #3568 | MERGED 2026-12-13 (squash `6c91cfa278`) |
| 10 | Per-acre PDF F2-PDF, F7 | n | `claude/quote-pr10-per-acre-pdf` (`C:\CRX_wt\quote-pr10-per-acre-pdf`) | `7ac90f6a77` | Opus build, head `3e3d30bd80` | money, PDF output, UI/tests, compliance: all fixed or settled | 1 round: 2 LOW fixed | CLEAN `3e3d30bd80` | vitest 494/494; browser `quote-per-acre-pdf.spec.ts` passed, passes/polish/rate-switch rerun | #3650 | OPEN, READY, Taha requested |
| 11 | P1 faster typing | n | | | | | | | | | NOT STARTED (tablet timing first) |

## Cycle log

- **2026-12-10, cycle 1.** Ledger opened. Pre-checks above. Taha Slack draft (KI-193, B6) shown to Mason for his yes. PR 2 planning started: new files first (a pure program-import helper and a preview dialog), `QuoteBuilder.tsx` hook last, after #3447, #3403 and #3409.
- **2026-12-10, cycle 2.** PR 2 contract written; Astra `gpt-6.2-astra` high cold challenge (63 findings) and one targeted re-check (30) settled in the contract, none reversing a Mason decision. One open question to Mason (what the grower sees from a program; build uses the recommendation). Live read-only: the only saved program's 5 product IDs no longer exist, so it imports nothing until an admin re-links them. Sol 6.2 xhigh phase A started in `C:\CRX_wt\quote-pr2` (shared line mapping, import helper, preview dialog, tests; no `QuoteBuilder.tsx`).
- **2026-12-10, cycle 3.** Taha Slack DM sent on Mason's yes (KI-193, B6). Mason: regular product notes print, program notes stay staff-only; the existing Notes checkbox on the PDF is enough. PR 2 phase A: six Sol rounds with an Opus re-review each (findings 42 → 16 → 8 → 3 → 2 → 0 open); Sol's round-2 edit to shared `components/ui` files was caught and reverted (hands-off list). Phase A parked clean at `9eb0bd350c`; the three `QuoteBuilder.tsx` PRs are still open.
- **2026-12-10, cycle 4.** Mason: "Quote screens are ours now so we can do what we need to and will have him review before we merge." So `QuoteBuilder.tsx` and the `save_quote` change PR 3 needs no longer wait on Taha's lane; every such PR gets Taha's review before merge, and same-file PRs still land one after another (rebase on whichever merges first). PR 2 phase B (page hook, help text) started with Sol after rebasing on staging. PR 3 fact-finding started.
- **2026-12-10, cycle 5.** PR 3 facts: `save_quote` never writes `quotes.salesman_id`; office cannot open quotes at any layer; live has 0 quotes. Three rep-box questions sent to Mason (who may change it, admin-started default, duplicates/templates), each with a recommendation. PR 2 phase B built by Sol at `8e57946ac1`.
- **2026-12-10, cycle 6.** PR 2 phase B reviews: compliance CLEAN; page/save 7 (2 MED, proof gaps); UI 17 (6 MED). Sol round B2 started. Contract Undo now keeps today's last-section rule.

## Follow-ups found (not in any PR yet)

- **Quote page keeps the old quote when "new quote" is opened from an open quote.** QuoteBuilder has no `key`, so `/quotes/X` → `/quotes/new` reuses X's sections, quote id and starter key (found by the PR 2 page review; predates PR 2). Needs a known-issue entry and its own fix.
- **"Add a section" stays enabled on another rep's sent/revised quote**, although the server allows only price changes there (`QUOTE_PRICE_ONLY_FOR_OTHER_REPS`). Predates PR 2; the crop-program button already uses the stricter rule.
- **KI-191 note is stale:** `20270323130000_order_records_its_rep.sql` is live, but KNOWN_ISSUES still says it is not.
- **2026-12-10, cycle 7.** PR 2 opened READY: #3507 (label ready-for-taha). Sol clean at `d61d826560`; pre-existing follow-ups filed #3503 (HIGH, partly drawn booking holds), #3504, #3505, #3506.
- **2026-12-10, cycle 8 — PAUSED by Mason (stopping point).** PR 3 (B1 rep box) decisions from Mason:
  1. A sales rep can put their own name on their own quote.
  2. Default rep = the customer's assigned sales rep, editable. Admins are also sales reps.
  3. Duplicates and template quotes follow the new-quote rule (the maker if a rep; for an admin, the customer's assigned rep). Rollover keeps the original rep (unchanged).
  - Admins count as salespeople everywhere (quotes, orders, invoices, commission reports), on top of being admin: logged as #3509, not now (commissions = money, Taha's lane).
  - PR 3 contract not written yet. Facts: `save_quote` never writes `quotes.salesman_id`; office cannot open quotes; live has 0 quotes. Next: plan-contract for PR 3 (likely DB-first `save_quote` migration, then the screen), `/security-review`.
  - PR 2 #3507 open, waiting on Taha's review; lands after #3447, #3403, #3409 (rebase, re-run browser spec, fresh Sol).
- **2026-12-12, cycle 9.** PR 2 #3507 merged into staging (squash `196b429125`). Agreed order (Mason, 12-11): PR 2, then PR 8, then PR 9, now; later PR 7, PR 10, PR 3, then PRs 1, 4, 4b, 5, 6 and 11. PR 8 and PR 9 rebased onto staging and opened READY for Taha review (#3567, #3568). The Firm-first draw fix (#3503 / #3546) is paused for a design with Taha until after 12-15; an earlier PR 8 Sol run (before the rebase) flagged it, the rebased run did not. #3549 merged, fixing #3537 (a relinked crop-program product keeps no old rate). New PR 2 follow-ups: #3550 (acres precision and confirm check gaps), #3551 (browser test gaps), #3552 (small wording gaps). Sol on PR 8 and PR 9 (both CLEAN) listed older problems, filed as #3560, #3561, #3563, #3564 (HIGH, money), #3565.
- **2026-12-12, cycle 10.** PR 7 #3592 opened READY into staging for Taha review, built on staging `62b43d2cd1` with Codex's December 12 contract revision (pass summary, copy message, Fill hint, exact-cents pass price, notes travel with the pass). Mason decided (12-12) that passes on a sent or revised quote keep their order: Sol found a new HIGH in reordering on a sent booking in three rounds (same product at two prices, tied saved positions, a temporary product swap), each able to change which sent price an unnamed partial draw bills. Sol round 5 CLEAN at `cf2ed765c6`. PR 8 #3567 and PR 9 #3568 still open, so no merge into PR 7 was needed. New follow-ups: #3575, #3576, #3577, #3579, #3582, #3583, #3586.
- **2026-12-13, cycle 11.** PR 7 #3592, PR 8 #3567 and PR 9 #3568 merged into staging. PR 10 #3650 opened READY into staging for Taha review, built on staging `7ac90f6a77`. Mason chose (12-13) a code-defined Per Acre layout (Product, Rate, Acres, $/Acre, Total) and the pass $/acre on both the section total line and the totals box, on any layout with the $/Acre column. No migration. Sol CLEAN at `3e3d30bd80`; older problems it listed filed as #3645, #3646, #3647, #3648, #3649.
- **2026-12-13, cycle 12.** PR 1 #3657 merged into staging (squash `aa416dddde`) after Taha's Approve on `7195c93e56`; checked on staging and labelled verified-on-staging. Mason chose (12-13): a section with a job has Remove greyed out; a booked quote's saved section warns what Save changes; a new, untouched section is removed without a question. No migration. Sol CLEAN; older problems it listed filed as #3659, #3660, #3661; the merge captain's no-undo note and polish as #3662.
