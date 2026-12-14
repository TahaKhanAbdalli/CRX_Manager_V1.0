# Team Board edit check: the database stamps `updated_at` — behavior contract

Known issue fixed in [PR #3049](https://github.com/croprxsolutions/CRX_Manager_V1.0/pull/3049) (follow-up to #3037 and #2958). Read at `origin/staging` 283f5e1de.

## Facts (source)

- Edit save today (`src/components/team/saveTeamNote.ts` `updateTeamNote`): sends only the fields the form changed plus a browser-made `updated_at`, filtered `.eq('updated_at', opened.updated_at)`. Zero rows → `false` → `TeamBoard.tsx` shows "Someone else changed this task…" and reloads. An unchanged form returns success without contacting the server.
- `updated_at timestamptz NOT NULL DEFAULT now()` (`20260206172436`); PostgREST returns it to the microsecond and the filter compares the exact string.
- Writers of `team_notes`: the edit form; `complete_team_note` (`20260809130108`, sets `updated_at = now()`, skips the update when the state is already as asked); soft delete and pin toggle in `TeamBoard.tsx` (do **not** touch `updated_at`); `CallbackAssignmentModal.tsx` (browser `updated_at`, matches assignee + due date + `updated_at`). No server function or job reads `team_notes.updated_at` or updates `team_notes` besides `complete_team_note` (search of every migration).
- So the real gaps: (1) a write that leaves `updated_at` unchanged (pin, delete) or stamps the same instant from another clock is invisible to an open form, which then overwrites or edits a deleted task; (2) a save whose reply was lost is reported as a conflict on retry.
- Who may edit: RLS `tnotes_update` = creator or admin (`20260206174345`), unchanged. Triggers: `log_team_note_changes`, `notify_on_team_note_assignment` (both AFTER). No BEFORE UPDATE trigger.

## Outcome and authority

- **Outcome:** an edit save is refused whenever the task really changed since the form opened (any writer, including pin and delete), never because two writes share a clock tick; a retry of a save that already landed reports success.
- **Smallest change (Astra's suggestion #28):** a `BEFORE UPDATE` trigger on `team_notes` owns `updated_at`: if any column other than `updated_at` changed, `NEW.updated_at := greatest(now(), OLD.updated_at + 1 microsecond)` (strictly later than the stored value, whatever the client sent); if nothing else changed, `NEW.updated_at := OLD.updated_at` (a no-op write — repeated pin, repeated completion — does not invalidate open forms). No new column, table, RPC or type. The edit stays the same direct, RLS-governed update, so authority is unchanged and the idempotent-RPC rule does not apply.
- **Edit save** (`updateTeamNote`) returns `'saved' | 'conflict' | 'gone'` or throws:
  1. If the form changed fields: update them `WHERE id = … AND updated_at = opened.updated_at AND deleted_at IS NULL`, still sending the browser `updated_at` (overridden by the trigger; keeps today's protection if the app reaches a database without it). One row → `'saved'`.
  2. Otherwise (zero rows, or an unchanged form): re-read the task. This read is the moment the outcome describes.
     - No row visible → throw "This task is no longer available to you" (form stays open, draft kept; an empty read proves only that this session cannot see it).
     - `deleted_at` set → `'gone'`.
     - All eight form fields (title, content, type, priority, assignee, due date, link type, link id; compared together with the form's own empty→null normalising) equal what the form submits → `'saved'` (an earlier attempt landed, or the task already holds exactly this; nothing written). Pin or completion are not form fields, so they never block a form that already matches.
     - Else, if the row's `updated_at` still equals `opened.updated_at` and the form changed fields → the write was refused although nobody changed the task → throw "You can no longer edit this task" (lost edit rights; form stays open).
     - Else → `'conflict'`, nothing written.
     A read error throws (existing error toast; form stays open).
  - The guarantee covers the Team Board edit form, from the moment the trigger is installed. Other writers keep their own checks; the trigger only makes their writes visible to open forms.
- **Screen:** `'conflict'` shows "This task changed since you opened this form, so this save wrote nothing. Your edits are still here: copy them, close the form, and reopen the task to see the latest." and keeps the form open; `'gone'` says the task was deleted, closes the form and reloads; `'saved'` as today. A first attempt whose reply is lost shows the existing error toast with the form still open; pressing Save again runs step 2 and reports `'saved'`.
- **Files:** new migration `supabase/migrations/20270416130000_team_note_updated_at_owned_by_db.sql`; `saveTeamNote.ts`; `TeamBoard.tsx` (outcome handling); `TeamBoard.test.tsx`; migration record, changelog, local proof script; the known-issue file deleted.

## State and failure

- **Rules that always hold:** every update that changes a team note leaves `updated_at` strictly later than before, in the same statement; an update that changes nothing leaves it as it was. Two edit saves from the same opened value: the row lock makes the second re-check `updated_at = T` after the first commits, finds it moved, updates nothing.
- **Existing rows:** untouched; no backfill. Already-deployed app (old tabs) keeps working and becomes safer: pin and delete now move `updated_at`, so its stale edits are refused too; its own browser `updated_at` is overridden. New app before the migration reaches its database behaves as today (it still sends its browser `updated_at`). Rollback: drop the trigger and its function; the app keeps working with today's protection. Release boundary: protection starts when the trigger is installed; a form opened earlier whose task was changed before that by a writer that kept the stamp (pin, delete, same-instant stamp) is not detected; already-open old tabs keep their old unchanged-form and retry messages until reloaded. Staging: the `Database` run applies the migration minutes after the app deploys; production: migration before app.
- **Stored stamp range:** every writer stamps `updated_at` from `now()` or a browser `Date.toISOString()` (finite, year ≤ 275760), so `+ 1 microsecond` cannot overflow and no row holds `infinity` (writers listed in Facts).
- **Timing:**
  - Double click / retry after a lost reply, same draft: first landed → retry re-reads → `'saved'`. One write.
  - Lost reply, then the user edits the draft and saves: compared against the full form → `'conflict'` unless the task already equals the new draft (no silent drop of the latest intent).
  - Two users from the same value: first wins; second `'conflict'`, nothing written. Someone else made the identical full edit: `'saved'` (the task holds exactly what was asked).
  - Pin or check-off by someone else while the form is open: a form that changed fields gets `'conflict'` (new: today a pin is invisible); an unchanged form gets `'saved'` (its fields match). Assignment or other field change: `'conflict'`. Delete: `'gone'`.
  - Lost reply, then someone else changed the task: `'conflict'`; the board reloads with the true state.
- **Undo/history:** none new. `note_activity_log` unchanged except `updated_at` values in its snapshots now come from the database.

## Delivery

One PR to `staging`: no new database object is called by the screen and the app works before and after the migration, so no database-first split. Sol required (migration).

## Proof cases (local migrated database, invented rows, rolled back)

1. When any changing update hits a note — edit, pin, soft delete, `complete_team_note`, a nullable field NULL→value and back — then `updated_at` is strictly later than before, even when the client sent an older or equal value. When an update changes nothing (pin to the same value) or changes only `updated_at`, it is unchanged.
2. Same instant: when two updates run in one transaction (same `now()`), the second still gets a later `updated_at`.
3. Two authorized sessions with different drafts from the same opened value: the first holds its update uncommitted, the second waits; after commit the second updates zero rows. If the first rolls back instead, the second saves.
4. Real local API, real helper, real board read (microsecond stamp passed through untouched): an uncontested edit saves; the same draft sent again from the old value writes nothing and returns `'saved'`; a revised draft returns `'conflict'`.
5. After the form opened: another user changed a form field (including only the link id) → `'conflict'`, nothing written; another user pinned it → a changed form gets `'conflict'`, an unchanged form `'saved'`; soft-deleted → `'gone'`, also for an unchanged form.
6. A signed-in non-creator non-admin whose draft differs: zero rows, then "You can no longer edit this task"; whose form matches: `'saved'`, nothing written.
7. Screen (mocked unit tests): each outcome and a thrown error shows the right toast, keeps or closes the form as stated, reloads the board.

## Challenge settlement (Astra `gpt-6.2-astra` high, 2026-12-03, 28 findings)

- Adopted the smaller design #28; this removes #15, #16, #17, #24 (no new column) and fixes #13 (old tabs now see pin/delete).
- Fixed: #3, #8, #11, #12 full-form comparison with the form's own normalising, also for an unchanged form; #4 `deleted_at IS NULL` on the write; #5 guarantee scoped to the edit form; #6, #20 no-op writes keep `updated_at`; #10 separate `'gone'` outcome, read errors throw; #14 proof 1–2 use a writer that leaves the old value and a same-instant pair; #18 history claim removed; #21 the database owns the stamp, callback modal unchanged and still compares it; #22, #23 proofs 3, 4 and 6 use two real connections, the real API and a non-editor; #26 app is compatible both ways, rollback = drop trigger; #27 stamp from `scripts/next-migration-stamp.mjs`.
- Settled as technical choices, not business decisions (no money, stock, permission or customer change): #1, #7 "saved" means the task now holds exactly what the form submitted; #2 a non-editor whose form already matches the task gets "saved" with nothing written (RLS still blocks every write); #9 recovery is pressing Save again on the still-open form; #19 conflict keeps today's copy-and-reopen recovery.
- Declined: #25 double-submit guard is pre-existing behavior (`saving` state) this change does not touch.

## Re-check settlement (Astra, changed parts only, 19 findings)

- Fixed: #1 pin/completion against an unchanged form is `'saved'` (wording and proof 5 corrected); #3 conflict copy says this save wrote nothing; #4 empty read throws, draft kept; #5 refused write on an untouched task throws a permission message; #6 the read is the observation point; #9, #7, #8 release boundary stated; #12 proof 1 adds stamp-only and NULL↔value updates; #14 rollback drops the function too; #15 screen proof 7; #17 link-id-only proof; #18 proof 3 holds a real lock and covers rollback; #19 proof 4 uses the real board read.
- Settled by evidence: #10, #11 every writer stamps from `now()` or a JS ISO string (Facts), so no infinite or out-of-range stamps exist.
- Declined: #2 equality is success by the settled rule; #13 AFTER triggers are unchanged and already log every UPDATE; #16 the pending-save window is the same one today's update already has (pre-existing).

## Open business decisions

None.
