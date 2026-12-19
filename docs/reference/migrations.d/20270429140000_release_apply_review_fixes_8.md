**LOCAL CANDIDATE — NOT APPLIED.** Release v0.5.0 combined apply review, rounds 8 to 25 (rls-security-reviewer: four HIGHs, then three, two, three, four, two and three more, then two on 18 Dec, then one more fixed and two accepted, then two more, then three of five (two accepted), then three of four (one accepted), then one, then one (fixed in round 22); round 14 gave no verdict), `20270429140000_release_apply_review_fixes_8.sql` (SQL sha256: `c54cb85690b5d4b7ebe06dd345b6e71a9f7a71c236fda6e7ad54884343ad3a9c`). Rounds 9 to 25 amended this file in place before any apply.

- Apply after `20270429130000` in one transaction as `postgres`. Preflight refuses autocommit and refuses if `_activity_is_billing(text,text)` or `_activity_feed_from_billing_record()`, `_job_visible_to_caller()` or `_job_action_authorized_now(uuid)` already exists, then pins with owner, security mode, search path and grants: `_check_duplicate_receipt_20261213(...)` (md5 `8b8bdbb533516a29701f842f92737a4e`, from `20270429110000`), `_start_job_replay_impl_20261015(uuid,uuid,text)` (`ed05015351598b428fc58cea215c53c1`, from `20270429110000`), `_activity_row_hidden_from_caller(text,text)` (`819dbf02732897fc8799a023b254c8fe`, from `20270429130000`), `_complete_job_replay_impl_20261015(uuid,jsonb,uuid,text)` (`86353f999898888cd0bfcc172302f6b7`, from `20270428150000`), `complete_job(uuid,jsonb,uuid,text)` (`841a0b5fc92f5c9245fd3d16fcbca7a8`, from `20270429011900`), `stage_offline_action(...)` (`47e95e851c97a91acef3a3e1196bd2f1`, from `20270428150000`), `_edit_prepay_credit_replay_impl_20261015(...)` (`4d78fc3bcad1046cfe2bb26610f24270`, from `20270429100000`), `process_offline_action(uuid,text)` (`499e9b58a22430b2d657967ec1270699`, from `20270428150000`) and the unchanged `start_job(uuid,uuid,text)` wrapper (`4200e7e704d3adcedb556802c436ffe0`). Catalog checks: the lookup's only callers are `allocate_payment`, `_create_prepay_check_splits_replay_impl_20261015` and `_edit_prepay_credit_replay_impl_20261015`; `activity_insert` is the feed's only insert policy, exactly as `20270427170000` left it; `activity_feed` is owned by `postgres` with row security on and not forced (definer writers bypass the policy); the columns the feed triggers read exist and `write_offs.kind` allows exactly `write_off` and `early_pay_discount`; no role outside the reviewed set (authenticator, pg_write_all_data, postgres, `supabase_%`, service_role, owner members) can INSERT into `write_offs`, `prepay_applications`, `financial_audit_log` or `returns`, except authenticated on `write_offs`, which this migration revokes (postflight repeats the check with no exception); `jobs_select` is the only jobs read policy and reads `(is_admin() OR is_sales_rep())`; only `start_job` and `complete_job` call the private Start and Complete bodies. No role names are listed.
- Receipts, isolation (r8 H1): `_check_duplicate_receipt_20261213` (new md5 `6c8c2e8ddad8ea6eb5e5fed8edf21776`) first refuses any transaction whose `transaction_isolation` is not `read committed` (`RECEIPT_NEEDS_READ_COMMITTED`, SQLSTATE `0A000`). Every receipt writer calls it after taking the customer receipt lock and before writing, so one guard covers payments, Prepay Credits check create and edit. PostgREST runs READ COMMITTED; no `src/` change.
- Receipts, redacted warning (r8 H2, r9 H2): the token is `nonce || HMAC(key, nonce || bound inputs)` with a 32-hex nonce from `gen_random_bytes(16)`; a confirmation recomputes the HMAC with the nonce it sends (`^[0-9a-f]{96}$`), so a token whose match set changed is still stale. A returned check is left out of the matches only for active admin and Office callers (who may read returns); for everyone else it still matches (payments and Prepay Credits checks alike), so the decision and the redacted response never depend on reversal state. Swept: the other receipt and duplicate paths (Prepay Credits create and edit, returned check, outside refund) are admin or admin/Office only; `allocate_payment` sends its Record Anyway match list only to the admin-only audit log. `src/lib/paymentDuplicate.ts` treats the token as an opaque string; no `src/` change. A 64-hex token from a warning opened before the apply is refused and the screen shows a fresh warning.
- Billing activity (r8 H3, r9 H1, r10 H1-H2): `_activity_is_billing(text,text)` (md5 `4c7b750c10d9ff67a4576986af48578d`, invoker, IMMUTABLE) holds round 7's billing rule unchanged; `_activity_row_hidden_from_caller` (new md5 `de72a6298da182991934d9ecbd76c385`) calls it. `activity_insert` refuses every client billing row (no allowlist). New `_activity_feed_from_billing_record()` (md5 `66c0bca1a0174aba5fa0b5eb2a620bc0`, SECURITY DEFINER, owner postgres, no EXECUTE grants) and four `zz_activity_feed_from_billing_record` triggers write the entries the screens wrote, inside the operation, with the screens' event type, description, related entity and actor: `apply_write_off` (AFTER INSERT on `write_offs` WHEN `kind = 'write_off'`; early-pay discounts write none), `return_credited` (AFTER UPDATE OF status on `returns`, becoming `credited`; actor `credited_by`), `prepay_check_created` (AFTER INSERT on `financial_audit_log`, the one `prepay_credit_created` row per check), `prepay_applied` (AFTER INSERT on `prepay_applications`, one per application; actor `applied_by` or `auth.uid()`, so Office, admin and reps through `apply_prepay_to_invoice` and batch apply). No actor writes no entry, so the operation never fails on the feed. `write_off_reversed` and `commission_payment_voided` stay with their RPCs; commission payment create/post/batch (off until M16) and customer-wide prepay apply (disabled) are dropped. `src/` unchanged: `logActivity` catches the refusal and returns false (a Sentry event per refused call); WriteOffModal, Returns and PrepaymentManagerPanel ignore the result.
- Billing records (review verification item): effective INSERT before this migration: `write_offs` authenticated (table grant; policy `write_offs_insert_admin`, `20260727145843_inline_role_checks_require_active_profile.sql:406`, active admins) and service_role; `prepay_applications`, `returns` service_role only (returns: authenticated has UPDATE, and `enforce_return_lifecycle_rpc_owned` refuses status and credit changes outside the return RPCs); `financial_audit_log` none (the `financial_audit_insert` policy has no grant behind it); anon none. This migration revokes INSERT on `write_offs` from PUBLIC, anon and authenticated.
- Receipts, one decision (r11 H1): the lookup (new md5 `6c8c2e8ddad8ea6eb5e5fed8edf21776`) reads the caller's role once, after the caller's locks, and for the Prepay Credits edit (`p_kind = 'edit_prepay_credit'`, only that definer caller passes it; the lookup has no API grant) uses admin matching with an unredacted `match_count`, whatever the caller's role. The edit (new md5 `81181a0756c347952416b5cbbc7e826b`) reads its admin role once, after the month and receipt locks, and refuses (`PREPAY_EDIT_DUPLICATE_RECEIPT`) if a count is missing. Payments and Prepay Credits check create refuse on any match, so their decision never depended on redaction; their own role check is before the lock and only authorizes; round 12 adds the role re-read after the locks (below), which also refuses the edit kind to anyone but an active admin.
- Job ids (r8 H4, r9 H3, r11 H2-H3): a caller who cannot read jobs gets one refusal for missing, hidden and batch jobs. One helper decides it: `_job_visible_to_caller()` (md5 `1ecd2b4b7da59c96bb0773b918bb013f`, invoker, no API grant; admin or sales rep, as `jobs_select`), used by Start (missing job, stock path, status), Complete, `complete_job` and offline staging; the assigned applicator now gets the common refusal on a batch job too. `_job_action_authorized_now(uuid)` (md5 `aad1a173925a5eec881c467b0e2b9ff3`, SECURITY DEFINER, no API grant) is offline staging's own completion rule moved into one place; staging and offline processing (new md5 `6d6646250fbae1dfe21d519ca289076a`) both use it, and processing checks it before reporting a pending job receipt's snapshot outcome (`NOT_AUTHORIZED` instead of `TARGET_STATE_CONFLICT` for someone who lost the job), unless a completion under the same key already succeeded (it still replays). Start (new md5 `833269ab641feef91bb5be60a91b6351`): `Not authorized to start this job` for a missing job and Office's batch job. Complete body (new md5 `3669e015bfa4b7b80a945720023807f4`): `Not authorized to complete this job` for a missing job. `complete_job` (new md5 `3dee6dec122e07ff0b789abf6f02ac85`): the batch refusal, which ran before the job's authorization, is the common refusal for them. `stage_offline_action` (new md5 `9a4b479ec6dc5833e4adf4bae12357e5`): a missing job is `NOT_AUTHORIZED`, not `TARGET_NOT_FOUND`. `process_offline_action` maps Complete's refusals and is unchanged. Swept: every SECURITY DEFINER function in the release that takes a job id; the others take a quote id or are triggers. Admin and reps keep `Job not found` and `BATCH_JOB_*_FORBIDDEN` online; offline staging reports `TARGET_NOT_FOUND` only to an admin (round 12).
- Round 12 (H1-H4, each swept as a class): (H1) the feed trigger (md5 `66c0bca1a0174aba5fa0b5eb2a620bc0`) builds every description with `format()` and `COALESCE`; a Prepay Credits check saved with no number reads `Prepay check (no number) ($440.00) split into 1 bucket(s)` and commits with exactly one entry. Every branch was checked: write-off, return, prepay application and customer inputs are NOT NULL; the nullable ones are the check record's number, total and split count (`?` when absent) and the actors (no actor, no entry), and the insert falls back to the event type if a description were ever NULL. (H2) the lookup (md5 `6c8c2e8ddad8ea6eb5e5fed8edf21776`), which every receipt writer calls after its month and customer locks (`allocate_payment`, Prepay Credits check create and edit; Record Anyway is the same calls with a token; the preflight pins these three as its only callers), reads the caller's active role again for that writer's roles (payment: admin, sales rep, Office; check create: admin, Office; edit: admin) and holds the profile row `FOR SHARE`, so a deactivation or role change either is seen there or waits until the receipt commits (`RECEIPT_NOT_AUTHORIZED`, SQLSTATE `42501`; the precedent is `_job_staff_can_start_or_complete`). The edit (md5 `81181a0756c347952416b5cbbc7e826b`) holds its admin read `FOR SHARE` too, since its credit row lock follows it. Early role checks keep their messages. (H3) `_job_action_authorized_now` (md5 `aad1a173925a5eec881c467b0e2b9ff3`) applies `complete_job`'s caller rules for every role: an admin, Office, sales rep or applicator; never a batch job; Office only a live at-completion job; then the staging authorization. `stage_offline_action` (md5 `9a4b479ec6dc5833e4adf4bae12357e5`) reports `TARGET_NOT_FOUND` for a job only to an admin; applicators, Office and a rep who does not own the job get `NOT_AUTHORIZED` for a missing, batch or other job, at staging and at processing. (H4) `process_offline_action` (md5 `6d6646250fbae1dfe21d519ca289076a`) first takes the request lock and looks up an exact, unexpired completion receipt (key, `complete_job`, actor, `request_fingerprint` = `complete_job`'s fingerprint of the stored payload without `expected_job_updated_at`, `expires_at >= now()`, a successful result for this job with a record number: `stage_offline_action`'s rule); if found it marks the receipt succeeded with that result and returns it, before any access or snapshot check. Round 11's looser exception (key, actor, job only) is removed.
- Round 13: (H1) the private Complete body (md5 `3669e015bfa4b7b80a945720023807f4`) sends its status refusal (`Job must be in_progress ...`) through `_job_visible_to_caller()`: Office and the assigned applicator get `Not authorized to complete this job` for a scheduled or completed job, as for a missing or batch one; admin and sales reps (who read jobs) keep the status message. Start's status refusal was already gated. Sweep of every job-id RPC granted to `authenticated` in the final state: inside this release only that refusal was ungated; outside it, `get_job_billed_customers` (known, `Job not found` before its role gate), `record_job_pre/post_notifications` (admin and sales reps only), `confirm_field_load` and `get_mixable_job_recipe` (one refusal for any job not open on the batch path, missing included), `close_field_job` and `end_field_job_unsprayed` (Office's own batch field review). (H2) new `_complete_job_work_canonical(jsonb)` (md5 `108aefcc7b180226a529a21447d0da8a`, invoker, STABLE, no API grant) puts complete_job's work in one form: `expected_job_updated_at` and JSON nulls dropped, decimal strings as numbers via `trim_scale`, times as UTC `YYYY-MM-DDTHH:MI:SS.USZ`, `field_acres` as `{field_id uuid, acres_applied}` sorted by field id; values it cannot read are kept as sent. `complete_job` (md5 `3dee6dec122e07ff0b789abf6f02ac85`), `stage_offline_action` (md5 `9a4b479ec6dc5833e4adf4bae12357e5`) and `process_offline_action` (md5 `6d6646250fbae1dfe21d519ca289076a`) fingerprint that form. Compatibility for receipts saved before it (24-hour expiry): `complete_job` keeps an existing receipt's earlier fingerprint (the work as sent, without the precondition) for that key and actor; staging accepts either form of the sent work; processing accepts either form of the stored work. A pre-apply online receipt whose sent form differs from staging's stored form is the one case left to Office review, as before (round 15, 18 Dec, H3: accepted, see below).
- Round 13b (deliveries, same class as round 12 H3): `stage_offline_action` (md5 `9a4b479ec6dc5833e4adf4bae12357e5`) reports `TARGET_NOT_FOUND` only to an admin for either operation; an applicator, an unassigned driver or any other non-admin gets `NOT_AUTHORIZED` for a missing delivery as for one they may not complete. New `_delivery_action_authorized_now(uuid)` (md5 `ba723dfcfa8331f208863d603724a2fd`, SECURITY DEFINER, STABLE, no API grant) holds staging's delivery rule (active admin or sales rep, or the active driver the delivery is assigned to); staging uses it, and `process_offline_action` (md5 `6d6646250fbae1dfe21d519ca289076a`) checks it for a delivery receipt next to the job check, after the exact completion replay and before the snapshot outcome, so a driver who lost the delivery gets `NOT_AUTHORIZED` whether or not it changed. Sweep: `complete_job` and `complete_delivery` are the only operations either function accepts. Pre-existing limitation, not changed (round 13c): offline delivery receipts get no exact-replay lookup because there is no committed result one could return. `complete_delivery` keeps an idempotency receipt, but since `20270104` its fingerprint includes the completion evidence (`evidence`, `evidence_ref`, `email_receipt`), which `stage_offline_action` does not accept; `process_offline_action` calls it without evidence, and that path (`_complete_delivery_evidence_impl_20270104`) only replays a receipt in the pre-evidence form and otherwise refuses `COMPLETION_EVIDENCE_REQUIRED` (Goal 5, `20261022075000`): every offline delivery goes to Office review with nothing committed, and the office finishes it from the delivery page. Proven end to end as the assigned driver (stage, process: past the access and version checks, `needs_review` / `PAYLOAD_INVALID`, delivery still in progress).
- Round 15 (17 Dec): (H1) access read before a lock wait. `_cmp_choice` (md5 `d791e395870b5a6075a8b18dbfdc23cb`, from `20270429040000`), which the three Brand vs Generic choice editors call after their locks and writes, reads admin role, active status and page access again with the profile row held, on a save and on a replay. Same class: `_void_payment_replay_impl_20261015` (`798533bfc5dc455eae8e9a4753d71747`) and `_delete_prepay_credit_replay_impl_20261015` (`cb87a672d825bf750593f32e1050d561`), both from `20270429100000`, hold the admin's profile row from their role check; `_apply_label_correction` (`63cf847b865f0109f0bd17b572a6b5f7`, from `20270429100300`) reads the admin role again after its caller's locks; Start and Complete hold an applicator's profile row too. (H2) `_complete_job_work_canonical` writes times as exact epochs, so BC and AD years and the two infinities no longer share a fingerprint. (H3) `get_job_billed_customers` (`25f08d4a89223446bac495ea37446158`, from `20261217100000`) says `Job not found` only to callers who read jobs. (B1) the reviewed run starts at `20270427160600`. (M1) unchanged, known. The prover races a demotion against a waiting void and prepay delete in two sessions, before and after.
- Round 15, 18 Dec (release review): (H4, feed text) `_activity_feed_from_billing_record` (md5 `66c0bca1a0174aba5fa0b5eb2a620bc0`) writes `Return X closed at $0: no credit issued` when the return is credited with `total_credit_cents = 0` (the nothing-to-credit closure of `20270409110000`, no credit memo; the column is NOT NULL DEFAULT 0); a return with a credit total keeps `Credit issued for return X`. Event type stays `return_credited` (the billing classifier and screens key on it). The smoke checks a $0 closure and a credit-memo return; red with the previous file (the $0 closure read `Credit issued`). (H3, accepted by Taha, LOW, after v0.5.0) for about 24 hours after the apply, a phone completion staged offline before the apply whose same work was also completed online before it can go to Office review (`needs_review`, `TARGET_STATE_CONFLICT`) although the record exists: staging stored only its normalized copy and `complete_job` then hashed the work as sent, so the fingerprint cannot be recomputed. Nothing is lost or hidden and Office closes it. A fallback that matched on key, actor and job without the payload was tried and rejected in re-review: it could mark different work as filed. `process_offline_action` is unchanged by round 15. (H1, H2) accepted, LOW. All three: `docs/manual/known-issues.d/2026-12-18-v050-accepted-job-followups.md`.
- Round 16, 18 Dec (release review): (H3, acreage in the fingerprint) `_complete_job_work_canonical` (md5 `108aefcc7b180226a529a21447d0da8a`) keeps an explicit JSON null `field_acres` instead of dropping it with the other nulls, because the Complete body refuses that null (`FIELD_ACRES_INVALID`) but accepts omitted acres (planned acres): a retry under the key of a completion saved with omitted acres is now refused (`IDEMPOTENCY_INTENT_MISMATCH`; from round 17 `_complete_job_work_check` refuses it first with `FIELD_ACRES_INVALID`) instead of returning its success, and offline processing no longer marks such work `succeeded`. `stage_offline_action` (md5 `9a4b479ec6dc5833e4adf4bae12357e5`) refuses an explicit null `field_acres` (`PAYLOAD_INVALID: field_acres must be an array`; from round 17 the validator refuses it first with the writer's `FIELD_ACRES_INVALID`) instead of storing it as omitted acres (the exemption dates from `20260714171331`; the app always sends an array). `complete_job` and `process_offline_action` are unchanged. The smoke (`R16H3`) covers an online retry, offline staging and offline processing (a stored payload carrying the null); each was red with the previous file (success returned or `succeeded` recorded). (H1, H2) visibility only, accepted under Mason's 16 Dec rule: Brand vs Generic tables in the admin-readable weekly snapshots, and the field-work refusal order; `docs/manual/known-issues.d/2026-12-18-v050-accepted-job-followups.md`.
- Round 17, 18 Dec (release review): new `_complete_job_work_check(jsonb)` (md5 `f9e738c22176b30f1ec10b041a68768b`, invoker, IMMUTABLE, no API grant) holds the Complete body's payload checks (`field_acres` a list of objects, each `acres_applied` matching the body's `^([0-9]+(\.[0-9]*)?|\.[0-9]+)$` after trimming, same `FIELD_ACRES_INVALID` messages) plus applied volume: `actual_gallons_applied` omitted, null or a finite number of 0 or more, else `APPLIED_VOLUME_INVALID` (22023). `complete_job` (md5 `3dee6dec122e07ff0b789abf6f02ac85`) runs it before its fingerprint, and `stage_offline_action` (md5 `9a4b479ec6dc5833e4adf4bae12357e5`) before its own checks; the private Complete body is reached only through `complete_job` (preflight) and offline processing goes through `complete_job`, so neither changed. (H1) `-0` acres no longer replay a completion saved with 0 acres online or at staging (it stored them as 0 and could record `succeeded`); `0.00`, `.0` and the number 0 still replay it. (H2) negative, NaN, infinite and non-numeric volume never reach `job_applied_info.actual_gallons_applied` or `application_records.total_volume`. The smoke (`R17`) was red with the previous file on each path (online `-0` replay, staging `-0` recorded `succeeded`, staging `-5` gallons received, online `-5` gallons completed). App callers: Field View sends acres as non-negative numbers; both completion forms send gallons as the number field's text or null, so only a negative or non-numeric entry is now refused.
- Round 18, 18 Dec (release review; H2 and H4 accepted by a separate charter PR): (H1, legacy receipts) the stager before this release dropped an explicit null `field_acres` before saving `request_payload`, so at apply, after `LOCK TABLE offline_action_receipts IN EXCLUSIVE MODE` (holds off a stager or processor on the earlier bodies until commit), every `complete_job` receipt still `received` without `field_acres` goes to `needs_review` with `PAYLOAD_INVALID` and `Saved offline before v0.5.0 without acres sprayed. Check the acres sprayed on every field before completing this job.`; Office resolves it with the existing review screen (already completed or abandoned), and it is never sent to Complete (planned acres) or matched to a saved completion. Receipts with `field_acres` and delivery receipts are untouched; the postflight refuses the apply if one such receipt is still pending. The new stager refuses the null and keeps `field_acres` as sent, so a receipt saved after the apply without it means acres were omitted on purpose. Data change on live: only such pending receipts (count unknown here; no remote reads). (H3, application date) `_complete_job_work_check` (md5 `f9e738c22176b30f1ec10b041a68768b`) also refuses `actual_start_time` or `actual_end_time` that does not read as a timestamp or is not finite (`APPLIED_TIME_INVALID`, 22023), so Complete never derives `application_records.application_date` from `infinity`; `complete_job` has no separate time parameters and Start stamps `now()`. (H5, planned acreage) three `NOT VALID` checks, `quote_items_acres_finite_nonneg_chk`, `job_fields_acres_to_treat_finite_nonneg_chk` and `jobs_total_acres_finite_nonneg_chk`: blank or `>= 0 AND < 'Infinity'` (NaN sorts above Infinity in numeric, so it is refused too). Every new or changed row is checked, whoever writes it (quote writer, scheduler, job form); existing rows are not rescanned, so an existing out-of-range row would refuse its next update (live quote line acres read today: 0, 10, 13.33). The reverse drops the three checks; receipts sent to review stay there. Proof: H1 at apply in the prover (red with the previous file: the receipt stayed `received`); smoke `R18T` and `R18A`, red with the previous file (an `infinity` start completed; staging kept an `infinity` start; quote line acres -1 saved).
- Round 19, 18 Dec (release review; H4 accepted by a separate charter PR): (H1, H2, legacy receipts) the earlier stager also stored `"-0"` acres as 0 and kept non-finite times and negative gallons, and what the phone sent cannot be checked after the fact, so the round 18 apply-time step now sends **every** `complete_job` receipt still `received` to `needs_review` with `PAYLOAD_INVALID` and `Saved offline before v0.5.0. Check the acres sprayed, times and gallons before completing this job.`, with or without `field_acres`; delivery receipts are untouched, and the postflight refuses the apply if any completion receipt is still `received` (the table is locked `EXCLUSIVE` from that step to commit, so every such receipt predates the apply). Data change on live: every pending offline job completion receipt at apply time goes to Office review (count unknown here; no remote reads); Office resolves each with the existing review screen (already completed or abandoned) and the applicator re-enters the completion if needed. Defense in depth: `process_offline_action` (md5 `6d6646250fbae1dfe21d519ca289076a`) runs `_complete_job_work_check` on the stored payload before the saved-result replay; work it refuses never takes a saved result and goes on to `complete_job`, which refuses it, so the receipt goes to review (`PAYLOAD_INVALID`). (H3, resolved acreage) the private Complete body (md5 `3669e015bfa4b7b80a945720023807f4`) refuses with `FIELD_ACRES_INVALID: this job's planned acres are not a number of 0 or more. Correct the job's acres, then complete it. Nothing was completed.` (22023), before the job status changes, when any job field's planned acres (`job_fields.acres_to_treat`, else `fields.total_acres`, else 0) or the job's `total_acres` are not finite and 0 or more; acres sprayed as sent were already checked. Four more `NOT VALID` checks, same pattern as round 18: `fields_total_acres_finite_nonneg_chk` (`fields.total_acres` is `numeric(10,2)`, so it can hold NaN but not Infinity), `application_record_fields_acres_finite_nonneg_chk` (its existing `acres >= 0` lets NaN through), `application_records_total_acres_finite_nonneg_chk` and `application_records_planned_acres_finite_nonneg_chk`. Existing rows are not rescanned. The reverse drops all seven checks. Proof: at apply in the prover (red with the previous file: a receipt with `field_acres` and -5 gallons stayed `received`); smoke `R19P` (red: a stored -5 gallons receipt took a saved result and succeeded) and `R19A` (red: master field acres -1 saved; Complete filed a job field at NaN, a master field at NaN and a job total of -3).
- Round 20, 18 Dec (release review): (H1, in-flight legacy stager) the round 19 apply step cannot reach an earlier `stage_offline_action` call that is already running when the apply commits and inserts its receipt afterwards (replacing the function and locking the table do not restart it), and that stager drops an explicit null `field_acres`. New column `offline_action_receipts.staged_version smallint` (no default, NULL on every existing row). The new stager (md5 `9a4b479ec6dc5833e4adf4bae12357e5`) sets it to 1 on every receipt it stores; the earlier one never names the column, so its rows stay NULL. `process_offline_action` (md5 `6d6646250fbae1dfe21d519ca289076a`) sends every `complete_job` receipt with `staged_version` NULL to `needs_review` with `PAYLOAD_INVALID` and the round 19 summary, before any lock, saved-result replay or Complete call; this is a permanent rule, not apply-time only, and the round 19 apply step stays. A column, not a payload key: the earlier stager copies the phone's payload, so a key could arrive through it, while it cannot write a column it does not name; and only `SECURITY DEFINER` functions write this table (no INSERT or UPDATE grant), so no caller can set it. `ADD COLUMN` takes an `ACCESS EXCLUSIVE` lock, so an earlier stager that already inserted is waited for (its row is `received` and the apply step sends it to review), and one that has not yet inserted waits for the commit and writes NULL. The postflight checks the column; the reverse drops it. Proof: smoke `R20L` inserts, after the migration, the receipt the earlier stager writes (no `staged_version`, `field_acres` omitted, snapshot matching) and processes it; red with the previous file: the job was completed with planned acres (`succeeded`); now `needs_review` / `PAYLOAD_INVALID`, job still `in_progress`, no legal record. It also checks that every receipt the new stager stored in the smoke run carries `staged_version` 1. Not a true two-session test: the harness runs each smoke in one session, so the late insert is simulated as the row that invocation would write. (Round 7 check, application date) a completion with no start time is dated by the stored `job_applied_info.actual_start_time` (smoke `R20S`, stored 2026-05-02 15:00 UTC dates the record 2026-05-02); the private Complete body (md5 `3669e015bfa4b7b80a945720023807f4`) now refuses (`APPLIED_TIME_INVALID`, 22023), before any write, when the resolved start (sent, else stored) is not finite; red with the previous file: a stored `infinity` start completed and dated the legal record `infinity`.
- Round 21, 18 Dec (release review): (H1, zero-plan job reported 0 acres on every field) fixed in round 22. (Privileges) authenticated may INSERT and UPDATE `job_applied_info` directly under its RLS policies (admin, sales rep or the crew's applicator; the app itself only reads it, in `CompletionWeatherFields`), so four checks bound every writer: `job_applied_info_gallons_finite_nonneg_chk` (gallons blank or `>= 0 AND < 'Infinity'`, NaN refused) and `job_applied_info_times_finite_chk` (start and end blank or `isfinite`), validated (live `job_applied_info` has 0 rows); `application_records_total_volume_finite_nonneg_chk` and `application_records_application_date_finite_chk`, `NOT VALID` (there were no checks on those columns). The postflight checks the four definitions and validation states; the reverse drops them. Proof: smoke `R21P`, red with the previous file (the job's applicator saved -5 gallons and an `infinity` start directly; the legal record took a volume of -1): now -5, NaN and Infinity gallons and infinite start or end are refused for the applicator, 12.5, blank and real times save, and the record refuses -1, NaN and Infinity volume and an `infinity` date, while 0, 12.5 and a real date save. `R20S` now drops the times check inside its rolled-back run to show Complete's own guard still refuses a stored infinite start.
- Round 22, 18 Dec (release review round 8 H1; Taha 2026-12-18, option 1b, replaces the 2026-12-07 zero-plan rule for jobs with product): the private Complete body (md5 `3669e015bfa4b7b80a945720023807f4`) refuses with `NOTHING_SPRAYED: Every field on this job has 0 acres sprayed. Enter the acres actually sprayed, or cancel the job. Nothing was completed.` (P0001) when the acres sprayed sum to 0 on a job with fields and any product line with a quantity above 0 (`job_chemicals.quantity > 0`: the lines the record lists, stock draws from and billing bills), whatever the plan and whoever the caller. Acres not sent fall back to the plan, so on a 0-acre plan they count as 0 too: Field View's untouched pre-filled 0, a typed 0 and omitted acres are all refused, and the applicator enters the acres or the office cancels. A positive plan with 0 sprayed keeps its earlier message; a 0-acre plan with no product completes as before; a job with no fields is unchanged (it has no per-field acres; it files the job's own total). The refusal is raised after the record rows are inserted, in the same call, so it rolls them back with the status change; nothing persists. Offline, `process_offline_action` already maps `NOTHING_SPRAYED` to `needs_review` / `PAYLOAD_INVALID` ("Check the acres sprayed on every field before completing this job."); a saved result answers only its own key and fingerprint, so a new completion cannot bypass the rule. Field View shows the server text (`sanitizeError` passes it through). A 0-acre plan with acres sprayed above 0 draws and bills the booked quantity (`_job_sprayed_qty_20270418` returns the planned quantity when the plan is 0) and bills the sprayed acres. Live has 0 completed jobs. Proof: smoke `R22` on a booking-backed job planned at 0 acres with an 8 Gal line and 100 Gal in stock; red with the previous file (typed 0 completed): typed 0 and acres not sent are refused online with the job still in progress, no record, no stock movement and stock at 100; the same work offline goes to `needs_review` / `PAYLOAD_INVALID`; 5 acres completes with `sprayed_revision` 1, record acres 5, record quantity 8, a `job_applied` movement of 8 and stock at 92; a 0-acre plan with no product and 0 typed completes with no sprayed revision and no stock movement.
- Round 23, 18 Dec (release review round 10, Taha "yes fix H1 H2 H3"): (H1) the `job_applied_info` INSERT and UPDATE policies let any active sales rep write any job's row, and Start keeps a stored `actual_start_time` that Complete files as the legal application date. Both policies are re-created with `is_sales_rep()` replaced by `_job_applied_info_rep_may_write(job_id)` (new, md5 `1deb1868da4de72b54af8423a23b6c9a`, SECURITY DEFINER, STABLE, EXECUTE for authenticated only): an active sales rep with Jobs access who is the booking's selling rep, or the creator of a standalone job, the rule Start and Complete use (`_job_staff_can_start_or_complete(job, false)`). The admin and crew-applicator branches are unchanged (Office was never in these policies). Every app writer of the row is a definer function owned by `postgres` (`_start_job_replay_impl_20261015`, `_complete_job_replay_impl_20261015`), which RLS does not filter; the app only reads the table (`CompletionWeatherFields.tsx`, `JobDetail.tsx`). Pre- and postflight check both policies' exact expressions and that no other write policy exists. (H2) service_role had every privilege on `offline_action_receipts`, so a direct write could forge `staged_version` or a succeeded receipt. `REVOKE ALL ... FROM service_role, anon, authenticated` then `GRANT SELECT ... TO service_role`; the only writers (`stage_offline_action`, `process_offline_action`, `resolve_offline_action`) are SECURITY DEFINER owned by `postgres`, the table owner, and no `src` or `supabase/functions` code writes the table. Preflight requires service_role's full write grants and none for anon or authenticated; postflight requires no non-SELECT table or column grant for any role but the owner. (H3) `quote_items.actual_rate` could be NaN or infinite; the scheduler copies it to `job_chemicals.rate_per_acre` and Complete files that in `application_records.product_data`. NOT VALID checks `quote_items_actual_rate_finite_chk` and `job_chemicals_rate_per_acre_finite_chk` (blank or between -Infinity and Infinity, which also refuses NaN) refuse new values from every writer, so the scheduler refuses an older non-finite booking rate (`job_chemicals_rate_per_acre_finite_chk`, 23514) with no job made; its body is unchanged. Complete (md5 `3669e015bfa4b7b80a945720023807f4`) refuses an older non-finite job rate before any write with `JOB_RATE_INVALID: a product on this job has a rate that is not a real number. Correct the product's rate on the job, then complete it. Nothing was completed.` (22023, offline `needs_review` / `PAYLOAD_INVALID`). Other rate paths to a legal record are already closed: `blend_ticket_products_finite_numbers` covers blend-ticket records, `close_field_job` refuses a product whose rate or quantity is not a JSON number (NaN and Infinity serialize as strings), `application_records_total_volume_finite_nonneg_chk` bounds the carrier volume, and `application_record_fields` has no rate column. Negative rates stay allowed (the finding asked for finite only). Proof: smoke `R23`, red with the previous file on every check (an unrelated rep added and changed a start time, which then dated the record 2026-11-02; service_role could update receipts; NaN, Infinity and -Infinity rates saved on both tables; the scheduler copied a NaN rate; Complete filed a NaN rate online and offline); green after, with the selling rep's start dating the record 2026-12-01, the crew applicator and admin still writing, an offline completion staging (version 1) and succeeding, and a direct-quantity booking (8 Gal, no rate) scheduling and completing with 8 Gal and a blank rate.
- Round 24, 18 Dec (release review round 11, Taha "yes fix H1 H2 H3 and run round 11"): (H1) `_job_applied_info_rep_may_write` (md5 `1deb1868da4de72b54af8423a23b6c9a`) checked ownership and Jobs access but not `jobs.stock_path`, so a rep could write completion data on their own batch job that Start and Complete refuse. It is now `is_sales_rep() AND _job_action_authorized_now(job_id)`, the predicate offline staging and processing already use for the same job action: active profile, not a batch job (`stock_path` is NOT NULL and either `at_completion` or `batch`, so this is Start's `at_completion` rule and Complete's batch refusal), and the selling-rep / standalone-creator rule with Jobs access. One predicate, so the policy cannot drift from the job action. (H2, option (a)) offline processing compares the receipt's snapshot with `jobs.updated_at` only, and a direct write to `job_applied_info` did not advance it, so a start-time correction after staging could be filed as the application date. New `AFTER INSERT OR UPDATE` trigger `zz_job_applied_info_advances_job` runs `_job_applied_info_advances_job()` (md5 `6d82dbda515282d13d7acd47903d5fbd`, SECURITY DEFINER owned by postgres, no EXECUTE grants), which touches the job row (`UPDATE jobs SET updated_at = updated_at`, for the new and old `job_id`). `_advance_job_updated_at` (20270428140000) then advances the version, as it does for every child-row save; a print-only update still keeps it, because prints write `jobs` and never `job_applied_info`. Definer, so a crew applicator who may write the row but not `jobs` still advances it. The touch changes only `updated_at`: the billed-history guard exempts it, `_stamp_job_completed_at` keeps `completed_at`, and the inactive-customer guard returns early (no reopen, no move); status triggers are column-scoped and do not fire. Start and Complete write the row in the same transaction as their own job update, so their result is unchanged; phones read the version after Start (Field View sends `card.job_updated_at`). Option (b) was not taken: the stager runs when the phone syncs, not when it read the job, so a server-side copy of the start time at staging would miss a correction made while the phone was offline. Edge: a direct row write racing a completion of the same job can deadlock (row then job, against job then row); PostgreSQL aborts one with 40P01 and nothing is half-written. (H3) staging told a caller whether a receipt key or receipt id belonged to someone else (`IDEMPOTENCY_KEY_REUSE` or `OFFLINE_ACTION_ID_REUSE`). Now a receipt of another actor, by key or by id, gets `OFFLINE_STAGE_CONFLICT` (P0001), the answer a lost race already gave; the caller's own key under a new id still gets `IDEMPOTENCY_KEY_REUSE`, the caller's own id with changed work `OFFLINE_ACTION_ID_REUSE`, and an identical retry returns the caller's receipt. A never-used key and id still stage: the keys are random client UUIDs and staging a new action is the function's purpose. `stage_offline_action` md5 is now `9a4b479ec6dc5833e4adf4bae12357e5`. Proof: smoke `R24`, red with the previous file on every check (the rep added a start on their batch job; the corrected start was filed by the offline completion; another actor heard `IDEMPOTENCY_KEY_REUSE` and `OFFLINE_ACTION_ID_REUSE`); green after, with the rep also refused gallons and a start time on a batch job's existing row (0 rows changed; the policies cover every column), the at-completion write, the print-only completion succeeding with the version unchanged, and the own retry.
- Round 25, 18 Dec (release review round 12 H2, Taha "fix H2 and run round 12"): the `job_applied_info` write policies checked who may write but not the job's lifecycle, so the selling rep or an admin could change the start time, weather or gallons of a completed, invoiced or cancelled job (the filed record kept the originals; the compliance proof and Job Detail read the edited row; the round 24 trigger advanced the version with no amendment record). Both policies are now `_job_applied_info_job_open(job_id) AND (<round 24 expression>)`, so every branch is covered: admin, sales rep and crew applicator. `_job_applied_info_job_open(uuid)` (md5 `b4c116c3d2653320b29aa0a9c0ebd6aa`, plpgsql, SECURITY DEFINER, EXECUTE for authenticated only) is true only for a job that is not deleted and is `scheduled` or `in_progress`: Start writes the row only from `scheduled` and Complete only from `in_progress`, so these are exactly the statuses they accept (`jobs.status` is one of scheduled, in_progress, completed, cancelled, invoiced). It takes the job row `FOR SHARE`, so a direct write racing a completion waits for it and then sees the completed job: checked with two sessions, an admin's start-time edit made while the job was being completed waited and updated 0 rows. Admin is included: no app screen writes the table (Field View and Job Detail only read it; Start and Complete are owner-run definer functions, which RLS does not filter), so no existing flow edits applied info after completion; a correction after completion needs an amendment flow (none exists). The crew applicator was already refused on closed jobs through `jobs_crew`; the guard now covers that branch as well. service_role (the server key, bypasses RLS) is unchanged. Proof: smoke `R25`, red with the previous file (the selling rep and an admin each changed 3 closed rows; the applicator was already refused), green after: for the rep, the applicator and an admin, 0 rows changed, values unchanged, a new row refused (42501).
- Round 25 decisions (Taha, 18 Dec): blocking admin direct edits after completion is accepted (no app flow; it protects the legal record). A correction to a closed job's applied info needs a future amendment flow. The two policy helpers keep EXECUTE for authenticated (the policies run as the caller).
- Round 25b, 18 Dec (pre-emptive, like round 23 H2 for receipts): `REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON job_applied_info FROM service_role, anon`; service_role keeps SELECT. Nothing writes the table as service_role: no edge function or cron job names it, the only writers are the owner-run Start and Complete, and the local e2e fixtures write it as `supabase_admin`. Preflight requires service_role's write grants; postflight refuses any service_role or anon write (table or column); the proof asserts both after apply and after reverse; the reverse grants them back.
- Round 26, 19 Dec (release review round 14 H2; round 14 H1, weather values on online Complete, is field-side and accepted as v0.5.0 item 13): `REVOKE INSERT, UPDATE, DELETE, TRUNCATE` on `allocation_sets`, `invoice_line_allocations`, `order_line_allocations`, `prepay_credits`, `prepay_applications` and `write_offs` FROM `service_role`, `anon`; service_role keeps SELECT. Only owner-run functions write these money rows (allocate and void payment, write-off and prepay RPCs; see `20261022040000`), and no Edge Function or screen writes them, so a direct server-key insert can no longer add a second receipt around one-check-one-receipt or a write-off or prepay application without its accounting step. Postflight, proof (after apply and after reverse) and reverse grant back.
- Round 27, 19 Dec (fixes_8 single-file review H1): `application_records` and `application_record_fields` join the round 26 revoke, so the server key can no longer change filed acreage that invoices bill from. Completion, reversal and blend-ticket filing write them as owner-run functions (`process-blend-ticket` calls `commit_blend_ticket_ocr_result`, SECURITY DEFINER), so nothing legitimate loses access; service_role keeps SELECT. The same review's H2 (Complete naming another actor's receipt operation on a key collision) is field-side and goes to the known-issues file.
- Round 28, 19 Dec (fixes_8 single-file review H1 and batch review H1, a field acreage correction racing Complete): the private Complete body (round 28 md5 `d678b01192e22be7cf716b180f4069b6`, now `b96f46e3e15ab6a5955667d1b68f905e` after round 29; was `3669e015bfa4b7b80a945720023807f4`) holds the job's `fields` rows `FOR SHARE` (ordered by id) before it reads their sizes, so `set_field_boundary`, which takes them `FOR UPDATE`, waits until the completion commits. The cap check, filed acres, stock draw and billed quantity all read the same acreage. No signature or grant changes.
- Round 29, 19 Dec (fixes_8 single-file review H1, offline): new trigger `zz_field_acres_advance_jobs` on `fields` (AFTER UPDATE OF `total_acres`, `override_acres`, `measured_acres`, only when one changes) runs `_field_acres_advance_jobs()` (definer, no API grant), which advances `updated_at` on every open (scheduled or in-progress, not deleted) job on that field. A completion loaded or staged before an acreage change then fails its version check: online it is refused, offline it goes to Office review, instead of filing and billing the new acres. Complete now takes its field locks before the job lock, so it and an acreage change lock in the same order. Pre/postflight, reverse drop and check. Also (batch review H2): Complete's over-acreage refusal no longer names the field or its size, which Billing Office cannot read; it keeps the caller's own number. Complete body md5 `b96f46e3e15ab6a5955667d1b68f905e`.
- Round 30, 19 Dec (final batch review H1, a signed-in caller could lock any open job): `_job_applied_info_job_open` (md5 `ff8d84fe5376e14c2e3ae2ee754a93b6`) returns false before taking the job lock unless the caller may write that job's applied info (admin, the sales rep `_job_applied_info_rep_may_write` admits, or an applicator on the job's crew). Same answer as the write policies for every allowed writer.
- Verification item (round 10, in-flight earlier processor): no code. The apply takes `LOCK TABLE offline_action_receipts IN EXCLUSIVE MODE`, which waits for every transaction that has written a receipt, and a processor call that starts after the commit runs the new body. Post-apply read-only check: `SELECT count(*) FROM offline_action_receipts WHERE staged_version IS NULL AND status IN ('pending','processing')` must be 0. This schema's only pending status is `received` (statuses are `received`, `succeeded`, `needs_review`), so run it as `... AND status = 'received'` too. Why: round 20 sends a NULL-version complete_job receipt to Office review, and live had 0 receipts.
- Left for a later release (MED, the bodies live runs today, pinned by `20270427160600`): `_create_job_from_quote_section_replay_impl_20261015` and `_create_quote_version_owner_impl` do not hold the caller's profile row while they wait. See `docs/manual/known-issues.d/2026-12-17-quote-role-held-to-commit.md`.
- Verification items closed by the orchestrator's live reads (16 Dec): Firm-first changes no stored value on live (0 `inventory_holds` rows, 0 sent or revised quotes). The quote backfill is not claimed to change nothing (live has 1 draft quote): its target rows and resulting per-acre values are checked by the orchestrator's live dry run before apply.
- Not fixed: M1 (invoice void vs payment lock order), a known documented issue.
- Reverse: `scripts/smoke/release-apply-review-fixes-8-reverse.sql` in one transaction checks all twenty-three new bodies (md5), the four triggers, that nothing else uses the job helpers and that nothing else uses the classifier or trigger function, restores the thirteen earlier bodies and the earlier `activity_insert`, drops the triggers, the trigger function, the classifier and both job helpers, the seven acreage checks (rounds 18 and 19; completion receipts sent to Office review stay there) `offline_action_receipts.staged_version` (round 20), the four completion figure checks (round 21), and (round 23) re-creates the earlier `job_applied_info` INSERT and UPDATE policies, drops `_job_applied_info_rep_may_write`, gives service_role all privileges on `offline_action_receipts` again and drops the two rate checks, and (round 24) drops the `zz_job_applied_info_advances_job` trigger and its function, and (round 25) drops `_job_applied_info_job_open` and gives service_role INSERT, UPDATE, DELETE and TRUNCATE on `job_applied_info` back, grants INSERT on `write_offs` back to authenticated, refuses autocommit and a second run, and deletes the `20270429140000` ledger row.
- Proof: `scripts/smoke/prove-release-apply-review-fixes-8-real-schema.mjs` (Docker; red before for each finding: H1 REPEATABLE READ payment saves, H2 identical warnings share a token, H2r a returned check gives a rep no warning, H3 a rep inserts `payment_returned` and an admin `apply_write_off` by hand, H3s a manual write-off writes no feed entry, H1e the edit lookup gives a sales rep no count, H3p offline processing tells an applicator who lost the job, or whose job turned batch, `TARGET_STATE_CONFLICT`, H1n a check with no number gets no entry, H2p the lookup lets an applicator and a deactivated Office user through, H4r a receipt whose completion is already saved goes to needs_review, H4c the same completed online with the phone's field order and decimal strings goes to needs_review, Complete tells Office and the assigned applicator the job's status, offline staging tells an applicator `TARGET_NOT_FOUND` for a missing delivery and processing tells a driver who lost a changed delivery `TARGET_STATE_CONFLICT`, offline staging receives the assigned applicator's batch job and tells a rep who does not own the job `TARGET_NOT_FOUND`, Start tells the assigned applicator `BATCH_JOB_START_FORBIDDEN`, H4 Start tells Office `Job not found`, Complete tells an applicator `Job not found` and an unassigned applicator `BATCH_JOB_COMPLETION_FORBIDDEN`, offline staging tells Office `TARGET_NOT_FOUND`; G1-G4 green; autocommit and catalog refusals, including a third write-off kind and direct INSERT for anon or a custom role; one-message apply, re-apply refused; green after; round 7, 5, 4, 3, 2, check-receipt-scope, payment-method-required, office-start-job-batch-path, offline-action-receipts and field-job-authority smokes; reverse). Smoke: `scripts/smoke/smoke-release-apply-review-8.sql` (spec `release_apply_review_8`). Round 2 and 3 smokes accept the 96-hex token; round 4 and office-start-job-batch-path smokes accept the common refusal on a batch job for Office and applicators; offline-action-receipts accepts `NOT_AUTHORIZED` for a field user's missing job.
- Exact release sequence rehearsed (17 Dec): all 24 files, `20270427160600` to `20270429140000`, as the one `--batch` transaction on a copy of live's schema with 5 synthetic quotes and 20 lines (draft, sent, revised, accepted, declined). Every value in every column of `quotes` and `quote_items` was the same before and after, parent quote versions included; only the stored scale of `oz_per_acre` and `price_per_acre` changed (`16` to `16.00`). Live's own lines are checked read-only just before the apply.

## Live read-only pre-check (Taha approved, 18 Dec 2026 ~14:45 Dubai, project rhyzpcqhnizqbxphqdkr, SELECT only)

**Quote per-acre backfill (20270428170000 line 111, repair 20270429020000 line 179).**
- `quote_items`: 170 rows; `calc_mode = 'units_direct'`: **4 rows**, all on one **cancelled** quote (Q-2026-0009). All 4 products are active.
- Non-finite values on live: `actual_rate` 0, `oz_per_acre` 0, `price_per_acre` 0, `price_per_unit` 0; `unit_conversions.factor_oz` 0 of 14. The H1 repair UPDATE matches **0 rows** and the non-finite path cannot abort the batch.
- Before/after per line (rate oz → stock Gal, factors 1 / 128). The trigger result equals the stored value on every row, so the backfill is a **no-op**:

| rate | price/unit | stored oz/ac | stored $/ac | trigger oz/ac | trigger $/ac |
|---|---|---|---|---|---|
| 34 | 16.97 | 34.00 | 4.51 | 34.00 | 4.51 |
| 16 | 23.89 | 16.00 | 2.99 | 16.00 | 2.99 |
| 32 | 13.40 | 32.00 | 3.35 | 32.00 | 3.35 |
| 24 | 22.16 | 24.00 | 4.16 | 24.00 | 4.16 |

- Side effects: no audit, reservation or versioning trigger on `quote_items` (12 triggers live, all guards or derivations). The UPDATE writes no quote version and no reservation; quantity, price and totals are unchanged.

**Live function bodies (handover pins, 20270427160600 lines 34 and 994).**
- `_create_quote_version_owner_impl(uuid,uuid,text,text)`: live `md5(replace(prosrc, chr(13), ''))` = `2bdc517b52fcc63ac6c626449aafd43f`, SECURITY DEFINER, volatile, ACL `{postgres=X/postgres,service_role=X/postgres}`. **Matches the pin.**
- `_create_job_from_quote_section_replay_impl_20261015(uuid,uuid,uuid,text)`: live = `64a8dd0ca3457e3408a8e3a5dd3f43b4`, SECURITY DEFINER, volatile, ACL `{postgres=X/postgres}`. **Matches the pin.**

**Round 6 counts (Taha approved, 18 Dec 2026 ~15:50 Dubai, same project, SELECT only).**
- `offline_action_receipts`: **0 rows in total**, 0 pending. The apply-time move of pending legacy completions to Office review changes **no live row**.
- Rows with negative or non-finite acreage, all 0: `job_fields.acres_to_treat` 0, `jobs.total_acres` 0, `fields.total_acres` 0, `quote_items.acres` 0, `application_record_fields.acres` 0. The NOT VALID checks match every existing row, so validating them later is safe.

Round 7 count: job_applied_info 0 rows; non-finite actual_start_time 0, actual_end_time 0; application_records non-finite application_date 0; offline_action_receipts 0.

Round 8 privileges (live): offline_action_receipts has no INSERT/UPDATE for anon or authenticated (service_role only), so staged_version and status are written only by definer functions. job_applied_info: authenticated may INSERT/UPDATE actual_gallons_applied and actual_start_time under the admin/rep/crew-applicator RLS policies; the new CHECK constraints bound every writer.

Round 23 read-only pre-check (to run before apply): `SELECT count(*) FROM quote_items WHERE actual_rate IS NOT NULL AND NOT (actual_rate > '-Infinity' AND actual_rate < 'Infinity')` (live had 0) and the same on `job_chemicals.rate_per_acre`. A non-zero count does not block the apply (NOT VALID), but such a row refuses any later update until its rate is fixed, and Complete refuses its job.

## Design notes (moved from the migration)

Round 23b, 18 Dec: these comments sat outside every function body and DO block in the migration; they were moved here verbatim (no SQL changed, no body md5 changed) to keep the review prompt under its size limit. Each block is headed by the statement it preceded.

**File header**

```text
Release v0.5.0 combined live-apply review, rounds 8 to 13 (rls-security-reviewer). Round 8 found four HIGHs, rounds 9
to 13 more in the same classes; this one file closes each class across the release.
  Receipts, isolation (r8 H1): allocate_payment and the Prepay Credits check writers take the customer's receipt lock
      and then run the duplicate lookup, but a REPEATABLE READ or SERIALIZABLE transaction keeps the snapshot it took
      before waiting for that lock. The lookup every receipt writer calls after the lock
      (_check_duplicate_receipt_20261213: allocate_payment, Prepay Credits check create and edit) now refuses any
      transaction that is not READ COMMITTED (RECEIPT_NEEDS_READ_COMMITTED, SQLSTATE 0A000) before anything is saved.
  Receipts, what a redacted warning reveals (r8 H2, r9 H2): (a) the Record Anyway token is a random 32-hex nonce
      followed by HMAC(key, nonce || the bound inputs), so identical requests get different tokens and Record Anyway
      recomputes it with the nonce it sends back (a changed match set still makes it stale); (b) a returned check is
      left out of the matches only for admin and Office, who may read returns; for everyone else it still matches,
      so whether a warning appears and which entries it names never depend on returned-check state they cannot
      read. Swept: the other receipt and duplicate paths (Prepay Credits create and edit, returned check, outside
      refund) are admin or admin/Office only; allocate_payment's Record Anyway match list goes only to the admin-only
      audit log, and its activity text for others is the round-5 generic text.
  Billing activity (r8 H3, r9 H1, r10 H1-H2): one classifier, _activity_is_billing(event_type, related_entity_type),
      holds round 7's billing rule; _activity_row_hidden_from_caller uses it, and activity_insert refuses every client
      billing row. The database writes the four billing entries the screens used to write, inside the operation, from
      its committed record (one trigger function, _activity_feed_from_billing_record, owner postgres):
        apply_write_off: a write_offs row of kind 'write_off' (early-pay discounts write none);
        return_credited: a return whose status becomes 'credited';
        prepay_check_created: the Prepay Credits check audit row (one per check, not per bucket);
        prepay_applied: each prepay_applications row (single-invoice apply; batch apply calls it per invoice).
      Same event type, description, related entity and actor as the screens wrote. The screens' own logActivity
      calls for them are now refused, and logActivity swallows that (it returns false). write_off_reversed and
      commission_payment_voided are already logged by their own RPCs; commission payment create, post and batch are
      off until M16; customer-wide prepay apply is disabled. The definer writers run as the table owner.
      The records the feed is built from cannot be inserted by a signed-in user: INSERT on write_offs is revoked from
      anon and authenticated (only the admin policy of 20260727145843 allowed it, and no screen uses it), and the
      pre- and postflight refuse any other role with INSERT on write_offs, prepay_applications, financial_audit_log or
      returns (service_role, the server key, is allowed).
  Receipts, one decision (r11 H1): the duplicate decision never depends on redaction or on a role read twice. The
      lookup reads the caller's role once, after the caller's locks; the Prepay Credits edit (admin only, its role read
      moved after its month and receipt locks) gets the lookup's internal count (admin matching, never redacted, not
      tied to the caller's role) and refuses if a count is missing. Payments and Prepay Credits check create refuse on
      any match whatever the redaction.
  Job ids (r8 H4, r9 H3, r11 H2-H3): a caller who cannot read jobs (jobs_select: admin and sales reps) never learns whether a
      job id exists or takes stock in batches. Swept every SECURITY DEFINER function in the release that takes a job
      id: Start (missing job: the common refusal for everyone; Office's batch refusal too), Complete (the wrapper's
      batch refusal and the body's missing-job refusal), offline staging (a missing job is NOT_AUTHORIZED, not
      TARGET_NOT_FOUND), offline processing (maps Complete's refusals; unchanged). The other release functions take no
      job id (job creation takes a quote) or are triggers. One helper, _job_visible_to_caller() (jobs_select: admin and
      sales reps), decides every such refusal, so the assigned applicator gets the common refusal on a batch job too;
      one helper, _job_action_authorized_now(job) (offline staging's rule), is checked by offline processing before it
      reports a pending job receipt's snapshot outcome (a completion already saved under the same key still replays).
  Round 12, each swept as a class across the final state:
    H1 (feed text): _activity_feed_from_billing_record builds every description with format() and COALESCE, so a
      missing optional value (a Prepay Credits check saved without a number: "Prepay check (no number)") never makes
      the NOT NULL description fail and roll back the receipt. Every branch was checked: the only nullable inputs are
      the check record's number, total and split count, and the actors (no actor still writes no entry).
    H2 (role after locks): the lookup every receipt writer calls after its locks (payment, Prepay Credits check create
      and edit; Record Anyway goes through them) reads the caller's role again there, for that writer's own roles,
      and holds the profile row FOR SHARE so a later change waits for the receipt (RECEIPT_NOT_AUTHORIZED, 42501).
      The edit's own admin read, after its locks and before its credit row lock, is held FOR SHARE too. The early
      checks stay for their messages.
    H3 (job ids, every role): _job_action_authorized_now applies complete_job's caller rules for every role, stock
      path included (nobody completes a batch job offline; Office only a live at-completion job), and offline staging
      tells only an admin that a job is missing, so for every other role a missing, batch or forbidden job is the same
      NOT_AUTHORIZED at staging and at processing.
    H4 (offline replay): offline processing first looks for this receipt's exact, unexpired completion (key, actor,
      job, complete_job's fingerprint of the payload: stage_offline_action's rule) and returns it, before any access or
      version check; round 11's looser exception is gone.
  Round 13:
    H1 (job status): the private Complete body's status refusal goes through _job_visible_to_caller() like every other
      job-specific refusal, so Billing Office and the assigned applicator get the common refusal for a scheduled or
      completed job (Start's status refusal already did). Swept the final state: every job-id RPC granted to signed-in
      users. Inside this release only Complete's status refusal was ungated. Outside it: get_job_billed_customers
      (Job not found before its role gate: closed in round 15); record_job_pre/post_notifications (admin and sales reps only,
      who read jobs); confirm_field_load and get_mixable_job_recipe (one refusal for any job not open on the batch
      path, missing included); close_field_job and end_field_job_unsprayed (Office's own batch field review).
    H2 (offline fingerprint): one function, _complete_job_work_canonical, gives complete_job's work one canonical form
      (precondition and nulls dropped, decimal strings as numbers without trailing zeros, times in UTC, field_acres
      sorted by field id). complete_job, offline staging and offline processing all fingerprint that form, so the
      work staged and the same work completed online match. Receipts saved before it (the work as sent) still match:
      complete_job reuses an existing receipt's earlier fingerprint, staging and processing accept either form.
  Round 13b (deliveries, same class): offline staging tells only an admin that a job or a delivery is missing; every
    other role gets NOT_AUTHORIZED, the outcome of one they may not complete. Offline processing re-checks access
    for a delivery receipt too, before reporting its snapshot outcome, through _delivery_action_authorized_now
    (staging's rule: active admin or sales rep, or the active driver it is assigned to), which staging now uses as
    well. complete_job and complete_delivery are the only operations of both functions.
    Not added: an exact-replay lookup for delivery receipts. complete_delivery keeps an idempotency receipt, but its
    fingerprint includes the completion evidence (20270104), which an offline payload cannot carry; offline
    processing calls it without evidence, and that path only replays a pre-evidence receipt and otherwise completes
    nothing (Goal 5, 20261022075000): the receipt goes to Office review. No offline delivery receipt can be the same
    work as a completion saved since then, so there is no committed result to return.
  Round 15 (17 Dec; round 14 gave no verdict):
    H1 (Brand vs Generic choices): _cmp_choice, which all three choice editors call after their locks and writes, reads
      the caller's admin role, active status and page access again with the profile row held FOR SHARE, on a save and on
      a replay. Access lost while a save waited refuses it (CMP_ACCESS_DENIED) and nothing is kept.
    H2 (completion fingerprint): _complete_job_work_canonical writes a time as its exact epoch, so two different times
      (a BC and an AD year, infinity and -infinity) never share a fingerprint. to_char dropped the era.
    H3 (job ids): get_job_billed_customers says "Job not found" only to callers who read jobs (_job_visible_to_caller);
      everyone else gets its ordinary refusal for a missing job too. This closes the last path round 13 listed.
    H1, swept as a class (access read before a lock wait and not held to commit): void_payment and delete_prepay_credit
      now hold the admin's profile row from their role check, before the month, receipt and row locks this release
      added; _apply_label_correction, the writer behind the label correction save and preview, reads the admin role
      again after its caller's locks; Start and Complete hold an applicator's profile row as they hold staff's.
      Left as they are on live, for a later release: scheduling a job from a booking and sending a quote (their
      bodies are the ones 20270427160600 requires unchanged at commit).
  Round 15, 18 Dec (release review):
    H4 (feed text): a return closed at $0 (credited, total 0, no credit memo) reads "Return X closed at $0: no credit
      issued"; only a return with a credit total reads "Credit issued for return X".
    Accepted for after v0.5.0 (LOW): H1 lock-before-access timing and H2 crew rows not held (need split-second
      timing); H3 a receipt staged before the apply whose same work was completed online before it goes to Office
      review for up to 24 h (the safe direction; a match without the payload check could hide different work).
      docs/manual/known-issues.d/2026-12-18-v050-accepted-job-followups.md.
  Round 16, 18 Dec (release review):
    H3 (acreage in the fingerprint): the canonical completion form keeps an explicit null field_acres, which the
      Complete body refuses, apart from omitted acres, which it accepts, so an online retry and offline processing can
      no longer match refused acreage to a saved completion and return or record its success; offline staging refuses
      an explicit null (PAYLOAD_INVALID) instead of storing it as omitted acres.
    Accepted (LOW, visibility only): H1 Brand vs Generic tables in the admin-readable weekly snapshots, H2 field-work
      refusal order; same known-issues entry.
  Round 17, 18 Dec (release review): one validator, _complete_job_work_check, holds the Complete body's payload checks
    and runs in complete_job before its fingerprint and in offline staging before anything is stored.
    H1 (signed zero acres): "-0", which the body refuses, no longer replays a completion saved with 0 acres online or
      at staging; "0.00", ".0" and the number 0 still replay it.
    H2 (applied volume): actual_gallons_applied must be omitted, null or a finite number of 0 or more
      (APPLIED_VOLUME_INVALID) before the job changes status; it feeds job_applied_info and the legal record's
      total_volume.
    An explicit null field_acres (round 16) now gets the writer's FIELD_ACRES_INVALID from the validator, online and at
      staging.
  Round 18, 18 Dec (release review):
    H1 (legacy receipts): a completion receipt still pending from the earlier stager, which dropped an explicit null
      field_acres, and saved without field_acres goes to Office review at apply (PAYLOAD_INVALID); it is never sent to
      Complete (planned acres) or matched to a saved completion. New receipts keep field_acres as sent.
    H3 (application date): _complete_job_work_check also refuses a start or end time that is unreadable or not finite
      (APPLIED_TIME_INVALID), online and at staging, before the fingerprint and before anything is written.
    H5 (planned acreage): NOT VALID checks keep quote_items.acres, job_fields.acres_to_treat and jobs.total_acres blank
      or finite and 0 or more for every new or changed row, quote-backed or standalone.
  Round 19, 18 Dec (release review; H4 accepted by a separate charter PR):
    H1, H2 (legacy receipts): every completion receipt still pending from the earlier stager goes to Office review at
      apply (PAYLOAD_INVALID), with or without field_acres: it may hold "-0" acres stored as 0, or times and gallons the
      writer now refuses. process_offline_action also checks stored work before a saved result can answer it.
    H3 (resolved acreage): Complete refuses (FIELD_ACRES_INVALID) a job whose planned acres (job field, else master
      field) or total are not finite and 0 or more, before anything is written; NOT VALID checks on fields.total_acres,
      application_record_fields.acres and application_records.total_acres and planned_acres.
  Round 20, 18 Dec (release review):
    H1 (in-flight legacy stager): offline_action_receipts.staged_version, set by the new stager on every receipt;
      process_offline_action sends a completion receipt without it to Office review (PAYLOAD_INVALID), always.
    Round 7 check (application date): Complete refuses a stored start time that is not finite (APPLIED_TIME_INVALID).
  Round 21, 18 Dec (release review; H1, zero-plan all-zero report, fixed in round 22):
    Privileges: CHECKs on job_applied_info (gallons blank or finite and 0 or more; times blank or finite; validated) and
      on application_records.total_volume and application_date (NOT VALID), since authenticated may write
      job_applied_info directly under its RLS policies.
  Round 22, 18 Dec (release review round 8 H1; Taha option 1b): Complete refuses (NOTHING_SPRAYED) 0 acres sprayed on
    a job with fields and any product line above 0, whatever the plan and whoever the caller; a 0-acre plan with no
    product completes as before.
  Round 23, 18 Dec (release review round 10):
    H1: a sales rep writes job_applied_info only on a job they may Start and Complete (_job_applied_info_rep_may_write).
    H2: only the definer stager and processor write offline_action_receipts (service_role keeps SELECT).
    H3: product rates are blank or finite on quote_items and job_chemicals (NOT VALID); Complete refuses to file
      one that is not (JOB_RATE_INVALID).
Not fixed here: M1 (invoice void vs payment lock order) is a known, documented issue.
Apply after 20270429130000 in one transaction.
Rollback: scripts/smoke/release-apply-review-fixes-8-reverse.sql.
```

**Before `DO $preflight_r23$`**

```text
v0.5.0 apply review 23, 18 Dec: the job_applied_info write policies and the receipt grants this file changes are the
ones it expects, so the reverse restores exactly what was there.
```

**Before `CREATE OR REPLACE FUNCTION public._check_duplicate_receipt_20261213(p_customer_id uuid, p_refs text[], p_total_cents big`**

```text
Receipts. Body from 20270429110000; the isolation refusal, the randomized token and the returned-check rule are new.
```

**Before `-- ponytail: billing is a name pattern plus two named events (round 7's ceiling and smoke scan carry over).`**

```text
Billing activity. Round 7's billing rule (20270429130000), unchanged, as the one classifier the read and insert rules share.
idempotency-body-check: exempt -- read filter, not a callable RPC.
```

**Before `CREATE OR REPLACE FUNCTION public._activity_row_hidden_from_caller(p_event_type text, p_related_entity_type text)`**

```text
Billing activity. Body from 20270429130000; the billing test now calls the shared classifier, the rest is unchanged.
idempotency-body-check: exempt -- read filter, not a callable RPC.
```

**Before `ALTER POLICY activity_insert ON public.activity_feed`**

```text
Billing activity. A signed-in user cannot insert any billing entry; the database writes them.
```

**Before `CREATE OR REPLACE FUNCTION public._activity_feed_from_billing_record()`**

```text
Billing activity. The four entries the screens wrote, now written by the database from the committed record, with
the screens' event type, description, related entity and actor. No actor (a server job) writes no entry, so the
operation itself never fails on the feed.
idempotency-body-check: exempt -- trigger, not a callable RPC.
```

**Before `REVOKE INSERT ON public.write_offs FROM PUBLIC, anon, authenticated;`**

```text
Billing records: no screen inserts write-offs (apply_write_off and the early-pay sync are definer functions).
```

**Before `CREATE OR REPLACE FUNCTION public._job_visible_to_caller()`**

```text
Job ids. Whether the caller can read jobs at all (jobs_select: admin and sales reps). Every job RPC in the release asks
this before any job-specific refusal (missing job, stock path, status): a caller who cannot read jobs gets the common
refusal instead (v0.5.0 apply review 11, H2).
idempotency-body-check: exempt -- read check, not a callable RPC.
```

**Before `CREATE OR REPLACE FUNCTION public._job_action_authorized_now(p_entity_id uuid)`**

```text
Job ids. Whether the caller may complete this job right now: offline staging's own rule (20270428150000), shared with
offline processing so a pending receipt never reports the job's state to someone who lost access (apply review 11, H3).
v0.5.0 apply review 12 (H3): complete_job's caller rules for every role, its stock-path rules included (nobody
completes a batch job here; Office only a live at-completion job), so for anyone but an admin a missing job, a batch
job and a job they may not complete give the same NOT_AUTHORIZED at staging and at processing.
idempotency-body-check: exempt -- read check, not a callable RPC.
```

**Before `CREATE OR REPLACE FUNCTION public._delivery_action_authorized_now(p_entity_id uuid)`**

```text
Deliveries: offline Complete. Whether the caller may complete this delivery right now: offline staging's own rule
(active admin or sales rep, or the active driver it is assigned to), shared with offline processing so a pending
receipt never reports the delivery's state to someone who lost it (v0.5.0 apply review 13b).
idempotency-body-check: exempt -- read check, not a callable RPC.
```

**Before `CREATE OR REPLACE FUNCTION public._complete_job_work_canonical(p_applied_info jsonb)`**

```text
Job ids: offline Complete. complete_job's work in one canonical form for the replay fingerprint, used by complete_job,
offline staging and offline processing (v0.5.0 apply review 13, H2): the version precondition and JSON nulls dropped,
decimal strings as numbers without trailing zeros, times as exact epochs, field_acres as {field_id, acres_applied} sorted by
field id. Values it cannot read are kept as sent (complete_job validates them). Staging's stored payload and the
payload it came from give the same form.
idempotency-body-check: exempt -- pure transform, not a callable RPC.
```

**Before `CREATE OR REPLACE FUNCTION public._complete_job_work_check(p_applied_info jsonb)`**

```text
v0.5.0 apply review 17 (H1, H2), 18 Dec: the payload checks the Complete body makes (field_acres shape and acres, as
in its own loop) plus applied volume, run by complete_job before its fingerprint and by offline staging before it
stores anything, so work the writer refuses never matches a saved completion or reaches a receipt. Volume may be
omitted or null; otherwise it must be a finite number of 0 or more.
idempotency-body-check: exempt -- pure validation, not a callable RPC.
```

**Before `CREATE OR REPLACE FUNCTION public._start_job_replay_impl_20261015(p_job_id uuid, p_performed_by uuid, p_idempotency_key `**

```text
Job ids: Start. Body from 20270429110000; only the missing-job refusal and the common refusal on stock path and status
for callers who cannot read jobs are new.
```

**Before `CREATE OR REPLACE FUNCTION public._complete_job_replay_impl_20261015(p_job_id uuid, p_applied_info jsonb, p_performed_by`**

```text
Job ids: Complete's body. Body from 20270428150000; only the missing-job refusal for a caller who cannot read jobs is new.
```

**Before `CREATE OR REPLACE FUNCTION public.complete_job(p_job_id uuid, p_applied_info jsonb, p_performed_by uuid, p_idempotency_k`**

```text
Job ids: Complete. Body from 20270429011900; only the batch refusal for a caller who cannot read jobs is new.
```

**Before `CREATE OR REPLACE FUNCTION public.stage_offline_action(p_client_action_id uuid, p_operation text, p_entity_id uuid, p_sc`**

```text
Job ids: offline staging. Body from 20270428150000; only the missing-job outcome for a caller who cannot read jobs is new.
```

**Before `CREATE OR REPLACE FUNCTION public._edit_prepay_credit_replay_impl_20261015(p_credit_id uuid, p_new_balance_cents bigint `**

```text
Receipts: the Prepay Credits edit. Body from 20270429100000; only the role read (moved after the locks) and the
refusal on a missing count are new (v0.5.0 apply review 11, H1).
```

**Before `CREATE OR REPLACE FUNCTION public.process_offline_action(p_client_action_id uuid, p_idempotency_key text DEFAULT NULL::t`**

```text
Job ids: offline processing. Body from 20270428150000; only the authorization check before the snapshot outcome is new.
```

**Before `CREATE OR REPLACE FUNCTION public._cmp_choice(p_fingerprint text, p_response jsonb, p_idempotency_key text DEFAULT NULL)`**

```text
Brand vs Generic choices. Body from 20270429040000; only the access read after the locks is new (round 15, H1).
idempotency-body-check: exempt -- the choice editors' own receipt helper; they require and check the key here.
```

**Before `CREATE OR REPLACE FUNCTION public.get_job_billed_customers(p_job_id uuid)`**

```text
Job ids: billed customers. Body from 20261217100000; only who is told a job is missing changes (round 15, H3).
```

**Before `CREATE OR REPLACE FUNCTION public._void_payment_replay_impl_20261015(p_allocation_set_id uuid, p_reason text, p_performe`**

```text
Receipts: void and prepay delete. Bodies from 20270429100000; only the held role read is new (round 15, H1).
```

**Before `CREATE OR REPLACE FUNCTION public._apply_label_correction(p_parent_id uuid, p_corrections jsonb, p_epa_registration text`**

```text
Label correction writer. Body from 20270429100300; only the admin read after the locks is new (round 15, H1).
idempotency-body-check: exempt -- private writer; correct_parent_chemistry_from_label keeps the receipt.
```

**Before `LOCK TABLE public.offline_action_receipts IN EXCLUSIVE MODE;`**

```text
v0.5.0 apply review 18 (H1), 18 Dec: the stager before this release dropped an explicit null field_acres before it
saved the work, so a pending completion receipt saved by it without field_acres may be acres the phone never
confirmed; Complete would file planned acres for it, or processing would match it to a completion with omitted acres.
v0.5.0 apply review 19 (H1, H2), 18 Dec: it also stored "-0" acres as 0 and kept non-finite times and negative
gallons, which a saved result of the earlier writer could replay; what the phone sent cannot be checked now. So every
completion receipt still pending from the earlier stager goes to Office review. From here the stager checks the work
as the writer does and keeps field_acres as sent. The lock holds off a stager or processor still running the earlier
bodies until this commits.
```

**Before `ALTER TABLE public.offline_action_receipts ADD COLUMN staged_version smallint;`**

```text
v0.5.0 apply review 20 (H1), 18 Dec: the step above cannot reach an earlier stager call that is still running and
inserts after this commits. The new stager sets staged_version on every receipt it stores; the earlier one never
names the column, so its receipts stay NULL and process_offline_action sends such completions to Office review. Only
SECURITY DEFINER functions write this table (no INSERT or UPDATE grant), so no caller can set it.
```

**Before `ALTER TABLE public.quote_items ADD CONSTRAINT quote_items_acres_finite_nonneg_chk`**

```text
v0.5.0 apply review 18 (H5), 18 Dec: planned acreage is blank or a finite number of 0 or more, on quote lines (the
scheduler copies their largest acres to the job) and on every job and job field, however created. NOT VALID: new and
changed rows only; existing rows are not rescanned. In PostgreSQL numeric, NaN sorts above Infinity, so
"< Infinity" also refuses NaN.
```

**Before `ALTER TABLE public.fields ADD CONSTRAINT fields_total_acres_finite_nonneg_chk`**

```text
v0.5.0 apply review 19 (H3), 18 Dec: the same for the master field's acres (Complete's fallback) and the acres filed on
the legal record (its fields' existing "acres >= 0" check lets NaN through).
```

**Before `ALTER TABLE public.job_applied_info ADD CONSTRAINT job_applied_info_gallons_finite_nonneg_chk`**

```text
v0.5.0 apply review 21 (privileges), 18 Dec: authenticated may write job_applied_info directly under its RLS policies
(admin, sales rep or the crew's applicator), so the completion figures are bounded by the table itself, whoever writes
them: gallons blank or a finite number of 0 or more (NaN sorts above Infinity, so it is refused), times blank or
finite. Live job_applied_info is empty, so these are validated now. The legal record's volume and date get the same
checks NOT VALID (existing rows are not rescanned).
```

**Before `CREATE FUNCTION public._job_applied_info_rep_may_write(p_job_id uuid)`**

```text
v0.5.0 apply review 23 (H1), 18 Dec: a sales rep wrote job_applied_info (the start time the legal record is dated by)
on any job. A rep may now write it only on a job they may Start and Complete (the booking's selling rep, or the
creator of a standalone job, with Jobs access), the rule Start and Complete use. Admin and the crew applicator keep
their paths unchanged. The policy runs as the caller, so this definer helper carries the rule.
```

**Before `REVOKE ALL ON TABLE public.offline_action_receipts FROM service_role, anon, authenticated;`**

```text
v0.5.0 apply review 23 (H2), 18 Dec: only the definer stager and processor (owner postgres) write offline receipts,
so staged_version and a succeeded status cannot be written around them. service_role keeps SELECT.
```

**Before `ALTER TABLE public.quote_items ADD CONSTRAINT quote_items_actual_rate_finite_chk`**

```text
v0.5.0 apply review 23 (H3), 18 Dec: a product rate is blank or a real number on the booking line and on the job's
product line (the scheduler copies the first into the second, Complete files the second on the legal record).
Existing rows are not rescanned; Complete refuses to file one that is not.
```

- Live read-only check, 19 Dec 2026 ~05:55 Dubai (production `rhyzpcqhnizqbxphqdkr`, SELECT only, Taha's OK): `job_applied_info` rows with negative or non-finite gallons or non-finite times = **0**; `offline_action_receipts` rows = **0** (none received); `job_chemicals` rows with non-finite quantity, rate_per_acre or diluent_rate = **0**; no v0.5.0 migration name is in `supabase_migrations.schema_migrations`, and the latest applied name is `20270427160400_quote_first_send_check`, the release's immediate predecessor.
