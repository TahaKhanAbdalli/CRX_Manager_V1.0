# Order draws and inventory reservations (#3503)

## Decision

Mason confirmed on December 13 that a grower who commits to 10 gallons and picks up 4 should have 6 left on hold. The app may bill at the price on a Maybe or Just quoting pass simply because that price appears first. Neither the price nor a saved order line reference says the 4 are extra. A copy priced at today's price must leave the earlier commitment and its expiry alone.

## Scope

The order fix changes the ordering and eligible job attribution in `_booking_line_remaining(uuid)`. Attribute a job directly to its own Firm or Maybe pass. Other draws share the product total. Count the remaining product ledger against Firm, then Maybe, then Just quoting, latest-needed first within each level, keeping the existing ties. No new locks, triggers, repricing, changes to order writers or edits to past transactions. The same reader supplies the inactive-product warning at rollover. The actual rollover copy has its own Firm-first document order, which remains unchanged.

The alternative at `claude/booking-draws-firm-first` 9a10f7b11b tried to infer the commitment from billed prices. That could also leave stale quantities after Cancel Remaining because order lines shrink after the hold refresh. Reading the existing ledger removes both problems. Current base 5e4e0ff7a1. The application database at 23a6fa475a is identical. The later commit changes one approval test.

## Proof and release

- `supabase/migrations/20270429060000_booking_draws_firm_first.sql` pins the prior and new definitions, owner, grants, search path and signature. It writes no stored holds or draws at installation. Existing bookings pick up the rule at the next normal hold refresh. A stored hold may exceed the new calculation until then.
- `scripts/smoke/booking-draws-review.sql` privately compares active holds by booking, product and expiry with the proposed amounts and lists active jobs with blank passes. On each target the authorized operator must review differences with Mason before rollout, including historical fully drawn blank passes. Mason requires his explicit approval of any changes on this list before switching them over. PR preparation can proceed. Do not assume empty production from older evidence. Keep the release freeze through Monday's database rollout. All usual review and migration gates apply.
- `scripts/smoke/prove-booking-draws-firm-first-real-schema.mjs` exercises authenticated calls, older ledger and item reference variants, multiple products, job attribution, partial delivery, replay, cancellation, void, stable expiry and rollback. `scripts/local-app/e2e/quote-building-passes.spec.ts` checks actual order prices and the held quantity before and after copying, promotion and removal.
- `scripts/smoke/quoting-release-reverse.sql` (the change ships inside the quoting release, `20270427160300`) restores the previous definition before new activity. After changes, stop writes and reconcile intervening activity with the recorded quantities and expiries before restoring. Never blindly recreate released holds.
- Rule 9 and the PR 7 cases are updated in the November 20 and December 11 plans. The reference and changelog entries record this candidate.

## Combined proof

Purchasing (#3577) and job allowance (#3546) are separate changes on this same branch. With 10 Firm, 10 Just quoting and 4 on order, Purchasing should show 4 on order plus 6 Firm, no extra demand from the price-only pass. Test the combined candidates before release. Do not assume the current Purchasing estimate already agrees. A later order must not take the quantity already reserved for a job. A scheduled job on 40 of 100 quoted acres uses only the actual 40 acres. Existing affected jobs require owner review before switching them over.

The combined design was challenged twice on December 13. The second challenge identified a real flaw in using the current chemical rows as a history of job allocations. A job save can temporarily remove them all. The job writer is excluded from this order migration. Test job replacement, relinking, save and completion before changing that logic. The saved job price supplies the job invoice. Booking draws affect the remaining quoted order tiers, not that job price. The live-job guard added in 20270317180000 independently protects cancellation, expiry and close even with no draw. Do not introduce the previously proposed order-trigger rebuild or unplan trigger here.
