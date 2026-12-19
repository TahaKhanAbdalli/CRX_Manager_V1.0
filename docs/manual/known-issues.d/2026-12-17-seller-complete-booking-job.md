## 2026-12-17: A selling rep can start, but not complete, a job from a booking someone else created on the job page

**Severity:** LOW. **Area:** Jobs. **Status:** OPEN, screen work tracked in #3711 and #3806.
**Owner:** Taha (CRX engineering).

1. Since v0.5.0 the rep who sells a booking may complete its job even if another user created the booking. The save then asks for the started job's version, the field acres and a confirmation.
2. `JobDetail.tsx` sends none of the three, so Complete Job starts the job, then refuses with "Review the started job and confirm acres..." and leaves it in progress. `FieldView` sends the first two but not the confirmation.
3. Effect: nothing is saved wrongly. An admin can complete the job.
4. Fix: send the version, acres and confirmation from both screens, or hide Complete for that case until they do.
