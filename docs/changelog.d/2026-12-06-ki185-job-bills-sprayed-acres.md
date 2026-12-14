## 2026-12-06 — A finished job bills and takes stock for the acres actually sprayed (KI-185, #2176)

- `20270420150100_job_bills_sprayed_acres.sql` makes job completion take stock for what was sprayed
  (each chemical line scaled by acres sprayed / planned) and keeps the sprayed and planned figures on the spray record;
  Transfer to Invoice and the office auto-draft bill each grower's sprayed acres, sprayed quantities and per-acre fee
  from that record. Under the sprayed-acre rules, a grower with 0 sprayed acres gets no invoice. Completion refuses zero
  sprayed acres when the job had positive planned acres. When every field has zero planned acres and the job has zero
  sprayed acres, completion can still take stock from the plan. Whole-job billing can use the planned quantities.
  A multi-owner job with no billable acres cannot be split into invoices. Completion rejects bad, unknown, or
  repeated per-field acres. A field the phone does not list keeps its planned acres. A job using the sprayed-acre rules
  and filled from a customer's booking draws only what was sprayed, so the
  unused booked product stays on the booking (Taha's booking calculation `_sync_quote_job_reservations` re-emitted). Jobs completed before
  the migration bill their plan as before. Direct writes to `application_records` and `application_record_fields` are
  closed (only the definer functions and the service role write them).
- Proof: `node scripts/smoke/prove-job-sprayed-acres-real-schema.mjs` (JOB_SPRAYED_ACRES_PROOF_PASS).
