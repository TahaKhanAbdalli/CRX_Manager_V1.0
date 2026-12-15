## 2026-12-15 — Invoice voids can briefly deadlock with a payment save for the same customer

**Severity:** LOW. **Area:** Billing, receipts. **Status:** OPEN, follow-up after v0.5.0.
**Owner:** Taha (CRX engineering).

1. Release v0.5.0 (20270429090000) added a per-customer receipt lock that payment saves take first. 20270429100000 moved that lock to the start of returned checks, payment voids, prepay edits, prepay deletes and outside refunds, so those can no longer deadlock with a payment save.
2. Invoice voids are not covered yet. `void_invoice`, `void_invoice_group`, `batch_void_invoices` and `fix_delivery` lock invoice rows first, then reach `_void_invoice_split_provenance_impl_20260719`, whose `allocation_sets` update fires the receipt-lock trigger. A payment save for the same customer in the same moment takes the locks in the opposite order.
   - Prerequisite: the voided invoice must have a qualifying non-payment allocation set (one that carries a customer ID), because only that `allocation_sets` update fires the trigger. An invoice with an active direct payment is refused before the allocation update, so an ordinary paid-invoice fixture does not reproduce the deadlock.
3. Effect: PostgreSQL stops one of the two saves with a deadlock error and rolls it back whole. Nothing is half-saved and no money or stock is wrong; the user retries. It needs the same customer, an invoice void that reaches such an allocation set, and a payment save within the same second.
4. Fix: take the receipt lock for every customer whose allocations a void touches, at the start of each of the four entry points (`fix_delivery` decides which invoices to void partway through, so it needs the lock before that decision). Add a two-session regression test like `scripts/smoke/prove-release-apply-review-fixes-3-real-schema.mjs`.
