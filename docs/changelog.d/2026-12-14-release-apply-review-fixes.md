## 2026-12-14 - Payments need a method; broken $/acre values cleaned (v0.5.0 apply review)

- Every payment must say how it was paid (check, ACH, cash, credit card, wire or other). A payment with no method is refused, so every payment goes through the duplicate warning. The payment screens already always send a method, so nothing changes for staff.
- A one-time cleanup fixes any quote line whose rate or per-acre figure was not a real number: its $/acre and oz/acre are blanked, or, on a hand-typed line with a valid rate, refigured from that rate. There were none live on 2026-12-14. Quantities, prices and totals are untouched.
