## 2026-12-09 - Test former applicator marker visibility

Test the field-marker access boundary after a job is reassigned: the former applicator can still see the field through their own spray record, but the marker and save receipt remain hidden until job access returns. The separate marker-retention proof improvement remains in PR #3371.

The existing field-marker known-issue note remains open in #3371's changed files. Reconcile it under #3225 after that PR clears; register this proof for automatic runs after the overlapping package changes clear.
