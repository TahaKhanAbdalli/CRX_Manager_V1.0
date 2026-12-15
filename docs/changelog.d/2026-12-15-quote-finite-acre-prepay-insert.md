## 2026-12-15 - Quote per-acre figures must be real numbers; prepay credits are created only through the receipt screens (v0.5.0 apply review fix-forward)

- A quote line's oz/acre and $/acre are now either blank or a real number. A save that would have stored a broken value (a NaN or infinite rate on a product whose stock unit has no conversion factor) is refused instead. Normal quotes are unchanged.
- Prepay credits can only be created by the payment and prepay check screens' own database functions, which run the duplicate check and write the audit entries. An old, unused rule that would have let an admin add a credit row directly is removed. Staff see no change.
- Migration `20270429100200_quote_finite_and_prepay_insert.sql`; rollback `scripts/smoke/quote-finite-and-prepay-insert-reverse.sql`; proof `scripts/smoke/prove-quote-finite-and-prepay-insert-real-schema.mjs`.
