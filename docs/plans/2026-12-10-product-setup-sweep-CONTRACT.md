# Product-setup actor sweep disposition

## Outcome and evidence

For #3324, re-review the existing `apply_product_setup` actor exception after its update helper changed. This changes only the sweep record, not app behavior, money, stock, permissions or live data. At source commit `65f734effd680583bc8a00d1f11c4ba583d55494`, the existing actor exception pins the wrapper, update helper, `auth.uid()` and `is_admin()`.

Read-only function-definition checks against project `rhyzpcqhnizqbxphqdkr` on 2026-12-10 found that the live wrapper and update helper both derive the actor from `auth.uid()`, refuse missing or mismatched identity, and require an active admin before writes. The wrapper delegates update rows to that helper before its own check; the helper performs its own check before reading or writing. The helper is owned by postgres and its direct ACL is `{postgres=X/postgres}`. The changed helper body comes from `20270417100000_product_msrp.sql`: it validates and writes the new MSRP-in-cents field; actor, role and retry logic remain unchanged. Its product-change-history trigger takes the actor from `auth.uid()` and added the MSRP field to its history list. The existing sweep contract captures also bind bodies, owners, settings and effective Data API execution privileges. Review of the precise live chain and grants must be repeated if any of those contracts changes.

## Proposed change and proof

- Update only the helper's contract fingerprint in the existing actor-forgery entry, retaining the suspect-parameter binding and every other pin; append the new review evidence and set its date to 2026-12-10. Do not add a general exception or change the detector. The separate cost-exposure finding for this function remains for its own review.
- Using the current live capture, the existing matcher must clear this one entry; a changed or missing wrapper, helper, identity or admin contract, or a changed suspect parameter, must still fail closed. The standing matcher regression test and actual read-only sweep prove those cases.
- Other actor and cost findings, and the audit, field and inventory findings, remain visible. This partial work does not claim the overall sweep is clean or close #3324. No unresolved business decision is assumed.
