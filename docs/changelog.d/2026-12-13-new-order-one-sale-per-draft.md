## 2026-12-13 — New Order: one sale per draft after a lost reply (#2826)

New Order now gives every draft a sale id and saves the sent request in the browser (durable, cross-tab locked per user).
When a Direct or Rush create gets no answer, Create Order is disabled and "Finish previous order" (also on the phone
bottom bar) resends the identical request under the same key, so the database returns the existing order rather than
creating a second. Edits made meanwhile stay as a new draft; a stale tab learns the order already exists and sends nothing;
saved requests older than 23 hours are not resent. No migration, no database change (the draft-to-order link is a follow-up).

Proof: `NewOrder.duplicate2826.test.tsx` (15 cases) and `new-order-duplicate-2826.spec.ts` (local Docker). Not verified on staging or production.
