## 2026-12-14 — Scheduling from a booking follows #3886's rule (#3751) on `codex/booking-draws-3503-3546` Sol round 7

**Decision (Mason, 2026-12-14):** #3751 follows #3886's rule for scheduling a job from a booking: only an active admin, or the active sales rep saved as the booking's rep, may schedule, and that rep does not need the Job Schedule page. #3751's earlier Job Schedule page check and cross-rep scheduling are dropped. The scheduling migration is rebuilt on #3886's function body and adds only the mixed-unit refusal.
**Sol rerun approved by Mason:** yes

**Why:** #3886 merged into staging on 2026-12-14 and changed the same scheduling function. Taha's review found that #3751 was built on the older body, so the staging database run would stop, and loosening the check would have removed #3886's rule. Mason's newer #3866 rule wins over #3751's original plan.

**What this forbids/implies:** `20270429070000_quote_job_schedule_checks.sql` requires #3886's installed body before it applies and keeps `QUOTE_NOT_YOUR_BOOKING`. The quote screen shows Schedule job only to an admin or the booking's rep; a rep without the Job Schedule page stays on the booking after scheduling.
