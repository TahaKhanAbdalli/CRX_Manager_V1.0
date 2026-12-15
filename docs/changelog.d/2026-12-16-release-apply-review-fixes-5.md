## 2026-12-16 - Batch jobs start only from field work, Record Anyway activity entries name no receipt (v0.5.0 apply review 5)

- A new batch job is always saved as scheduled; a save that asks for any other status is refused and nothing is saved. The job page never sends a status, so it is unchanged.
- A batch job moves to in progress only from field work: its first confirmed load, a saved work pass or Job done. Any other change that tries to start it is refused. Jobs that take stock at completion are unchanged.
- The activity entry left when someone uses Record Anyway on a duplicate check or payment now reads the same for everyone and names no earlier receipt, date, number or amount. Admins still see the matching receipt in the financial audit log.
