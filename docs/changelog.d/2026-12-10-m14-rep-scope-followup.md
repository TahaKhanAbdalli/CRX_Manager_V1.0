## 2026-12-10 - Opening balances follow-up: rep statement scope and the own rep's opening invoice (M14)

- (Mason, #3146, 8 Dec) A sales rep sees a customer's statement and running balance only for customers whose commission split names them. On another rep's customer the Financials tab no longer shows Recent Transactions; the balance already said "Not shown". Prepay credits stay open to every rep.
- (Mason, #3146, 8 Dec) An amount owed entered as an opening balance now carries the customer's rep on record when the commission split also names them (Taha, 10 Dec), so that rep can open the invoice and record a payment on it like their other invoices. Opening balances already entered without a rep get that rep too, by the same rule; otherwise admin or Office collects them.
- (Taha, 10 Dec) The AR Balance in the Customer page summary bar follows the same rule: on another rep's customer a sales rep sees "Not shown"; the order, delivery, tier and activity figures stay. An opening invoice keeps the rep it was recorded with if the customer is later reassigned, like every other invoice.
- Migration `20270424020000_m14_rep_scope_followup.sql`; proof `npm run proof:m14-rep-scope`.
