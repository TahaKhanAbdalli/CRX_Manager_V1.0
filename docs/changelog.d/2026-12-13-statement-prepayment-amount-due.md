## 2026-12-13 - Statements show available prepayment (database part, #3629)

- The statement function now returns the customer's available prepayment and the amount due after prepayment (gross open invoices, less unapplied credit memos, less prepayment). The existing net figure is unchanged, so screens that have not been updated print exactly as before.
- A statement refuses, with a plain message, when the stored prepay balance does not match the customer's credits, or when a past-dated statement would show prepayment that cannot be checked against earlier history.
- Nothing is posted, applied or moved by printing a statement. The screen changes ship in a separate change after this is live. Month-End statement batches use the same function, so a drifted customer stops the batch.
