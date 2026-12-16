## 2026-12-16 — PR #4123 (quoting release): a typed quantity stays the job's quantity, and the rep confirms it

**Decision (Mason, 2026-12-16):** "A is right. Show both numbers and have the rep confirm or go back and refigure before the job is created. Keep tonight on track. We can look at B later if it comes up in real use." (Slack DM to Taha, 16 Dec, about 4:05 PM Central.)

**Why:** a quantity entered by hand no longer moves when the rate is corrected (Mason, 2026-12-14). Sol round 6 raised as a HIGH that a job scheduled afterwards takes the whole typed quantity: 100 gal typed, then the rate corrected to 0.4 gal on 100 acres, gives a 100 gal job where rate × acres is 40 gal. Mason was offered A, keep the typed quantity and ask the rep first, or B, the job always takes rate × acres.

**What this forbids/implies:**
- The job takes the typed quantity: that much is held, taken from the booking and billed.
- Before the job is created, the quote screen shows the typed quantity and rate × acres for each line that differs, and the rep confirms or cancels and refigures (`typedQuantityNotes`). A line that cannot be compared is shown too, never passed as a match.
- A consequence of choosing A over B (not Mason's own words): the database job function (`_create_job_from_quote_section_replay_impl_20261015`, `20270427160300`) stays unchanged and copies `total_units_needed`.
- B waits until it comes up in real use. Do not build it without a new decision from Mason.
