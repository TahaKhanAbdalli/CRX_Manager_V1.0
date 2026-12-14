## 2026-12-01 — M5 early-pay discount: known limits

**Severity:** LOW (item 4 was a Sol HIGH, reachable only by plain SQL). **Area:** Billing (early-pay discount). **Status:** ACCEPTED (Taha, M5 plan and Sol r3, 2026-12-01).
**Owner:** Taha (M5). **Tracked:** M5 PR (`20270420190000_early_pay_discount_at_payment`); follow-up with M11–M13 (Dec 16–23).

1. **A check returned after the discount's month closed leaves the discount in place.** The give-back never writes a closed month (the discount row is dated in it). The invoice reopens owing the discounted amount; the office charges the discount back with a misc charge if wanted. The follow-up records the give-back in the open month.
2. **A return credit after the offer is set does not shrink it.** The printed offer is what is honoured; the grower keeps the rate on goods returned (e.g. $4.74 on a $237 return).
3. **Before M16 the P&L commission line is on the billed share**, so it includes the discounted part (e.g. 10% of $24.74 = $2.47). No payout runs before M16, which counts only cash and prepay applied.
4. **A credit memo applied in the same transaction as a void keeps the discount** (Sol r3 HIGH, accepted by Taha, 1 Dec). Two timely checks earn it; voiding one and applying a credit memo for the same amount in one transaction leaves the invoice paid in full, so the discount stays (a credit counts toward paid in full). No screen or RPC does both in one transaction; only plain SQL can.
5. **Correcting a stored payment date does not re-judge the discount** (Sol r3 MED). Moving a check's date past the discount date changes no invoice amount, so the rule does not run and a discount already taken stays. Follow-up with M11–M13 (Dec 16–23): re-judge on payment-row changes.
6. **Final Sol (8 Dec) MEDs left for the follow-up** (Taha's triage, "log the rest"; none moves money on its own):
   - Record Payment's success card reads the invoice after the save, so a second clerk's change in between can show another discount amount, and an invoice whose offer read failed is left out of the card (the discount is still taken).
   - The PDF and invoice page read the invoice and its early-pay row separately; a payment landing between the two reads can show "Taken" beside the old balance until the next load.
   - The offer math can overflow, and the dialog's preview can round, on invoices in the trillions of dollars; real invoices are far below either.
   - After a closed-month returned check (item 1) the screen still shows "Taken: paid in full" beside the reopened balance.
   - The rollback keeps untaken offers as printed figures; clear them before applying the migration again (the forward preflight refuses while any offer exists).
7. **A payment filled to take a discount whose offer was withdrawn before the save still saves** (final Sol S4, Taha 8 Dec: warn, not block). Record Payment, the invoice's payment form and prepay apply then say "Offer withdrawn; $X still owed" (or why it was not taken); the office collects the rest or sets the offer again.
8. **An offer cleared and restored to the same cents and date by a write outside the setter still counts** (final Sol F5, accepted by Taha 8 Dec). The take checks the offer against the setter's latest audit row, so an import that clears an offer and later puts back the identical values matches it. No app screen or RPC writes the offer outside the setter; the follow-up stamps a version on each setter write.
