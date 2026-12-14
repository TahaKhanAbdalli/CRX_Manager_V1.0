## 2026-12-07 — A turned-off (seasonal) product blocks a whole quote template or rollover

**Severity:** MED. **Area:** Quotes: templates, season rollover. **Status:** OPEN until applied: fix in `20270424000000_offseason_quote_lines` (PR #3403, Taha 2026-12-10).
**Owner:** Taha (quotes lane through 2026-12-15). **Tracked:** this entry.

When a product is turned off on the Products page, the database refuses any new quote line for it
(`guard_inactive_quote_item`, migration `20261103100000_product_active_guard.sql`). Creating a quote
from a template, or rolling a quote to the next season, that still lists the product is therefore
refused as a whole, until an admin turns the product back on or the template is edited. Seasonal
products (carried part of the year) break those templates every off-season.

**Mason's decision (2026-12-07):** skip the turned-off product's line and show a note saying which
products were left out (for example "2 off-season products were left out"), rather than refusing
the whole template or rollover. Turning the product off already warns that it is in a quote
template; that warning stays.

**Fix:** `create_quote_from_template` and `rollover_quote_to_season` leave a turned-off product's lines out and answer `left_out_products` (once per product); the quote screen shows the note, starting with the new quote's number. On an open booking a rollover refuses instead when a turned-off product has anything left ("Turn Seasonal B back on first: 20 Gal Maybe left"; Taha 2026-12-11); a finished booking leaves it out with the note. With nothing else left, both still refuse, naming the products (`QUOTE_ALL_PRODUCTS_TURNED_OFF`).
