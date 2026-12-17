## 2026-12-16 - Quoting screens released ahead of v0.5.0 (screens only, no database change)

Ships the quoting screen changes already merged to staging (#3836, #3870, #3899, #3862, #3912, #3819, #3946, #3955) to the live app before v0.5.0.

- Quote CSV import (the import half of #3996): a price stated per a unit other than the product's stock unit is refused, and a file with a column the import does not read is refused with the column named.
- Not included, because they need database changes that ship with v0.5.0: $/acre from the rate on hand-typed quantities (#3943, #3972), a quote expiring at the end of its own season (#3850), and Just quoting kept out of holds and Purchasing (#3751).
- **Quotes:** the question about prices set by hand names what happens next: "Keep prices and mark as presented" in person, "Keep prices and email grower" for an email. It said "Keep them and send" for both (Mason's QA, 2026-12-17).
- **Crop Programs:** the new editor's rate box keeps what is typed, so 0.09 typed one key at a time is no longer saved as 9.
