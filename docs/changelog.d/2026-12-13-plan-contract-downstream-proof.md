## 2026-12-13 - Plan contracts prove downstream business results

`plan-contract` Step 2, "Proof cases", now asks for every business result that depends on a changed value, proven by running the real downstream reader on the record each affected write path produced, and for a defect, a first run showing the check fails on the faulty version. On PR #3656 a rollover-trigger change left rolled-over orders crediting no sales rep; the prover ran the order-credit reader only on a non-rolled quote, so seven reviews passed it.
