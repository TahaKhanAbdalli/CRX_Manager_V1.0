## 2026-12-10 - Field reports: partial sprays print what was sprayed; season acres credit the payer

Two fixes from Taha's 2026-12-09 staging audit.

- **Partial spray (#3242 audit):** the Chemical Application Report, the Chemical Summary and the applicator sheet (from the Jobs list and from the job page) now print what was actually sprayed for a finished job: each field's sprayed acres and each product's sprayed quantity, from the job's spray record. A field with 0 acres sprayed shows 0. The applicator sheet's billing-split table splits the sprayed acres too. They now agree with stock and the invoice (planned 100 ac / 200 Pt, sprayed 80 ac → the report shows 80 ac / 160 Pt). Jobs not yet finished, or finished before KI-185, still print the plan.
- **Season acres report (#3150 audit):** a field's acres are credited to whoever pays for it on that job (Mason, 2026-12-10), the same payer the invoice bills, instead of the job's customer. A field split between payers credits each payer their share. The service totals are unchanged. Migration `20270423140000_season_acres_credit_payer.sql`.
