# #2395 Driver farm lookup: back-dated ticket window + Chicago "yesterday" — Behavior contract v2

**Implemented. Docker prover passed (2026-12-06); browser check P13 recorded on PR #3179; deployment pending.** Revision 2 follows the Astra cold challenge to the original driver farm lookup plan (NEEDS-WORK, 18 findings). The review checked each finding against `origin/staging` at `8eecdc28f` (2026-12-02). See the 17 accepted findings and one refuted finding at the end.
Mason's decision (2026-12-02, relayed): YES to one migration that (1) adds a server-written "completion recorded at" time on deliveries and uses it in the driver's farm lookup, and (2) switches the lookup's "yesterday" from UTC to Chicago time.

---

## 1. Plain English (for Mason)

**The problem today.** A driver who finishes a stop from a paper ticket dated earlier (ticket says Nov 20, recorded today) gets Nov 20 saved as the delivery time. The driver's farm lookup gives a farm's name, phone, email and address only while the driver has a stop at that farm that is open, scheduled from yesterday on, or completed since yesterday. A back-dated stop looks "old", so when the driver reopens it the phone and address are gone. Separately, the lookup's "yesterday" is London (UTC) time, so every evening after about 6–7 pm Chicago the cut-off jumps a day early.

**What changes.**
- Each delivery gets a hidden time: **when the app actually recorded the completion** (the database's own clock at the moment it saves it). Nobody can type or edit it.
- A stop the driver recorded today now counts as "completed since yesterday" whatever date is on the ticket, so the farm's phone and address stay through the end of tomorrow (Chicago).
- "Yesterday" becomes **yesterday in Chicago**.

**How access works (unchanged rule, worth knowing).** Access is per **farm**, not per stop: the driver sees a farm's contacts while **any** of their stops at that farm qualifies. So if the same driver also has another open or upcoming stop at that farm, they keep the contacts longer; voiding one stop does not hide a farm another stop still qualifies for. This is today's rule (Mason/#2388) and this change keeps it.

**What does NOT change.** The ticket date stays the delivery date and invoice date (accounting, month-end, receipts, reports). No screen changes. In particular the driver's **"Done today" list keeps listing stops by ticket date**, so a back-dated stop still will not appear there (the driver reaches it from Deliveries or by opening the stop directly, where the phone shows; it is not in the My Route lists). Who may see farm details is unchanged: only the assigned, active driver, only name/phone/email/addresses, nothing financial.

**What drivers notice on go-live day (honest effects).**
- The switch to Chicago "yesterday" moves the cut-off at once. Late in the Chicago day, stops completed yesterday before about 6–7 pm stop vanishing early: at 8 pm the old UTC cut-off was 6 pm yesterday, so a noon-yesterday stop was already hidden (the fix). In the middle of the day, a stop whose ticket time falls between about 6–7 pm and midnight Chicago **two days ago** drops off a few hours sooner than it would have under the UTC rule (it is now correctly "older than yesterday").
- Stops completed **before** go-live have no recorded time; for them the lookup uses the ticket time, so a back-dated ticket recorded in the day or two before go-live is still missing its phone (as today). From go-live on, every completion is recorded.

---

## 2. Facts (with sources, origin/staging `8eecdc28f`)

- Lookup: `get_driver_customers(uuid[])`, `supabase/migrations/20270228150000_driver_farm_lookup_scope.sql` L38–79 (live since v0.2.0; body md5 `d0750901bc7ab9f9fed1897217b0084f`). Caller check L46–51 (active driver, not denied both pages); 500-id limit L52–54; one row per **farm** via `EXISTS` over the caller's deliveries L69–76; window L75–76 uses `CURRENT_DATE` (session-timezone date; UTC on Supabase).
- `20270302120000_drivers_read_farms_only_through_lookup.sql`: removed the driver branch of `customers_select`; **kept** `customers_select_location_dispatchee` (L10–12, L54–58: a driver put on a field crew reads what field crew reads); list names come from `_delivery_list_customer_labels()` (L88–125, names only, no date window). Its preflight pins the lookup's old md5 at L73–75 (correct for a chain replay: it runs before this candidate). So the guarantee here is narrowed to: **farm contact details a delivery-only driver gets come only from this lookup.**
- `get_deliveries_keyset_page` (latest 20270302120000) returns `to_jsonb(d) || …` at L347, so every Deliveries-list row gains the new key. Only consumer: `src/pages/Deliveries.tsx` `readOnePage` L218–233 (checks `rows` is an array, `total_count`, `summary`, `next_cursor`; no per-key check), `JSON.stringify(rows)` L193 compares two reads of the same shape, CSV export L1277+ uses an explicit column list. Test fixtures `Deliveries.paging.test.tsx`, `Deliveries.shortageBadge.test.tsx` mock rows (unaffected).
- Done Today: `src/lib/routeStops.ts` `fetchDoneTodayStops` L73–88 selects `status='completed' AND completed_at >= start of Chicago today`; driver farm names come from the lookup L83. A back-dated ticket is therefore never in Done Today (unchanged; out of scope).
- Paper ticket: `src/lib/paperTicket.ts` L1–12 (server refuses a `paper_ticket` completion without a ticket photo captioned `Signed paper delivery ticket`, since 20261022075000), `completedAtForDeliveredOn` L69–71 (`<date>T17:00:00.000Z`), `paperDeliveredAt` L73–76 (only for a date before Chicago today), `completedAtForKey` L83–90 (retry reuses the same completion time).
- Completion writers (unchanged from v1 §2, re-checked): completion body `UPDATE deliveries SET status='completed', completed_at = COALESCE(p_completed_at, now())` (20270227110000 L857, renamed by 20270309180000), reached by `complete_delivery`, `start_and_complete_delivery`, offline replay `process_offline_action`; direct admin/rep UPDATE via `del_update` (20270204120000 L240) under `_enforce_delivery_status_transition`.
- Fix Delivery: `fix_delivery` (latest `20270308140000_commission_settles_on_posting.sql` L484–630) voids the **original** delivery via `void_delivery` (L588) and refuses unless it is now `voided` (L590); it creates no delivery. Re-entry is the office opening **New Delivery** for the same order (`src/components/deliveries/FixDeliveryModal.tsx` L3, L37): a **new delivery id**, possibly a different driver, completed like any other stop.
- Indexes on `deliveries` (all migrations): `customer_id`, `assigned_driver`, `status`, `scheduled_date`, `(scheduled_date,status)`, others; **no index on `completed_at`** (see finding 17).
- Release process (`.claude/commands/ship.md` L99, L188–200): a feature PR's migration targets `staging` and is applied to the staging database by the `Database` workflow **after merge**; it reaches live only at release, where the captain applies it from the release PR **before** merge (`apply-migration-file.mjs`, Sol proof, smoke chain, sweeps; Step 5 L101–109). `/regen-schema-registry` is required only for a new enum, generated column or table (L108). `smoke:live --spec <rpc>` exits 2 when no chain covers a changed RPC (L104); today no `scripts/smoke/smoke-*.sql`/`smoke-specs.json` entry covers `get_driver_customers`.
- Precedent: `jobs.completed_at` + `_stamp_job_completed_at()` (20261217100000 L212–246).

Assumption to verify read-only at build: live `deliveries` triggers and policies match the repo (compare `pg_get_triggerdef` + `tgenabled` and `pg_policies` qual/with_check md5s, not just names).

---

## 3. Technical design (smallest complete change)

One migration, `supabase/migrations/<stamp>_driver_lookup_completion_recorded_at.sql` (stamp from `scripts/next-migration-stamp.mjs` at build; must sort after every open-PR stamp, currently `20270414000000`).

Statement order (keeps the exclusive lock on `deliveries` short; finding 15):
1. `SET LOCAL lock_timeout = '1s';` (was 5s; lowered to match recent migrations after review on PR #3179) — **first line**, before anything that locks.
2. ON COMMIT DROP transaction marker + preflight DO block (catalog reads only, no table lock): lookup md5 = `d0750901…`, definer, authenticated EXECUTE; column, trigger, trigger function and helper all absent (re-apply refused).
3. `ALTER TABLE public.deliveries ADD COLUMN completion_recorded_at timestamptz;` — nullable, no default, metadata-only (takes ACCESS EXCLUSIVE until commit).
4. `COMMENT ON COLUMN` describes the server-written stamp, its use in the driver farm lookup window, its visibility in Deliveries reads, and the rule that clients cannot write it. It also documents legacy NULLs and retention after voiding (finding 18).
5. Trigger function `public._stamp_delivery_completion_recorded_at()` (plpgsql, invoker, `SET search_path = public, pg_temp`, REVOKE ALL FROM PUBLIC, anon, authenticated):
   - INSERT: `NEW.completion_recorded_at := CASE WHEN NEW.status = 'completed' THEN clock_timestamp() END;`
   - UPDATE: if `NEW.status = 'completed' AND OLD.status IS DISTINCT FROM 'completed'` → `clock_timestamp()`; else `NEW.completion_recorded_at := OLD.completion_recorded_at` (client value discarded; void keeps it).
   - **`clock_timestamp()`, not `now()`** (finding 1): the time the row actually turns completed, so a completion that waited on a lock across Chicago midnight gets the later day.
6. `CREATE TRIGGER zzz_stamp_delivery_completion_recorded_at BEFORE INSERT OR UPDATE ON public.deliveries FOR EACH ROW` (sorts after every other BEFORE trigger, so it sees the final status). Covers every writer in §2 without touching any md5-pinned completion function.
7. Helper `public._driver_lookup_window_start(p_at timestamptz) RETURNS timestamptz` (sql, STABLE, invoker, `SET search_path = public, pg_temp`, REVOKE ALL FROM PUBLIC, anon, authenticated): `SELECT ((timezone('America/Chicago', p_at))::date - 1)::timestamp AT TIME ZONE 'America/Chicago'` = the instant Chicago-yesterday began. Exists only so the proof can run the exact cut-off code the lookup runs at chosen instants (finding 6); the lookup is its only caller.
8. `CREATE OR REPLACE get_driver_customers(uuid[])` — same signature, caller check, 500 limit, seven keys, SECURITY DEFINER, STABLE, search_path, grants re-stated. Only the window changes:
   ```
   DECLARE
     v_start     timestamptz := public._driver_lookup_window_start(now());   -- now() = this call's transaction start (one RPC = one transaction)
     v_yesterday date        := timezone('America/Chicago', v_start)::date;
   ...
     AND (d.status IN ('scheduled','in_progress')
          OR d.scheduled_date >= v_yesterday
          OR COALESCE(d.completion_recorded_at, d.completed_at) >= v_start)
   ```
   No `CURRENT_DATE`, no session-`TimeZone` dependence. Fallback to `completed_at` applies **only** when the stamp is NULL.
9. Postflight (catalog only): new lookup md5 pinned; helper md5 pinned and called by the lookup; definer/stable/search_path/grants; anon no EXECUTE on any of the three functions, authenticated none on helper/trigger fn; column exists, nullable, no default, not generated; `pg_get_triggerdef` of the new trigger equals the expected text and `tgenabled = 'O'`; RLS on `deliveries`; `POSTFLIGHT_OK`.

### Rollback / recovery (finding 2)
- **Lookup defect** (wrong farms shown/hidden): a new migration re-emits the `20270228150000` lookup body. The trigger and column **stay**, so completions keep being recorded and a later fix can use them. No data change.
- **Trigger defect** (wrong or missing stamps): fix forward with a new migration that replaces the trigger function body and keeps the trigger installed. Use the migration ledger to bound affected completions between the original apply and the fix. The stamps age out after two Chicago days. Any earlier repair requires Mason's approval and a reviewed data migration. A plain `UPDATE` silently discards the supplied stamp. The repair must use `ALTER TABLE ... DISABLE TRIGGER` before the repair statement and `ALTER TABLE ... ENABLE TRIGGER` immediately after it in the same transaction, taking a table lock.
- Dropping the column is data loss: only with Mason's explicit yes.

### Backfill: none (stated default; see §8)
Rows completed before go-live keep NULL and use `completed_at`. No authoritative server-side "recorded at" exists to copy without guessing, and a backfill UPDATE fires every `deliveries` trigger (closed-period and month-lock guards, receipt queue) for no reader benefit beyond the first ~2 days. Same as the `jobs.completed_at` precedent.

### Timezone (America/Chicago, DST)
- Cut-off = the instant Chicago-yesterday's local midnight began. US DST switches at 02:00, so local midnight always exists once.
- First lookup days whose cut-off uses the new UTC offset: **2027-03-16** (cut-off 2027-03-15 05:00Z, CDT) and **2027-11-09** (cut-off 2027-11-08 06:00Z, CST). A stop recorded at Chicago time T stays visible until the end of the next Chicago calendar day (between 24 h and ~49 h after recording, depending on T and DST).

### RLS / grants
No policy change. Drivers already read their own assigned `deliveries` rows (`del_select`) and will see the new column on them (not sensitive). Trigger function and helper: no client EXECUTE. Lookup grants unchanged (authenticated, service_role).

### Idempotency
No new mutating RPC, so no new `p_idempotency_key`. A same-key retry of `complete_delivery` / `start_and_complete_delivery` / offline replay returns the saved result without updating the row, so the stamp is unchanged; an unrelated later update keeps it; a second completion is refused by the transition guard, and even under admin_override the trigger keeps the stamp unless the status moves **into** completed. Proven in separate committed transactions (§5 P5).

### Lookup cost (finding 17, refuted)
The completion branch is evaluated inside an `EXISTS` correlated on `customer_id` (indexed) with `assigned_driver` (indexed); there is no `completed_at` index for `COALESCE` to defeat, so the plan does not change. No index added.

---

## 4. Files touched
- `supabase/migrations/<stamp>_driver_lookup_completion_recorded_at.sql` (new)
- `scripts/smoke/prove-driver-lookup-completion-recorded-at-real-schema.mjs` (new; pattern of `prove-driver-farm-lookup-scope-real-schema.mjs`)
- `scripts/smoke/smoke-driver-farm-lookup-chain.sql` + `scripts/smoke/smoke-specs.json` entry for `get_driver_customers` (needed by the release apply gate; read-only, ends `SMOKE_PASS_ROLLBACK`)
- `scripts/smoke/prove-driver-farm-lookup-scope-real-schema.mjs`, `prove-drivers-read-farms-only-through-lookup-real-schema.mjs`: only if they assert the lookup's final md5 against the final schema (keep their historical checks at their own checkpoint; finding 14)
- `src/types/supabase.ts` (`deliveries` Row/Insert/Update gain `completion_recorded_at`), generated from the **local migrated Docker schema** (prover database), not live (finding 13). `src/types/index.ts` `Delivery` only if the typed-row check needs it.
- `docs/changelog.d/<date>-driver-lookup-completion-recorded-at.md`, `docs/reference/migrations.d/<stamp>.md`, this contract.
- Not in this PR: `.claude/schema-registry.json` (no enum, generated column or table, ship.md L108); the release captain's routine post-apply regen picks up the column. No `src/pages/*` change.

Sol-required path (migration, deliveries). Taha 4h hold applies (Sol list). Not a Taha lane. Staging freeze: build and open the PR; merge waits for v0.2.2.

---

## 5. Proof cases (real-schema Docker prover)

The prover replays the production baseline and existing migrations **unchanged, in order**, with historical pins checked at their own replay points. It checks that the candidate refuses autocommit and re-apply, and that `-1` gives `POSTFLIGHT_OK`. Behavior assertions use real callers (`asUser`/`attempt`) on the final schema, with baseline comparisons where noted. Writer tests (P1–P6) keep the delivery triggers enabled. The time-window fixtures use `session_replication_role = replica` to seed their timestamps, including the older stop P9 reads. Each isolated lookup case uses its own farm and driver-stop set so any other qualifying branch stays false (finding 7). A successful run prints `DRIVER_LOOKUP_COMPLETION_RECORDED_AT_PROOF_PASS`.

P1. **Real paper-ticket path** (finding 9): delivery-only driver; overdue stop scheduled 10 days ago at farm F1 in an open accounting period; upload the ticket photo with caption `Signed paper delivery ticket`; `complete_delivery` with `p_evidence` paper_ticket and `p_completed_at = completedAtForDeliveredOn(<10 days ago>)`. Then: `completed_at` = that ticket time; `completion_recorded_at` between the call's before/after `clock_timestamp()`; lookup for F1 returns F1 with its **phone**. Same steps on the baseline (before candidate): F1 absent (bug reproduced).
P2. **Start-and-complete and offline refusal.** `start_and_complete_delivery` with past `p_delivered_on` asserts the same successful stamp and lookup as P1. For a fresh offline action, `stage_offline_action` returns `received` with a NULL stamp. After at least one second, `process_offline_action` returns `needs_review` with `PAYLOAD_INVALID` because it forwards no completion evidence. The stop stays in progress with a NULL stamp, zero stock movements, and zero receipt rows. A retry raises `OFFLINE_ACTION_NEEDS_REVIEW` and preserves those results. A successful fresh offline completion and its stamp timing are unexercised.
P3. **Accounting unchanged** (finding 10): for P1's delivery, delivery date, invoice date, stock movements and receipt-queue rows (recipient, count) equal those of the same workflow on the baseline database.
P4. **Lock wait** (finding 1). Transaction A locks the delivery row and the real `complete_delivery` call in B is observed waiting. A sleeps until a chosen instant and commits. The stamp is at or after that instant, which is later than B's transaction start. A lock wait that crosses actual Chicago midnight is unexercised. P8 checks the midnight cutoff with fixed timestamps.
P5. **Online retries and direct-write guards** (finding 8). In separate committed transactions, retry `complete_delivery` and `start_and_complete_delivery` with their original keys. Each returns the original result and preserves the exact stamp, stock movements, and receipt rows. An admin notes edit preserves the stamp. Stamp values supplied in admin and rep updates are discarded, and an admin insert as `scheduled` has a NULL stamp. The evidence guard refuses both a direct admin insert as `completed` and a direct admin transition from `in_progress` to `completed`. The refused update leaves the stop in progress with a NULL stamp. The stamp function's `completed` INSERT branch stamps a scratch-table row with the database clock. Successful direct admin `completed` INSERT and `in_progress → completed` UPDATE on `public.deliveries` are unexercised. Voiding preserves the stamp and removes the farm when no other stop qualifies.
P6. **Fix Delivery real lifecycle** (finding 11): driver D1 completes stop S1 at F6; admin `fix_delivery(S1)` (real plan token); S1 is voided, stamp kept; office creates S2 via the New Delivery RPC for the same order, assigned to D2; D2 completes S2 back-dated. Lookup: D2 sees F6; D1 does not (S1 voided, no other D1 stop at F6). Both ids and assignments asserted.
P7. **Window boundaries on the real lookup** (finding 6). In each session time zone (`UTC` and `Pacific/Kiritimati`), use one transaction's `now()` to compute `v_start := _driver_lookup_window_start(now())`. A stamp at `v_start` qualifies, and one microsecond earlier is excluded. A NULL stamp uses the same boundary on `completed_at`. An expired stamp excludes a row with a recent ticket time, and a recent stamp includes a row with an old ticket time. An old completion scheduled on the cutoff day qualifies, and one scheduled a day earlier is excluded. A separate discriminator compares the old UTC date rule and the Chicago rule using each lookup transaction's clock, plus recent-ticket/expired-stamp and old-ticket/recent-stamp cases.
P8. **Controlled instants** (finding 6): `_driver_lookup_window_start` at 2027-12-02 23:59:59.999999 and 00:00:00 Chicago, and at 23:59:59.999999/00:00 UTC on a Chicago evening; 2027-03-14, 03-15, **03-16**; 2027-11-07, 11-08, **11-09** (expected cut-offs written out in UTC). The postflight pins prove the lookup calls exactly this helper with `now()`.
P9. **Per-farm semantics** (finding 3): driver completes S at farm F9 (stamp 3 days ago, so S alone does not qualify) but has another stop at F9 scheduled 2 days ahead → F9 returned; void the other stop → F9 absent. Two qualifying stops at F10; void one → F10 still returned.
P10. **Authority, exact shape** (finding 12, finding 5): delivery-only driver (no field-crew dispatch); returned objects have exactly the keys `id, farm_name, phone, email, address, billing_address, shipping_address` with values equal to the customer row (address = shipping else billing). Other driver's / unassigned / deleted / cancelled → absent; inactive driver still assigned → refused; completed stop reassigned by admin to D2 → D2 sees it, D1 does not; 500 ids OK, 501 refused; denied one page OK, both refused; admin, rep, applicator refused; anon no EXECUTE. Direct `customers` SELECT by that driver → 0 rows. Grants on all three functions as postflight.
P11. **Keyset row shape** (finding 16). As admin, rep, and driver, compare a legacy row before and after migration. Every prior key and value is preserved, and `completion_recorded_at` is NULL. A newly completed row has the same keys and a non-NULL stamp. The prover also checks page metadata and the customer label. Deliveries frontend tests and typecheck are separate from this prover.
P12. **Regression chain** (finding 14). The final schema runs the current driver available-stop, assignment, and write-refusal cases, the delivery undo module, and the void-replay, completion-notice, and driver farm lookup SQL smokes. Standalone historical provers still target their own schema checkpoints. The candidate prover checks local migration order. Recheck order against the actual release base when the release is cut.
P13. **Separate browser verification, pending.** In the local Docker app as a driver, complete an overdue stop through the paper-ticket screen with a photo and a ticket date 10 days ago. Reload the stop and verify its farm name, phone, address, and Call button. Done Today continues to list stops by ticket date.

---

## 6. Release order (finding 13)
1. Build on a branch off `origin/staging`; run the prover; generate `src/types/supabase.ts` from the prover's migrated database; Luna until clean; **Sol** on the head before the PR opens.
2. PR → `staging`; Taha 4h hold; merge waits for the v0.2.2 staging freeze to lift.
3. After merge the `Database` workflow applies it to the staging database; confirm the run green; staging proof (test driver, back-dated paper ticket) → `verified-on-staging`.
4. Release: the captain applies it live from the release PR **before** merge through `apply-migration-file.mjs` (Sol proof, smoke chain from §4, sweeps). Apply outside route hours (it briefly locks `deliveries`; a lock-timeout refusal rolls back cleanly; retry in a quiet window, never in a loop during dispatch). Then routine `/regen-schema-registry` (captain).
5. Post-apply read-only check (captain): lookup md5 and helper md5 = file; trigger def + enabled; then, after the first natural completions, a read-only count of deliveries whose status became completed after the apply (activity feed / completion receipts newer than the apply time) that have `completion_recorded_at IS NULL` = 0, and at least one with a stamp.
The deployed app needs no change (same RPC, same keys), so app and database can go live in either order.

## 7. Overlap with open PRs
Unchanged from v1 §6: none redefines `get_driver_customers`, alters `deliveries`, or adds a `deliveries` trigger. #2769, #2858 (Taha, comment only), #2537, #2900 call `complete_delivery` in provers: re-run once both are in the chain. Stamp must sort after `20270414000000`.

## 8. Decisions
**Stated defaults (no question needed):**
- Window length: unchanged — a qualifying completion counts through the end of the next Chicago day.
- Access stays **per farm** (any qualifying stop of that driver at that farm), as Mason decided for #2388; this change only adds the recorded time as one more way a stop qualifies. A hard per-stop expiry would be a separate decision.
- No backfill; go-live effects as listed in §1.
- After Fix Delivery the re-entered stop is a **new** delivery and follows the normal rule for whichever driver it is assigned to (old Q3 rested on a wrong premise).

**Question for Mason (only one is genuinely his call):**
Q1. Should this fix leave the screens exactly as they are? Effect: a back-dated paper-ticket stop still won't appear in the driver's "Done today" list (that list goes by ticket date), and the office won't see a "recorded on" date; the driver does get the farm's phone and address back on the stop itself. **Recommended: yes, leave the screens alone**; either change can be its own small request later.

**Mason's Q1 answer (2026-12-02): YES. Leave every screen as it is.** All stated defaults above are accepted.

(Old Q1 window length, Q2 back-fill and Q3 Fix Delivery became the stated defaults above; old Q4 is folded into Q1.)

---

## 9. Astra findings → disposition

| # | Sev | Verdict | Where addressed / evidence |
|---|---|---|---|
| 1 | HIGH | Accepted | §3 step 5 `clock_timestamp()`; lookup anchored on its own `now()` (§3 step 8); proof P4 |
| 2 | HIGH | Accepted | §3 Rollback/recovery: lookup rollback keeps trigger; trigger defects fixed forward, interval from ledger |
| 3 | HIGH | Accepted | §1 "per farm"; §8 stated default; proof P9 (both examples). Evidence 20270228150000 L69–76 |
| 4 | MED | Accepted | §1 go-live effects (both directions, pre-go-live back-dated tickets); "exactly as today / no regression" removed; §3 Backfill |
| 5 | MED | Accepted | §2 narrowed guarantee (20270302120000 L10–12, L54–58); P10 uses delivery-only driver + direct customers read = 0 |
| 6 | HIGH | Accepted | §3 step 7 helper; P7 real lookup at exact boundary, two session TimeZones, UTC discriminator pair; P8 midnight and 2027-03-16 / 11-09; §3 Timezone wording fixed |
| 7 | HIGH | Accepted | §5 preamble (own farm per case, other branches false); P7 expired-stamp/recent-ticket case; P9 two-stop case |
| 8 | HIGH | Accepted | P5 online retries preserve the result, stamp and side effects; P2 asserts the existing offline refusal and refusal on retry; P5 asserts direct completion refusals and the scratch-table INSERT branch |
| 9 | HIGH | Accepted | P1 real paper path (photo caption, p_evidence, open period); P13 checks phone; Done Today removed as criterion (routeStops.ts L73–80 selects by `completed_at`) |
| 10 | MED | Accepted | P3 before/after of delivery date, invoice date, stock, receipt queue; v1's "email still goes out" claim dropped |
| 11 | MED | Accepted | §2 Fix Delivery facts (fix_delivery L588–590 voids; re-entry is New Delivery, FixDeliveryModal.tsx L3); P6 with both ids and drivers |
| 12 | MED | Accepted | P10 exact seven keys + values, inactive driver, reassignment, 500/501, grants; §2 assumption now compares trigger defs/enabled and policy md5s |
| 13 | HIGH | Accepted | §6 release order matching ship.md L99/L188–200; types from local migrated schema; registry by captain post-apply; smoke chain added (§4); post-apply read-only check |
| 14 | MED | Accepted | §5 preamble + P12: migrations replayed unchanged, current-behavior tests on final schema; release-base recheck |
| 15 | MED | Accepted | §3 statement order (lock_timeout first, catalog-only postflight); §6 step 4 quiet window, no retry loop |
| 16 | MED | Accepted (narrowed) | §2: one consumer, lenient check (Deliveries.tsx L229–231), CSV explicit columns; P11 compares endpoint rows before and after for all three roles |
| 17 | MED | Refuted | No `completed_at` index exists on `deliveries` (only customer_id, assigned_driver, status, scheduled_date, …: 20260206172436 L717–721, 20260225200000 L45–46); the branch sits in an EXISTS correlated on indexed `customer_id`, so COALESCE changes no plan. No index added |
| 18 | LOW | Accepted | §3 step 4 column comment wording; §8 decisions marked as stated defaults, not "accepted, see Q2" |

## Implementation and proof notes (2026-12-02)

- The reserved migration is `20270418130000_driver_lookup_completion_recorded_at.sql`. The code follows the reviewed lookup and stamp design. This PR (2026-12-06 rebuild) adds the generated `deliveries` types and the smoke registration. See the [migration record](../reference/migrations.d/20270418130000_driver_lookup_completion_recorded_at.md).
- The current offline processor supplies a date without evidence, and the evidence guard requires evidence for any fresh completion. P2 uses the real offline calls to check `needs_review`, refusal on retry, and zero completion effects. A successful fresh offline completion requires a separate writer change.
- The existing evidence trigger refuses direct admin writes into completed status, including inserts. P5 asserts these refusals. The scratch-table check exercises the stamp trigger's completed-insert branch with the real trigger function.
- P12 runs existing undo, void replay, and completion notice chains on the final schema and exercises current driver and Fix Delivery guarantees there. Earlier migration pins run at their own replay checkpoints.
- Claude owns the Docker run, browser P13, and comparison of live trigger definitions, enablement, and policy hashes. The Docker prover compares the disposable database catalog before and after applying this migration.

## Settled for Luna

- Luna 2026-12-06 MED (prover `pageFor` six-day window excludes ten-day-old fixtures): refuted. `get_deliveries_keyset_page(p_today, p_week_start, ...)` uses those two dates only for summary counts; the date filter is `p_date_from`/`p_date_to`, left NULL, so the fixtures are returned. The Docker prover run passes `pageFor`.
