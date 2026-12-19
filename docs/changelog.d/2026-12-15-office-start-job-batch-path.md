## 2026-12-15 - The database refuses a Billing Office Start on a batch job (v0.5.0 apply review)

- Billing Office has no Start button (the Job Schedule and Field Crew screens are not open to that role); this closes the database route behind it.
- The database now refuses a Start from an Office user on a batch job with a clear message: a batch job starts with its first confirmed load or saved work pass, so its start time always comes from real field work. An at-completion job is unchanged.
- Admins, the job's own rep and applicators start jobs exactly as before.
