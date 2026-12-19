# Behavior contract: Schedule job only by the booking's rep and admins (#3866)

Read at staging `3ef3edb3bb` (2026-12-14). Issue: #3866. Mason's rule, 2026-12-14: "only the booking's rep and admins".

## 1. Outcome and authority

**Business result.** A spray job can be made from a planned quote (booking) section only by:
- an active admin, or
- the active sales rep who is the booking's rep.

Every other sales rep is refused. Office and applicator users are already refused.

**Who is "the booking's rep":** the active sales rep saved as `quotes.salesman_id`, and nobody else. There is no creator fallback, and order credit (`_quote_rep_20270125`) stays separate. Reasons:
- It is Mason's plain wording.
- Since PR 3a (20270426170000), every new quote a rep makes names that rep, and an admin's new quote names the customer's rep.
- Production has 0 quotes (read-only check, 2026-12-14), so no live booking loses a rep through the dropped fallback (Astra cold challenge, finding 101).

A booking with no rep, or with an inactive or admin rep named, can be scheduled only by an admin.

**Smallest change.**
- **Database (PR A).** One new migration re-emits `_create_job_from_quote_section_replay_impl_20261015`. The newest body is in 20261204100000_ki18_batch1_chicago_today.sql:3356, and the new body keeps every line byte for byte except one added check. Right after the existing `SELECT ... FOR UPDATE` on the quote, and before the status checks, it adds:
  ```sql
  IF NOT public.is_admin() AND (v_quote.salesman_id IS DISTINCT FROM v_actor
      OR NOT EXISTS (SELECT 1 FROM profiles WHERE id = v_actor AND role = 'sales_rep' AND is_active))
  THEN RAISE EXCEPTION 'QUOTE_NOT_YOUR_BOOKING' USING ERRCODE = '42501'; END IF;
  ```
  The public wrapper (20261123110000 batch4e:885), its grants and its replay binding are unchanged. No new table, flag or helper is added.
- **Screen (PR B, after A is live on staging).**
  - `QuoteBuilder.tsx` shows Schedule job only to admins and the booking's rep. It reads `salesman_id` with the quote.
  - It maps `QUOTE_NOT_YOUR_BOOKING` to a plain message: "Only this booking's rep or an admin can schedule a job from it."
  - `src/lib/rpcErrors` gets the new code.

**How the server enforces it.** The impl is `SECURITY DEFINER`, so RLS does not apply inside it. The check uses `auth.uid()` (already `v_actor`), never a value from the screen. The quote id and section id are only locators. The function already checks that the section belongs to that quote.

**Why the check sits after the row lock.** An admin changing the booking's rep (`save_quote` takes the same quote row lock) and a scheduling call are then serialized. The check reads the rep as of the lock.

## 2. State and failure

- **Automatic record changes:** none. The rule only refuses.
- **Rules that always hold:** no sales rep can create a job on a booking whose rep is someone else. The existing guards are unchanged: planned, status, sent-price lock, one live job per section, a field required on the screen.
- **Existing rows:** existing jobs are untouched. Production has 0 quotes and 0 jobs from quotes (read-only, 2026-12-14). On staging, test bookings with no rep become admin-only. The PR reports the read-only count `SELECT count(*) FROM quotes WHERE is_planned AND salesman_id IS NULL`.
- **During rollout:** the deployed screen still shows the button to other reps. Their click is refused with a raw error until PR B ships. That is acceptable for the few days between the two PRs.
- **Timing:**
  - Double click and retry: idempotency is unchanged. A replay of a job already made returns the stored result before the new check runs, so a retry never errors after success.
  - An admin reassigning the rep mid-click: serialized by the row lock. Whoever commits first wins, and the other side sees the result.
  - A late reply after navigating away: an existing issue, #3868, unchanged.
- **Undo and history:** a refusal writes nothing: no job, no activity row and no idempotency receipt. That is proven by before-and-after counts. The undo script restores the current impl body, but only if the installed body's md5 still matches this migration's, so it can never wipe a later fix.
- **Unsaved edits:** covered by #3870, where Schedule job refuses until the quote is saved.

## 3. Delivery

- **PR A (database):** the migration, plus a `docs/changelog.d/` record, the undo script `scripts/smoke/schedule-job-rep-only-reverse.sql` (it restores the current impl body), and a real-schema prover test. It targets staging only after v0.4.0 applies (hold until 2026-12-14 apply).
- **PR B (screen):** merges after PR A is live on staging.
- Both are in Taha's quote lane and wait for his Approve. Sol is needed on both.

## 4. Proof cases (local database, test data; screen cases in the local browser)

1. When the booking's rep (`salesman_id` = them) schedules a section, then a job is created.
2. When a different active sales rep calls the function on that booking, then it refuses `QUOTE_NOT_YOUR_BOOKING`, and no job, job_fields or job_chemicals row exists.
3. When an admin schedules on any rep's booking, then a job is created.
4. When an admin reassigns the booking to rep B, then rep A is refused and rep B is allowed. When the admin clears the rep, or names an admin, then only admins are allowed.
5. When the creator is a sales rep but `salesman_id` names someone else or nobody, then the creator is refused.
6. When the named rep is made inactive, then they are refused, as is everyone except admins.
7. When the same idempotency key is replayed after a success, then the original job is returned, even if the rep changed since.
8. When an office user or an applicator calls it, then `INSUFFICIENT_ROLE` is raised, as before.
9. **Downstream:** on the same seeded booking, the job created by the new body equals the old body's job in every copied column: job date, season, notes, total acres, totals, commission split and created_by. Its job_fields, job_chemicals and activity row match too. This is compared column by column.
10. **Screen (PR B):**
    - Another rep opening the booking sees no Schedule job button.
    - The booking's rep and an admin see it, and it works.
    - A refused call shows the plain message.

## Settled
- **Who is the booking's rep:** the saved `salesman_id` only (see section 1).
- **Error order:** the ownership refusal comes before the status checks, so another rep learns nothing about the booking's state. That is a technical choice.

## Cold challenge (Astra gpt-6.3-astra high, 2026-12-14)
Astra returned 109 findings. Taken:
- saved-rep only, with no creator fallback and order credit kept separate (101, 102);
- before-and-after side-effect proof (75);
- column-by-column regression (97);
- reassignment, clear and inactive cases (90, 94);
- an undo script that checks the installed body before replacing it (81).

Already handled by #3870: unsaved edits (65, 106). Already filed: cancelled-job replacement and two quick schedules (66, 67) in #3868.

Declined as rare or outside this change, per the contract-review rule of fixing normal-work findings only:
- refusal history logging (74): ordinary errors are enough;
- a production stop-condition dashboard (88);
- a legacy browser case (100): production has 0 quotes;
- a four-way compatibility matrix (86): the old screen with the new database is covered by the rollout note, and the new screen never ships before the database.

## Mason's decisions
1. **Rule:** only the booking's rep and admins (2026-12-14).
2. **The booking's own rep without Job Schedule page access: ALLOW** (2026-12-14). The function adds no page-access check. The screen stays on the booking after a successful schedule, showing the success message with the job number, instead of sending a rep without the 'jobs' page to a job page they can't open. Extra proof case: a rep with 'jobs' in denied_pages schedules their own booking, the job is created, and they stay on the booking.
