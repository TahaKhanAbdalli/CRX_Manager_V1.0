## 2026-12-16 - Quoting screens released ahead of v0.5.0 (screens only, no database change)

Ships the quoting screen changes already merged to staging (#3836, #3870, #3899, #3862, #3912, #3819, #3946, #3955) to the live app before v0.5.0.

- Quote CSV import (the import half of #3996): a price stated per a unit other than the product's stock unit is refused, and a file with a column the import does not read is refused with the column named.
- Built on the quoting release already live (`2026-12-16-quoting-release.md`, migration `20270427160300`, applied 2026-12-17). Its trigger figures every saved line's $/acre as price × rate, hand-typed quantities included, so a section's $/acre is the sum of the line figures the grower sees, whatever the acres.
- **Quotes:** the question about prices set by hand names what happens next: "Keep prices and mark as presented" in person, "Keep prices and email grower" for an email. It said "Keep them and send" for both (Mason's QA, 2026-12-17).
- **Crop Programs:** the new editor's rate box keeps what is typed, so 0.09 typed one key at a time is no longer saved as 9.
- **Quotes:** each product's menu has Move up and Move down, so the products in a section can be put in any order; Save keeps it (Mason, 2026-12-17). As with sections, the order is locked on a sent quote and in a section with a scheduled job (his rule for sections, 2026-12-12).
- **Quotes:** when a quote's version history cannot be read, the page no longer shows the history of the quote opened before it.
- **Customer box:** Enter after erasing the name no longer picks the first customer listed (#4127).
- **Crop Programs:** a row with a rate or staff note but no product stops the save instead of being dropped (#4127).
