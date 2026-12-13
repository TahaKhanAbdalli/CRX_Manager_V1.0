## 2026-12-13 — The first receipt slip can omit the reason for extra goods

**Severity** LOW. **Area** Supplier purchase orders and receiving. **Status** UNVERIFIED in the browser. **Owner** Unassigned.

Source review found that PO Detail builds the initial slip from the entered notes while the database appends the approved excess reason. Verify the first slip against the saved receipt and reprint. Keep the entered notes and approved reason together.

Found during review of #3623. The behavior predates that change.
