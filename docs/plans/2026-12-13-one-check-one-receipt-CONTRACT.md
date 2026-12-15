# Behavior contract: one check, one receipt (issue #3559 item 1)

## Round 3 on 61522b73fc (Mason, 2026-12-14)

Sol found that a lost reply and changed invoice balances can produce a different retry key. Mason replaced the browser retry design and the check-only restriction below.

- Keep the same roles, customer lock, replay order and logs. Checks match only checks as before. Non-check payments match active non-check payments (including legacy rows) for that customer and total cents by reference alone, ignoring case and surrounding whitespace. Blank references never match. Prepay batches remain checks.
- A same-key retry returns the saved receipt. A new key for the same referenced payment must warn before writes or stale-invoice checks, even across ACH and wire. Record Anyway confirms the exact request and matches. Both payment forms return the database's effective day with the token, even across Chicago midnight. Remove tab storage for these payments.
- Prove refusal without writes, confirmation, replay, different amounts, blank references and separation in both directions in the local rollback chain. Exercise both forms with a server day different from the earlier receipt and browser day. No rewrite of old rows or public signature change. Undo with the paired reverse script.

## 2026-12-14 correction for #3559 item 1

Mason's follow-up replaces the method and token rules in sections 3 and 4 below. Source at `409ceb67c5` is migration `20270427170000`, the three payment forms and their tests. No remote state was checked.

- Only an explicit check counts on either side, including legacy payments. An unknown method gives no evidence of a check. Prepay still uses standalone check batches. Keep the customer lock, existing roles, cent totals, replay order and both log writes.
- The two writers pass the retry key and the request to the private lookup. Fingerprint the actor, writer, key, customer, total, raw numbers, method, effective Chicago payment day, allocations or splits, invoice snapshot, notes, declared total, supplied actor and all ordered matches together using JSONB. A missing key cannot confirm. The token itself stays out of the replay fingerprint.
- With unchanged matches, edit just the invoice snapshot, allocation, key or split and resend the old token. Each must warn again with a different token. Verify the body hashes before and after undo.
- The existing forms reuse the key and request. An omitted day and the same resolved day compare alike because Record Anyway sends that day explicitly. A stale warning must be reviewed again. A successful replay returns the receipt without another log entry.
- One migration after `20270427170000`, no public signature or permission changes. Undo restores its three prior bodies and keeps all history. On a disposable database, run the registered receipt chain and local prover for repeated ACH, both check entry paths, edited requests, replacement matches, retries, both audit counts and undo. Run the three screens' duplicate tests locally.

## Original plan

Status: DRAFT for Taha's go-ahead. No code, migration, commit or push yet. Written 2026-12-13 against `origin/staging` 7ac90f6a77.
Lane note: payment writers are Taha's lane until 2026-12-15; the database part cannot merge before the v0.4.0 release (Mon 2026-12-14) lands.

## 0. Problem and evidence

