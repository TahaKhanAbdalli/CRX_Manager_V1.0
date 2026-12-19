# Supplier PO import incomplete quantities behavior contract

Date: 2026-12-13
Issue: #3613 follow-up, cleared imported quantity.

## Settled behavior
Mason, 2026-12-13: a PO with an unreadable/incomplete document can be blocked while other valid POs continue. Apply the same per-PO behavior to a PO with any incomplete recognized row.

## Outcome and authority
Every row of one parsed PO must be resolved before that PO is saved. A row is complete only when its quantity is finite and greater than zero and it has a matched catalog product. Staff can enter a valid quantity, match a catalog product, or explicitly remove the row with the existing Remove item control. A blank, zero, negative or non-finite quantity cannot silently omit a recognized row. This includes a PO whose every quantity is cleared. A PO with zero rows after removal stays blocked with a visible message. Other valid POs in the same import may still save. No role or price authority changes.

Implementation reuses the existing BulkPOImport review screen, row removal control, save_purchase_order RPC, pending intent and batch result handling. Expected files are `src/components/purchase-orders/BulkPOImport.tsx`, its existing test, this contract, a changelog note and a separate note for already-saved short orders. There is no database or RPC change.

## State and failure
No saved PO may contain only a subset of its recognized product rows because one row was left blank or zero. Check every row on screen, including POs with no positive-quantity rows. Use one per-PO row-completeness rule for the Import count, an on-row error message, the PO's review badge and the check immediately before that PO's RPC. A PO with any incomplete row is not sent, counts as a failure, remains in the review list and keeps a persistent reason after other POs save. This suppresses the all-success screen and auto-close while a PO still needs review. Other complete POs may still save. Missing vendor/invoice identity or an admin's invalid unit cost continue to fail that PO individually through the existing checks and keep the review list open. Correcting or removing an incomplete row clears only the error for that row. The remaining lines still need to pass the existing checks. If the remaining total differs from the printed supplier subtotal, check the original and use manual entry if the discrepancy cannot be resolved. Normal server idempotency behavior is unchanged.

If a prior import saved a PO with a missing line, re-import with the same reviewed invoice date and lines is skipped by the duplicate check. A corrected re-import whose invoice date or lines differ is refused. Neither repairs the saved order. Staff must correct it in Supplier POs if it remains editable, or follow the office correction process if it does not.

Recognition-generated zero quantities (including possible freight, subtotal or discount rows) are incomplete and block that PO until staff removes the row or enters a quantity. The parser may still produce an incorrect but positive quantity, omit a product from recognition entirely, or split one source order incorrectly. This fix only prevents recognized rows from disappearing when their quantity is empty/zero. The database has no general PO quantity maximum. An extremely large positive quantity can still be rejected by existing save rules and counts as a failed PO.

## Proof cases
- When one PO in a two-PO batch has a cleared row quantity, then that PO remains visible with a row error after Import, the count includes only the other complete PO, only the complete PO is sent, and the screen does not show full success or close. Verify in component test and local browser with invented OCR input.
- When one PO in a two-PO batch cannot be read, then its parse error stays visible, only the readable PO is sent, and the screen does not show full success or close. Verify in component test and local browser.
- When every quantity on one PO is cleared, then that PO still shows an error and is counted as failed, not silently skipped; another complete PO can proceed. Verify in component test.
- When the quantity is restored to a finite positive value, then the row is included in that PO's RPC payload. Verify in component test and local browser.
- When staff explicitly removes a row, then it is no longer required. If this leaves zero rows, the PO shows an error and is not sent. Verify in component test.
- When staff removes just an incomplete line, then the remaining complete lines are sent. Verify in component test.
- When a quantity is zero, negative, or non-finite at the PO handler boundary, then that PO is refused before its save call. Verify zero OCR, negative and non-finite quantities by component tests.
- When a recognized zero-quantity noise row exists, then only its PO is blocked until the row is removed or completed. Verify in component test.

## Open business decisions
None. Mason's instruction to require completion of a line with entered details or explicit removal, plus his 2026-12-13 decision for unreadable POs, settles these cases.
