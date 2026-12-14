# Start, completion and reprint (#3711, #3712, #3545)

## Rules at staging fac6799be3

Mason, Dec 13, 2026. Active admins and Office staff can Start and Complete. Active reps must have Jobs access and be the selling rep (quotes.salesman_id) for a booking job or the job creator (jobs.created_by) otherwise. Missing ownership grants no rep access. Apply the same Start rule to batch jobs. Keep batch close separate. Keep the whole-job and dispatch applicator rules, including full coverage for completion. Office gains only these database actions. General editing, direct table reads, invoice rights and cost visibility stay unchanged. JobDetail offers buttons to all reps today. Older screens can receive a refusal pending separate screen coordination.

Change the private Start and Complete implementations from 20261217100000 and 20270424030000, the job version trigger, and the job permission check in stage_offline_action from 20270416140000. Its unlocked check is preliminary. Processing rechecks the locked job. Pin the source bodies before replacement, including staging hash 6459f1fc5389f2685fa1a675f6026248. Keep row policies, private grants, signatures and actor checks. Include Office in the complete_job wrapper role check. An exact retry with the original operation, actor, payload and key returns its receipt even after access changes (KI-73). A fresh key faces current status and authority. Refusal rolls back the single call. Office Start and Complete remain separate transactions.

Mason, Dec 13, 2026. Ignore whitespace-only notes. Keep a single text once, including when both match. Preserve distinct text as Planned and Completion on separate lines, including any automatic Untitled plan. Keep the completion snapshot, old filings, billing, stock and undo rules. No backfill. Expect identical results across migration for SELECT id, notes FROM public.application_records WHERE source_type='job' ORDER BY id.

Keep the prior job version only when print metadata changes alone. Compare the entire row except printed_at, last_printed_by and generated remaining_acres. Keep strictly increasing versions on every other update including dispatch touches and mixed changes. Job locks order competing writes.

New migration files, ledger, changelog and local tests. Database first after #3453 merges and is applied. Recover by reviewed forward migration restoring prior filing or version logic while preserving ownership and filed history.

## Local proof with invented jobs

- Show old outcomes first. As signed-in callers verify another rep and a rep on a creatorless job cannot Start or Complete. Check job, activity, receipt, record, stock and billing effects. Owner, admin and eligible applicator still work. Check exact retries.
- Read filed application records and completion snapshots for both notes, completion only and blank completion, including offline processing. Check single stock movement.
- Keep a phone form open through an office print. Submit the original version successfully with print audit retained. An acreage edit must instead refuse before writes. Check reassignment, removal, mixed edits, offline conflict and retry in SQL.
- Verify signatures, grants, trigger and policies on a fresh local schema. Production excluded.

## Clarifications from the independent challenge

- The print exception requires at least one actual change in printed_at or last_printed_by and equality of everything else, including updated_at, except generated remaining_acres. An identical parent write still advances the version. Exercise an equal-acre field replacement through save_job as well as an acreage change. Do not turn a child-only edit into an accepted stale completion.
- Apply the same rep rule in the job branch of stage_offline_action (20270416140000). Preserve its delivery branch, exact lost-reply match and previous receipts. A new unauthorized saved action must go to needs_review with NOT_AUTHORIZED. Existing queued work is checked again by complete_job when processed. Keep the existing online refusal wording for offlineSync. The offline refusal receipt is intentional. It makes no application or inventory change.
- The snapshot is job_applied_info.notes. Application Records fetches application_records.*. Admins and reps can read the filing, as can its named applicator (app_records_select, 20260430230000). FieldDashboard exports notes via get_field_dashboard (active admins and reps, 20270416010000). Verify that reader too. No changes to reader permissions.
- Keep JobDetail button alignment tracked under #3711. If a legitimate caller is blocked, have an admin handle the job, pause rollout and correct the restriction in a reviewed forward migration. Restoring access beyond the agreed rule requires an owner decision. The release hold comes from Mason's instructions on Dec 13, independent of repository release policy.
- The recheck cited an older grant to change job creators. 20270303110000 lines 100–126 revoked all authenticated column writes and dropped jobs_update. Verify that on the local catalog. Keep existing policies. Check later BEFORE UPDATE triggers and confirm a print leaves the whole business row unchanged, including completed_at (maintained by trg_stamp_job_completed_at, 20261217100000).

## Booking and Office decision, Dec 13

Mason selected the selling rep for booking jobs even when an admin scheduled the work. Resolve the current booking through the locked job. Confirm any section belongs to that booking. Do not fall back to the scheduler for missing or inconsistent links. Lock the selling assignment during the action. No quote writes. Use the same private staff check for saved work. The job trigger from 20270129150000 also checks the booking creator. Use the selling rep for at-completion job completion there, retaining other transitions and batch review rules. No change to the delivery branch, automated draft eligibility or job service rule.

