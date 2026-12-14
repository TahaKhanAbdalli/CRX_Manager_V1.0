## 2026-12-08 — M15 chemical history (Sales): known limits

**Severity:** LOW. **Area:** Reports (chemical history). **Status:** ACCEPTED (Taha, M15 plan, 2026-12-03).
**Owner:** Taha (M15). **Tracked:** M15 PR (`20270422180000_m15_chemical_sale_history`); full version after Dec 15 (plan section 10).

1. **No warehouse filter or column.** Every delivery records "Main Warehouse" today, so the filter would have one choice. It comes after deliveries record where a sale left from.
2. **Before standing discount and sales tax.** Both are invoice-level lines in CRX, so each product line shows as billed before them. The totals note says so.
3. **Returns are not subtracted** (same as Sales Detail). The full version shows credit memo lines as negative rows.
4. **Chemical sales only.** Field application lines come with field invoicing (January).
5. **The Split tag's share is read from the sale's current shares.** The shares freeze when the first delivery completes, so it matches the invoices; a share edited after a void and re-bill shows the new share on old rows. A sale split by field and acre (a Bill Split by acres) is billed by acres and each field's owners, not by shares, so its rows show a plain "Split" with no percent.
6. **Vendor choices come from the vendor list.** A line whose vendor text is not on the list cannot be picked in the Vendor filter; the row still shows. Vendors are picked from the list on invoices, so this is rare.
7. **Category matches the configured name exactly** (spaces trimmed). A product whose category is stored in other letter case ("herbicide" against "Herbicide") shows under All categories but not under the picked one.
8. **Manufacturer and category are the product's current values.** Invoice lines keep no copy of them, so a catalog edit moves old rows (the RUP tag does use the sale-time RUP record). A line with no saved EPA reg shows the product's current one, and the RUP tag follows the number shown.
9. **A very wide report is read in pages.** The report runs once per 1,000 rows and a second time to confirm the read; each page rebuilds the whole range first (about 0.3 s a page at 50,000 lines in the proof container, so near a minute for the whole read). Chem Man has about 700 chemical-sale lines a year, one page. A read you leave by changing the filters is cancelled. Accepted by Taha on 8 Dec 2026 (Sol r4 #1); a single-call read is the upgrade if volume grows.
10. **Filter choices are the current lists.** A deleted vendor, an inactive category or an inactive product (the Product search finds active products only) on old rows shows under All but cannot be picked; a failed choices read shows only All.
11. **A line with no unit shows no unit.** Old lines without a saved unit are not given today's product unit; their quantities total under "(no unit)".
12. **Cents are JavaScript numbers on screen and in the CSV.** The report's bigint cents become JavaScript numbers, which are exact up to about $90 trillion per line or total; past that a cent can be lost. Accepted by Taha on 8 Dec 2026 (Sol r5 HIGH on 1e3463e53); moving cents to BigInt is the upgrade if amounts ever approach that.

### Logged from Sol on 407326ecb (10 Dec 2026; Taha: "log MEDs + restamp + merge", no code fixes in M15)

13. **MED: RUP tag can sit beside the wrong EPA reg.** A delivery with two brands, one restricted and one not, saves both brands on the line and the generic product reg in the single column; the report prints the generic reg with "RUP" and leaves out the restricted brand's reg (and the brands' manufacturer).
14. **MED: Crop is blank on chemical invoices made from fields.** The report reads only the invoice header crop; split invoices created from an order allocated to a field recorded as Corn save acres but no header crop, so rows show acres and no crop.
15. **MED: Purchases can show the previous range for one render.** Load November Purchases, switch to Sales, change the dates to December, switch back: the first Purchases render can show November rows with Export enabled under December dates, until the new read lands.
16. **MED: Opening Sales fills the shared report dates.** A rep with blank dates on Commissions who opens Chemical History (Sales sets its This Season default) and goes back sees Commissions filtered to those dates, so prior-season entries drop out.
17. **MED: Screen and print can be a cent off on huge amounts.** Cents shown on screen and in print go through a divide by 100, so 7,036,874,417,766,401 cents shows as $70,368,744,177,664.02 while the CSV says .01. Far beyond any real invoice; see limit 12.
18. **MED: CSV keeps any negative-looking text as text in every export.** The shared CSV change protects every string that looks negative, including identifiers; a SKU saved as "-42.00" in the Price List export can still be turned into -42 by a spreadsheet that infers numbers.
19. **MED: Purchases' empty text says "received" but it filters by PO date.** A PO submitted 29 Nov and received 2 Dec counts in November, not December; the purchase read is unchanged and does not check received quantity.
20. **MED: A page with no data and no error reads as an empty report.** If a Sales page answers with no rows, no error and no count, the screen shows "No billed chemical sales" instead of a failure with Retry.
21. **MED: The prover's kept-container reuse can test an old schema.** With `CRX_M15_CONTAINER`, it restores the saved snapshot without checking that earlier migrations are unchanged, so it can pass against an outdated prerequisite; a fresh run replays the checkout's migrations.
22. **LOW: Invoice links show for reps who cannot open Chemical Invoices.** A rep with Reports but with Chemical Invoices hidden can click an invoice number and lands on the dashboard.
23. **LOW: Some phone controls are under 44px.** Filters, Print and CSV use the small kit button, and the Manufacturer field has no minimum height.
24. **Pre-existing (Purchases, unchanged by M15):** the All Time preset clears the dates and returns no rows even for a product with purchases; the Purchases amounts round to whole dollars ($0.85 shows as $1); the purchase read reports PO dates and cumulative quantity, so receipts in different months on one PO are not told apart.
