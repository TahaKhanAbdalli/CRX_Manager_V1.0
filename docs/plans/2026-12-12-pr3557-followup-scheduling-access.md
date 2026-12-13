# PR #3557: follow-up scheduling access

## Settled behavior

Mason's decision is recorded in [the decision log](../manual/decision-log.d/2026-12-12-pr3557-followup-view-scope.md): admins keep their current access; active sales reps may schedule a follow-up only when at least one of Deliveries or Remainders is allowed. Office, driver and all other roles keep current behavior. Either page suffices. No customer-ownership rule is added.

## Change

Replace the existing `public.create_followup_delivery(uuid,date,uuid,text)` wrapper body in one new migration. Keep its signature, grants, actor binding, active-profile requirement, search path, idempotency fingerprint/receipt behavior and inner implementation call. Add the page-access condition to the active profile gate before idempotency replay, so a retry is also refused if the rep has since lost both pages. Do not change RLS, UI routes, scheduling entry points or the private implementation. A rep denied both pages gets `PAGE_ACCESS_DENIED: deliveries, delivery-remainders` so the app shows its ask-an-administrator message; wrong-role and inactive users keep `INSUFFICIENT_ROLE`. A preflight pins the wrapper and implementation bodies (md5), owner, security definer, search path and grants, and refuses on drift.

## Proof cases

- Admin can create a fake follow-up.
- Active sales rep with Deliveries allowed can create a fake follow-up on a delivery they can view.
- Active sales rep with only Remainders allowed can create a fake follow-up through that page.
- Active sales rep denied both pages is refused by the RPC; the normal browser redirects away from both denied pages.
- After a successful follow-up, revoking both page permissions refuses a retry; the already saved follow-up remains.
- Assigned driver can read the eligible delivery but has no scheduling action and is refused by the RPC.
- Office and an inactive rep are refused while another allowed rep exists.
- A drifted wrapper makes the migration refuse before replacing it.
- Executable proof: `node scripts/smoke/prove-followup-scheduling-page-access-real-schema.mjs`.
- Existing follow-up idempotency smoke remains green.

All business data and execution proof are confined to a private local database. No production or staging writes are part of this change.

## Reversal

A forward migration may restore the previous active-admin-or-sales-rep wrapper gate from `20261110160000_bind_money_inventory_replay_receipts_batch4c.sql`. Keep the signature, grants, actor checks, idempotency and delegation exactly as installed; only restore its prior role predicate. Do not revert the migration history.
