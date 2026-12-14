## 2026-12-13 - Quote PDF shows each pass's price per acre, plus a new Per Acre layout

- Quote Page Upgrades PR 10. No migration; the layout is built in code and the chosen layout is never saved.
- **New layout (Mason 2026-12-13):** "Per Acre" in Preview & send shows Product, Rate, Acres, $/Acre and Total, listed after the saved layouts.
- **Pass price per acre on the PDF:** on any layout that has the $/Acre column (Program Detail, Simple Pricing, Per Acre), a pass whose product lines all share the same acres prints its selling price per acre on its section total line, for example "Section total: $145.52 · $20.79 per acre", and beside its name in the totals box, for example "Burndown ($20.79/acre)". A pass with mixed acres, or with a line still missing a price, rate, unit or quantity, prints only its total. The figure is the same one the quote screen shows, worked out once by the same rule.
- Section totals on the PDF are summed line by line in whole cents, the same way as the screen.
- A line with no acres no longer prints a line $/acre.
- Preview, download and email now build the PDF from one place. The email keeps its stored quote date and expiry.
- Cost, profit and margin are no longer passed to the PDF code at all. They were never printed.
- Unchanged: line prices, quote totals, saved quotes, holds and stock.
- Proof: unit and screen tests (`src/lib/quotePdf.test.ts`, `src/lib/quoteSectionPasses.test.ts`, `src/pages/QuoteBuilder.test.tsx`), and the local browser test `quote-per-acre-pdf.spec.ts`, which reads the text of the downloaded and emailed PDFs.
