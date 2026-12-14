# Quote Page Upgrades PR 3: the right sales rep on the quote (B1): behavior contract

Read at `origin/staging` 7ac90f6a77 (2026-12-13). Master list: `docs/plans/2026-12-07-quote-page-master-list.md` › PR 3. Ledger: `docs/loops/quote-upgrades-ledger.md` cycle 8.

## Established decisions (Mason, 2026-12-10, ledger cycle 8)

1. A sales rep puts only their own name on their own quote. A rep cannot take over a quote that names another rep. A rep who rolled over a booking that names nobody cannot then put their name on it: the blank stays blank, as before this change (rollover is unchanged, Mason 2026-12-13; final Opus review MED).
2. A new quote made by an admin defaults to the customer's assigned sales rep (`customers.assigned_sales_rep`); the admin may change it to any active sales rep or admin, or clear it. Admins are also sales reps.
3. If the customer's assigned rep is inactive or not a sales rep or admin (for example office), the rep is left blank for the admin to pick.
4. Duplicate and template quotes follow the new-quote rule. Rollover keeps the original rep. Existing quotes keep their saved rep (never silently reassigned).
5. The quote PDF "Prepared by" prints the saved rep, else the quote's creator, else nothing (PR 3b).
6. Not here: admins counting as the salesperson on orders, invoices and commissions (#3509).
7. A saved quote keeps its rep when an admin changes its customer; the admin changes the Sales rep box by hand if needed. This replaces the 3a follow-up note that suggested re-defaulting it (Mason 2026-12-13, PR 3b, after Sol rounds 1-2 flagged the re-default as a silent reassignment).
8. An unsaved Sales rep pick is thrown away when the quote's status changes (Decline, Close, Reopen, Revise); the box shows the saved rep again (Mason 2026-12-14, PR 3b, after Sol rounds 5-6).
9. A new quote opened while another quote is open starts a fresh quote screen, so no saved quote's rep or id carries into it; New from an unsaved new quote also opens a blank one (Mason 2026-12-14, PR 3b, after Sol rounds 7-8 and 10).

## Facts (with source)

- `save_quote` = wrapper `public.save_quote` + body `_save_quote_below_cost_impl_20260810`, newest in `20270407100000_booking_confidence_switch_on.sql` (wrapper L1323, body L330). Neither reads nor writes `quotes.salesman_id`: a new quote gets NULL. Body admits only an active `admin` or `sales_rep`; a non-admin must be the quote's `created_by`, except the wrapper's price-only mark (`crx.price_only_quote_save`, another rep's sent/revised quote), where the wrapper compares a snapshot of every quote column but status/totals/row_version/updated_at before and after, so `salesman_id` can never change on that path today.
- One logical save = one `quotes` UPDATE (body comment above the UPDATE); the row-version trigger advances once.
- Idempotency fingerprint = md5 of quote id, payload, sections, actor: a new payload key joins it with no other change.
- Guard trigger `quotes_guard_rep_salesman_20261015` (`20261015200000`, SECURITY INVOKER, reads `auth.uid()`): for an active non-admin sales rep, INSERT allows NULL or self (plus the rollover case); UPDATE allows only NULL -> self; admins and others pass. It does not check that the named person is an active rep.
- Rollover copies the source's rep, and `z_quotes_rollover_rep_20270125` fills it from `_quote_rep_20270125` when that rep is not an active sales rep (`20270323130000`).
- Duplicate: `duplicate_quote` -> `_duplicate_quote_replay_impl_20261015` -> `_duplicate_quote_below_cost_impl_20260810` (body from `20260812115236`, renamed by `20260812115237`): INSERT names no rep -> NULL.
- Template: `create_quote_from_template` -> `_create_quote_from_template_replay_impl_20261015` (newest `20270424000000`): INSERT names no rep -> NULL. It already reads the customer row.
- Readers of `quotes.salesman_id`: `_quote_rep_20270125` (order rep on convert/draw: only an active `sales_rep`, else the creator if a rep and not a rollover, else NULL); `src/lib/myRecords.ts` (Quotes "Mine" filter); `QUOTE_COLUMNS`. QuoteBuilder neither holds nor sends it.
- Production 2026-12-10 (read-only): 0 quotes; profiles 5 admin, 3 sales_rep, no office; customers' assigned rep: 146 none, 7 admin, 1 sales_rep. No backfill.

## 1. Outcome and authority

**Result:** every quote names the right sales rep, set by the server under one rule, and (PR 3b) shown and editable in a "Sales rep" box and printed on the PDF.

**Smallest change (PR 3a, one new migration):**
- New private helper `public._quote_new_rep_20270426(p_actor uuid, p_customer_id uuid) RETURNS uuid` (STABLE, SECURITY INVOKER, `search_path public, pg_temp`, executable by no API role): the actor if the actor is an active `sales_rep`; otherwise the customer's `assigned_sales_rep` when that profile is active with role `sales_rep` or `admin`; otherwise NULL.
- Re-emit `_save_quote_below_cost_impl_20260810` with only these changes: read the row's `salesman_id` in the existing locked read; work out the rep (rules below) before the INSERT/UPDATE; write it in the existing single INSERT and single UPDATE.
- Re-emit `_duplicate_quote_below_cost_impl_20260810` and `_create_quote_from_template_replay_impl_20261015` with one change each: the INSERT names `salesman_id = _quote_new_rep_20270426(actor, customer)`.
- The rollover trigger function `_quote_rollover_rep_20270125` is NOT changed (pinned): keeping an admin named on the source would leave the new season's orders crediting nobody, because `_quote_rep_20270125` ignores admins and never falls back to the creator on a rollover (merge captain's Opus review, 2026-12-13). Mason 2026-12-13: keep today's behavior; admins on rollovers wait for #3509.
- `save_quote` answers `salesman_id` (the rep stored), so the screen shows what the database holds (Astra 2, 7). A change of rep on a saved quote adds a row in the new `quote_rep_changes` log (old rep, new rep, who, when), which only admins and sales reps can read (not `activity_feed`, which Office reads; Sol 2026-12-13) (Mason 2026-12-13).
- Everything else byte for byte (pinned pre/post md5 in a preflight, as `20270424000000` does). Wrappers, idempotency and `search_path` unchanged; the only grant change revokes the direct write of `quotes.salesman_id` (below). Guard trigger kept as the backstop.
- Files: the migration, `docs/changelog.d/` record, `supabase/migrations.d/` record if the pattern needs one, a real-schema prover + reverse script under `scripts/smoke/`, `src/lib/rpcIdempotencyScope.test.ts` if its rename map needs the duplicate body, `docs/reference/rpc-functions.md`.

**Who may set the rep (server, inside `save_quote`), by payload key `salesman_id`:**

| Case | Key absent | Key present |
|---|---|---|
| New quote, actor = sales rep | the rep | NULL or the rep -> the rep; anyone else -> refused `QUOTE_REP_NOT_ALLOWED` |
| New quote, actor = admin | `_quote_new_rep` (customer's assigned rep if active rep/admin, else NULL) | NULL, or an active `sales_rep`/`admin` -> that value; anyone else -> refused `QUOTE_REP_NOT_ELIGIBLE` |
| Existing quote, any actor | unchanged | equal to the saved rep -> unchanged (never re-checked, so a quote whose rep has since left still saves) |
| Existing quote, admin, new value | – | NULL or an active `sales_rep`/`admin` -> written; else `QUOTE_REP_NOT_ELIGIBLE` |
| Existing quote, the creator rep, new value | – | only saved NULL -> the rep; anything else `QUOTE_REP_NOT_ALLOWED` |
| Price-only path (another rep's sent/revised quote) | unchanged | any change -> `QUOTE_REP_NOT_ALLOWED` (and the wrapper snapshot check still refuses) |

- The value sent is only a locator; the server checks role and active status itself, under the save's lock order. The actor comes from `auth.uid()` (existing `ACTOR_MISMATCH` check).
- A malformed key (not a uuid string or null) is refused as invalid input before anything is written.
- The screen (3b) may offer less: the box is disabled for reps.

## 2. State and failure

- **Rules that always hold:** a stored `salesman_id` was either set by the rule above, by rollover, or was there before this migration. One save still makes exactly one quote UPDATE. A refused save changes nothing (one transaction).
- **Existing rows:** none change. Old quotes with NULL keep NULL until an admin, or the creating rep naming themself, changes it.
- **Already-deployed screen during rollout:** it never sends the key, so saves of existing quotes keep the rep; new quotes, duplicates and template quotes now get the default rep. That is Mason's rule, not a regression.
- **Orders (code unchanged, `_quote_rep_20270125`):** an order takes the quote's rep if an active sales rep, else the quote's creator if an active sales rep and not a rollover, else nobody. So an admin's new quote for a customer assigned to an active rep now credits that rep (before: nobody), and a quote naming an admin credits its rep creator, or nobody, until #3509 settles admins on orders (an earlier draft made that "nobody"; dropped 2026-12-13 as an unrequested change to who gets order credit). Orders already made never change; later draws from a booking whose rep changed go to the new rep (Mason 2026-12-13). Ship 3a and 3b in the same release so an admin can see and change the default before it reaches orders (Astra 4).
- **Visibility side effect:** a quote naming rep X appears in X's Quotes "Mine" filter (`isMyRecord`). Editing rights do not change: a draft stays editable by its creator and admins only; any rep may still change prices on a sent booking.
- **Stale screen:** a rep change is checked after the existing stale-write check, so a stale screen gets `QUOTE_STALE_WRITE` (reload) first.
- **Timing:** retry with the same idempotency key returns the first answer while the quote is still at the version that save left; after another save it is `QUOTE_STALE_WRITE` (reload), as today (Astra 21). A changed rep under the same key is `IDEMPOTENCY_PAYLOAD_CONFLICT`. Two editors: the existing `row_version_expected` check refuses the stale one. The rep's eligibility is read in the same transaction as the write; a rep deactivated mid-save is a race we accept (same as every other role check here).
- **Undo/history:** a change of rep on a saved quote adds one `quote_rep_changes` row (old rep, new rep, who, when). The rollback script (one transaction) restores the three staging bodies and drops the three helpers and that log (its rows are lost); reps written meanwhile stay.

## 3. Delivery

- PR 3a: database only (no `src/` callers of new behavior), so it lands before the screen. Waits for: v0.4.0 applied (Taha 12-12 hold on staging DB merges), Taha's Approve (quote lane), Sol.
- PR 3b: the box, unsaved-change tracking, payload key, PDF "Prepared by", picker of active reps + admins. Starts after 3a merges. Settled for 3b (Astra 8, 9, 12, 15, 18, 19, 23):
  - The key is sent only when the user changed the box (UUID or null); an untouched box omits it, so the server default or the saved rep wins. After a save the screen takes `salesman_id` from the answer; a missing `salesman_id` in the answer (older database) means reload, never "saved".
  - A saved rep who is inactive or no longer eligible shows as the current value (named, marked inactive) and is not offered for new picks; it is never turned into a blank by loading.
  - A never-saved quote re-defaults when its customer changes (unless the admin picked someone); a saved quote never re-defaults.
  - "Prepared by" shows next to the box (saved rep, else creator, else nothing) and the PDF uses the same rule on preview, download and email; trace sent-version downloads before building.

## 4. Proof cases (real-schema Docker prover, never production)

1. Admin new quote, customer assigned to an active rep, key absent -> rep = that rep. Assigned to an active admin -> that admin. Assigned to an inactive rep / an office user / none -> NULL.
2. Admin new quote, key = another active rep -> stored; key = an admin -> stored; key = null -> NULL; key = inactive or office person -> `QUOTE_REP_NOT_ELIGIBLE`, no quote created.
3. Rep new quote, key absent or null or self -> self; key = another rep -> `QUOTE_REP_NOT_ALLOWED`.
4. Existing quote, key absent -> unchanged (incl. a quote whose saved rep is now inactive). Key equal -> unchanged and saves.
5. Admin changes rep -> written; admin clears -> NULL; admin names inactive -> refused, nothing changed (row_version same).
6. Creator rep: saved NULL -> self allowed; self -> NULL refused; X -> self refused.
7. Price-only: rep B saves rep A's sent quote with prices changed and key equal -> saved; key changed -> refused.
8. Retry with the same key and payload -> same answer, one quote; same key, different rep -> `IDEMPOTENCY_PAYLOAD_CONFLICT`.
9. One save = row_version +1 (unchanged invariant).
10. Duplicate by admin -> customer's assigned rep (not the source's); by rep -> self. Template by admin -> customer's assigned rep; by rep -> self.
11. Rollover is unchanged: it keeps an active sales rep named on the source; an admin named there is replaced by the source's order rep, and orders from the rolled-over quote still credit that rep (13).
12. The save answers `salesman_id`; each change of rep on a saved quote adds one `quote_rep_changes` row; admins and reps read it, Office does not, and nothing goes to `activity_feed`.
13. Order rep from a quote is unchanged (naming an admin: its rep creator).
14. Staging bodies (red run) fail the AFTER checks (it stops at the first); candidate passes all; rollback restores bodies; re-apply passes.

## Astra cold challenge (gpt-6.3-astra high, 2026-12-13, 33 findings; full output kept outside the repo)

- Fixed in 3a: 1 (rollover replaced an admin rep: CONFIRMED, then kept as today by Mason 2026-12-13 because the fix left rolled-over orders crediting nobody), 7 and 2 (answer carries `salesman_id`), 21 (retry wording), 3 (order wording corrected; CONFIRMED against `_quote_rep_20270125`), 29 (reverse checks the candidate bodies first), 26 (malformed key: `QUOTE_REP_INVALID`; the whole save is one transaction, so nothing is written).
- Settled by Mason 2026-12-13: 11 (later draws go to the new rep; made orders keep theirs), 28 (log each change). Known exceptions in the unchanged order code (final Opus review; #3655, #3509): an over-draw extra sale takes the booking order's rep, and a quote an admin clears or names an admin on still credits its rep creator.
- Final Opus review (2026-12-13): signed-in users could write `quotes.salesman_id` straight to the table (a column grant from `20261022101000`), bypassing these rules and the log. This migration revokes that direct write; only the quote functions write the rep. The rollback restores the grant.
- Already settled: 13 (rollover of a blank rep falls back to its rep creator: Taha 30 Nov, `20270323130000`), 14 (creator may put their own name on a blank quote: Mason 2026-12-10 answer 4), 15 (Prepared-by fallback: Mason 2026-12-10), 18 (saved quotes keep their rep: Mason 2026-12-10).
- Moved to 3b: 8, 9, 12, 19, 23 (above).
- Accepted / out of scope: 4 (Mason's rule; same-release note), 5 (an admin writing `quotes.salesman_id` straight through the API skips the eligibility check: no screen does it, admin-only; follow-up), 6 (INSERT policy read: `is_admin() OR (is_sales_rep() AND created_by = auth.uid())`), 10 (any draft save re-prices from the catalog today; unchanged), 16 (existing price-only message), 17 (Mine = creator, named rep or customer's rep, as today), 20 (commission splits stay independent of the rep, as today), 22/25/27 (covered by the prover: retry, row_version, refused saves change nothing), 24 (prover seeds inactive, office, admin and blank cases), 30/31 (rare reads at different moments, same as today's tier and split).

## Open business decisions

None left. Follow-ups: should the rep named on a quote also be able to edit a draft someone else created (today only the creator and admins can)? (A direct API write of `quotes.salesman_id` is now revoked, so it is no longer a follow-up.) Rollover can still carry an inactive rep forward when no fallback exists (Taha's 30 Nov rule, unchanged).
