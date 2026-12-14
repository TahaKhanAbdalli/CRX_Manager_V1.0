## 2026-12-10 — Job and invoice cost can differ after catalog conversion (#3330)

Job saves use the saved catalog rate for the job's internal cost. The job invoice transfer computes its cost from the catalog at invoice time after converting the billable quantity to the sold unit. A job with 1,600 oz at a saved $10/lb remains $1,000 in the job. If the catalog later rises to $20/lb, an invoice for the same 100 lb records $2,000 of internal cost.

Follow-up for the invoice lane. Decide whether invoicing should keep using then-current catalog cost or use the job's saved cost basis. Verify the actual billed quantity, split allocations and margin reports for the chosen rule.
