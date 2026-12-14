# New Order: one sale per draft, even when the reply is lost (#2826) - behavior contract

Written 2026-12-13 against `origin/staging` `7ac90f6a77`. Status: REVISED after the Astra challenge (settlement in section 9); waiting for Mason on D1-D4 (section 8) and Taha's go-ahead. Frontend only unless Mason picks the database option in D3: no migration, no database change. Known issue: `docs/manual/known-issues.d/2026-12-01-new-order-lost-reply-edit-second-sale.md` (ACCEPTED by Taha 1 Dec; owner Taha).

## 1. Outcome and authority

**Scope.** The reproduced bug and Taha's accepted fix cover ONE browser: lost reply, then edit, reload, new tab, mode switch or double click. Losing the browser's storage, using another device, or a different login is NOT covered by a frontend fix; only a database-owned draft identity closes that (decision D3).

**Business result.** One press-sequence of "Create Order" on one draft makes exactly one sale (one order, one stock 'booked' entry, and for a rush order one admin pricing notice), however the connection, the form, the tab or the Direct/Rush switch changes between the first send and the retry. Today it makes a second sale when the first reply is lost and the person then edits the form, reloads, opens a new tab or flips the mode (reproduced locally 2026-12-13, evidence `C:\Claude\crx-sales-fixes\2826\`).

**Smallest change.** Reuse the existing durable helper `src/hooks/useUncertainMutationIntent.ts` (IndexedDB, shared across tabs, freezes the payload, 23 h retry window, server-checked clear; already used by Quick Receive, `QuickReceivePanel.tsx:149`). New Order stops deriving its retry key from the editable form (`useIdempotencyKey` plus `fingerprintIntentPayload`, `NewOrder.tsx:98-99, 200-201, 664, 715`) and instead sends the frozen request under the key that helper holds. No new table, lock, timer, queue or job.

**Files expected to change** (for the Sol file check): `src/pages/NewOrder.tsx` (Sol list: money/inventory name rule, confirmed with `classifySolRisk`), optionally one new small helper `src/lib/newOrderIntent.ts` (also Sol list by name) holding the frozen-request type and builder so it can be unit-tested; tests `src/pages/NewOrder.duplicate2826.test.tsx`, `scripts/local-app/e2e/new-order-duplicate-2826.spec.ts`; docs: the known-issue file, `docs/workflows/QUOTE_TO_DELIVERY.md` Stage 2 rule line. Not touched: `useIdempotencyKey.ts`, `useUncertainMutationIntent.ts`, `useFormDraft.ts` (read-only reuse), any migration.

**Who may act.** Unchanged: admin, sales rep and office create a Direct order; office cannot create Rush (`canPriceLater`, `NewOrder.tsx:140`). Field-staff ordering is dormant (`NewOrder.tsx:129-135`, routes are admin and sales only), so it is out of scope. The server (`create_direct_order`, `create_rush_order`, both `SECURITY DEFINER`, `v_actor := auth.uid()`, refuse `p_performed_by` that is not the caller) stays the authority. This change adds no permission.

**Locators vs server-derived.** The screen sends customer, items, price, cost, rep as it does today; none of that changes. The frozen request is the exact argument list the screen would have sent at the click, plus `p_performed_by` = the signed-in profile. The key is generated in `beginIntent` as `<rpc name>:<user id>:<uuid>` and is bound server-side to the actor and a payload fingerprint (`check_idempotency_intent`, below).

## 2. Facts, decisions, assumptions

Read at `7ac90f6a77`. Function bodies are in the NEWEST definition, `supabase/migrations/20270416020000_order_create_takes_rep.sql` (searched all migrations).

**Facts (checked in code):**
- F1. The key lives in a `useRef` Map keyed by a fingerprint of every editable argument (`useIdempotencyKey.ts:40-54`; scopes `NewOrder.tsx:200-201`; used `:664` rush, `:715` direct). Any edit to a field that is part of the sent arguments changes the scope, so the retry mints a new key (an edit to a field not sent, such as the delivery date, does not, and going back to earlier values reuses the earlier key). A reload, new tab or unmount loses the Map. This is the root cause.
- F2. Success calls `clearDraft()` unconditionally (`NewOrder.tsx:701`, `:752`). The draft (`useFormDraft('new-order')`, `localStorage` key `crx_form_draft_new-order`, 4 h life, not per user) has no link to the send. A late success therefore deletes a newer draft and navigates away.
- F3. The draft omits the requested delivery date (`draftState` `:208`, restore `:214-238`).
- F4. `handleSave` awaits the credit check (`:643-650`) before `setSaving(true)` (`:657`). A second click in that window starts a second `handleSave`.
- F5. Database: same key and same payload returns the stored result; same key with a different payload raises `IDEMPOTENCY_INTENT_MISMATCH` with `DETAIL {operation,result}` including `order_id`; a different actor raises `IDEMPOTENCY_ACTOR_MISMATCH`; the same key used on another RPC raises `IDEMPOTENCY_CROSS_OP_KEY_REUSE` (`check_idempotency_intent`, `20260811130000_bind_commission_payout_idempotency_to_intent.sql`; wrappers `create_direct_order` `20270416020000:168-195`, `create_rush_order :246-269`, `create_direct_order_with_credit_notice ~:322-337`). Receipts expire 24 h (`idempotency_keys.expires_at` default now()+24h; expired rows are deleted on the next check).
- F6. The direct fingerprint covers customer, order date, order name, notes, items, PO number and the rep when sent; it does NOT cover the below-cost reason (`p_below_cost_reason` is transport only). The rush fingerprint covers `p_items`, and the below-cost reason is written INTO `p_items` (`belowCostApproval.ts` `withBelowCostReason`, `addReasonToJson`), so the reason IS part of the rush fingerprint.
- F7. The screen already turns a mismatch that carries a committed order id into "open that order, keep the form as a draft" (`getCommittedOrderIdFromMismatch`, `idempotency.ts:221`; `NewOrder.tsx:685-695`, `:734-744`). `isDefinitiveRpcRejection` treats `IDEMPOTENCY_INTENT_MISMATCH` as NOT definitive (`idempotency.ts:154-157`).
- F8. `useUncertainMutationIntent` stores ONE record per `[operation, userId]` (`durableStorageKey` `:173-179`; surface and scope are not part of the key). `beginIntent` returns the stored frozen intent for the same identity (`coordinateDurableRecord` `:573-582` returns `existing`, whose `intent` is the first one), so an edited caller argument cannot replace it. After `SAFE_RETRY_WINDOW_MS` (23 h, `:71`) `getIdempotencyKey` throws `UNCERTAIN_MUTATION_RETRY_EXPIRED` (`:1126`). `classifyFailure` deletes the record only on a definitive PostgreSQL/PostgREST refusal (`:1188-1223`); otherwise it stays locked. `resolveIntent` writes a resolved tombstone that lets the next `beginIntent` start fresh (`:548-572`).
- F9. The server-side stuck-request clear (`retire_uncertain_request`, `20270405130000_m8_office_role.sql:4851`) looks for the receipt only under `operation = split_part(request_key, ':', 1)` (`:4898-4903`). So the key's first part MUST equal the real RPC name (`create_direct_order` / `create_rush_order`); a made-up operation name would make the clear report "not recorded" even when the order exists.
- F12. Late first sends of a retired key are refused by the receipt insert guard (`20261107150000_uncertain_request_clear_check.sql:33, :138`), so clearing a stuck request after 23 h also stops a delayed first send. The receipt default is 24 h (`20260210000000_tier3_idempotency_and_triggers.sql:23`). Remaining residual: a device clock set backwards (accepted, section 9 row 9/10).
- F10. `useIdempotencyKey` docs and `QUOTE_TO_DELIVERY.md` Stage 2 say a remount needs "durable intent restoration or authoritative reconciliation".
- F11. A replay does not re-run the rep check or re-insert lines (`:200-202`, `:205-216`); the below-cost trigger fires on line insert, so a replay without a reason should return the stored result. UNVERIFIED for the wrapper path: becomes proof case P14 (local database).

**Established decisions:** Taha accepted the KI-2826 behavior on 1 Dec and scheduled the "keep one retry key, DB refuses a changed retry, open the sale already created" fix. Admins, office and reps all create orders (no change). No Mason business decision applies beyond "fix it".

**Assumptions (unresolved, to be proven):** A1. The shared draft key `new-order` not being per user is a separate pre-existing problem (a second login on the same browser restores the first user's draft); out of scope, logged as a follow-up. A2. `fake-indexeddb` (already a dev dependency) is faithful enough for hook-level vitest; real races are proven in the browser spec.

## 3. Design

**3.1 Two durable intents, one per RPC.** `useUncertainMutationIntent` instance `directCreate` with `operation: 'create_direct_order'` and `rushCreate` with `operation: 'create_rush_order'`, both `surface: 'new-order'`, scope `''`, `userId` = profile id, `getIntentIdentity: (i) => i.draftId`. Reason for two (F9): the minted key must start with the real RPC name. The frozen request carries SEPARATE fields `operation` (key prefix and receipt name: `create_direct_order` or `create_rush_order`) and `rpc` (what is called: `create_direct_order_with_credit_notice` for Direct, `create_rush_order` for Rush), plus `version: 1`. The screen reads both; if EITHER is locked it is "in recovery" and the mode toggle cannot start the other one (3.4).

**3.2 Frozen request** (stored by `beginIntent`): `{ draftId, mode: 'direct'|'rush', args }` where `args` is exactly what the RPC receives (`directOrderArgs` or `rushOrderArgs`, `NewOrder.tsx:172-194`, with `p_performed_by`), plus what the success path needs so a retry after reload behaves the same: `requestedDeliveryDate`, `orderName`, `customerLabel`, `lineCount`, `totalCents` (display only: never sent, never used for credit), `customerId`, `sentAtMs`. The stored request is validated by a small type guard on read (version, draftId is a string, mode matches operation, args present); a record that fails it is shown as "unreadable request" with the existing server clear button, never sent.

**3.3 Draft identity.** The draft gains a `draftId` (uuid, made once when the form is empty, saved with the draft, restored with it). It is the "same sale" identity. Pressing Create on any form carrying the same `draftId` is a retry of the same sale. The draft is cleared, or given a new `draftId`, only as in 4.2.

**3.4 Create press, in order (revised after Astra).**
1. A synchronous in-flight ref is taken before anything is awaited (T1). It is released in a `finally` on every exit (validation failure, credit refusal or throw, approval cancel, error, unmount).
2. The whole press runs inside a browser cross-tab lock: `navigator.locks.request('new-order-create:' + userId, ...)` (exclusive, per signed-in user). INSIDE the lock the screen re-reads BOTH durable intents fresh from storage (never from React state). Where the lock API is missing the press continues without it and the residual is listed in section 9.
3. If either intent is locked: the press is the "finish previous order" action (D1). It does NOT run the credit check, does NOT read the form, and resends the exact stored request with its stored key to the stored `rpc`, via `beginIntent(stored, reviewedRequest)` exactly as Quick Receive does (`QuickReceivePanel.tsx:149, 539, 629`) so a tab that only observed the request claims it properly. If a new request is pressed while another draft's request is locked: refused (T11).
4. If a resolved record exists for the CURRENT `draftId` (another tab or an earlier press already sent this draft): nothing is sent; the screen says "This order was already created" with a link and offers "Start a new order" (new `draftId`) (closes the stale-tab and slow-credit-check races).
5. Otherwise the existing validation and credit check run on ONE reviewed snapshot taken at press time from a latest-state ref (the same snapshot feeds credit, arguments and the frozen request); then `beginIntent(frozen)` stores it durably BEFORE the RPC. If the durable write fails, nothing is sent and the screen says so ("nothing was sent").
6. Send through `runWithBelowCostApproval` with `getIdempotencyKey()`.
7. Outcomes. Success: 4.2. FIRST send only: a definitive refusal (`classifyFailure` = definitive) deletes the record, next press mints a new key. RETRY send (the record already had an uncertain send): a definitive refusal does NOT delete anything and shows the error, because it does not prove the first send failed (auth expiry, role change); only the server clear (3.6) can release it. Anything else stays locked. Below-cost approval cancelled: `resolveIntent` only when this press created the record in step 5; on a retry send the record stays locked. A mismatch carrying a committed order id: resolve that request and open the order as today. `classifyFailure` returning `'resolved'` (another tab finished it): show the order link, not an error.
8. The order is shown from the frozen record's own customer and mode, never from the edited form (credit notice, email and toast use the frozen `customerId` and the returned order id).

**3.5 Screen while locked.** A notice at the top of the form says in plain words: "Your last Create Order got no answer, so it may already be saved. Finish previous order will finish that order (customer, N lines, total, sent at hh:mm) without making a second one. Changes you made since are not in it and stay as a draft." Decided (D1 = B, Mason): while a request is waiting, Create Order is disabled and a separate "Finish previous order" button resends the frozen request; the form stays editable and edits go to the draft. The notice also shows the full date and time, mode and (Rush) "awaiting pricing" instead of a total, and it is repeated above the phone bottom bar. It only says the order "may" exist (the request may or may not have reached the server). Phone bottom bar behaves the same (`OrderCreateBar`).

**3.6 Expiry.** At 23 h the hook refuses to resend (`RETRY_EXPIRED`). The notice changes to "This request is too old to send again safely. Check Orders for <customer> on <date> before creating anything. [Clear this request]" using the existing `ClearExpiredIntentButton` (server two-check wait, audit row, `retire_uncertain_request`). Create is disabled until cleared.

## 4. State and failure

**4.1 Rules that always hold.** One draft id + one RPC => one key => at most one order (server idempotency receipt, F5). The key never changes because the form changed. A request that may have committed is never re-sent with different arguments or to a different RPC.

**4.2 Success (first send or retry), in this order.**
1. Durable draft step FIRST: if the stored draft still carries the frozen `draftId` and the live form (read from the latest-state ref) equals the sent snapshot, write the cleared draft synchronously (`flushNow`/`clearDraft`) and then verify it; otherwise give the live form a NEW `draftId` and flush it synchronously. A stored draft carrying a different `draftId` (another tab's newer draft) is never touched.
2. THEN `resolveIntent()`. If the process dies between 1 and 2 the record stays locked and the next press just finishes it (safe); the reverse order would let the old draft be sent again.
3. "Equal" compares the FULL draft state (every field the draft stores: customer, mode, order name and date, notes, PO, rep, requested delivery date, every line including incomplete ones), not only the sent arguments.
4. Equal: navigate as today (delivery page only if the frozen delivery date is today or later, else the order), "Order created" toast. Not equal or other tab/draft: keep the form, do NOT navigate, toast with an "Open it" link (no order number: the Direct result carries only `order_id`), wording "kept on this page; saved drafts last 4 hours". The generic success toast of `runCriticalAction` is suppressed on this path by throwing the existing handled-error type as the mismatch path does.
5. If `resolveIntent` or the draft write fails after the order is saved, say "Order saved; this screen could not finish cleaning up" with the link (as Quick Receive does, `QuickReceivePanel.tsx:443-454`); never "save failed". Success-side work (metric, email, navigation) is outside the create classification: its errors never change the intent state.
6. Effects (inventory warnings, metric, credit notice, confirmation email) run once, by the press that holds the lock and sees the success. A second tab cannot also send because of 3.4 step 4.
**4.3 Existing rows and rollout.** No stored data changes. A request saved by an older bundle has no durable record; an older tab still open during deploy uses the old behavior (a rare unconfirmed-create can still duplicate until that tab reloads: accepted, same exposure as today). The same holds for a lost reply under the old bundle followed by a reload into the new one, for a draft saved before the deploy (it gets a new `draftId` on restore), and for a rollback to the old screen with an unresolved new-version record (the old screen ignores it). Accepted: identical to today's exposure and time-limited; the PR adds one line to the known-issue file telling the office how to spot and void a duplicate (the same customer, notes and lines created twice within 24 h by one person). Old receipts are unaffected.

## 5. Timing (the core)

| Situation | Server outcome | Screen outcome |
|---|---|---|
| T1. Double click while the credit check is running | one RPC (second press ignored) | one "Creating...", one order |
| T2. Reply lost AFTER commit; person presses Create again unchanged | key replays, returns stored order | opens that order; no second order, stock entry or notice |
| T3. Same, but the request never reached the server | retry is the first real commit under that key | one order |
| T4. Reply lost, person EDITS notes/PO/lines/rep, then presses Finish previous order (Create is disabled, D1=B) | frozen request replays | the ORIGINAL order is made once; the edits are kept as a new draft and the page does NOT navigate, a link toast opens the order (4.2.4) |
| T5. Reply lost, page RELOADED | durable record survives; Create resends frozen request | same as T2; delivery date still honored (frozen) |
| T6. Reply lost, NEW TAB opened | same record (IndexedDB shared); same draft id only if the draft had already been saved (a blank form in two tabs is two different drafts) | same as T2; tab B sees the notice; if tab A finished first, tab B is told to reload (no resend) |
| T7. Reply lost, mode switched Direct to Rush (or back) | frozen mode's RPC is used; other RPC never sees the key | same as T2; toggle shows the notice and does not start the other mode |
| T8. Definitive refusal (permission, validation, product inactive, rep left) | nothing saved; record deleted | error shown; person corrects and presses Create: new key, one order |
| T9. Uncertain outcome never resolves for 23 h | receipt may expire at 24 h | stop with "check Orders" notice; clear only after server check (3.6) |
| T10. Late older success arrives after the person edited / started another draft | n/a | does not clear or navigate away from the newer draft; toast with link (4.2) |
| T11. Two different drafts' Creates in flight in two tabs of one user (same RPC) | the second `beginIntent` sees a different draft id and an unresolved record: refused | second tab says another order request needs finishing first; no second send until it resolves |
| T12. Below-cost approval prompt (admin) in the middle of a create | the approved reason is added on the second attempt under the SAME key (existing in-page memo) | one order; if the prompt is cancelled, intent resolved, nothing saved |
| T13. Reload after a below-cost-approved reply was lost | direct: stored result returned without the reason (F6/F11, P14); rush: reason is in the fingerprint so the retry is a mismatch with the committed order id | direct opens the order; rush opens the order via the mismatch handler (F7); neither makes a second order |
| T14. Genuinely new identical sale after recovery | new `draftId` -> new key -> new order | works; a repeat press on the SAME draft is the retry, never a new sale |
| T15. Rep/admin/office on the form | rep (`p_salesman_id`) is frozen; a replay does not re-check the rep (`:200-202`) | rep who left meanwhile: only a non-replay retry is refused (definitive), shown as an error |
| T16. Below-cost approval given, send never reached the server, page reloaded | nothing saved | the retry shows the below-cost prompt again (the approval reason is not stored in the browser; D4-free default) |
| T17. Tab B, stale form of a draft tab A already finished, presses Create | nothing sent | "already created" notice with link (3.4 step 4) |
| T18. Direct in tab A and Rush in tab B at the same moment | the lock lets one go first; the other re-reads and sees a locked or resolved request | one order |

Expected by the business rule, not by the code: after any of T2-T7 exactly one order, one 'booked' stock entry and, for rush, one admin notice exist for that draft.

## 6. Delivery

Frontend only; single PR to `staging`. No database dependency: both RPCs and `retire_uncertain_request` are already live (functions at `20270416020000` and `20270405130000`). Because the NewOrder files are on the Sol list (name rule), the PR needs Luna then Sol before opening, and Taha's hold applies to quote/booking/invoice lanes only; confirm with `pr-readiness` that NewOrder is not on his lane when building. Before the PR: confirm from the release ledger that the order RPC migrations (`20270416020000`, `20261107150000`) are live on production. The feature stays open until the browser spec passes on the final commit.

## 7. Proof cases (each "When..., then..."; named proof; run only on the local lane or in tests)

Logic (vitest, `src/pages/NewOrder.duplicate2826.test.tsx`, jsdom + fake-indexeddb, mocked Supabase transport):
- P1. When Create is pressed twice during the credit check, then exactly one credit check and one create RPC are sent.
- P2. When the first create's reply is lost (transport error) and Create is pressed again unchanged, then the second send carries the same key and the same arguments.
- P3. When the reply is lost and the notes, a line quantity, PO number, rep and requested delivery date are each changed before the retry, then the retry carries the first key and the FIRST arguments.
- P4. When the reply is lost, the page is remounted (reload) and Create is pressed, then the retry carries the first key and arguments, with no credit check.
- P5. When the reply is lost on Direct and the mode is switched to Rush, then the retry goes to `create_direct_order` only; `create_rush_order` is never called with that key.
- P6. When the first send is refused with a definitive error (for example 23514) and the person corrects the form, then the next send has a NEW key and the corrected arguments.
- P7. When a late success for the first send arrives after the notes were edited, then the draft keeps the edited notes with a new draft id, the page does not navigate away, and a toast links to the order.
- P8. When the 23 h window has passed, then Create sends nothing and the "check Orders" notice shows.
- P9. When a below-cost approval prompt is cancelled, then no record stays locked and the next press mints a new key.
- P10. When a mismatch error carries a committed order id, then that order opens and the intent is resolved.
- P11. When a key is minted, then it starts with `create_direct_order:` or `create_rush_order:` and the signed-in user id.

Real races (local browser lane, `scripts/local-app/e2e/new-order-duplicate-2826.spec.ts`, acceptance mode):
- P12. Direct and Rush each through unchanged, edited, reload, new tab, changed mode and late success: one order, one 'booked' stock row (and one rush admin notice), request keys all equal, original order opened, edited draft kept. (Today every non-"unchanged" case makes a second order.)
- P13. Late success keeps the newer draft and does not navigate.
- P14. Direct order with a below-cost line approved by an admin, reply lost, reload, retry without the reason: the local database returns the stored order (or the mismatch handler opens it); count 1. SQL as the real caller on the local database: replay of `create_direct_order_with_credit_notice` with the same key and no `p_below_cost_reason` returns the stored result (settles F11).
- P15. Two tabs, same draft, press Create in both before either reply: one order.
- P16. When Direct is pressed in tab A and Rush in tab B at the same moment on the same draft, then one order exists (browser spec, two real tabs, released together).
- P17. When tab A finished the order and tab B (stale form) presses Create, then nothing is sent and the "already created" notice shows.
- P18. When the page dies after the order is saved but before the intent is resolved, then the next press finishes the same request and never mints a new key (vitest: kill between the two steps of 4.2).
- P19. When a RETRY send gets a definitive refusal (for example not signed in), then the record stays locked and the next press after the problem is fixed still carries the first key.
- P20. When only the delivery date, only the mode, an incomplete line, or the order name is edited after a lost reply, then the late success keeps that edit and does not navigate (vitest).
- P21. A request retired by the server clear is refused on a delayed first send (SQL on the local database as the real caller: the receipt insert guard).
- P22. The browser spec's database checks count orders, 'booked' stock rows per product, rush admin notifications and the order's lines/total/rep straight from the local database (already in the spec; extend to lines and total).
- Timing-row map: T1=P1, T2/T3=P2, T4=P3, T5=P4, T6=P12, T7=P5, T8=P6, T9=P8, T10=P7+P13, T11=P12 (second tab), T12=P9, T13=P10+P14, T14=P6/P20, T15=P3, T16=P9, T17=P17, T18=P16.

## 8. Open business decisions

Four decisions for Mason (plain-English options, consequence and recommendation are in the hand-back report). The build defaults are shown.
- D1. While a lost-reply order is unresolved, should the form stay editable with the Create button finishing the OLD order (default, matches today's "opened the order; your form is kept as a draft" toast), or should the form lock until the old order is finished? Locking is clearer but stops a rep correcting the next order while offline.
- D3. DATABASE-OWNED SALE IDENTITY. Astra rejects frontend-only because the database does not know which draft an order came from, so storage loss, another device, or a two-tab race where the lock API is unavailable can still duplicate. Default: frontend only now (closes the reproduced same-browser cases); optional follow-up: a database change that stores the draft id on the order with a uniqueness rule (blocked until v0.4.0 applies, and Sol-list).
- D4. A stuck request older than 23 h: who clears it (default: the same signed-in person using the server check, as Quick Receive does) and the credit rule on resend (default: no new credit check when finishing a previous order). Both defaults keep today's behavior.
- D2. A second, deliberately identical sale BEFORE the first is resolved is blocked until the person finishes the first with one press (or it expires at 23 h). Default: block. Alternative: let a person discard the unconfirmed request (risk: a second sale if the first really saved).

## 9. Settlement of the cold challenge

Astra (gpt-6.3-astra, high, read-only, one run, full output `C:\Claude\crx-sales-fixes\2826\astra-out.txt`) returned 140 findings and "reject the frontend-only design as written". It cited the packet's line numbers, so it read the packet. Settlement uses plan-contract Step 3: CORRECTED (contract changed), DISPROVED (code line or test), DECISION (Mason's call, not settled here), ACCEPTED (pre-existing or residual, named), FOLLOW-UP (logged, not this PR). No second Astra run was made: the corrections add a lock and ordering rules; a re-check is recommended before Sol only if Mason picks the default D1/D3.

| Astra # | Finding (short) | Settlement |
|---|---|---|
| 1, 13, 90, 133, 134, 137, 138, 139 | Database does not own "one sale per draft"; storage loss / other device / cross-key duplicates | DECISION D3. The accepted issue and the reproduced bug are same-browser; a database identity is a migration, blocked until v0.4.0 applies and Sol-list. Frontend default now; residual stated in section 1 Scope. |
| 2, 3, 6, 4, 119, 120 | Two tabs / opposite modes / slow credit check racing; resolved record accepts a new key | CORRECTED: 3.4 steps 2 and 4 (cross-tab lock, re-read inside the lock, resolved-for-this-draft blocks), T17, T18, P16, P17. Residual where the Web Locks API is missing (very old browsers): accepted. |
| 5, 42, 121 | Crash between resolving and clearing the draft | CORRECTED: 4.2 steps 1-2 reverse the order (durable draft first, then resolve); P18. |
| 7, 122 | Definitive refusal on a retry deletes the record | CORRECTED: 3.4 step 7 (only a first send's refusal deletes); P19. |
| 8, 27 | Approval cancel / resolve from a tab that does not own the attempt | CORRECTED: 3.4 step 7 (resolve only when this press created the record). |
| 9, 10, 123 | 23 h browser deadline vs 24 h receipt; clock rollback; delayed request | ACCEPTED residual: 1 h margin, F12 (retired-key insert guard refuses late first sends after a clear), clock rollback by hand is out of scope. P21 proves the guard. |
| 11, 12, 97, 101, 102, 103, 99, 100 | Server clear returns safety status, not the order; two-check wait; stale tab acknowledgments | ACCEPTED: shared helper behavior used identically by Quick Receive; the notice sends the person to Orders. The "recorded" outcome is shown as "this order WAS saved" (3.6). Follow-up logged only if it recurs. |
| 14, 35, 43, 44, 32, 55 | Unscoped shared draft (second login, last-writer-wins, blank overwrite, session migration, retained costs) | DISPROVED as retry bugs (a second login pressing Create is a deliberate new order) and FOLLOW-UP: assumption A1, pre-existing `useFormDraft` behavior; no new exposure class (the draft already stores items and costs). |
| 15, 85, 86, 87, 88, 136 | Create button doubles as "finish old order"; edited recovery becomes permission for a second sale; contradictory T4/4.2 | DECISION D1 (Astra recommends a separate "Finish previous order" button with Create disabled). Default build text in 3.5; 4.2 made unambiguous (no navigation when the form differs; link toast). |
| 16, 17, 18, 22 | Helper details: reclaim the reviewed request; resolved record reopening with edited args; foreign-surface intent replaced | CORRECTED: 3.4 step 3 passes `beginIntent(stored, reviewedRequest)` exactly as Quick Receive; the resend path only ever passes the stored record, never the edited form. |
| 19, 20, 21, 23 | Definitive with a surviving claim; `'resolved'` outcome; receipt error classes; two pending operations | CORRECTED: screen state comes from the hooks' lock state, not the outcome label; `'resolved'` shows the link (3.4 step 7); `isDefinitiveRpcRejection` reused unchanged (3.4 wording no longer says "all IDEMPOTENCY_*"); both-locked shows the older request first (the lock prevents a second one). |
| 24, 25, 30, 112, 113, 114 | Corrupt / legacy / unknown-version records block entry; payload not validated | CORRECTED: 3.2 `version: 1` plus type guard; unreadable record shows the server clear button. Navigation to a bad id only reaches "not found": accepted. |
| 26, 83, 99 | Cleanup failure after a committed order reported as a failed save | CORRECTED: 4.2 step 5. |
| 28, 29, 96 | Storage unavailable; lock may mean "prepared, not sent"; wording too certain | CORRECTED: 3.4 step 5 (storage failure = nothing sent), 3.5 wording "may". |
| 31, 33, 34, 36, 37, 38, 39, 40, 41 | Draft clear/compare problems: another tab's newer draft; resurrected draft; omitted delivery date / Rush fields / partial lines; stale React state; swallowed storage errors; 4 h life | CORRECTED: 4.2 steps 1, 3, 4 (compare the stored draft's `draftId` and the FULL live draft read from a latest-state ref; wording "kept on this page; saved drafts last 4 hours"); flush before send (3.4 step 5); P20. Background-tab resurrection ends at 3.4 step 4. Silent storage errors in `useFormDraft` itself: FOLLOW-UP. |
| 45, 46 | Navigation away during an outstanding request; in-flight guard release | CORRECTED: 3.4 step 1 (`finally` release); completion uses latest refs and the frozen record. |
| 47 | Root-cause statement overstated | CORRECTED: F1. |
| 48, 67 | Direct RPC name vs key prefix; frozen args are not the wire args | CORRECTED: 3.1 separate `operation` and `rpc`; frozen args are the pre-approval arguments, the approval reason is added at send and is deliberately not stored (T13, T16). |
| 49 | Field-staff Rush claim | CORRECTED: section 1 (dormant, `NewOrder.tsx:129-135`). |
| 50, 54, 56, 57, 58, 59, 79, 111, 115 | Missing evidence: role matrix, order readability, DB enforcement bodies, ledger rows, notice counts, grants, live status, legacy receipts | Partly closed in this contract: the function bodies were read in the repo (`20270416020000`, F5/F6/F11). Still to be shown at build, not claimed now: P14 (replay on the wrapper), P22 (rows, notices, totals counted from the local database), and "migrations live on production" confirmed from the release ledger before the PR (section 6). |
| 51, 52, 53 | Office/role change at replay; replay still checks current role; account switch during an await | ACCEPTED with proof: replay refusals show an error without deleting the record (3.4 step 7); a per-user storage key means another login never sees the request; P14 extended to a changed role at build. |
| 60, 61, 62, 63, 66 | Credit: retry skips the check; lifetime of an override; override bound to customer | 60/61 DECISION D4 (default: no new check when finishing a previous order; the credit notice is still created by the Direct wrapper); 62 FOLLOW-UP, existing `useGuardrails` behavior; 63 CORRECTED (one reviewed snapshot, 3.4 step 5); 66 CORRECTED (Rush notice says "awaiting pricing", 3.5). |
| 64, 65 | Float rounding of `totalCents` | DISPROVED for risk: `totalCents` is display-only and is never sent or used for a decision (3.2); authoritative amounts are computed by the database from the frozen arguments. |
| 68, 69, 70, 71, 72, 73, 127 | Below-cost approval: rush mismatch is not exact replay; approval lost on reload; persistence policy; handled-error semantics | CORRECTED: T13/T16 wording (rush recovery goes through the existing mismatch handler, direct through the stored result; a never-committed approved send re-prompts). Storing the reason in the browser is declined (default; recommended). Semantics proof stays P9/P14 at build. |
| 74, 75, 76, 77, 78, 80, 81, 82, 84, 128 | Effects: duplicate or missing email, mismatch path skips effects, marker failure, wrong customer in credit notice, double toast, order number | CORRECTED: 3.4 steps 4 and 8, 4.2 steps 4 and 6 (once per press holding the lock; frozen customer; handled-error suppresses the generic toast; no order number claimed). ACCEPTED, same as today: a crash before the confirmation email, mismatch path skipping effects, marker failure after a lost reply (FOLLOW-UP if it recurs). |
| 89, 104 | Lock blocks unrelated orders for 23 h; who clears stuck requests | DECISION D2 (block unrelated orders) and D4 (who clears). |
| 91, 92, 95 | Summary ambiguity, phone placement, stale notice | CORRECTED: 3.5 (full date, mode, repeated above the phone bar); the button acts on the record read at click time (3.4 step 3). |
| 93, 94 | Frozen delivery date: honored? past date | CORRECTED: 4.2 step 4 (delivery page only if the date is today or later). The date is not stored on the order by either RPC; no claim made. |
| 98, 116 | Retirement guard / receipt lifetime unproven | DISPROVED: F12 (guard at `20261107150000...:33,138`; default 24 h at `20260210000000...:23`); P21 proves it locally. |
| 105, 106 | No undo path for a duplicate; cancelled or changed original | FOLLOW-UP (office runbook line in the known-issue file; replay returns the historical result and the notice says "check the order"). |
| 107, 108, 109, 110, 118 | Legacy drafts, old bundles, mixed versions, rollback, monitoring | ACCEPTED: same exposure as today; stated in 4.3 with the duplicate-spotting line. |
| 117 | Acceptance/release authority unverified | At build: run `pr-readiness` for the TAHA LANE line (section 6). Known-issue file states ACCEPTED by Taha 1 Dec. |
| 124-126, 129-132 | Proof gaps | CORRECTED: P16-P22 plus the timing-row map in section 7. Account/device transitions and legacy bundle tests: ACCEPTED as out of scope with the corresponding rows above. |
| 135, 140 | Four-state outcome table; narrower acceptance wording | 135 declined (needs a server read of "confirmed absent", which only exists as `retire_uncertain_request`, used in 3.6); 140 CORRECTED (section 1 Scope). |

**Counts (Astra's labels):** DEFECT 95, MISSING-EVIDENCE 28, DECISION 9 (items 61, 70, 85, 88, 89, 90, 94, 104, 106; they reduce to D1-D4 in section 8), SUGGESTION 8; total 140. Every DEFECT and MISSING-EVIDENCE item above is corrected, disproved with a line, accepted with a named reason, or logged as a follow-up. Astra's main structural claim (frontend-only cannot be airtight) is accepted as true and handed to Mason as D3.

## Mason decisions (2026-12-13)

- D1: **B** — while an unconfirmed create is pending, Create Order is disabled and a separate "Finish previous order" control shows the frozen customer, lines and time.
- D2: keep the block (agent default; not asked separately).
- D3: frontend-only now; DB draft-to-order link is a follow-up (agent decision; same-browser scope accepted by Taha 2026-12-01).
- D4: defaults kept (agent decision).
