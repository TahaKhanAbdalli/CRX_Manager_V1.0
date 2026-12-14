## 2026-12-10 - Run both field-marker retention proofs together

The field-marker retention proof now runs the former-applicator check automatically when the retention proof command runs. Together the checks cover receipts for markers saved after the upgrade and the visibility of a marker and its receipt after job reassignment. This closes the test gap in #3225 and removes its outdated known-issue entry.
