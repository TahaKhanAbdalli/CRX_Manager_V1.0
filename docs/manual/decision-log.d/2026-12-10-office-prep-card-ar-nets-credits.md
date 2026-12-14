## 2026-12-10 — Prep card A/R keeps netting unapplied credit memos (Sol HIGH accepted as pre-existing)

**Decision (Taha, 2026-12-10, in chat, answering Sol advisory HIGH on the Office Prep card change, round 5):** accepted in writing, not changed. The card's `open_ar_cents` is the sum of `balance_cents` over the customer's posted and overdue invoices, so an unapplied credit memo lowers it (the customer's net balance).
**Why:** it is the same sum as the customer page's "AR Balance" box (`get_customer_summary`, which Office already reads) and the same figure M14's card shows admin and sales rep (`20270420180000`). The Office Prep card change shows no one a new number.
**What this forbids/implies:** whether A/R on these screens should leave out unapplied credit memos (as aging keeps them separate) is a possible later question for Mason; if he decides so, change the card and the AR Balance box together in one change, not one of them.
