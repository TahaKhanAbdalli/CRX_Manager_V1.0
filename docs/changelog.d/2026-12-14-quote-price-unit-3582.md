## 2026-12-14 - Quote line price unit follows the line math (#3582)

The Quote Builder let a rep pick a price unit (for example "/ Qt") that the line total ignored, so $10
"per quart" on a 10-gallon line saved $100 while the PDF read $10.00/Qt. A quote line's price is now always
per the unit its quantity is counted in.

- The price unit beside the price is fixed text, no longer a choice. `recalcItem` sets it from the
  product's stock unit, and new lines start from the same unit.
- A saved line opens with the unit its saved quantity was counted in (its own `unit_size`). A line saved
  with no price unit (bulk import, templates) gets the stock unit (Mason, 2026-12-14).
- The PDF prints the quantity and the price in that one unit.
- No price, quantity or total changes; no database change. A live read-only check found no saved line
  with a different unit. The server-side check is a follow-up
  (`docs/manual/known-issues.d/2026-12-14-quote-price-unit-server-check.md`).
