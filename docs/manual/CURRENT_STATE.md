# CRX Manager — Current State

**Last verified:** 2026-12-14 (America/Chicago), for the live ledger (latest live row `20261214092124`); Edge Function versions 2026-11-14; quote cost-visibility rules 2026-10-30; ledger 2026-10-29.
Evidence for each re-check is in the changelog note (`docs/changelog.d/`) of the PR that set the date; live ledger reads are the timestamped captures in `docs/reference/migration-history.md`; the notes kept here until 2026-10-29 are in [`archive/verification-notes-2026-10.md`](archive/verification-notes-2026-10.md).
Every other section keeps its own date; nothing below was re-certified by that read.
**Update triggers:** re-read the ledger after any live apply; refresh the rest when a major feature
ships or quarterly, whichever comes first.

**Payment dates (#1179, applied 2026-10-31):** `20261029160200_chicago_payment_business_date.sql` sets omitted payment dates from the Chicago business date and preserves retry intent; existing payment/prepay season assignment for explicitly backdated payments remains unchanged. See [the payment audit](../audits/2026-10-28-chicago-payment-date.md) for evidence and release limits.

## Current state at a glance (2026-10-19; the migration ledger line points to the header stamp)

- **Effective ordering high-water:** not stated here, because it changes on every live apply. The latest live ledger row is in the "Last verified" stamp at the top of this file, and the timestamped ledger reads and boundary history are in `docs/reference/migration-history.md`. The high-water is the newest applied row's effective stamp: its authored 14-digit name stamp, or, for a row registered under a bare name, a stamp synthesized from its ledger version. The migration ordering guard compares against it, so a new migration must sort above it. Re-read the live ledger before numbering one.
- **Read ordering from the authored NAME, not from `version`.** The two diverge: the ledger
  `version` is the apply-time stamp. `.claude/schema-registry.json`'s `migrations_high_water` holds
  a **version**, so a "greater than high-water" rule compared against it silently skips files.
- **Schema registry:** `.claude/schema-registry.json` carries its own `migrations_high_water` (a ledger **version**, not an authored name) and `generated_at`; refresh it with `regen-schema-registry` after schema changes. Its per-apply refresh history is in `docs/reference/migration-history.md`.
- **Customer documents:** the `customer-document-files` Edge Function went live as v1 on
  2026-09-22 UTC, the Documents tab that calls it merged in PR #764 (2026-09-23 UTC, the evening
  of 2026-09-22 Chicago), and migration
  `20260914100700` (which removes every browser Storage policy on the bucket) applied 2026-09-26.
  Its preflight refuses to run if the bucket holds any object, so no stored document could be served
  by a link minted under the old policies. It does not rule out a signed upload token minted just
  before the apply, which would stay valid until it expired. Sales reps can remove documents (on any customer since `20261013220000_reps_work_any_customer`; before it, on their own customers): the database fix
  `20260921180000_soft_delete_customer_document_rpc` applied live 2026-10-02 (PR #800), the page
  change shipped in PR #875, and a test rep's Remove was verified on the live site 2026-10-04.
- **Open pull requests:** run `gh pr list --state open` — any list written here goes stale within
  hours.

## Migration and rollout record

Per-migration pins, proofs and postflight live in `docs/reference/migration-history.md` and `docs/manual/KNOWN_ISSUES.md`; those win on any conflict. The September-to-October 2026 rollout narrative that used to sit here (commission-history cohort, hold-receipt binding, return-credit and PR #535 chains, field-season delivery applies, backlog queue) is in git history of this file and in those two files.

**A merge is not an apply.** Merged to `staging` is not released to `main`, and neither is applied live. Only the ledger records in `docs/reference/migration-history.md` show what is live; confirm each against live separately. Any migration whose safety argument rests on "the live body equals the last committed body" must verify against live.

## Open-PR landing queue

The 2026-09-11 backlog plan (`docs/plans/2026-09-11-open-pr-backlog-plan.md`) and its queue are finished. For the live list, run `gh pr list --state open`. Staff recovery steps for locked pending-request dialogs are in `docs/workflows/INVENTORY_RULES.md`; the follow-up is in `docs/manual/KNOWN_ISSUES.md`.

## Recent production deployments

- **2026-12-14 UTC (early morning 2026-12-14 Central), release v0.4.0 (#3453, merged to `main` as `55cbd8111`, tag `v0.4.0`):**
  its 33 migrations were applied live from 08:27 to 09:21 UTC, one file per call through `tools/crx-release-apply` (ledger
  `20261214082705` to `20261214092124`; each call returned `ledger_sha_ok`; read-back: 33 rows, names equal the release files in
  stamp order, M4 billing switch still OFF; records in `docs/reference/migrations.d/`). Rolled-back live smoke chains passed for
  `record_opening_balance`, `get_detailed_statement_data` and `get_invoice_early_pay` (residue 0). Vercel production deploy of
  `55cbd8111` succeeded 13:37 UTC. Edge Functions `send-email` and `send-delivery-receipts` are not redeployed yet (waiting on Mason).
- **2026-12-10 UTC (evening of 2026-12-09 Central), release v0.3.0 (#3314, merged to `main` as `49a2e5f1f`, tag `v0.3.0`):**
  its 49 migrations were applied live from 04:54 to 05:26 UTC (ledger `20261210045436` to `20261210052620`; read-back: 49 rows,
  names equal the release files in stamp order, M4 billing switch still OFF; records in `docs/reference/migrations.d/`). Row 23
  (`20270417140000_office_calls_and_returned_unbilled`) ran as a one-line variant of its fingerprint helper (its record says why).
  `process-blend-ticket` was then deployed v31 → v32 from `main` `49a2e5f1f` (#3170 code, `verify_jwt` kept on); a live call returns
  `410 BLEND_TICKET_OCR_DISABLED`, matching row 38 (`20270419140000_disable_blend_ticket_ocr_enqueue`). Back-merge #3377 merged to
  `staging` as `aab51883b`.
- **Live Edge Function versions, read 2026-11-13 Central (unchanged 2026-11-14):** `create-user` v28, `setup-blend-tickets-storage` v22,
  `process-blend-ticket` v31, `process-document` v24, `send-email` v31, `reset-user-password` v19, `epa-lookup` v10,
  `customer-document-files` v6, `send-delivery-receipts` v4, all ACTIVE. Since the 2026-11-10 read, three moved:
  `epa-lookup` v9 → v10 (last updated 2026-11-12 11:21 AM Central, the day DM-4 part 2, PR #1836, merged), and
  `send-email` v30 → v31 and `send-delivery-receipts` v3 → v4 (both 2026-11-12 4:59 PM Central, the redeploys B-3,
  PR #1848, called for); their files were not compared with the repo. Supabase's counter runs ahead of some numbers
  recorded below (for example `send-email` "v28" on 2026-11-06 was live v30, last updated 10:22 AM that day); each
  function's last update matches a deploy recorded here except `process-blend-ticket`, next.
- **2026-11-08 7:37 PM Central (KI-32, PR #1657), recorded 2026-11-10:** `process-blend-ticket` was redeployed so the
  scanner matches every active product. Live v31's files (`index.ts`, `guards.ts`, `_shared/` `auth.ts`, `cors.ts`,
  `sentry.ts`) match `main` byte for byte, apart from line endings (downloaded 2026-11-10). An earlier upload that
  evening had a damaged `_shared/cors.ts` and was replaced within about 15 minutes.
- **2026-11-09 (PR #1663):** `customer-document-files` Edge Function deployed to v6 (admins can download removed
  documents to check before restoring); verified ACTIVE, byte-identical to the PR, caller path exercised by Mason.
- **2026-11-08 evening Central (KI-25, PR #1647):** the new `send-delivery-receipts` Edge Function was deployed live as
  v1 with `verify_jwt` off on Mason's in-chat approval ("ok deploy it"), through the Supabase connector with main's
  `index.ts`, `logic.ts` and `_shared/` `sentry.ts`, `deliveryReceiptHtml.ts`. The downloaded live copy matches main
  file for file. It has nothing to send until the app switch (PR #1649) lands; Mason stores its secrets in the dashboard.
- **2026-11-08 4:02 PM Central (KI-30, PR #1648):** the `epa-lookup` Edge Function was deployed live as v7 (was v6)
  on Mason's in-chat approval ("Yes, deploy it"), through the Supabase connector with main `700677517`'s
  `index.ts`, `logic.ts` and `_shared/` `cors.ts`, `auth.ts`, `sentry.ts`.
  - What changed: a number EPA moved now reports the new number (`transferredTo`, with `found: false` so older screens
    never apply the new record to the old number), and an unlisted C-P-D distributor number is confirmed through EPA's
    registration search and then takes its base C-P record's label facts.
  - ACTIVE, with JWT checking on. Smoke from Mason's live admin session: 524-475 returned "moved to 105211-77" and
    62719-671-55467 returned VOLLEY ATZ NXT, both HTTP 200; the function booted with no `SENTRY_MISCONFIG` line.
- **2026-11-06 10:22 AM Central (KI-14, PR #1556):** the `send-email` Edge Function was deployed live as v28 (was
  v27) on Mason's in-chat approval ("Yes, deploy it"), with `supabase functions deploy send-email --use-api --yes`
  from main `d5e7884d2`'s `supabase/functions`; all 14 downloaded files matched main byte for byte.
  - What changed: an emailed field-application invoice PDF with no stored due date prints the date its owner's terms
    give (blank terms print as Net 30, the database default); other invoice types and closed invoices keep
    "On receipt". The only other difference from v27 is the new `_shared/paymentTerms.ts` helper.
  - ACTIVE, with JWT checking on. Smoke: a signed-out POST got 401 and the OPTIONS preflight 200.
  - Caller path NOT exercised yet: no email had gone through v28 when this was written. The rollback is redeploying
    v27 (main before `d5e7884d2`).
- **2026-11-06, 06:03–14:29 UTC (12:03 AM–8:29 AM Central; KI-38 Sentry startup check, PR #1545):** all eight
  Edge Functions were redeployed through the Supabase connector, each on Mason's own in-chat approval:
  `epa-lookup` v6, `setup-blend-tickets-storage` v20, `customer-document-files` v3, `process-document` v22,
  `process-blend-ticket` v27, `reset-user-password` v17, `create-user` v26, `send-email` v27.
  - What changed: each function logs an ERROR-level `[SENTRY_MISCONFIG]` line at every cold start if `SENTRY_DSN`
    is missing or malformed, and never stops serving. Nothing else changed.
  - Checks for each: the live files matched main `f885e5d7a` byte for byte, the startup check appears once, a
    signed-out POST got 401, the OPTIONS preflight got 200, and the new version booted with no `[SENTRY_MISCONFIG]`
    line (so the live key is present and well-formed). JWT checking stays on.
  - Not exercised: no signed-in call went through any function after its redeploy. The only change is a startup
    log line, and every function booted cleanly.
- **2026-11-06 ~01:00 UTC (about 7 PM Central, 2026-11-05; #1302 send-email follow-ups, PR #1515):**
  the `send-email` Edge Function was deployed live as v26 (was v25) on Mason's in-chat approval ("Yes, deploy"),
  with `supabase functions deploy send-email --use-api`; the function files matched main `0e41b3f` byte for byte.
  - What changed: reps can email invoices and statements (only A/R reminders stay admin-only); a retry can no longer
    race another send (compare-and-set on `failed`, plus PR #1510's live one-pending-send lock on `email_log`);
    the Resend call times out after 30 seconds, and a timeout or unreadable reply leaves the row `pending` and
    returns 504 `needs_reconciliation` instead of `failed`, refusing new sends of that email until reconciled.
  - ACTIVE, with JWT checking on. Before the deploy `email_log` had no `pending` or `failed` rows. Smoke: a signed-out
    POST got 401, the OPTIONS preflight 200, and the function logged no errors after the deploy.
  - Caller path exercised on croprxsolutions.app to an `[E2E]` test customer (mason@croprxsolutions.com): a delivery
    receipt (DEL-00102), a new quote (Q-2026-2076) and an invoice (CS-2026-0173, voided afterwards) each emailed with
    `email_log` status `sent`, a Resend id and `send_lock_key` set. The rep refusal of A/R reminders was not exercised
    live (no rep login); the Deno behaviour tests in `send-email/send_email_test.ts` cover it.
  - The rollback is redeploying v25 (from main `d4fb7ccb5`'s `send-email` files).
- **2026-11-04 04:12 UTC (10:12 PM Central, 2026-11-03; Settings Company Info on emailed purchase order PDFs, PR #1413):**
  the `send-email` Edge Function was deployed live as v25 (was v24) on Mason's in-chat approval ("Yes, redeploy"),
  with `supabase functions deploy send-email --use-api` from main `d4fb7ccb5`.
  - ACTIVE, with JWT checking on. Since v24 only `send-email/index.ts`, `_shared/pdf/companyInfo.ts` and
    `_shared/pdf/purchaseOrderPdf.ts` changed. All 13 deployed files were downloaded back and match main byte for byte.
  - Caller path exercised on croprxsolutions.app (Mason approved the test): the PO-2026-0030 "Email PO Copy"
    went to mason@croprxsolutions.com at 04:14 UTC with `Purchase-Order-PO-2026-0030.pdf` attached; `email_log`
    status `sent`. That path refuses (503) when the Company Info read fails, so the read succeeded.
  - The rollback is redeploying v24 (from main `ef922c9bf`'s `send-email` files).
- **2026-11-04 01:03 UTC (7:03 PM Central, 2026-11-03; Settings Company Info on emailed invoice PDFs, PR #1396):**
  the `send-email` Edge Function was deployed live as v24 (was v23) on Mason's in-chat approval ("Yes, deploy it"),
  with `supabase functions deploy send-email --use-api` from main `ef922c9bf`, after the app half merged as `dbdee35ff`.
  - ACTIVE, with JWT checking on. Since v23 only `_shared/pdf/companyInfo.ts` and `_shared/pdf/invoicePdf.ts` changed.
  - All 13 deployed files were downloaded back and match main byte for byte.
  - Caller path exercised on croprxsolutions.app (Mason approved the test): test invoice INV-2026-1528
    ([E2E] Farm Alpha, one $1.00 misc charge) was posted and emailed. `send-email` returned 200 and its `email_log`
    row is `sent`. The invoice was then voided.
  - The rollback is redeploying v23 (from main `e53fa1440`'s `send-email` files). v23 ignores the Settings and
    prints the built-in company details, which is safe on its own.

- **2026-11-03 12:55 UTC (6:55 AM Central; invoice and PO email PDFs drawn by the server, KI-98, PR #1346):**
  the `send-email` Edge Function was deployed live as v23 (was v22) on Mason's in-chat approval ("Yes deploy"),
  with `supabase functions deploy send-email --use-api` from PR head `b20b4b863`. The app half merged as
  `e53fa1440` about 20 seconds later.
  - ACTIVE, with JWT checking on.
  - All 13 deployed files match main `e53fa1440`, downloaded back and hashed: `index.ts`, plus `_shared/` cors,
    auth, sentry, the three email gates, and the six `_shared/pdf/` files.
  - Caller path exercised on croprxsolutions.app, with both calls returning 200:
    - The PO-2026-0030 copy email's `email_log` row is `sent`.
    - Test invoice INV-2026-1522 ([E2E] Farm Alpha) was posted and emailed; its row is `sent` with
      `Invoice-INV-2026-1522.pdf`. The invoice was then voided.
  - The rollback is redeploying v22 together with reverting PR #1346. Either half alone refuses invoice and PO
    sends.

- **2026-11-03 ~05:37 UTC (about 11:37 PM Central, 2026-11-02; invoice email content built by the server, KI-97, PR #1340):**
  the `send-email` Edge Function was deployed live as v22 (was v21) on Mason's in-chat approval ("Yes, merge and
  deploy"). The deploy used `supabase functions deploy send-email --use-api` from main `4b745fdcc`, after the app
  half merged.
  - ACTIVE, with JWT checking on.
  - All seven deployed files match main, read back through the Supabase connector: `index.ts`, plus `_shared/` cors,
    auth, sentry, purchaseOrderEmailGate, emailContentGate and the new invoiceEmailGate.
  - Caller path exercised on croprxsolutions.app: test invoice CS-2026-0058 (customer "[E2E] Farm Alpha", email set to
    Mason's work address) was posted and emailed from Invoice Detail. Its `email_log` row is `sent` and carries the
    server-written subject, Amount Due $3,000.00 and `Invoice-CS-2026-0058.pdf`. The invoice was then voided.
  - The PDF file is still built by the app (accepted for now, KI-98). The rollback is redeploying v21.
- **2026-11-03 02:16 UTC (9:16 PM Central, 2026-11-02; email record and content checks live, PR #1302):** the
  `send-email` Edge Function was deployed live as v21 (was v20) on Mason's in-chat approval ("yes deploy it"),
  with `supabase functions deploy send-email --use-api` from main `aeeff4880`. ACTIVE with JWT checking on;
  the six deployed files (`index.ts` and `_shared/` cors, auth, sentry, purchaseOrderEmailGate,
  emailContentGate) match main byte for byte (read back through the Supabase connector). Each email must now
  name a record that belongs to its customer, carry only the app's own links and map images, and use a
  retry key scoped to that record. Caller path exercised on croprxsolutions.app: a signed-out call got 401,
  a two-line subject was refused with 400, and Email PO Copy on PO-2026-0030 sent one email whose
  `email_log` row is `sent` under a record-scoped key; Mason confirmed it arrived. Quote, invoice,
  delivery and job-notice sends had not run on v21 at the time of writing. Invoice email wording, amount
  and PDF still come from the app screen (KI-97). The rollback is redeploying v20.
- **2026-10-27 (purchase order copy email live, To-Do 0.15):** the `send-email` Edge Function was
  deployed live as v20 (was v19) on Mason's in-chat approval ("yes, deploy send-email"), from main
  `14761c400`, after migration row 995 (`purchase_order` email type) was applied and PRs #1114 and #1147
  merged. ACTIVE with JWT checking on; the five deployed files (`index.ts` and `_shared/` cors, auth,
  sentry, purchaseOrderEmailGate) match main byte for byte. Proven end to end: on croprxsolutions.app,
  Email PO Copy on PO-2026-0024 (Wells Ag Supply) sent one email; its `email_log` row is `sent` with a
  Resend id, the `Purchase-Order-PO-2026-0024.pdf` attachment and no customer, and the message arrived
  at mason@croprxsolutions.com with the PDF. The browser had to drop a stale service-worker bundle
  first. Every other email type is unchanged; the rollback is redeploying v19.

- **2026-10-23 (Create User activates the new user in one step):** the `create-user` Edge Function
  was deployed live as v25 on Mason's in-chat approval (ACTIVE; the preflight answers the production
  origin, a call with no login is refused with 401, and the deployed files match the reviewed ones); the
  Settings page change merged in PR #1056 (`b92d6f19a`, 14:06 UTC; production deploys from `main`). The
  function now sets the new user's name, role and phone and activates them through
  `admin_update_profile`, called with the requesting admin's own login. Not yet done: a live Create User
  through Settings on v25 — Mason deferred it on 2026-10-23; the existing test accounts predate v25 and
  cannot prove it.


## 1. Reality check

CRX Manager is the live production operations app for Crop RX Solutions at
`https://croprxsolutions.app`. It is feature-rich — core sales/ops, sell-side quote
lifecycle, field mapping and per-acre billing, inventory reservations, credit
memos, commissions, and a driver-facing Field Mode are all shipped and live.
The business is **actively using it**, but operational data is still ramping up:
the database was near-empty on 2026-06-13, and by 2026-07-12 it held roughly
153 customers and 604 products. As of the 2026-08-09 live re-read those two
numbers are still unchanged, but **deliveries are flowing through the app**
(108 recorded) while the dead legacy `payments` table remains at zero — see the table below. Treat this
as a business in early adoption: operational usage is real, and the money loop
(invoice → post → payment) **has** completed one real cycle — see the correction
below.

> **Correction (2026-08-08 foundation ultra review):** the `payments` row count
> below is not evidence the money loop is unexercised. `payments` is a **dead
> legacy table** with zero writers; the live ledger is `allocation_sets` +
> `prepay_credits`, so check payment activity there, never in `payments`. Do not read
> `payments = 0` as missing money or as an unrun money loop.

## 2. Live operational snapshot

Read-only counts against the live database (project `rhyzpcqhnizqbxphqdkr`),
**re-read 2026-08-19 UTC** by direct read-only query (the previous stamp was
2026-08-09). This is August data and has not been re-read since; these counts age
immediately — re-run before relying on them.

| Table | Count | Notes |
|---|---|---|
| customers | 153 | unchanged since 2026-07-12 |
| products | 604 | unchanged since 2026-07-12 |
| fields | 5 | field mapping/per-acre billing shipped, but growers not yet loaded in bulk |
| quotes | 4 | unchanged |
| orders | 65 | was 64 on 2026-07-18; unchanged since 2026-08-09 |
| invoices | 15 | 9 draft / 2 posted / 1 paid / 2 overdue / 1 unposted — was 13 on 2026-08-09. Re-read 2026-08-19 UTC: one `posted` invoice became `overdue` since the 2026-08-18 read. That is the `mark-overdue-invoices` cron doing its job, not a doc error — and it is the clearest illustration of the "these age immediately" caveat above, since this row went stale inside one day. |
| payments | 0 | **dead legacy table, zero writers** — real payments live in `allocation_sets` (1) / `prepay_credits` (1), both unchanged |
| order_items | 288 | unchanged in count. **Sub-cent rows are now 0** — see the whole-cent note below |
| commissions | 35 | unchanged in count. **Sub-cent rows are now 0** — see the whole-cent note below |
| jobs | 4 | unchanged |
| deliveries | 108 | deliveries are the most-used transactional surface; unchanged since 2026-08-09 |
| blend_tickets | 0 | none recorded yet |
| quote_versions | 3 | append-only snapshots; writable only through the reviewed RPCs since `20260813080000` applied live 2026-08-16 |
| negative inventory | 19 rows | `inventory.quantity_available < 0` — owner re-base pending (unchanged since 2026-07-18) |
| backup_snapshots | 878 rows | cumulative across the weekly in-DB snapshot runs; was 723 on 2026-08-09 |

> **Whole-cent money (read-only live re-measure 2026-08-18):** the historical sub-cent rows are cleared except 2 in `quotes.total_cost`. `order_items` has validated whole-cent CHECKs; `commissions` and `quotes.total_cost` have none, so those zeros are a measurement, not an invariant. Attribution and the retractions are in `docs/manual/KNOWN_ISSUES.md`.

Note: `payments` and `blend_tickets` reading zero does not mean those features
are broken — it means the business hasn't routed real transactions through
those paths yet. Verify against code/tests, not against these counts, before
concluding a feature is unused or unbuilt.

## 3. Shipped feature map

Grouped, one-liner summary of what is LIVE in production today (see
`docs/CHANGELOG.md` for the dated entries these summarize):

- **Core ops:** customers, products, quotes, orders, invoices, payments, and
  accounts-payable (vendor bills/payments, purchase orders/receiving).
- **Supplier pricing:** quick Product-page edits and monthly XLSX batches both
  use preview, explicit approval, atomic governed apply, and one database
  history writer; supplier PDF price-list OCR is permanently retired.
- **CRM relationship intelligence (2026-07-17):** contacts + call logging,
  grower knowledge (facts w/ review queue) + call prep card, seasonal call
  lists (`/call-lists`), per-customer documents — built AI-receptionist-ready
  (Phase 5 seams recorded in the loop ledger).
- **Sell-side quote lifecycle:** quote builder, versions, templates, PDF
  quotes, convert-to-order.
- **Field invoices + as-applied billing:** field-level invoicing reconciled
  against unbilled deliveries, editable invoice editor.
- **Field mapping:** draw-your-own boundaries, shapefile import, USDA CSB
  (Crop Sequence Boundaries) click-to-adopt from the satellite map, two-acre
  model (full vs. edited acreage).
- **Per-acre billing + splits:** order/invoice-level field and acre
  allocations, multi-owner split invoicing, auto-split drafts on full
  delivery.
- **Inventory:** Layer 1 read-only shortfall warnings on scheduling; Layer 2
  job-level inventory reservations.
- **Credit-memo apply:** ledgered credit-memo application against invoice
  balances with reversal support.
- **Commissions:** job-level commission calculation and payment tracking.
- **Batch posting:** bulk invoice posting with posting-policy alignment
  across all posting surfaces.
- **Today dashboard + workflow waves:** Office Cockpit single morning screen
  (queues, KPIs, inventory), consolidated tabbed pages (field invoices,
  receiving, prepay, integrity).
- **Field Mode:** `/my-route` driver workspace for applicators/drivers.
- **EPA label lookup + data quality:** Wave 1 per-product "Look up EPA"
  lookup, admin `/label-data-quality` bulk EPA registration-number
  check-and-fix tool, and its read-only "Brands in product names" check
  (CLN-3, 2026-11-09): bracketed brands in a name versus the brand list.
- **Lot capture/trace:** lot numbers captured and traceable through the
  chemical supply chain.
- **PDF outputs:** invoices, statements, quotes, and delivery slips.
- **Backups:** automated weekly in-database snapshot (pg_cron) plus a
  separate off-site weekly GitHub Action backup.
- **Morning cron reports** and **PWA/mobile overhaul** (bottom nav, phone
  card layouts, full-screen mobile modals).

## 4. What is NOT live

See `docs/manual/KNOWN_ISSUES.md` for the full parked/deferred/shelved list.
The three headline items:

- **Grower portal** — deferred (no customer-facing self-service portal yet).
- **Earmark engine** (prepay reserved-pool billing) — shelved, needs a
  reserved-pool redesign before it can be revisited.
- **OCR REI/PHI extraction** (re-entry interval / pre-harvest interval from
  label images) — deferred; flagged as a safety trap if done carelessly.

No longer in flight: the customer-document byte boundary is complete (Edge Function v1 live
2026-09-22, frontend merged in PR #764 on 2026-09-23 UTC, migration `20260914100700` applied
2026-09-26). Its follow-up, letting sales reps remove a document, also shipped (PR #800 and
PR #875) and was verified on the live site 2026-10-04.

## 5. Environment facts

- **Production URL:** `https://croprxsolutions.app`
- **Supabase project:** `rhyzpcqhnizqbxphqdkr`
- **Deploy model:** a **merge to `main`** (only `release/next` and `hotfix/<name>` PRs; feature PRs merge into `staging` first) deploys production on Vercel
  automatically — there is no separate deploy step. Since the `protect-main`
  ruleset landed (2026-07-14) nobody can push to `main` directly. Landing
  follows the protected path in `AGENTS.md` and `.claude/commands/ship.md`:
  branch, Luna review rounds, PR (opened ready once Luna is clean, Sol-list
  PRs too since 2026-12-01; since 2026-10-21 CodeRabbit reviews only a PR labelled `needs-coderabbit`),
  required checks, a Sol review for a change on
  `docs/reference/sol-required-paths.md` (Mason, 2026-10-30), then a merge pinned to the head. The merge is the deploy; a
  non-destructive migration (its grants routine, none widening access) is applied through the proof
  gate under the same conditions; one that deletes or overwrites data or widens
  access waits for Mason (`AGENTS.md` › Safety and Protected Delivery).
- **Supabase plan:** FREE — no point-in-time recovery (PITR). The weekly
  in-database backup plus the off-site weekly GitHub Action dump are the
  only database recovery mechanisms. (The nightly Personal DR task backs up
  workstation and agent state, not the database.)
- **Time zone:** the live database and its scheduled jobs (pg_cron) run in
  UTC. Business hours are America/Chicago — convert explicitly when
  reasoning about "today" or cron timing.
- **Error monitoring:** Sentry, wired only through `src/lib/sentry` (never
  import the Sentry SDK directly elsewhere).