Prove active Office can Start and Complete, other office privileges stay unchanged, and denied Jobs access prevents an owning rep. Test separate seller, creator and scheduler, missing seller and reassignment while queued. Check partial dispatch, both distinct, identical, blank and single notes and field history.

## Rollout and verification

The number generator also checks role. Admit active Office only in the existing complete_job context and keep direct client execution closed. Office can use the database action but still needs separate screen work under #3711. Admin and rep automatic drafts stay unchanged. Batch Start follows the seller, while separate field review keeps its prior rules. Apply after the selling rep migration 20270426170000. Before release, check the selling rep screen and count affected legacy jobs with this read-only query. Admins, Office and eligible applicators can act without a named seller.

```sql
SELECT j.quote_id IS NOT NULL AS booking_job, count(*) AS jobs_without_an_eligible_rep
FROM public.jobs j
LEFT JOIN public.quotes q ON q.id = j.quote_id AND q.deleted_at IS NULL AND q.customer_id = j.customer_id
LEFT JOIN public.quote_sections s ON s.id = j.quote_section_id AND s.quote_id = q.id
LEFT JOIN public.profiles p ON p.id = CASE WHEN j.quote_id IS NULL THEN j.created_by ELSE q.salesman_id END
  AND p.is_active AND p.role = 'sales_rep' AND public._field_work_is_office(p.id)
WHERE j.status IN ('scheduled', 'in_progress') AND j.deleted_at IS NULL
  AND (p.id IS NULL OR (j.quote_section_id IS NOT NULL AND s.id IS NULL))
GROUP BY 1;
```

The current local catalog confirmed no direct authenticated creator update. The only later trigger that fires during a print maintains completed_at according to status. Production has not been queried.

## December 14 review of the newly admitted completion paths

KI-185 and the November 22 decision require actual acres to drive filing and stock. This is a database-first change. For active billing Office staff, and for a booking seller who is not the booking creator, require the actual acres for every job location, each with a valid field, before a new completion. Refuse an empty list, missing, unlinked or duplicate fields, no fields, or all zeros. Apply existing numeric and maximum-size checks. FieldView pre-fills planned acres. A submitted list alone cannot confirm them. Require the boolean acres_confirmed=true from an explicit review of those values, online or queued, and the job version reviewed by the user. A future screen must show each field and its actual acreage, never silently set the flag, and clear confirmation on edits. Until then, existing screens cannot complete through the new grants. Online uses expected_job_updated_at. The offline processor forwards the snapshot it already checked under lock. Take the same retry-key lock as online before the job. Preserve previous paid, filed and offline receipts. A staged copy processed after online success can still require office review (#3045). Keep exact successful retries before revalidation. A refusal leaves the job, stock, filing and billing untouched. A previous Start is a separate action and stays started.

Retain the pre-existing paths for admins, applicators, standalone owners and sellers who also created their booking. The creator comparison is for compatibility only and never grants ownership. Preserve separate batch close. Job Detail sends no acres or version today. For newly admitted paths, refuse those submissions with a clear message until the office form supplies both. Do not infer acres from notes. Preserve the phone payload, offline intent matching and current signed-in user policies. Do not change stock math, reservations, billing or invoice rules.

After acquiring booking locks recheck Jobs access, keep the current role and permission through the write, and avoid booking locks on the already-started no-op. Keep the existing crew refusal for applicators. Give staff an accurate refusal without exposing job details. Show the prior 40-of-80 mistake locally with the actual form payload. Verify all checks with invented data and actual signed-in roles. Include 8 of 10 Office, skip automatic drafting, partial seller completion, retries, incomplete coverage, a changed version, a denied seller and a matching offline receipt. Show that existing callers continue to work. Rollback by reviewed forward migration preserving ownership and actual-acre requirements.

The 2026-11-22 KI-185 decision calls for office per-field inputs in a separate screen change. Until then, an old form cannot complete via a newly granted path. Start and Complete remain separate. Reopen the started job to review its current version. Protect the job from changed assignments and staff from misleading split-crew errors. Do not infer approval to change the screens.

On December 14 the prior branch filed 80 acres and took 80 units on the seller path with the Job Detail payload containing only “40 acres sprayed” and weather inputs. The focused independent challenge also required testing a zero stored total, a denied seller, automatic drafting and the offline lock order. Receipt staging on its own is not evidence of a completed application.

On the original local schema a second rep started and completed the job. The filed note contained just the plan while the completion snapshot held the actual note. Printing during the phone form triggered JOB_CHANGED_SINCE_LOADED. Recheck migration order against the live list before applying, after #3453. The local registry predates the release candidates.
