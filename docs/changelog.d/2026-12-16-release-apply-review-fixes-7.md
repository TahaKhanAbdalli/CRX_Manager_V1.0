## 2026-12-16 - Receipt and payment activity is for admins and Office only; every job starts Scheduled (v0.5.0 apply review 7)

- Activity entries about receipts, payments, prepayments, checks (returned checks included), voided invoices, write-offs, refunds, allocations, credit memos and Record Anyway are now shown only to admins and Office users. Sales reps and field roles no longer see them on the dashboard, the customer timeline or the field page; every other entry is unchanged.
- Every new job is saved as Scheduled. A save that asks for any other status is refused and nothing is saved; Start, field work, Complete, invoicing and Cancel move it on as before. The job page never sends a status, so it is unchanged.
- The server key can no longer change jobs directly; jobs change only through the app's own job actions.
