# Behavior contract: customer statements show available prepayment (#3629)

Date: 2026-12-13. Read at: `origin/staging` `7ac90f6a77`. Status: contract settled except the open decisions at the end; building waits for Taha's go-ahead.

## 1. Outcome and authority

**Business result.** A printed or emailed customer statement (Summary or Detailed PDF, and the statement email) shows the customer's available prepayment and nets it off the amount due, the same way unapplied credit memos are netted. Example: $100.01 owed, no memos, $25.02 prepay -> Gross open invoices $100.01, Available prepayment $25.02, Net account position (amount due) $74.99.

**Established decision (Mason, 2026-12-13, settled, not re-asked).** Show an "Available prepayment" line and net it off the amount due like credit memos, on the statement header, totals block, remittance stub and the email. Printing or emailing a statement must not post, apply or move any credit or change aging. Rep scope must not widen.

**Facts (observed on `7ac90f6a77`, reproduced 2026-12-13, evidence `C:\Claude\crx-sales-fixes\3629\`).**
- F1. Opening prepay $125.03, a $200.02 invoice, $100.01 prepay applied: invoice open $100.01, `customers.prepay_balance_cents` = 2502, Aging "Prepay on file" shows $25.02. Both statement PDFs print "Unapplied credits: $0.00" and "Net account position: $100.01" in the header, the totals and the stub ("Credits: $0.00 Net position: $100.01"). $25.02 appears nowhere.
- F2. Root cause: `get_detailed_statement_data` (newest definition `supabase/migrations/20270405130000_m8_office_role.sql:3866-4153`) builds `open_credit_cents` from credit memos only and `net_account_position_cents = outstanding_balance_cents - open_credit_cents`. It never reads prepay. `src/lib/statementBalance.ts` passes those three numbers to every output.
- F3. The statement function is admin or office only (`require_billing_staff()`, m8:226-240). A sales rep cannot call it. The rep-scoped reader of prepay is `get_customer_ar_aging` (own customers; prepay open to every rep, 29 Nov rule). The rep statement scope (`decision-log.d/2026-12-10-m14-rep-statement-scope.md`) covers `get_customer_statement`, a different function. Adding a field to the statement payload gives reps nothing new.
- F4. A prepay application already lowers the invoice's `balance_cents`, which feeds the statement's gross figure. `customers.prepay_balance_cents` is the remaining, unapplied money. So gross - credit memos - remaining prepay counts each dollar once. Applied prepay is never subtracted a second time.
- F5. No prepay bucket, season or booking label restricts use. `_apply_prepay_to_invoice_replay_impl_20261015` (m8:3426) only checks the credit and the invoice belong to the same customer and the amounts fit. `bucket_label` is a soft label (`20260301200000_prepay_bucket_system.sql`), `quote_id` an earmark (`20260614151115`). "Available" therefore means all of `customers.prepay_balance_cents`, the same figure Aging shows.
- F6. History guard: after the void and unpost checks the function calls `statement_customer_has_later_balance_activity` (m9 `20270301180000...sql:1138-1243`) and refuses with `HISTORICAL_BALANCE_RECONSTRUCTION_UNAVAILABLE` when a payment, prepay credit (created or updated after the cutoff), prepay application after the cutoff, write-off, payment void or returned check came after the statement date. Every code path that changes `customers.prepay_balance_cents` also touches `prepay_credits` (insert, or update with `updated_at = now()`; checked in m9 lines 694, 803, 956, 994, 1608, 1852, 2111 and m14 351) or the applications ledger, whose insert/delete trigger bumps the credit's `updated_at` (`20260512050000...sql`). The prepay clause of the guard only fires when the customer has an invoice posted on or before the cutoff.
- F7. Statements with no open invoice are never generated: all three call sites in `src/pages/ARaging.tsx` (print ~555, batch print ~606, batch email ~824) stop when `transactions` is empty. A statement that is generated therefore has at least one invoice posted on or before the cutoff, which is exactly when the guard's prepay clause applies (its invoice predicate is the same `statement_invoice_was_posted_as_of` and `invoice_date <= cutoff` the transaction list uses, minus the void and delete tests, so it covers a superset).
- F8. The statement function is `STABLE`: all its queries see one snapshot, so a value read inside it is consistent with the invoice figures in the same payload. A second client call is not.
- F9. Email send is deduped by key `statement-email-${custId}-${as_of_date}` (`ARaging.tsx` ~853). The old wrong statement and a corrected one for the same date share a key.
- F10. Dunning reminders skip an account only when `open_credit_cents >= overdue total` (`ARaging.tsx:~685`, Mason 2026-07-11, credit memos only).
- F11. `prepay_balance_cents` is `NOT NULL DEFAULT` (schema registry). `ARaging.tsx:396` defaults a missing value to 0; statements must not.
- F12. Taha's open PRs (`gh pr list --author TahaKhanAbdalli`): none open at read time. This change reads invoices and prepay, it writes neither.

UNVERIFIED (each becomes a check that must pass before the build relies on it): (a) live drift between `customers.prepay_balance_cents` and `SUM(prepay_credits.balance_cents)` is zero (read-only query in section 4, case P13); (b) a refund or withdrawal that lowers a credit through `money_reversal_lines` bumps that credit's `updated_at` (m9:313-316 says yes; proven by case P9).

## 2. Design (smallest correct)

**Chosen: a small database change, then the screens.** Migration adds two keys to the `get_detailed_statement_data` payload and changes nothing else:
- `prepay_available_cents` = `customers.prepay_balance_cents` of that customer, read inside the function after the history guard.
- `amount_due_cents` = `outstanding_balance_cents - open_credit_cents - prepay_available_cents` (may be negative = the customer is in credit).
- `net_account_position_cents` keeps its meaning (gross less credit memos). Old app versions keep working untouched during rollout.

**Why not React only (no migration).** It would work for the common case, but (1) it needs a second client call, so a prepay change between the two calls prints a figure that does not match the invoices (F8); closing that needs a read-before-and-after retry loop in React; (2) the money subtraction would live in React, against the project rule that financial figures come from the database; (3) three call sites plus every future one must each remember the second call. No case is made impossible by skipping the migration, but the one-snapshot guarantee is not available without it. The cost of the migration is one function re-emit, DB-first rollout, and waiting for the v0.4.0 apply (migration PRs into staging wait until Monday 12-14, Taha 12-12). Since building waits for Taha's go-ahead anyway, this costs nothing extra.

**Why the date guard makes "today's prepay" correct for prior-period statements.** The balance stored today is the balance on the statement date exactly when nothing changed after that date. F6 and F7 show the existing guard refuses every statement where something changed, for every statement that can be generated. No new refusals are added for those cases (the one new refusal, C2, governs the prepay-only past-date case) and no as-of reconstruction of prepay is attempted (it is not reconstructable: refunds and deletes rewrite `original_amount_cents`). A statement dated in the future uses today's prepay, same as its invoices use today's balances.

**Screens (after the database is live).**
- `src/types/index.ts`: `DetailedStatementData` gains `prepay_available_cents: number` and `amount_due_cents: number`.
- `src/lib/statementBalance.ts`: `getStatementAccountPosition` also returns `availablePrepayCents`, and its `netAccountPositionCents` becomes `amount_due_cents` (the figure every output already prints under that name). It throws the existing "balance disclosure is not ready" error when either new field is not a safe integer (missing, null, string, from a database not yet updated), and when `outstanding - open_credit - prepay !== amount_due` (a payload that did not net, or netted twice). Missing never becomes zero.
- `src/lib/statementPdf.ts`: header box gains `Available prepayment: $X` between the credits and net lines (box and `reserveAccountPositionSpace` height grow with it); Summary and Detailed totals gain `Available Prepayment:` between `Unapplied Credits:` and `Net Account Position:`; the stub gains `Prepay:` in the balance row (re-spaced so four figures fit with $1,234,567.89 values). The remit-or-call decision (`> 0` pays, `<= 0` call first) now keys off the amount due after prepayment; stub wording when it is not positive and prepay is part of the cover: `Credits and prepayment cover open invoices.`
- `src/lib/statementEmail.ts`: sentence and table gain `Available Prepayment`; the not-owing paragraph says credits and prepayment.
- `src/pages/ARaging.tsx`: email idempotency key gets `-p<prepay_available_cents>` appended only when prepay is above zero (so customers with no prepay keep today's exact key, and a corrected statement can be resent to a customer who got the wrong one).
- Layout rule (UI_PATTERNS, pdf-output-reviewer): customers with no prepayment print exactly as today (the prepay line, label and stub figure are omitted when the value is 0); nothing is clipped or overprinted at 7-figure amounts; remittance block stays on one page; headings stay text, not colour only.

Files expected to change (for the Sol file check): `supabase/migrations/<new>_statement_amount_due_after_prepay.sql` (+ `docs/changelog.d/` record, `.claude/schema-registry.json` untouched: no new column or enum), `src/types/index.ts`, `src/lib/statementBalance.ts`, `src/lib/statementPdf.ts`, `src/lib/statementEmail.ts`, `src/pages/ARaging.tsx`, the four statement test files. Database and money: Sol review applies (`docs/reference/sol-required-paths.md`).

**Who may act, server enforcement.** Unchanged: `get_detailed_statement_data` stays admin or office only, `SECURITY DEFINER`, `search_path` fixed, `STABLE`, read-only (it cannot post, apply or move anything; no writes added). The screen sends only the customer id, date and mode; prepay, credits and amount due are derived by the server. The only value the screen computes is a consistency check (never a figure it prints).

## 3. State and failure

- **Rules that always hold.** `amount_due_cents = outstanding_balance_cents - open_credit_cents - prepay_available_cents`, each in whole cents; prepay never changes because a statement was generated.
- **Existing rows / rollout.** Old statements already sent are not changed. Old app against new DB: ignores the new keys (net unchanged). New app against old DB: every statement fails closed with the "not ready" message, so the app PR merges only after the database is live and checked (DB-first). Recovery for the database PR: re-emit the previous function body (additive keys only, no data touched).
- **Prepay larger than invoices or memos together with prepay.** `amount_due_cents` can be negative; PDFs print it with its minus sign as today; no payment line; the stub says call first; the email says credits and prepayment equal or exceed the invoices and asks the customer to contact Crop RX (no "please remit").
- **Timing.** Double click, retry, two users: the function is a read, so none of them corrupts anything. A prepay change while a PDF is being built is impossible to mix, because both figures come from one snapshot. A statement is a picture of that instant, as it is today. Email retry: same key = no second email (existing behavior).
- **Email resend after the fix.** A statement emailed earlier today with the old figures used key `statement-email-<id>-<date>`. A customer with prepay now gets `...-p2502`, so staff can resend the corrected one; customers with no prepay keep the old key and cannot be double-sent.
- **Undo and history.** No record is created, so nothing to undo in the database; emails already sent are not recalled (D4). A statement dated before a later prepay or application is refused by the existing guard (`HISTORICAL_BALANCE_RECONSTRUCTION_UNAVAILABLE`), unchanged and now also protecting the new figure. The unverified drift check (F11, P13) must pass first.
- **Accessibility.** Every figure has a printed text label; negative or zero net is explained in words, not colour only; email rows are table cells with visible labels.

**Out of scope (named).** The on-screen Customer Statement tab (`get_customer_statement`, a running ledger of invoices and payments with an "Ending Balance") and Customer > Financials: not a printed statement and not an amount due; unchanged (decision D3). Dunning hold (`ARaging.tsx:~685`): see decision D1. Applying or moving prepay: not touched.

## 4. Proof cases (expected results come from the business rule)

Local lane means the private Docker test copy (`scripts/local-app/README.md`); never staging or production.

Unit (the tests in the repo today; they fail until the build): `statementBalance.test.ts`, `statementEmail.test.ts`, `statementPdf.test.ts`, `statementPdf.render.test.ts`, each with a `#3629` block.

Database (SQL as the real caller, on the local lane, rolled back):
- P1. When $100.01 is owed, prepay is $25.02 and there are no memos, then the statement function returns gross 10001, credits 0, `prepay_available_cents` 2502, `amount_due_cents` 7499, `net_account_position_cents` 10001.
- P2. When a customer has a $25.00 credit memo and $10.00 prepay against $100.00 owed, then `amount_due_cents` is 6500 (each counted once).
- P3. When prepay exceeds the invoices ($150.00 vs $100.00), then `amount_due_cents` is -5000.
- P4. When prepay was partly applied to the invoice, then the applied part is only in the invoice balance and `prepay_available_cents` is the remainder (no double subtraction): $125.03 prepay, $100.01 applied -> gross 10001 and prepay 2502.
- P5. When a customer has zero prepay, then `prepay_available_cents` is 0 and `amount_due_cents = net_account_position_cents`.
- P6. When the caller is a sales rep, office or admin, then rep is refused, office and admin succeed (unchanged).
- P7. When the statement is generated (twice, with and without retry), then `prepay_credits`, `prepay_applications`, `invoices.balance_cents`, `customers.prepay_balance_cents` and the Aging row are identical before and after.
- P8. When prepay was received after the statement date and the customer has an earlier posted invoice, then the function refuses with `HISTORICAL_BALANCE_RECONSTRUCTION_UNAVAILABLE`. Same for a prepay applied after the date, a payment void that deleted an application after the date, and a returned check after the date.
- P9. When a refund or withdrawal lowers a credit after the date, then the same refusal happens (proves F6 for `money_reversal_lines`).
- P10. When the statement date is before the customer's first invoice, then there are no transactions (so no statement is generated) and the figure is never printed.
- P11. When the date is today and nothing changed, then the figure equals what Aging shows for that customer.
- P12. When the deployed app (old build) calls the new function, then it still renders as before (extra keys ignored).
- P13. Read-only check before building: `customers.prepay_balance_cents` equals `SUM(prepay_credits.balance_cents)` for every customer (the repo's reconcile query); expected 0 differing customers. If not 0, stop and ask.
- P14. The new migration's function body differs from the m8 body by the added lines only (a text diff), keeping every grant and the `search_path`.

Screen / PDF (browser on the local lane, `C:\Claude\crx-sales-fixes\scripts\statement-browser.mjs`, which now requires these in the extracted PDF text):
- B1. Summary and Detailed PDFs for the F1 customer contain `Available prepayment $25.02`, `Net account position $74.99` in the header, totals and stub, and not `$100.01` as the net.
- B2. A customer with no prepay prints identically to today (byte-for-byte text compare of a pre-change PDF).
- B3. Batch print and batch email: three selected customers (prepay, no prepay, memo plus prepay) all print correct figures; a refused historical date aborts the whole batch as today.
- B4. Email body for the F1 customer shows both figures and "Please remit"; the PDF attached shows the same figures.
- B5. PDF layout review (pdf-output-reviewer): 7-figure prepay, 3-line farm name, many invoices near the page bottom: no clipped total, nothing overprinted, stub intact.

## 5. Open business decisions (plain English)

**D1 - Hold back, in one place, accounts that prepay covers when dunning (reminder emails).** Today the overdue-reminder email skips a customer whose unapplied credit memos cover everything overdue (Mason 2026-07-11). After this change, the statement will say "amount due $0.00" for a customer whose prepay covers the invoices, while a reminder email could still tell the same customer they are overdue.
- Option A: leave the reminder rule as is. Consequence: a customer fully covered by prepay can get a reminder and a $0 statement the same week.
- Option B: also skip customers whose credit memos plus prepay cover the overdue total. Consequence: fewer reminders for covered accounts; staff must apply the prepay (the Prepayment screen) to clear the invoices. One-line change.
- Recommendation: B. Needs Mason (it changes who gets emails).

**D2 - Wording of the total.** The total keeps its current name "Net account position" (the issue asks to keep amount owed distinct from what remains after prepay; gross stays on its own line). Alternative: rename it "Amount due". Recommendation: keep the current name (no "Balance Due" wording today; customers already see it). Technical-presentation choice, confirm only if you want the rename.

**D3 - The on-screen "Customer Statement" tab and Customer > Financials.** They show a running ledger and "Ending Balance" $100.01. Option A: leave as is (recommended; it is a transaction ledger, not what is due). Option B: add an "Available prepayment" line there too (needs a second reader of prepay on that screen).

- D4 Old tabs and emails already sent. Until a staff member reloads the app after the release, an open old tab still prints the old figure, and statements already emailed without prepay are not recalled. Option A (recommended): accept this, announce a reload after release, and send corrected statements only to customers staff choose (re-send action). Option B: change the existing net figure in the database too so old tabs are right; consequence: old screens would print gross, credits and net that do not add up. Needs Mason.

## 6. Challenge and settlement

Cold challenge: Astra (gpt-6.3-astra, high), one run, packet = this contract + source excerpts. Result: 55 findings (14 DEFECT, 7 DECISION, 29 MISSING-EVIDENCE, 5 SUGGESTION), verdict BLOCKED pending history-guard evidence. Raw output: `C:\Claude\crx-sales-fixes\3629\astra-out.txt`. No second Astra run was made (see "Not re-checked").

### 6.1 Contract corrections made because of the challenge (these override sections 2 to 4 where they differ)

- C1 Prepay source and drift refusal. Inside `get_detailed_statement_data`, after the history guard, compute `v_prepay = sum(prepay_credits.balance_cents)` for the customer. If it differs from the cached `customers.prepay_balance_cents`, RAISE `PREPAY_BALANCE_DRIFT` (the statement refuses, nothing wrong is printed). Both must be >= 0 (the cache already has a CHECK >= 0 from the wave 4 migration; the sum is checked in the function). `prepay_available_cents` = that agreed value.
- C2 Past statement dates. When `as_of_date` is earlier than today and the customer has prepay > 0, the function emits the prepay figure only if the history guard could actually test the customer (the customer has an invoice posted on or before the cutoff). Otherwise it RAISES `HISTORICAL_BALANCE_RECONSTRUCTION_UNAVAILABLE`, the existing refusal. This closes the "no invoice at the cutoff but prepay exists" hole (Astra 11-13).
- C3 No document, no prepay. If the statement has no transactions the screens already refuse to generate it (print, batch print, batch email); this stays, and a test pins it so a prepay-only customer never gets a statement or an email (Astra 11-13, 32).
- C4 Helper hardening (`statementBalance.ts`): the one validated position helper also rejects a negative prepay or amount due that is not a whole number of cents, rejects a payload whose `as_of_date`, customer or mode differs from the request, and must be the ONLY source of prepay and net numbers for header, totals, stub and email (Astra 24-25, 27, 53).
- C5 Stub failures propagate. The stub's try/catch must not swallow a prepay or net rendering error; a failure aborts the PDF (Astra 26).
- C6 Batch email preflight. Before the first email is sent, every selected customer's statement data is fetched, validated and its attachment built; if any fails, nothing is sent and the screen says which customer failed (Astra 32).
- C7 Email retry key. The suffix changes from the planned prepay-cents suffix to a constant statement-format marker `-v2`. A retry of the same statement is still de-duplicated; the first send after this change is allowed even if an old-format email went out for that date, and a re-send after a prepay change is a deliberate "send again" action, not automatic (Astra 29-31, 54). Old emails already sent without prepay are not recalled; see D4.
- C8 Layout. The header box and the totals/stub reserve extra height only when a prepay line exists. The stub puts the new figure on its own second balance row when any of the four values exceeds 9 characters, so seven-figure values never overlap. Stub labels are made identical to the header's: `Available prepayment:` (header, stub) and `Net account position:` (header, stub). The browser script asserts those labels. Measurements (three-line farm name, 64 to 78 pt totals reserve, seven-figure values) are proof cases B6 to B8 below and must be reviewed by the `pdf-output-reviewer` (Astra 40-46).
- C9 Rollout. DB-first: the migration lands and is applied before the screens. The new fields are additive, so an updated app against the old function fails closed with the "not ready" message, and an old tab against the new function keeps printing the old figure until reloaded (D4). Rollback means rolling forward with a fix, never dropping the function while updated screens are live (Astra 36-37, 55). The migration's baseline function body is re-diffed against `origin/staging` on the day of the build (Astra 38).
- C10 Added proof cases:
  - P15 customer_id change on a prepay credit, P16 hard delete of a prepay credit, P17 direct edit of `customers.prepay_balance_cents` (must trip the drift refusal), P18 application later than the cutoff, P19 refund/withdrawal line, P20 returned check, P21 prepay-only customer with a past date (C2), P22 combined memo plus prepay plus partial payment.
  - P13 is split: P13a local (three-way equality: cache, sum of credits, credits minus applications), P13b a live read-only drift report run by an authorized person before the screens ship.
  - Boundary table for amounts: 0, 1 cent, 25.02, exactly equal to gross, 1 cent over gross, 999,999.99.
  - Historical fixtures use control rows (an unrelated customer with prepay) so a guard that fires for everyone cannot pass.

### 6.2 Settlement table (Astra finding numbers from astra-out.txt)

| # | Class | Settlement |
|---|---|---|
| 1 Check deleted after cutoff | MISSING-EVIDENCE | Corrected: the app's delete zeroes the row and the generic updated_at trigger bumps it, so the guard sees it. A hard SQL delete is possible only by an admin through RLS and is not used anywhere in `src/` or the migrations. Residual: P16 must pass before build; C1 drift refusal also catches a hard delete (sum no longer equals cache). |
| 2 Check edited after cutoff | MISSING-EVIDENCE | Disproved by code: generic update_updated_at trigger bumps updated_at on any UPDATE; guard compares updated_at to the cutoff. Pinned by P14/P18. |
| 3 Credit moved to another customer | MISSING-EVIDENCE | Partly open: opening-balance credits cannot change customer (m14 trigger); other credits can via direct admin update, and only the NEW customer's guard sees the bump. Named proof P15; C1 drift refusal also catches the old customer's cache mismatch. |
| 4 Direct edit of the cached balance | MISSING-EVIDENCE | Corrected by C1/P17 (cache must equal the sum of credits or the statement refuses). |
| 5 Application on a later invoice | MISSING-EVIDENCE | Disproved by code: guard has an application-after-cutoff clause. Pinned by P18. |
| 6 Application removed | MISSING-EVIDENCE | Disproved by code: the application delete trigger recomputes the credit and bumps updated_at, which the guard sees. Pinned by P18. |
| 7 Returned check | MISSING-EVIDENCE | Corrected: returned-check clause needs an invoice link; P20 pins it, and C1 drift refusal is the backstop. |
| 8 Refund or withdrawal | MISSING-EVIDENCE | Disproved by code: the m9 line trigger bumps updated_at. Pinned by P19. |
| 9 Date semantics | MISSING-EVIDENCE | Corrected: C2 states the rule (past date requires a testable guard). |
| 10 Midnight / timezone | MISSING-EVIDENCE | Disproved: the function and guard use the same as_of_date value and the same date comparison already used for credit memos; no new clock is introduced. P22 pins a statement dated today. |
| 11 No-invoice customer | DEFECT | Corrected by C2 and C3. |
| 12 Credit-memo-only customer | DEFECT | Corrected by C3 (no transactions, no document). |
| 13 Fully paid customer with prepay | DEFECT | Corrected by C2/C3: a past-dated one refuses unless testable; a statement with transactions shows prepay as designed. |
| 14 Invoice unposted then date edited | MISSING-EVIDENCE | Not changed by this work: the existing guard already governs invoice history; prepay uses the same test. Named as a known limit in "Not covered". |
| 15 Voided or deleted legacy invoices | MISSING-EVIDENCE | Same as 14. |
| 16 Finance charges not cutoff filtered | MISSING-EVIDENCE | Existing behavior of the outstanding figure, unchanged and out of this issue; named follow-up. |
| 17 P13 compares two caches | DEFECT | Corrected: C1/P13a/P13b three-way check. |
| 18 Older vs M9 recompute formula | MISSING-EVIDENCE | Disproved by code: the m9 formula (`_prepay_credit_computed_balance_20270225`) is the current one and the trigger is installed on the newest chain; P13a recomputes it. |
| 19 Invoice balance with memo plus prepay | MISSING-EVIDENCE | Corrected: P22. |
| 20 Same credit in two representations | MISSING-EVIDENCE | Corrected by C1 (sum from credits, equality with cache). |
| 21 Legacy memo history | MISSING-EVIDENCE | Unchanged behavior; credit memos already in the gross-minus-credit math. |
| 22 "Usable" prepay restrictions | MISSING-EVIDENCE | Disproved by code: the apply RPC checks only same customer, invoice status and amounts; bucket and quote earmark are labels. "Available" is the Aging "Prepay on file" figure. |
| 23 Negative prepay | DEFECT | Disproved at the source (CHECK >= 0 on the cache) and enforced again in C1 and C4. |
| 24 Arithmetic check cannot detect omitted prepay | DEFECT | Corrected: the check now requires prepay and amount due; missing fails closed. Omission by the DB is covered by the DB tests P1 to P3. |
| 25 All outputs use the helper | DEFECT | Corrected by C4. |
| 26 Stub try/catch swallows | DEFECT | Corrected by C5. |
| 27 Returned date/mode/customer must match | DEFECT | Corrected by C4. |
| 28 Role and grants | MISSING-EVIDENCE | Disproved by code: `require_billing_staff()` first, grants unchanged by `CREATE OR REPLACE`. Migration keeps the function's existing grant block; P-grant check added to P1. |
| 29 Retry key changes with prepay | DEFECT | Corrected by C7. |
| 30 Key stale when other data changes | DEFECT | Same as before this work; C7 keeps the existing behavior and makes re-send deliberate. |
| 31 Key collides back to old | DEFECT | Corrected by C7 (constant marker). |
| 32 Batch email validation | DEFECT | Corrected by C6. |
| 33 Email exactly once | MISSING-EVIDENCE | Disproved in part: existing idempotency key plus C7; test added for retry. |
| 34 Staleness of sent email | MISSING-EVIDENCE | Re-labelled DECISION D4. |
| 35 "Nothing to undo" wording | MISSING-EVIDENCE | Corrected: the wording is changed to "emails already sent are not recalled" (section 3). |
| 36 Stale tabs / DB-first | DECISION | Re-labelled D4. |
| 37 Rollback | DEFECT | Corrected by C9. |
| 38 Baseline can go stale | MISSING-EVIDENCE | Corrected by C9. |
| 39 P13 not a local test | MISSING-EVIDENCE | Corrected by C10. |
| 40 Three-line farm name vs header | MISSING-EVIDENCE | Corrected by C8, case B6. |
| 41 Totals reserve 64 to 78 | MISSING-EVIDENCE | Corrected by C8, case B7. |
| 42 Four seven-figure stub values | DEFECT | Corrected by C8, case B8. |
| 43 Stub positioning code not in packet | MISSING-EVIDENCE | Evidence supplied at build: the stub rows are read from `statementPdf.ts` 714-870; reviewed by pdf-output-reviewer. |
| 44 Browser labels contradict stub | DEFECT | Corrected by C8 (labels unified; script updated to match). |
| 45 Gross figure stays dominant | DECISION | Re-labelled D2 (wording). |
| 46 Wording matrix | MISSING-EVIDENCE | Corrected: unit and render tests cover memo-only, prepay-only, combined, zero and over-covered. |
| 47 Dunning option B leaves partial overstated | DECISION | Stays D1 with the added fact that partial coverage still reminds for the full gross. |
| 48 Ledger/Aging show 100, statement 75 | DECISION | Stays D3. |
| 49 Historical fixtures need controls | MISSING-EVIDENCE | Corrected by C10. |
| 50 Boundary amounts | MISSING-EVIDENCE | Corrected by C10. |
| 51 Reuse v_customer | SUGGESTION | Accepted (already the design). |
| 52 Prove history guarantee first | SUGGESTION | Accepted: P14 to P21 are the first tests written at build. |
| 53 One validated position helper | SUGGESTION | Accepted (C4). |
| 54 Versioned email key | SUGGESTION | Accepted (C7). |
| 55 Single activation point | SUGGESTION | Declined: DB-first with additive fields already gives one activation (the screen deploy); a flag would be extra code. |

### 6.3 Not re-checked / not covered

- No second Astra pass was run on the corrected contract (allowed once; skipped for time). Treat C1 to C10 as unreviewed by Astra.
- Known limits, unchanged by this work: invoice unpost/date edits and finance charges not cutoff-filtered (14 to 16).

### 6.4 Targeted Astra re-check (one run, gpt-6.3-astra high; 7 findings; raw output `C:\Claude\crx-sales-fixes\astra\3629\astra-recheck-out.txt`)

Finish line used: fix now only a BLOCKER/HIGH a real statement could plausibly hit; rare edges become named proof cases. No further Astra loop.

| # | Class / severity | Settlement |
|---|---|---|
| R1 Empty credit history gives NULL sum | DEFECT HIGH | Corrected, C1 now reads: `v_prepay = COALESCE(sum(balance_cents), 0)`, and the drift comparison is null-safe. P5 is split into a never-prepaid customer (cache 0, no rows) and a fully-consumed-credit customer (rows, sum 0). |
| R2 Deliberate corrected resend blocked by the same key | MISSING-EVIDENCE HIGH | Corrected, C7 now reads: the automatic send keeps `statement-email-<cust>-<asOf>-v2`. A staff "send again" generates one new random id when the button is pressed and uses `...-v2-r<id>`; retries of that same press reuse the id. Proof case E1 (new): first send, corrected resend delivers, retry of the resend is suppressed, against the email function's idempotency check (local lane, mocked mail transport). |
| R3 P13a formula incomplete | DEFECT MED | Corrected: P13a uses the m9 function `_prepay_credit_computed_balance_20270225` (original minus applications plus reversed applications minus withdrawal lines), with separate withdrawal and reversed-application fixtures. |
| R4 Credit deleted/moved with cache synced leaves two agreeing balances | MISSING-EVIDENCE MED (rare, administrative) | Named proof cases P15/P16 gain a "cache edited in step" fixture; they must show the operation is impossible through supported screens or that a past-dated statement refuses. Build is blocked until they are answered. Not a normal-work path. |
| R5 Second stub row vs payment instructions | MISSING-EVIDENCE MED | Corrected: B6 to B8 are written into section 4 as: B6 three-line farm name, B7 seven-figure values with the second row, B8 positive, zero and negative net, each measuring the bottom of the second row against the payment line and both covered-account instruction lines; the payment-instruction y position is derived from the stub's final row, not a fixed offset. |
| R6 Live drift check after apply | MISSING-EVIDENCE MED | Corrected: P13b (live read-only drift report) runs before the migration is applied, not just before the screens; any customer it flags is fixed or listed first. Old-app batch with one drifted customer added to P12 (batch aborts with a plain message, no email sent). |
| R7 Label change vs zero-prepay text comparison | DEFECT LOW | Corrected: B2 allows the stub label change (`Net position:` becomes `Net account position:`) and compares amounts, not the old label. |

### 6.5 Decisions added by the re-check
None. R2 changes how staff "send again" works but not any business rule; it is a build detail.

## Mason decisions (2026-12-13)

- Earlier: show "Available prepayment" and net it off the amount due, like credit memos.
- D1: **B** — dunning hold counts available prepay as well as credit memos; partial coverage still reminds for the full amount.
- D2: keep the label "Net account position".
- D3: Customer Statement tab and Customer > Financials unchanged.
- D4: accept old tabs/sent emails; announce a reload; staff choose any corrected resends (agent decision).

## Settled for Luna
- Deferred, no code (MED): an admin hard-deleting a zeroed credit row through the direct API can make a past statement pass the drift check. No app screen does this; a follow-up will revoke direct DELETE on prepay_credits.
