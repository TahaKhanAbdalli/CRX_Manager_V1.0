# Manual delivery confirmation: partial notice contract

## Outcome and scope

For #2928, a hand-sent confirmation must say “This was a partial delivery.” when the completed trip was partial, and must not promise another shipment. Mason chose this wording on 2026-12-09 and accepted Sol's recommendation to stop the manual send when the trip's history cannot be established. This first PR covers the manual confirmation; automatic receipts remain a follow-up under #2928 because retries reuse an existing provider key and body. It changes no billing, inventory, delivery state, migration, grants, worker or live data.

Expected files: `src/pages/DeliveryDetail.tsx`, its focused tests, `supabase/functions/_shared/deliveryReceiptHtml.ts`, and receipt-template tests. A dedicated read helper and tests may be needed; check overlaps before editing.

## Facts and authority

- The current staging baseline is `0cb805edc956503cc557e66f862ba97595bc38e1`. Manual sending is offered to admin and sales rep; `close_delivery_receipt` checks the caller and completed delivery, and provides the existing go-ahead and pause (`20270301220000_mark_handled_admin_only.sql`). The delivery ID is a locator, not authorization.
- At completion, the queued receipt freezes a historical partial flag from short delivery lines or a remainder (`20270109100000_delivery_receipt_brands.sql`); many completion paths have no queued receipt. Remainder rows can be changed or removed later, so their current existence is not reliable trip history.
- The current parent lock rejects delivery-item edits when the delivery is not scheduled, with explicit override paths (`20260617013523_pair_broaden_delivery_item_lock_with_update_order_items_override.sql`); void and other authorized overrides remain possible. Confirm behavior against a disposable migrated database. A route refresh can publish completed status before the latest items arrive, so screen state alone is not sufficient.
- Mason's 2026-11-09 decision allows the documented rare duplicate and void races in the manual-send flow (`docs/manual/DECISION_LOG.md`, “Email Confirmation stays a hand send”). This change adds no send lock and does not revise that decision.

## Behavior and failure

- Before pausing a queued receipt, read delivery identity, completion details and all of its items from server data; use that same fresh trip data for email lines and historical partial status. Request an exact count or otherwise detect truncation. A trip is partial when a verified delivered line quantity is less than its planned quantity, following the database's four-decimal quantity precision. Missing, truncated, ambiguous or failed reads stop the send; do not infer historical balance from current remainder rows. A completed trip whose lines are all zero or blank is ambiguous, not proof of a partial delivery.
- Reread after a “send another copy” confirmation. Check route identity after asynchronous work, and verify completion identity did not change between preparation and the existing server go-ahead. Do not use prior-route or pre-refresh values to build the email. If a read fails after a receipt was already paused, preserve and show the held-receipt warning. Keep existing idempotency behavior.
- For history that cannot be established, tell staff the confirmation cannot be prepared and to contact an administrator; do not offer a retry as a guaranteed remedy. This implements Mason's approved fail-safe and does not introduce a new business decision.
- For partial trips, include only the approved historical sentence. For complete trips, omit it. Cancelled or subsequently fulfilled balances must never generate a promise about a future shipment.
- Automatic receipt wording is unchanged in this PR, including byte-identical generated bodies for full and partial receipts with and without brands, compared with baseline output. No Edge Function is deployed by this work. A separate reviewed change, tracked by #2928, must preserve byte-identical retry bodies for previously attempted automatic receipts before changing the worker's shared output.

## Proof and unresolved evidence

- In headless screen tests, hold a refresh between completed status and item load; sending must use fresh matching data or stop. Test route change, failed and truncated reads, missing and all-zero quantities, changed completion, no receipt, changed receipt, confirmation retry, and a paused-send failure. Assert automatic receipt output remains byte-identical to baseline.
- Verify full and partial trips, including later fulfilled and cancelled balances, with synthetic fixtures. Compare the line-based answer with the frozen receipt for applicable cases. Check the actual delivery-specific queries, caller access and current database shape against a disposable migrated database. Mock email transport; no customer email or live write.
- A read-only aggregate on the connected project returned zero deliveries and zero delivery items, so it did not establish how many legacy rows lack quantities. Preserve the approved fail-safe behavior for ambiguous rows; this evidence is not proof that no such rows exist.
