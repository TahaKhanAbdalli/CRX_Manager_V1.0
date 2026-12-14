## 2026-12-04 — Opening balances: summary statement wording and backdated as-of reads

**Severity:** LOW. **Area:** Billing / statements. **Status:** ACCEPTED. **Owner:** Taha. **Tracked:** M14, M11.

The summary statement still lists an opening balance as "Invoice INV-…" (the amount is right; the detailed statement says "Opening balance from Chem Man"), until M11 rebuilds statements. One figure per customer: there is no per-invoice history from Chem Man, so its age is the due date entered. A payment dated before the opening balance is allowed, as for any invoice.

A backdated opening balance (as-of date before the day it is entered) is posted on the day it is entered: as-of aging and the detailed statement for a date between the as-of date and the entry day leave it out, while the transaction statement lists it on its as-of date. Any backdated invoice behaves this way; the dialog defaults the as-of date to today, so this only shows when an admin picks an earlier open-month date.

## 2026-12-08 — Opening balances: smaller gaps left from Mason's #3146 review

**Severity:** LOW. **Area:** Billing / invoices. **Status:** ACCEPTED. **Owner:** Taha. **Tracked:** M14, M11.

- The Invoices page "Posted total" (Chemical Sales list) includes opening balances when the type filter is All.
- The invoice PDF and email have no opening-balance layout yet; they use the misc-charge layout (one "Opening balance" line).
- Opening-balance invoices take the INV- number series, as field and chemical invoices do.
- ~~A customer's own rep can't open the opening invoice or record a payment on it.~~ Fixed by `20270424020000_m14_rep_scope_followup.sql` (Mason, #3146, 8 Dec): the invoice takes the customer's rep on record when the commission split also names them (Taha, 10 Dec, option A); otherwise it has no rep.
- When a customer is reassigned to another rep, its opening invoice keeps the rep it was recorded with (the new rep can't see it), as every invoice keeps its sale's rep (Taha, 10 Dec: "keep recorded rep"). The former rep, while still an active sales rep, or admin or Office collects the payment; there is no manual transfer of a posted opening invoice. The same holds when the rep is later taken off the split: they keep the invoice they were recorded on.
- An opening invoice recorded before `20270424020000_m14_rep_scope_followup.sql` in a month that is closed by the time it is applied keeps no rep (the closed-month lock refuses the change); admin or Office collects it.
- A rep who is on the split but isn't the customer's rep on record gets no opening invoice (they see the statement line but can't open it); admin or Office collects it.
- The radio group name `m9-kind` in `RefundOrReturnParts.tsx` is shared by the M9 and M14 dialogs; harmless while only one is open.
- The opening-balance guards on `invoices`, `invoice_items` and `prepay_credits` also refuse blunt maintenance (bulk backfills, test-data resets) on these rows; such work goes through a reviewed migration.
- The year-end summary PDF has no write-off figure, for any invoice: an opening balance that was written off shows as carried over with nothing paid or owing.
- Prepay history orders an opening credit by when it was entered and dates it by its as-of day. A rep not on the customer's split sees the entry day, and the "by" column names who entered it, as it does for every prepay credit.
- The Financials line for an opening credit shows the amount it was entered with ("now prepay"), even after the credit has been used.
