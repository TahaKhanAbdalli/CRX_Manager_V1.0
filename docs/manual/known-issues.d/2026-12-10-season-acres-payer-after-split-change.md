## 2026-12-10 — Season acres report can credit a new payer for an already-invoiced job after its Field Setup split changes

**Severity:** MED (Luna 2026-12-10 on the season-acres payer fix), deferred. **Area:** Field application reports / billing splits. **Status:** OPEN. **Owner:** Taha (the fix is in the invoice writer). **Tracked:** `20270423140000_season_acres_credit_payer`.

The season acres report credits each field to whoever pays for it on the job: the split saved on the job, else the field's current Field Setup split, the same rows Create Invoice bills. A job with no split saved on it that was invoiced before its field's Field Setup split changed (for example a new split version taking effect next season) keeps its old payer on the invoice, while the report credits the new payer. The invoice stores no per-field payer, so the report cannot read the billed one back. Job Detail and the reports' billed-customer list behave the same way today.

**Fix:** have the transfer record the per-field payer split it billed (an invoice-writer change, Taha's lane), then have the report read that record for invoiced jobs.

**Workaround:** for a past season's acres by payer, check the invoices for jobs whose fields changed payer since they were billed.
