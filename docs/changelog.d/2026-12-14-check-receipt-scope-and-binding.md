## 2026-12-14 - Duplicate payment warnings (#3559 item 1)

- Record Payments and Invoice Detail warn before saving a second ACH, wire or other non-check payment for the same customer, reference and amount, even after a reload. References ignore case and surrounding whitespace. Blank references never trigger this warning.
- Checks still match only checks, including checks split across Prepay Credits.
- Record Anyway confirms the reviewed details and uses the payment date from the database warning, even across Chicago midnight. Changing the allocation, split or matching receipts requires fresh confirmation. Retrying a successful save with the same key returns the original receipt.
