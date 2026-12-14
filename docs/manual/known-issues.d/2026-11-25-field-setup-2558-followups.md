## 2026-11-25 — Field Setup (#2558): deferred follow-ups

**Severity:** LOW. **Area:** Field Setup (who-pays split, payer notes). **Status:** PARKED 2026-12-10 (Mason, "Later, in billing rework": the one item left waits for the field billing rework, FP-3/FP-4 writer work; the rest fixed 2026-12-01, the PDF link checked 2026-12-02).
**Owner:** Mason. **Tracked:** #2558 (merged into staging), "Follow-ups" section.

- **Still open from #2498:** one call for `save_field` and `set_field_billing_split` together. Not small: it changes `save_field`'s signature and replay rules (Sol list) and needs both writers behind one retry key; today a refused or failed split save leaves the field details saved, and the screen says so and retries only the split. Do it with the FP-3/FP-4 writer work.
- **Checked 2026-12-02 (no bug):** the applicator-directions link in the printed PDF. A real applicator sheet was rendered through `generateApplicatorSheetPdf` and its link annotations read back: each link opens Google Maps directions to the field's own coordinates (latitude first, 6 decimals), sits on the visible "Directions" text, and a field with no pin prints "Directions unavailable" with no link. Not opened on a phone.