Same physical check can be recorded twice: once in Record Payment (`allocate_payment`) and once in Prepay Credits (`create_prepay_check_splits`). Reproduced locally today on 7ac90f6a77 (evidence `C:\Claude\crx-sales-fixes\3559\`): customer owing $500.00; check #78251 for $100.01 entered in both screens, in either order and at the same moment, gives two receipts, Payment History $200.02, $399.99 open plus $100.01 spendable prepay, no warning.

Controls that must stay as they are: same-screen repeat warns (even with a leading "#"); "Record Anyway" saves; two different checks of the same amount both save; one check split $60.00 + $40.01 saves; a lost-reply retry with the unchanged request keeps one receipt.

## 1. Business decisions (Mason, 2026-12-13, settled; not to be re-asked)

- D1. Warn and block when the SAME customer already has a receipt with the same normalized check number AND the same total amount, in either screen, including two saves at the same moment (enforced in the database, atomically). No warning across different customers or partner farms. A blank reference never warns (unchanged).
- D2. "Record Anyway" is allowed for anyone who can record payments (admin and office, and sales reps where the payment screen already lets them), and every override is written to the activity log.
- Recorded direction: a shared check-number warning, not a globally unique check number. One check paying several partners stays allowed (Taha/Mason 2026-11-25, `docs/manual/decision-log.d/2026-11-25-taha-review-one-check-several-partners.md`: today each partner gets its own deposit entry on its own account; that keeps working because the match is per customer).

## 2. Facts (read at 7ac90f6a77) and where they came from

F1. `src/lib/paymentDuplicate.ts:32-60` looks only in `allocation_sets` (same customer, `total_payment_cents`, `is_active`), matching `reference_number` or `check_number` after normalizing (NFC, strip everything not a letter or digit, lowercase). Header :1-8 admits two simultaneous saves both pass. It is called from `PaymentAllocation.tsx:601` (wanted = `checkNumber || reference`) and `InvoiceDetail.tsx:1843` (reference only). `PrepaymentManagerPanel.tsx:508` calls `create_prepay_check_splits` with no lookup.
F2. `allocate_payment` newest definition: `20270408100000_allocate_payment_auth_before_replay.sql:52` (11 arguments, last `p_expected_open_invoices jsonb`). No later migration redefines it (searched all of `supabase/migrations/` for `CREATE ... FUNCTION allocate_payment`; `20270420190000` only says it does not re-emit it; `20270424020000` mentions it in a comment). Roles allowed: active admin, sales_rep, office. Order inside: actor and role check, idempotency claim/replay (`IDEMPOTENCY_ARGUMENT_MISMATCH` when args differ, replays the saved result when equal), then positive-amount check, date checks, stale-invoice-list lock, then `INSERT INTO allocation_sets` (~:263). The idempotency fingerprint is a fixed `jsonb_build_object` of the arguments (not including `p_expected_open_invoices`). Precedent for adding an argument: `20270317170000_allocate_payment_stale_invoice_list.sql:55` dropped the 10-argument function and created the 11-argument one, re-granting `authenticated, service_role`.
F3. `create_prepay_check_splits` is a wrapper (`20261016060000_bind_money_replay_receipts_batch1.sql:646-691`, 6 arguments, key required, fingerprint of actor, customer, reference, splits, expected total) around `_create_prepay_check_splits_replay_impl_20261015` (`20270405130000_m8_office_role.sql:3629-3755`). The wrapper records the receipt; the inner function checks the role (active admin or office only), replays by key, validates, then inserts one `prepay_credits` row per split with `source_type='check'`, `reference_number = source_reference = <check number>`, `allocation_set_id` NULL, and writes one `financial_audit_log` row `prepay_credit_created` whose `new_values` has `credit_ids` and `total_cents`. No later definition (searched).
F4. A check partly paying invoices with the rest kept as prepay is ONE `allocation_sets` row whose `total_payment_cents` is the whole check; its leftover is a `prepay_credits` row with `source_type='overpayment'` and `allocation_set_id` set (allocate_payment ~:334). Payment History counts only the allocation set for it (`_payments_received_rows_20270410`, `20270412120000_payments_received_one_list.sql:93-135`): standalone prepay checks are the credits with `source_type='check' AND allocation_set_id IS NULL AND original_amount_cents > 0`, and the splits of one check are one call = one `created_at` + one `source_reference` (+ one audit row), summed.
F5. Voiding a payment sets `allocation_sets.is_active=false` (`20270301180000_m9_refunds_and_returned_checks.sql:697`). A bounced check is a row in `money_reversals` (`kind='returned_check'`, exactly one of `allocation_set_id` / `prepay_credit_id`, one return per payment and one per credit, unique indexes :197-200); the allocation set stays `is_active`. Prepay credits have no active flag. `record_returned_check` is admin-only.
F6. Indexes exist on `allocation_sets(customer_id)` and `prepay_credits(customer_id)`; both tables have RLS; reads for the screens are as the signed-in user, the RPCs are `SECURITY DEFINER`.
F7. Decision log: one check can pay several partners; staff enter it as a separate deposit per partner (same check number, different customer). Unaffected because the match is per customer.

Not verified / not run: nothing was checked against production data (the Supabase MCP points at production and was not used). The count of already-duplicated receipts in production is UNKNOWN; the read-only query is in section 7 and must be run by someone allowed to before the build relies on "no rollout cleanup needed". No row is changed by this work.

F8. (Added after the Astra challenge, read from code.) Receipts are readable by admin and sales reps: `allocation_sets_select` and `prepay_credits_select` use `is_admin() OR is_sales_rep()` (`20260213100000_phase2_billing_architecture.sql:300,331`; later policy changes not re-read). Direct writes to `allocation_sets` are revoked (`20261022040000`): only RPCs write payments. The retry-key record expires after 24 hours (`idempotency_keys.expires_at DEFAULT now() + interval '24 hours'`, `20260210000000_tier3_idempotency_and_triggers.sql:23`). Returning a prepay check returns the WHOLE batch: `record_returned_check` with a credit id expands to every credit of that creation (`20270301180000_m9...sql` ~:1731-1745). Two different checks for one customer at the same moment both save today (case P21 passes on 7ac90f6a77).
F9. The prepay wrapper checks only "signed in" before the retry-key lookup; the admin/office role check is inside the inner function (`20261016060000...sql:664-684`, `20270405130000...sql:3656-3665`). That ordering is existing behavior and stays; the new duplicate step comes after both.

## 3. Outcome and authority

3.1 Outcome. When someone records a payment or a prepay check whose customer already has an active receipt with the same check number (any of the numbers on it, ignoring punctuation and capitals) and the same whole-check total, the app stops and shows the date and kind of the earlier receipt; they can choose "Record Anyway". The database enforces it for both writers, so two people at the same moment, either screen, either order, cannot both save silently, and "Record Anyway" only applies to the very receipt(s) the person was shown.

3.2 Smallest change. One database migration (new) and three screen call sites. Reuses the existing retry keys, confirm dialog, `activity_feed`, `financial_audit_log`. New things and why the existing path cannot do it:
- `_check_duplicate_receipt_20261213(customer, refs text[], total, token, actor, kind)` shared by both writers (one rule; two copies would drift, which is how the gap arose) and `_normalize_check_ref_20261213(text)`. Both internal: owner postgres, `SET search_path = public, pg_temp`, `REVOKE ALL ... FROM PUBLIC, anon, authenticated`, no grants; postflight proves owner, ACL, search path, one overload.
- One `pg_advisory_xact_lock` per CUSTOMER (key `hashtextextended('crx.receipt_customer:' || customer_id, 0)`), taken by BOTH writers after the retry-key claim and the period check, and before the invoice locks. Per customer, not per check number, because one payment can carry two numbers (check number and reference) and two numbers can never be mapped to one per-number lock (Astra #3). Cost: two saves for the same customer wait for each other for the length of one short transaction; different customers never wait.
- One new last argument on each writer: `p_confirm_duplicate_token text DEFAULT NULL` (the "Record Anyway": it carries the token of the receipts the person was shown, Astra #29/#30).
- No new table, job or timer.

3.3 Files expected to touch (all on the Sol list): new migration `supabase/migrations/<stamp>_one_check_one_receipt.sql` plus its reverse script; `src/pages/PaymentAllocation.tsx`; `src/pages/InvoiceDetail.tsx`; `src/components/prepay/PrepaymentManagerPanel.tsx`; `src/lib/paymentDuplicate.ts` (lookup removed, new message helper); the RPC error list used by `hasRpcCode`; `scripts/smoke/prove-one-check-one-receipt-local.mjs` (added by this planning step); the browser proof; `docs/changelog.d/` record; `.claude/schema-registry.json` only if regen reports a change.

3.4 Who may act. Each writer's existing gate, unchanged: `allocate_payment` active admin, office, sales_rep; `create_prepay_check_splits` active admin, office (sales reps cannot enter prepay checks; a rep's payment entirely to prepay is existing behavior and not touched). "Record Anyway" has no extra gate (D2). The duplicate step runs after the writer's role check, so a caller who may not record learns nothing. The refusal reveals only kind, the earlier receipt's payment date, how many receipts matched and the token. Reps and admins can already read both tables (F8), so this adds no new visibility; whether office can read them was not re-verified and is proven by P17b at build (the refusal is produced only inside the writer, after its own role check).

3.5 The screen sends a locator only. The server derives the actor (`auth.uid()`), every number on the request, the total, and which earlier receipts count. The token only waives the refusal for exactly the receipts it names; it never changes what is saved.

## 4. Rules and failure behavior

4.1 What is a match (all within the same customer).
- A request's numbers = the set of non-blank normalized values of its check number and reference (payment) or its reference (prepay). Normalize in SQL: `lower(regexp_replace(normalize(x, NFC) COLLATE "und-x-icu", '[^[:alnum:]]', '', 'g') COLLATE "und-x-icu")` (strip first, then lowercase: the same order as the TypeScript rule); blank set = never matches, no refusal, still takes the customer lock. SQL and the old TypeScript rule are proven equal for accents, composed/decomposed forms, non-Latin digits and capitals by case P23 (to be written with PR A; the TypeScript lookup is retired so there is one rule). This is symmetric: two receipts match when their number sets share at least one value, whichever field each came from (Astra #2). This deliberately differs from today's "first truthy raw value" on Record Payment (Astra #8): it is intended to be a superset of today's warnings; that is proven, not assumed, by P23 (round 2 #20: contextual casing such as Greek final sigma must be tested under the real database locale; until P23 passes the superset claim is not made).
- An earlier receipt is one of exactly the things Payment History lists as a receipt, nothing else (so the two never disagree): (a) an active `allocation_sets` payment (`is_active`, `entity_type='payment'`) with total `COALESCE(total_payment_cents, total_allocated_cents)` (older rows can have only the second, Payment History's own fallback); (b) a standalone prepay check batch, built exactly like Payment History: credits with `source_type='check'`, `allocation_set_id IS NULL`, `original_amount_cents > 0`, grouped by customer + `created_at` + `source_reference` + the creation audit row id; the batch total is the sum of all its buckets' current `original_amount_cents`, computed over the whole batch BEFORE number filtering (Astra #1, #4); the batch's numbers are the union of its buckets' `reference_number` and `source_reference`; (c) a live row in the legacy `payments` table (`deleted_at IS NULL`, amount x 100), which Payment History also lists (comment says none live; section 7 counts them).
- Not a match: voided payments; a payment or batch with a returned-check reversal (a batch counts as returned if any bucket is: the RPC returns the whole batch, F8); other customers; a different total; blank numbers; overpayment and opening-balance credits (never `source_type='check'` standalone, so a leftover is never counted as a second check, Astra #14); credits without `source_type='check'` (Payment History does not list them either, Astra #12); spent credits still match (the check is real).
- "Same total" = the whole check as Payment History shows it (current amounts; a later correction of a bucket changes what the receipt is, Astra #5 follows Payment History; not a business choice).
- Several matches: the refusal reports the newest by payment date, then payments before prepay checks, then id, plus the count (Astra #9).
- Method does not matter.

4.2 The confirmation token. The refusal's DETAIL (JSON) holds `kind`, `payment_date`, `match_count` and `matches` (up to the 5 newest: kind, payment date, the matched number, the number Payment History shows for that receipt, total) and `match_token` = md5 of the actor id, customer id, writer name and, for every matching receipt, its id, payment date, total, shown number and matched number (prepay batch id = creation audit row id, else smallest credit id; legacy payment id). The dialog lists up to 5 matches and the total count; the token covers every current match, including those counted but not listed (a change to any of them changes the token) (round 2 #4); a changed date or total changes the token (round 2 #15). The server accepts "Record Anyway" only if the token sent equals the token of the receipts that match NOW; otherwise it refuses again with a fresh DETAIL so the person reviews the new match (a voided, replaced or edited receipt can never be overridden unseen, Astra #29). Honest limit (round 2 #3): the token proves the set of receipts did not change since a warning was issued to this same actor and writer; it cannot prove the person read it. It is not bound to the retry key.. If no receipt matches, the token is ignored and nothing is logged.

4.3 Order inside each writer. (1) signed in and role (prepay: the inner function's existing role check, F9); (2) retry-key claim or replay, unchanged: an unchanged retry returns the saved receipt (no duplicate test), a changed request is the existing mismatch error (`IDEMPOTENCY_ARGUMENT_MISMATCH` for payments; `IDEMPOTENCY_INTENT_MISMATCH` for prepay, Astra #27); (3) the total is known and validated: payment = `p_total_cents` and the date/period checks (known up front); prepay = the split total derived and validated against `p_expected_total_cents` (inner function ~3668-3687); (4) the customer lock, then immediately the duplicate lookup as its own statement after the lock (so it sees the first writer's commit, round 2 #10), then, only if not refused, the stale-invoice-list validation and invoice row locks, then the inserts. Precedence is fixed: a duplicate is reported BEFORE a stale-list refusal (round 2 #2); (5) lookup: no match = continue; match with the right token = continue and log; otherwise `RAISE EXCEPTION 'DUPLICATE_CHECK_RECEIPT: ...' USING ERRCODE='P0001', DETAIL=<json>`, rolling back everything including the retry-key claim so the same key is reused for Record Anyway.
Retry-key races (round 2 #1, disproved): the prepay path takes `pg_advisory_xact_lock(crx:idempotency:<key>)` in `check_idempotency_intent` (`20260803010917...sql:79,253`) and the payment path claims the key with an atomic INSERT, so a concurrent identical retry waits there, before the customer lock, and then replays; P4f proves it with the first request held open. Lock safety (Astra #26, round 2 #19): over the API each request is one writer call in one transaction; the new lock is taken only by these two functions and no other money operation waits on it, so no cycle exists for single-call transactions. Multi-call transactions (my test P24) are not an app path and the unconditional no-cycle claim is not made for them. Different checks of the same customer wait briefly for each other (declared trade-off; P21 proves they both still save).

4.4 Signature and rollout (database first, Astra #42).
- Each writer is replaced the way `20270317170000` did (DROP old signature, CREATE new, re-apply owner and `authenticated, service_role` grants); the prepay inner function likewise but with NO grants to anyone (as today: `REVOKE ALL ... FROM PUBLIC, anon, authenticated, service_role`, `20261016060000...sql:644`; round 2 #8); the postflight pins each of the three functions' owner, ACL and search path separately; exactly one overload each.
- The token is NOT in either idempotency fingerprint (a lost-reply retry across the deploy must replay, and the token does not change what is saved).
- Preflight pins the current md5/ACL/owner/search path of the three functions it replaces and aborts if anything landed in between; the migration ends with `NOTIFY pgrst, 'reload schema'` and a postflight; verification after apply = real named-argument RPC calls through the API, not just catalog reads.
- Old app + new DB: old callers send no token, so a real duplicate is refused with a plain message to reload; other saves work. Accepted window (the alternative leaves the hole open for stale tabs). One release: PR A and PR B ship together; for the short window before screens deploy two effects are accepted: old screens give a genuine duplicate no Record Anyway, and their refusals are reported to Sentry as errors (Luna r1 MED1/LOW2).
- New app + old DB must never happen: PR B (screens) merges only after PR A is applied and verified. Rollback order (round 2 #9): revert PR B first and leave the new database signatures IN PLACE (they work for old callers because the token defaults to NULL); run the reverse script only after every open tab has refreshed (service-worker update, next working day), because a tab loaded before the revert still sends the token argument and would fail against the old signature. If the reverse script must run sooner, do it outside working hours and tell office to reload. Then the reverse script (drops the new overloads, re-creates the previous bodies from `20270408100000` / `20261016060000` / `20270405130000`, proof that the old overload set is restored). Override log rows written by the new code stay readable (they are ordinary rows).
- A transaction already running on the old function when the migration applies finishes under the old rule; that single-transaction window is accepted.
- Delivery split: PR A (database only; after v0.4.0 is live, with Taha's go-ahead; owner of the apply: Claude, through the apply gate) then PR B (screens). The issue item stays open until both are live and the browser proof passes.

4.5 Screens (PR B).
- Remove the pre-save `findDuplicatePayment` read from Record Payment and Invoice Detail (one rule, in the database).
- The existing client-side warnings (old date, later invoices, entirely-prepay) stay and run BEFORE the first send, once. The duplicate dialog is the only server-driven stage; after "Record Anyway" there is no further stage. If the token is stale the server refuses again and the dialog shows the new match once more; "Record Anyway" is disabled while a request is in flight (no double submit) (Astra #37).
- "Record Anyway" resends the SAME retry key and the SAME frozen arguments (customer, amounts, ref, and the payment date as first sent) plus the token. The frozen request is cleared on Cancel, edit, modal close or customer change; a response that arrives for a request that is no longer the current attempt is ignored (existing attempt counter on Invoice Detail; the other two get the same) (Astra #31, #36). Midnight (round 2 #5): Record Payment sends no date when the person did not pick one (the server then uses the business date of each transaction). So the Record Anyway resend sends an EXPLICIT payment date equal to the business date at the first attempt; if that date is now before today the existing old-date warning rules are not re-run (the person already confirmed that attempt). A replay of an earlier unresolved omitted-date request is untouched. Prepay has no date argument; a confirmation crossing Oct 1 midnight is booked under the season of the real save time, accepted.
- Prepay Credits gets the same dialog (title "Possible Duplicate Payment", button "Record Anyway"). Its handler must read the RPC error code/DETAIL BEFORE wrapping it in `new Error(error.message)` and keep the retry-key binding (Astra #33).
- Stale-click protection (round 2 #6): the attempt identity is checked after every awaited step (including the sign-in lookup before the RPC) and immediately before dispatch; once dispatched, the unresolved-save protection stays until that attempt is reconciled; an obsolete completion never clears another attempt's key, loading state or form.
- Outcome plumbing (round 2 #7, #13): a duplicate refusal is a typed outcome handled as a definite rejection by `runCriticalAction` (no success text, no close, no refresh, no key reset, no error report); P20 proves each effect. On a committed override, a failing client-side activity write must still show success and keep the transactional override row exactly once (P32).
- The dialog names the number that matched and, when Payment History shows a different number for that receipt (it prefers the check number), says so (round 2 #12).
- A new helper builds the warning from the server DETAIL and the number the person typed; `duplicatePaymentMessage` is not reused as is (Astra #34).
- A refused duplicate is a definite rejection of THIS attempt: form stays open, amounts intact, retry key kept, no success message, no refresh, not sent to Sentry. An earlier unresolved attempt with the same key replays before the duplicate step, so a refusal cannot hide an earlier commit; the existing unresolved-save logic (`saveUnresolvedRef`) is unchanged (Astra #35). Malformed/missing DETAIL falls back to a plain message with "Record Anyway" hidden.
- Retry after the 24-hour key expiry (Astra #28): treated as a new save; a numbered check is warned (safe direction); a blank reference was never protected (unchanged).
- Waiting: the old 15-second browser lookup limit disappears with the lookup; the writer's wait is one short transaction and the existing request timeouts apply; commit-then-lost-reply is covered by the same-key replay (P4e) (Astra #32).

4.6 Timing. Two people/tabs at once, same customer, either screen: second waits for the first to commit or roll back, then is refused (or proceeds if the first rolled back). Different customers: no wait.

4.7 Undo and history. Void or return: the receipt stops matching, so re-entering is not warned. A refused duplicate leaves no row. Existing duplicates already in the data are untouched (forward-looking only); who reviews and corrects them is a business decision (section 6, D3).

4.8 Activity log (D2). On an accepted override (a match existed and the token was right), in the same transaction (so a failed log rolls the save back and a replay cannot write it twice): one `activity_feed` row (`event_type='duplicate_check_recorded_anyway'`, `performed_by` the actor, `customer_id`, `related_entity_type` `allocation_set` or `prepay_credit`, `related_entity_id` the new payment id or, for prepay, the smallest new credit id with the bucket count in the description, description generic since v0.5.0 apply review 5 (`20270429120000`): it says a receipt was recorded again on purpose and names no number, amount, kind, date or customer detail of either receipt, because sales reps can read the feed; the match details stay only in the admin-only `financial_audit_log` row below), and the writer's own `financial_audit_log` row gains `new_values.duplicate_check_override = true` and `new_values.matched_receipts = [{kind, id, payment_date, total_cents}]` (prepay's row already holds all `credit_ids`). No new `operation_type`. The prepay screen's own separate client-side activity write is unchanged. Who may read `activity_feed` was not re-verified: build-time proof P25. A failure of either log write rolls the whole save back (never caught and ignored); P33 forces each log failure for both writers and asserts nothing changed and a same-key retry then succeeds.

4.9 Readers. Nothing already saved is changed; Payment History, Month-End and statements read the same rows.

4.10 Quantities. Whole cents, bigint compare, no rounding.

## 5. Proof cases (expected results come from the rules above)

Runner: `node scripts/smoke/prove-one-check-one-receipt-local.mjs` against this checkout's local test copy (invented farms only), plus the browser proof copy at `C:\Claude\crx-sales-fixes\scripts\browser.mjs`. RED = fails on today's code; CONTROL = passes before and after. Run result on 7ac90f6a77: 27 cases, 11 pass (all CONTROL), 16 fail (all RED) (`C:\Claude\crx-sales-fixes\3559\sql-proof-run2.txt`).

| # | When ... then ... | Today |
|---|---|---|
| P1 | payment, then same check in Prepay: refused, nothing written | RED |
| P2 | prepay, then same check in Record Payment: refused | RED |
| P3a/P3b | simultaneous, payment vs prepay and payment vs payment (different-looking number "#78251"): second waits (>2 s) then refused; one receipt | RED |
| P4a/b/c | refused, then same key + token saves (office payment, admin prepay, sales rep payment); override rows in activity log and audit log | RED |
| P4d | a token that names nothing reviewed does not override | RED (reaches the argument-missing error today) |
| P4e | lost reply after Record Anyway: unchanged retry keeps one receipt and one override log | RED |
| P5 | token with no earlier receipt: saves, no log | RED (argument missing) |
| P6 / P7 | unchanged retry replays; changed request gives the writer's own mismatch code (payment `IDEMPOTENCY_ARGUMENT_MISMATCH`, prepay `IDEMPOTENCY_INTENT_MISMATCH`) | CONTROL |
| P8-P11 | different number; different amount; different customer; blank twice: all save | CONTROL |
| P12 | "#78251", " 78251 ", "78-251" match | RED |
| P13 | split $60.00 + $40.01 then $100.01 payment: refused | RED |
| P14 | check pays $60.00 of an invoice + $40.01 prepay, then Prepay $100.01: refused | RED |
| P15a/b | voided payment; returned payment and returned prepay check: re-entry saves | CONTROL |
| P16 / P16b | one overload each; both end with `p_confirm_duplicate_token text DEFAULT NULL::text` | CONTROL / RED |
| P17 | sales rep on prepay: role refusal, no duplicate information | CONTROL |
| P21 | two different checks, one customer, at once: both save | CONTROL |
| P22 | check number 123 + reference 456 vs a receipt with only 456 / only 123, either order, either screen | RED |
| P24 | two separate $100.00 prepay checks in one transaction: third $100.00 refused, $200.00 saves | RED |
| To write with PR A | P17b office/rep disclosure through the real API; P23 SQL-vs-TypeScript normalization (accents, composed/decomposed, non-Latin digits); P25 activity log readers and exactly-one override row after replay; P26 legacy `payments` row, null `total_payment_cents`, missing audit membership; P27 partly/fully returned and spent batches; P28 confirmation after the matched receipt is voided and replaced (refused again); P29 prepay vs prepay and rollback of the first; P30 grants/owner/search path of all five functions equal the old ones and new helpers have no grants; P31 old and new app against old and new DB | build |
| Added after round 2 (to write with PR A/B) | P4f overlapping identical retry (first held open, also when the first rolls back) replays and never warns; P11b duplicate AND stale invoice list together gives the duplicate warning, and a stale list alone still gives the stale refusal; P21b two competing invoice snapshots keep the stale refusal with no false duplicate; P32 prepay override with failing client activity write; P33 forced log-write failure; P34 tab loaded before rollback submits after it; E15 receipt date edited while the dialog is open (renewed warning); E16 missing / multiple / partial audit membership; E17 null-total payment with a linked overpayment credit; E18 real whole-batch return storage and historical partial returns; E19 multi-customer transactions; E20 contextual casing under the real locale; E21 payment overpayment crossing the Oct 1 season boundary (the credit's season follows the confirmation time; documented, not frozen); E22 P24 must be rebuilt at build with a direct fixture (two historical batches, same timestamp/reference/total, distinct audit ids) because under the new rule the second call of my P24 is refused. | build |
| P18 | Browser, three orders (payment then prepay; prepay then payment; both tabs at the barrier): the second save shows "Possible Duplicate Payment"; nothing written until "Record Anyway"; at the barrier exactly one tab saves | RED |
| P19 | Browser controls: same-screen repeat warns with "#"; Record Anyway saves; distinct checks save; split saves; lost-reply retry keeps one allocation | CONTROL |
| P20 | Browser screen behavior: cancel, edit, reopen, navigate away, late response, no double click; form and amounts intact on refusal | build |

## 6. Business decisions

All settled by Mason; none open.
- D1, D2: see section 1.
- D3 (Mason, 2026-12-13): checks already recorded twice in the past are left alone; the fix is forward-only. No production cleanup step and no review list is part of this change. Nothing here rewrites, voids or corrects a past receipt.

## 7. Optional read-only counts (NOT required for this change since D3; kept only as a way to size the proof fixtures)

Counts only, nothing changed: (1) customers with two or more receipts sharing a normalized number and total across payments, standalone prepay batches and legacy `payments`; (2) active payments with null `total_payment_cents`; (3) check-method prepay credits without `source_type='check'`; (4) standalone check credits with no creation audit row or more than one; (5) payments carrying two different numbers; (6) partly returned batches; (7) live legacy `payments` rows; (8) the busiest customer's receipt count (for lookup speed). Acceptance: results are recorded in the PR; non-zero results change what the proof must cover, not the rule.

## 8. Astra challenge and settlement

Run: `gpt-6.3-astra`, effort high, read-only, one packet (`C:\Claude\crx-sales-fixes\astra\3559\packet-round1.txt`), full output `astra-out.txt` (2,704 lines, ends `FINDINGS 43`, quotes packet contents so it saw them). 43 findings: 7 BLOCKER. Settled here; a second targeted Astra check is recommended before building, on the changed parts only (customer lock, symmetric number sets, token, receipt definition).

| # | Class | Settlement |
|---|---|---|
| 1 | DEFECT BLOCKER | Fixed: batch grouping now includes the creation audit row id (4.1); P24. |
| 2 | DEFECT BLOCKER | Fixed: number SETS compared symmetrically (4.1); P22. |
| 3 | DEFECT BLOCKER | Fixed: one lock per customer, both writers (3.2, 4.3); P3a/P3b. |
| 4 | DEFECT HIGH | Fixed: batch total over the whole batch before filtering (4.1). |
| 5 | DECISION | Relabelled: follows Payment History's current amounts; not a business choice. |
| 6 | MISSING-EVIDENCE | Accepted: P23 required before merge; TypeScript lookup retired so only SQL rule exists. |
| 7 | DECISION MED | Declined: blank-after-normalizing keeps D1 (never warns). Follow-up noted: Prepay accepts "#" as a check number. |
| 8 | DEFECT MED | Fixed wording: new rule is a superset (4.1). |
| 9 | DECISION MED | Fixed: deterministic winner plus count (4.1). |
| 10 | DEFECT HIGH | Fixed: legacy `payments` included (4.1c); count in section 7. |
| 11 | DEFECT HIGH | Fixed: `COALESCE(total_payment_cents, total_allocated_cents)` (4.1a); P26. |
| 12 | DEFECT HIGH | Declined: Payment History lists only `source_type='check'`; a row without it is not a receipt there either; counted in section 7 (3). |
| 13 | MISSING-EVIDENCE | Accepted as pre-merge read-only counts (section 7 (4)); grouping copies Payment History, so no new ambiguity. |
| 14 | MISSING-EVIDENCE | Disproved by rule: only `source_type='check' AND allocation_set_id IS NULL` credits count as standalone checks, so an old overpayment can never be a second check (4.1). |
| 15 | MISSING-EVIDENCE | Accepted: section 7 now lists eight counts and acceptance. Not run (no production access). |
| 16 | DECISION HIGH | Settled by Mason as D3: leave past duplicates, forward-only (section 6). |
| 17 | DEFECT BLOCKER | Disproved as a new risk, noted as existing: wrapper checks sign-in only before the retry lookup (F9); the NEW duplicate step runs after the inner role check, so no duplicate information precedes authorization; contract wording corrected (4.3, 3.4); P17. |
| 18 | MISSING-EVIDENCE BLOCKER | Evidence added: reps and admins already read both tables (F8); refusal reveals kind/date/count only after the writer's role check; office readability proven by P17b at build. |
| 19 | DEFECT HIGH | Declined: the refusal carries nothing a rep cannot already read (F8); stale-list/eligibility order is unchanged and fixed at one point (4.3). |
| 20 | MISSING-EVIDENCE | Out of scope: existing permission of a rep's all-prepay payment is not changed (3.4); noted as follow-up to check. |
| 21 | MISSING-EVIDENCE | Evidence: payment writes only through `allocate_payment` (direct writes revoked, F8; src has no insert); the prepay_credits direct-write grant was not re-read and is a build postflight item (P30 lists all writers of `source_type='check'`). |
| 22 | MISSING-EVIDENCE | Fixed: helper permissions and postflight specified (3.2); P30. |
| 23 | DEFECT BLOCKER | Fixed: single insertion point after the lock, before invoice locks and writes (4.3). |
| 24 | DEFECT HIGH | NOT REPRODUCED: P21 passes today (two different checks, one customer, concurrent: both save). Kept as control behind the new lock. |
| 25 | DEFECT HIGH | Fixed wording: promise limited to the new lock; same-customer saves wait briefly (3.2). |
| 26 | MISSING-EVIDENCE | Argued in 4.3 (lock taken first, only by the two writers; nothing waits on it); P3/P21/P29 exercise it. |
| 27 | DEFECT HIGH | Confirmed and fixed: prepay uses `IDEMPOTENCY_INTENT_MISMATCH`; P7 now asserts each code. |
| 28 | DEFECT HIGH | Documented (4.5): key expiry 24 h, safe direction. |
| 29 | DEFECT HIGH | Fixed: token binds Record Anyway to the reviewed receipts (4.2); P4d, P28. |
| 30 | DECISION HIGH | Fixed by 4.2: the server requires the token from a prior refusal. |
| 31 | DEFECT HIGH | Fixed: date frozen from the first send; Oct 1 edge accepted (4.5). |
| 32 | MISSING-EVIDENCE | Accepted: P4e (commit then lost reply) and P20 cover it; other timeout cases at build. |
| 33 | DEFECT BLOCKER | Fixed: prepay handler reads error before wrapping (4.5); P18. |
| 34 | DEFECT HIGH | Fixed: new message helper from DETAIL (4.5). |
| 35 | DEFECT HIGH | Disproved: same-key retry replays before the duplicate step (4.3, 4.5); P6. |
| 36 | DEFECT HIGH | Fixed: frozen request, stale responses ignored, cleared on cancel/edit (4.5); P20. |
| 37 | DEFECT HIGH | Fixed: warning sequence defined (4.5). |
| 38 | MISSING-EVIDENCE | Accepted: list of screen checks is P20; the helper files are read at build. |
| 39 | DECISION HIGH | Disproved by code: a return covers the whole batch, so a batch is returned or not (F8); P27. |
| 40 | DEFECT HIGH | Fixed: prepay batch id = creation audit row id; override log uses smallest credit id plus bucket count (4.8). |
| 41 | MISSING-EVIDENCE | Fixed by design: override log is written in the same transaction, replay cannot repeat it; readers via P25. |
| 42 | MISSING-EVIDENCE | Fixed: rollout and rollback in 4.4. |
| 43 | SUGGESTION | Adopted: one customer-level lock and one receipt lookup (3.2, 4.1). Declined: nothing else. |

### Round 2 (one targeted re-check, allowed once)

Run: same model and effort, packet `packet-round2.txt` (contract plus only the sources the changes rely on), output `astra-recheck-out.txt` (ends `FINDINGS 22`, anchored: it quotes packet line numbers). 22 findings: 1 BLOCKER, 8 HIGH, 6 MED to fix, 7 EDGE. No further Astra loop (as instructed).

| # | Class / sev | Settlement |
|---|---|---|
| 1 | MISSING-EVIDENCE BLOCKER | Disproved with code: prepay takes an advisory lock on the retry key (`20260803010917...sql:79,253`), payment claims it by atomic INSERT (`allocate_payment:107-123`); identical overlapping retries wait there before the customer lock and then replay. Proof P4f added (4.3). |
| 2 | DEFECT HIGH | Fixed: exact insertion point per writer and fixed precedence, duplicate before stale list (4.3). |
| 3 | DEFECT HIGH | Fixed by narrowing the claim and binding to actor, customer, writer and receipt facts (4.2). Server cannot prove reading; stated. |
| 4 | DEFECT HIGH | Fixed: dialog lists every match (up to 5 then count), token covers exactly those (4.2). |
| 5 | DEFECT HIGH | Fixed: Record Anyway resend carries an explicit date from the first attempt (4.5). |
| 6 | DEFECT HIGH | Fixed: attempt check after every await and before dispatch (4.5). |
| 7 | MISSING-EVIDENCE HIGH | Fixed: typed duplicate outcome through `runCriticalAction`; P20 proves effects individually (4.5). Helper source still to read at build. |
| 8 | MISSING-EVIDENCE HIGH | Fixed with evidence: inner function has no grants today (`20261016060000:644`); stays that way; separate postflight (4.4). |
| 9 | DEFECT HIGH | Fixed: revert screens, keep new signatures, run reverse script only after tabs refresh (4.4); P34. |
| 10 | MISSING-EVIDENCE MED | Fixed: lookup is its own statement after the lock (4.3). |
| 11 | DEFECT MED | Fixed: P21 stays (independent saves, no stale list); P21b added for competing snapshots. |
| 12 | DEFECT MED | Fixed: dialog names matched number and the Payment History number (4.5). |
| 13 | MISSING-EVIDENCE MED | Fixed: P32 (4.5). |
| 14 | MISSING-EVIDENCE MED | Fixed: P33 (4.8). |
| 15-22 | EDGE | Named proof cases E15-E22 (section 5); #15 is also covered by the token including date and total; #20 SQL now strips before lowercasing like the TypeScript rule and the superset claim waits for P23; #19 unconditional no-cycle claim removed; #21 documented, season not frozen; #22 my P24 fixture must be rebuilt at build. |

New business DECISION items from round 2: none.

## 9. Settled for Luna (Sol round 1 on the database branch)

Fixed in the migration: the activity insert rule now also refuses the event type `duplicate_check_recorded_anyway` (only the two definer writers write it); the refusal message tells a stale tab to reload and use Record Anyway; the token also covers each match's shown and matched number; Prepay Credits checks the closed month before the duplicate lookup.

- Token not keyed or secret (MED): authorized payment staff may always record a genuine second check; the token only stops a stale or accidental confirmation, and the actor is audited in both logs either way. Not a security boundary, by design.
- Audit membership shape (MED): `create_prepay_check_splits` has always written its creation row with `entity_type 'prepay_credit'` and `entity_id` = the customer (the writer's own `financial_audit_log` insert, unchanged since its first version); overpayment credits carry an `allocation_set_id`, belong to their payment, and are excluded from standalone checks by the `allocation_set_id IS NULL` filter, so no other row shape describes a standalone check. Cases E16 and P36 prove the grouping.
- Direct-SQL proof cases (LOW): the browser proof P18-P20 exercises the real API path and the warning DETAIL end to end.
- Deferred: non-ASCII digits such as circled numbers normalize differently from the browser's earlier rule (rare input); logged as a follow-up, no code in this change.
