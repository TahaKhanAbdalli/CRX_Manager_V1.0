# Behavior contract: a quote expires at the end of its own season

Read at `origin/staging` 32945f7c7e (2026-12-13). Issue: `docs/manual/known-issues.d/2026-12-10-rollover-expiry-season.md`
(Test 1 finding on #3409). Rule: Mason 2026-12-10 on #3409. Owner: Mason's agents (Mason 2026-12-13 in #crx-work,
thread under Taha's Week 7 report: "We'll only take the quote expiry date fix").

## Facts

- The send step `_create_quote_version_owner_impl` (newest body `20261029100000_booking_season_end_expiry.sql`
  ~L843; production body identical, read-only check 2026-12-13, `md5(prosrc)` `595999efb59402a23a4273beb30b42be`,
  owner postgres, EXECUTE postgres + service_role) sets
  `expires_at := COALESCE(chosen_expiry_date, season_end_date(compute_season(Chicago today)))`. It ignores the
  quote's own season.
- `quotes.season` (integer, nullable) is set only by rollover (`_rollover_quote_to_season_replay_impl_20261015`,
  newest body `20270420170000`, INSERT ~L488: `season = p_new_season`). No other writer sets it (Taha's Week 7
  report: "quotes never get a season", #2819 gap, his lane).
- Production 2026-12-13: 0 quotes have a season, so no stored row changes meaning.
- Quote Builder (`src/pages/QuoteBuilder.tsx` ~L775) works the default out from today's season too; the Expires
  dropdown, the header summary (~L5455), the Save payload's `expires_at` (~L3054, ignored by the send) and the
  downloaded PDF of an unsent draft (~L3636) all read that value. A sent quote's PDF reads the stored `expires_at`
  (~L4021); the email reads the stored date.
- Downstream: `expires_at` is the booked-price hold date for blend-ticket and field-application invoices (the
  quote price applies while `expires_at` >= application date), and the booking-expiry job (`auto_expire_quotes`)
  expires undrawn, non-planned Firm bookings after it and releases their holds.

## Outcome

When a quote with no picked date is sent, it expires at the end of **its own season**: `quotes.season` when that
is today's season or later, else today's season (unchanged for every quote without a season, which today is all
of them). A picked date still wins and a past picked date is still refused. The quote page and the draft PDF show
the same date the send will store.

Smallest change: one migration re-emits `_create_quote_version_owner_impl` with one line changed
(`GREATEST(v_quote.season, compute_season(v_today))`; GREATEST skips a NULL season), preflight-pinned to the production body; the
screen computes `seasonEnd` from the loaded quote's season with the same rule. No new table, column, job or grant.

Files: `supabase/migrations/20270428100000_quote_expiry_own_season.sql`,
`scripts/smoke/quote-expiry-own-season-reverse.sql`, `src/pages/QuoteBuilder.tsx`, `src/utils/season.ts`
(+ test), docs (this file, changelog.d, the known-issue entry).

Authority: unchanged. Same function, owner, SECURITY DEFINER, search_path and grants; `season` is read from the
quote row inside the send (a plain read, as today; the send does not lock the row), never from the screen. Quote
Builder never sends a season. Signed-in users do hold a column grant to write `quotes.season` directly
(`20261022101000_cost_columns_admin_only.sql` L470-479; production `has_column_privilege` true, 2026-12-13), so a
rep could set a far-future season on their own quote and its default expiry would follow. That adds no power: a rep
can already save any future picked date (`chosen_expiry_date`, no upper bound). Closing the direct season write is
a named follow-up, not part of this fix.

Past-season quote (season earlier than today's, e.g. a 2028 booking re-sent on Oct 1, 2028, or a rolled-over draft
left unsent past its season): today's season end, exactly what the send does today. Using its own, already-passed
season end would make the send store a date that is already past, which the expiry job then expires the next day.
This keeps today's behavior for that rare case; it adds no new rule.

## State and failure

- Existing rows: none have a season; sent quotes keep their stored `expires_at` until their next send (unchanged
  send-only rule, 20261027040000).
- Timing/retry: unchanged (same idempotency key path). The value is derived inside the send transaction.
- Rollout: the migration lands before the screen deploys (live apply before the release merge). In that window the
  old screen shows the current season's end for a rolled-over draft while the send stores its own season's end;
  the sent PDF and email read the stored date, so the customer copy is right. Rolled-over quotes only get a season
  once v0.4.0's rollover (20270420160000/170000) is live, so the window is empty in practice.

## Delivery

One PR: the screen does not call anything new; it only has to show the same date the database stores, so neither
half depends on the other existing. Migration PRs wait for the v0.4.0 live apply (Mon 2026-12-14) before merging
into staging.

## Proof cases

1. When a draft with `season` = today's season + 1 and no picked date is sent, then `expires_at` = Sept 30 of that
   season (e.g. 2028-09-30 when sent in Dec 2026), in `quotes` and in the version snapshot. (SQL, local DB, as a
   signed-in admin through `create_quote_version`.)
2. When a draft with no season is sent, then `expires_at` = end of today's season (unchanged).
3. When a draft with a past season is sent, then `expires_at` = end of today's season.
4. When a picked date is set, then it wins on a rolled-over quote too; a past picked date is still refused with
   `QUOTE_EXPIRY_IN_PAST`.
5. Downstream: on the case-1 quote, the field-application price reader `_field_app_sent_quote_price_cents` for an
   application dated in the target season (2027-10-15) returns the quoted price; with the old function the same
   send stores 2027-09-30 and the reader returns nothing (tier price). (Local DB.)
6. A sales rep (not only an admin) sends a rolled-over draft through the public `create_quote_version`; same result.
7. Screen: a rolled-over draft for next season shows "Sep 30, <next season>" in Expires and in the downloaded PDF's
   "Valid until"; a quote without a season still shows this season's Sept 30. (Local Docker browser check.)

## Challenge (Astra gpt-6.3-astra high, 2026-12-13, 48 findings) and how each class was settled

- Fixed: the late "Default Quote Valid Days" reply re-derived "Pick a date" from today's season (#12/#13); it now
  reads the current quote's season end. The contract wrongly said the send locks the row (#24); corrected above (the
  save/send race it describes is unchanged by this fix). SQL simplified to `GREATEST(v_quote.season, ...)` (#48).
- Disproved: the quote read omits `season` (#15/#16): the load selects `QUOTE_COLUMNS`
  (`src/lib/costFields.ts:36`), which includes `season`; the browser check (proof 6) shows it.
- Unchanged existing behavior, out of scope (named follow-ups): a sent quote's page header and its re-downloaded or
  previewed PDF show the computed date rather than the stored one, which differs only after a season boundary (#10,
  #20; KNOWN_ISSUES audit-3 LOW "issued copies use the frozen dates"); the email reads the quote's current
  `expires_at`, not the frozen version's (#33/#34); clearing the date picker keeps a fixed date (#14); the expiry job
  uses `CURRENT_DATE` (#43); rollover does not copy a picked date (#7, by design: each booking picks its own).
- Rollout (#45/#46): rollover that sets `season` goes live with v0.4.0 (Mon 2026-12-14); this fix follows in a later
  release. A rolled-over booking sent in between stores the old date. After this fix is live, run
  `select quote_number, season, expires_at from quotes where season is not null and deleted_at is null and
  chosen_expiry_date is null and status <> 'draft' and expires_at < season_end_date(season)` (read-only); each row is
  fixed by re-sending it (a send sets the date) or by picking the date (the documented workaround). Expected: 0 rows
  if reps follow the workaround.
- Rare cases kept as today (#1-#6): past seasons (above); a picked date may be earlier or later than the season (the
  rep's pick always wins, Mason 2026-10-26).
- Downstream (#39-#42): proof 5 runs the real field-application price reader `_field_app_sent_quote_price_cents`
  on the sent quote. The blend-ticket reader uses the same `expires_at >= application date` test
  (`20270409200000` L441), already proven by the KI-81 chain (B5). The expiry job releases holds only after
  `expires_at`, which is now the target season's end.

## Open business decisions

None. Rule decided by Mason 2026-12-10.
