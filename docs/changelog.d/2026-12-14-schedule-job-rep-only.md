## 2026-12-14 - Schedule job only by the booking's rep or an admin (database)

- Migration `20270428130000_schedule_job_rep_only.sql` (local candidate, not applied; restamped at merge).
- **Before:** any active sales rep could make a spray job from any rep's planned booking.
- **Now (Mason 2026-12-14, #3866):** only an active admin, or the active sales rep saved as the booking's rep, can schedule a job from it. Other sales reps get `QUOTE_NOT_YOUR_BOOKING`. A booking with no rep saved, or an inactive or admin rep, is admin-only. A rep without the Job Schedule page may still schedule from their own booking (Mason 2026-12-14).
- Unchanged: every other scheduling rule, order credit, existing jobs. A retry of a job already made still answers that job.
- The screen still shows the button to other reps until the screen PR (#3866 part 2) hides it; their click is refused.
- Proof: `node scripts/smoke/prove-schedule-job-rep-only-real-schema.mjs` prints `SCHEDULE_JOB_REP_ONLY_PROOF_PASS` (Docker). Rollback: `scripts/smoke/schedule-job-rep-only-reverse.sql`.
