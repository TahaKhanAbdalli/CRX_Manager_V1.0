## 2026-12-14 - v0.4.0 migration records APPLIED LIVE; live-state stamps

Release v0.4.0 (#3453) merged to `main` as `55cbd8111` (tag `v0.4.0`). Its 33 migrations were applied
live on 2026-12-14 between 08:27 and 09:21 UTC (2:27 to 3:21 AM Central), one file per call, ledger
`20261214082705` to `20261214092124`. Each call picked its copy by sha256 and returned `ledger_sha_ok`.
Read-back after the last row: 33 ledger rows, names equal the 33 release files in stamp order, M4
billing switch still OFF. The per-row versions are in the "Applied live" comment on #3453.

- The 33 records in `docs/reference/migrations.d/` now open with APPLIED LIVE, the UTC and Central time
  and the ledger version.
- `CURRENT_STATE.md` and `KNOWN_ISSUES.md` "Last verified" move to 2026-12-14 for the live ledger only
  (latest live row `20261214092124`). CURRENT_STATE records the release, the three rolled-back live
  smoke chains (`record_opening_balance`, `get_detailed_statement_data`, `get_invoice_early_pay`, all
  pass, residue 0) and that `send-email` / `send-delivery-receipts` are not redeployed yet.
