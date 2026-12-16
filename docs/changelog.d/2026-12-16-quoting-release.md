## 2026-12-16 - The remaining quoting work goes live on its own, ahead of v0.5.0

- Carries #3943, #3972, #3850, #3751, #3912 and the PDF half of #3996, unchanged from staging. Their database changes are in one migration, `20270427160300_quoting_release.sql`, with the final text of each function.
- $/acre on a hand-typed quantity comes from the rate; a quote expires at the end of its own season; Just quoting stays out of stock holds and Purchasing; only the booking's rep or an admin schedules a job from it, in a unit the stock can count.
- Receipts, field jobs and brand changes stay in v0.5.0, which needs a handover step before its own database changes run (see the migration record).
- **Quotes:** when acres were figured from a typed quantity, correcting the rate unit now refigures them (it already did for the rate), and a rate typed after the quantity fills blank acres too. Schedule job refuses a section that has a rate but no acres anywhere, so a job scheduled from the quote is planned on the right acres. Acres the rep typed or checked stay as they are.
