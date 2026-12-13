## 2026-12-13 - Remove section is greyed out when product was already drawn from that section's booking

- #3662, the follow-up to Quote Page Upgrades PR 1. Screen only, no migration. Contract: `docs/plans/2026-12-13-quote-3662-remove-section-drawn-CONTRACT.md`.
- **Greyed out up front (Mason 2026-12-13):** on a booked quote, Remove section is greyed out when the other sections, as they stand on screen, would book less of a product than was already drawn. The reason names the product and the amount, for example "12 Gal of Atrazine was already drawn from this booking, so this section stays." When another section still covers the drawn amount, Remove stays allowed. The drawn figures come from the booking balance the page already loads. Until that loads (or if it fails), Save's own refusal is still the backstop.
- The menu reads "Remove section…" when it will ask first, and "Remove section" when it will not (a new, untouched section, or a greyed-out one).
- The booked warning says Save "lets go of the stock held for it" only when stock is held for the section's products right now.
- A page test now proves keyboard focus moves to the neighbouring section after a removal.
- Unchanged: what Save accepts or refuses, holds, stock and prices.
- Proof: unit and page tests (`src/lib/quoteBuilderView.test.ts`, `src/pages/QuoteBuilder.test.tsx`) and the local browser test `quote-lose-work.spec.ts` (a revised quote with 6 Gal drawn: greyed out with the product and amount; with 4 Gal drawn and another section booking 4: allowed, and focus moves to the next section).
