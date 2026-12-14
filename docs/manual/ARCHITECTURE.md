# CRX Manager — Architecture Overview

**Last verified:** 2026-12-10 against staging `6659c20794` and the repository workflows. See [Current State](CURRENT_STATE.md) for dated production evidence.

**Update triggers:** update this file when a new subsystem or major data
flow is added (e.g. a new pipeline stage), a Supabase edge function is added
or removed under `supabase/functions/`, or an architectural decision changes
system topology (new automated job, new deploy target, new data store, a
shift in how frontend vs. database divide responsibility). Routine feature
work inside an existing subsystem does NOT require an update here — that
goes in `docs/workflows/` or `docs/changelog.d/`.

This file stays light on volatile detail (page counts, migration counts,
line counts) — those drift constantly and are covered by
`.claude/schema-registry.json` and `docs/reference/` (kept current by
`npm run check:docs`). This file answers "how does the system fit
together," not "how many of X exist right now."

---

## 1. What CRX Manager is (plain English)

CRX Manager is the day-to-day operations app for **Crop RX Solutions**, a
company that sells and applies agricultural chemicals (herbicides,
pesticides, fertilizer blends) to farms. Staff use it to quote jobs, take
orders, schedule deliveries and field applications, track warehouse
inventory, invoice customers, and take payments. It is a **production
system used by real people to run a real business** — mistakes here can
cost real money or send a driver to the wrong field.

"The owner" throughout this repo means **Mason Wells**, who has no coding
background. Every agent working in this repo (Claude, Codex, or any future
model) should write plans and explanations in plain English for him, the
way you'd explain something to a smart non-technical business partner.

---

## 2. System topology

```
 ┌─────────────────────────────────────────────────────────────┐
 │  Browser / phone (PWA — installable, works offline-ish)     │
 │  React 19 + TypeScript + Vite + Tailwind CSS                │
 └───────────────────────────┬───────────────────────────────────┘
                              │  feature PR → `staging`; weekly release → `main`
                              ▼
 ┌─────────────────────────────────────────────────────────────┐
 │  Vercel — hosts the built static app + auto-deploys on merge │
 │  `staging` deploys the staging site (own Supabase);          │
 │  `main` deploys production (weekly release/hotfix).           │
 └───────────────────────────┬───────────────────────────────────┘
                              │  HTTPS (Supabase JS client)
                              ▼
 ┌─────────────────────────────────────────────────────────────┐
 │  Supabase (project rhyzpcqhnizqbxphqdkr)                     │
 │  ┌───────────────┐  ┌────────────────┐  ┌──────────────────┐ │
 │  │ Postgres       │  │ Edge Functions │  │ pg_cron          │ │
 │  │ + RLS policies │  │ (Deno)         │  │ (scheduled jobs) │ │
 │  │ + RPCs/triggers│  └────────────────┘  └──────────────────┘ │
 │  └───────────────┘                                            │
 └─────────────────────────────────────────────────────────────┘
```

- **Frontend**: React 19 + TypeScript, built by Vite, styled with Tailwind
  CSS. Packaged as a PWA (Progressive Web App — an installable, app-like
  website) via `vite-plugin-pwa` (see `vite.config.ts`). Error/performance
  monitoring via Sentry.
- **Hosting/deploy**: Vercel. Feature PRs merge into `staging`, which deploys the
  staging site with its own Supabase project (test data only). The staging Database
  workflow applies staging migrations. Vercel can skip builds for docs-only
  changes. **Production app changes deploy
  when the weekly release PR (`release/next`) or a hotfix merges into `main`**, and
  Taha or Mason merges those. Since 2026-07-14 `main` is protected, so nobody can
  push to it directly; see the protected delivery path in `AGENTS.md` and
  `.claude/commands/ship.md` › Staging.
- **Map exports**: Vercel also hosts the map export adapter under `api/`.
- **Backend**: Supabase, which bundles a Postgres database, authentication,
  file storage, "Edge Functions" (small serverless Deno programs — see §6),
  and `pg_cron` (a Postgres extension that runs SQL on a schedule — see §7).
- **Repo**: `https://github.com/croprxsolutions/CRX_Manager_V1.0`. **Production**:
  `https://croprxsolutions.app`.

---

## 3. The core principle — logic lives in the database

**State it loudly because it is the single most important fact about this
codebase:** business, financial, and inventory rules — the things that MUST
be correct (can this invoice be voided, does this order have enough stock,
did this payment already happen) — are enforced in **PostgreSQL**, via
**RPCs** (stored functions the frontend calls, short for "Remote Procedure
Call"), **triggers**, and **CHECK constraints**. The **React frontend** collects input and presents previews and results. Database enforcement covers every caller, including network retries and concurrent browser tabs.

**Money must resolve to exact whole cents.** New storage uses `bigint` cents. Established PostgreSQL `numeric` dollar storage may
remain temporarily to avoid a risky unit rewrite, but it is not an approved
compatibility exception until database math is verified as exact `numeric`, all
existing values are finite whole cents, and an active finite whole-cent CHECK is
present. Dirty or unconstrained columns remain tracked findings. TypeScript must parse decimal
operands into integer cents before money math; binary-float conversion,
arithmetic, and rounding are not allowed. The pre-write `money-safety.mjs` hook
(see `docs/reference/agent-guardrails.md`) blocks `parseFloat()` on variables
whose names end in `_cents`.

Concrete rules that follow from this principle (full detail in
`docs/workflows/SAFE_DEVELOPMENT_RULES.md`):
- Inventory and financial invariants belong in RPCs/triggers, not React.
- Mutating RPCs require and enforce an idempotency key (`p_idempotency_key`)
  so a duplicate button-click or network retry can't double-charge or
  double-ship. See `docs/reference/gotchas.md` and
  `docs/workflows/DATABASE_CHANGE_CHECKLIST.md` for replay patterns.
- Generated columns (Postgres computes them automatically, e.g.
  `invoices.balance_cents`) must never be written to directly by the app.

---

## 4. Data layer map

Everything the frontend does against the database goes through **one
file**: `src/lib/db.ts`. Key exports and why they exist:

- **`supabase`** — the single, typed Supabase client. Its custom `fetch`
  attaches an `X-Request-ID` header and a Sentry breadcrumb to every
  request (for tracing a failed call through logs). `src/lib/sentry.ts`
  redacts request query strings from breadcrumbs, because Supabase reads
  carry their filter values there. **Never instantiate a second Supabase
  client elsewhere.**
- **`assertRpcResult(data, rpcName)`** — call after every `.rpc()` call.
  Check the returned error first. `assertRpcResult()` rejects a null or undefined result so an empty response cannot look like a successful write.
- **`checkMutationResult(result, operation)`** — call after every
  `.update()` / `.delete()`. Request the affected rows back. The helper throws on errors or when no rows come back, which can happen when RLS denies the write.
- **`RpcErrorCodes` + `hasRpcCode(err, code)`** — RPCs raise machine-readable
  string tokens (e.g. `INSUFFICIENT_HOLD_INVENTORY`) instead of raw text, so
  the frontend can branch on *why* a call failed without fragile substring
  matching.
- **`supabaseUntyped`** — an escape hatch for brand-new tables/RPCs not yet
  in generated `src/types/supabase.ts`. Prefer the typed client elsewhere.

**SECURITY DEFINER conventions** (a Postgres function that runs with the
privileges of whoever created it — needed for RPCs that must see across RLS
boundaries): use deliberate grants and normally pin `search_path` to `public, pg_temp`. The RLS guide describes the documented fully-qualified exception and its proof. App mutators must explicitly revoke anonymous execution. See
`docs/workflows/RLS_SECURITY_GUIDE.md` for the full pattern and
`.claude/schema-registry.json` for the live snapshot of tables, status
enums, and generated columns that hooks and reviewer agents check against.

---

## 5. Frontend map

- **Routing**: the shared page list `src/appPages.tsx` defines each page's
  lazy-loaded component, routes, roles, and Settings label. The staff roles
  are `admin`, `sales_rep`, `driver`, and `applicator`.
  `src/App.tsx` builds the router from it, wrapping each route in
  `ProtectedRoute` with those roles; the page registry `PAGE_PERMISSIONS`
  (`src/lib/pagePermissions.ts`) is derived from it; and the sidebar takes
  each link's role gate from it. `src/routeBaseline.test.tsx` records who can
  open every route and every role's sidebar. `App.tsx` also defines sign-in,
  role landing, and the two field-invoice editor routes.
- **Pages**: `src/pages/*.tsx` — one file per screen, matched to routes in
  `src/appPages.tsx`.
- **Shared types**: `src/types/index.ts` is the canonical place for
  TypeScript types shared across pages (statuses, entity shapes). Generated
  Supabase types live separately in `src/types/supabase.ts`.
- **Errors/monitoring**: import Sentry only via `src/lib/sentry` — never
  `@sentry/react` directly — so breadcrumbs/context stay consistent.
- **User-facing confirmations and messages**: use `ConfirmModal` (never the
  browser's native `confirm()`) and the toast system (never native
  `alert()`) — see `docs/workflows/UI_PATTERNS.md`.
- **Icons/styling**: Lucide icon set, Tailwind CSS utility classes.
- `/design-preview` (component gallery) is available in development and on preview hosts. `App.tsx` hides it on the production domain.
- **Product pricing**: Product Detail edits, Products-list inline edits, and the pricing worksheet use the same database preview and apply path. Bulk Product Import creates product details without pricing. The `process-document` handler refuses supplier price sheets and product lists that carry prices before OCR.

---

## 6. Edge functions (`supabase/functions/`)

Edge Functions are small serverless programs (Deno runtime) that run
outside the browser — used for anything that needs a secret the browser
must never see (e.g. the service-role key), or that calls an external API.
Function entry points in the repository:

| Function | Purpose |
|---|---|
| `create-user` | Admin-only: provisions a new staff login (auth user + profile row) using the service-role key, then activates it with the chosen name and role through `admin_update_profile`, called as the requesting admin (reply field `activated`). |
| `customer-document-files` | Issues single-path upload tokens and streams downloads after re-checking the document row and caller access. |
| `epa-lookup` | Looks up an EPA pesticide registration number against the public EPA registry and normalizes/caches the result (added 2026-07 for label data quality). |
| `process-blend-ticket` | Legacy blend-ticket scanner. The #2563 item 1 candidate returns `410 BLEND_TICKET_OCR_DISABLED` before contacting the OCR provider. The live change requires Mason's release approval and a redeploy. |
| `process-document` | Parses supported business documents into structured import data. Rejects supplier price sheets and price-bearing product lists before OCR. |
| `reset-user-password` | Admin-triggered password reset for another user (service-role privileged action, not self-service). |
| `send-email` | Sends transactional email; hardened to an allowlist of email types per role and validates the recipient server-side rather than trusting the caller's `to` address. |
| `send-delivery-receipts` | Sends completed-delivery receipts from the database queue. A scheduled database job wakes the worker, which authenticates the wake with a shared secret. |
| `setup-blend-tickets-storage` | One-time/idempotent setup of the storage bucket blend-ticket photos are uploaded into. |

The browser-facing functions use helpers under `supabase/functions/_shared/` for CORS headers, Sentry reporting, and active-profile checks. The scheduled receipts worker uses a separate authentication path.

**CORS is coupled to `src/lib/db.ts`.** On 2026-07-12, every edge function
went unreachable in production because the shared CORS config didn't allow
the `x-supabase-api-version` / `x-request-id` headers that `src/lib/db.ts`'s
custom `fetch` attaches to every Supabase request — a frontend-side change
broke the backend side with no shared code between them. If you touch
`_shared/cors.ts` or the headers in `src/lib/db.ts`'s `global.fetch`, check
the other side too.

---

## 7. Scheduled / automated jobs

- **Weekly in-database backup** (`pg_cron`, migration
  `20260713050000_weekly_db_backup.sql`): snapshots every public table's
  rows into `backup_snapshots` once a week, keeps 8 weeks. This is a
  same-database safety net against an accidental bad edit/delete — **not**
  an off-site copy.
- **Off-site backups** (GitHub Actions, weekly): the private backup repository
  keeps an encrypted database dump and a separate encrypted archive of uploaded
  files. The [production runbook](../operations/production-runbook.md) lists
  recovery coverage and restore limitations.
- **Other scheduled database jobs** include morning notification checks, invoice aging, and waking the delivery receipt worker.

**Time zone gotcha:** the live database and `pg_cron` run in **UTC**. The
business (and Mason) operate on **America/Chicago** time. Any code that
reasons about "today," "this week," or a cron schedule time must convert
explicitly — there is no implicit local-time behavior anywhere in the
database layer. This has caused bugs twice; see the entry in
`docs/manual/DECISION_LOG.md` ("Business time is America/Chicago; the live
DB and pg_cron run UTC").

---

## 8. Domain flow: quote → cash

The main business pipeline, in order, with the file that documents each
stage's detailed rules:

```
Quote --> Order --> Delivery / Blend Ticket / Job --> Invoice --> Payment / Credit Memo
```

- **Quote** (`quotes`, `quote_items`) — a priced proposal for a customer.
  Full rules: `docs/workflows/QUOTE_TO_DELIVERY.md`.
- **Order** (`orders`, `order_items`) — created from an accepted quote, or
  directly (`create_direct_order`) bypassing the quote step.
- **Fulfillment** happens one of three ways depending on the kind of sale:
  - **Delivery** (`deliveries`) — physical product shipped to a customer;
    two-step lifecycle (`confirm_delivery` then `complete_delivery`) that
    deducts inventory and updates the order.
  - **Blend ticket** (`blend_tickets`) — a manually entered field mixing
    ticket that can be reviewed and turned into an invoice. Older scanned tickets
    keep their images and scan results. The #2563 item 1 candidate stops new OCR
    jobs through a database migration and a `process-blend-ticket` redeploy. See [the scanner retirement record](known-issues.d/2026-12-02-blend-ticket-ocr-release.md) for its release steps.
  - **Job** (`jobs`) — a scheduled field application (spraying, etc.)
    tracked through to an **applied record** and, for job-based billing, an
    invoice.
- **Invoice** (`invoices`, `invoice_items`) — draft → posted (locked, starts
  AR aging) → paid/voided. Field-application invoices support
  **multi-customer field/acre splits**: when a field's applied acres are
  shared across owners, one invoice per customer is generated from a shared
  job, linked by `invoice_group_id`, each with its own balance and AR
  trail. See the "Field Application Workflow" section of
  `docs/workflows/QUOTE_TO_DELIVERY.md` for the split-billing pricing modes.
- **Payments and credits**: `allocate_payment` records invoice allocations (`allocation_sets`) and `apply_prepay_to_invoice` applies prepay credits (`prepay_credits`) one invoice at a time. Invoices carry the authoritative AR balance. The old `payments` table is legacy. See [Current State](CURRENT_STATE.md) and [Quote to Delivery](../workflows/QUOTE_TO_DELIVERY.md).

**Field mapping and acreage:** fields can be drawn or imported as GPS polygons. The field's size, the acres planned for a job, and the acres entered at completion are separate values. For jobs recorded under the sprayed-acre rules, Transfer to Invoice and office auto-draft use the saved sprayed acres. When a job's planned and sprayed acres both total zero, completion can still take stock from the plan and whole-job billing can use the planned quantities. Split invoicing requires billable acres. See [the KI-185 changelog](../changelog.d/2026-12-06-ki185-job-bills-sprayed-acres.md) for the exceptions.

**Inventory** underlies all fulfillment paths — every stock change writes
an immutable `inventory_transactions` row, and the one authoritative
"where do we stand" number is the `get_inventory_position()` RPC. Full
rules and transaction types: `docs/workflows/INVENTORY_RULES.md`.

---

## 9. Agent / guardrail layer

This repo runs multiple coding agents (Claude Code, Codex) against the same
codebase, with a layer of hooks and review subagents that catch the bug
classes that have actually bitten this project before (money math errors,
missing RLS, silent RLS denials, status-string typos, editing a generated
column, etc.). That layer is documented separately and should not be
duplicated here:

- **`docs/reference/agent-guardrails.md`** — full reference for every
  PreToolUse/UserPromptSubmit/SessionStart/Stop hook and what bug each one
  prevents.
- **`docs/manual/AGENT_ONBOARDING.md`** — (companion document, written
  alongside this one) onboarding guide for a new agent session: how to get
  oriented, what to read first, how the approval gates work day-to-day.
- **`AGENTS.md`** (repo root) — the concise shared contract: owner communication,
  authority, routing, true non-negotiables, and completion standards.
- **The rest of `docs/manual/`** — `DECISION_LOG.md` (settled decisions —
  check before re-opening one), `KNOWN_ISSUES.md` (everything known-open),
  `CURRENT_STATE.md` (dated live snapshot), `OWNER_PLAYBOOK.md` (Mason's
  plain-English manual).

---

## 10. "Where does X live?" quick reference

| Concern | Path |
|---|---|
| The one Supabase client | `src/lib/db.ts` |
| Shared frontend types | `src/types/index.ts` |
| Generated DB types | `src/types/supabase.ts` |
| Route table (shared page list) | `src/appPages.tsx` (router built in `src/App.tsx`) |
| Pages | `src/pages/*.tsx` |
| Reusable UI components | `src/components/` |
| Sentry setup | `src/lib/sentry.ts` |
| Database migrations (source of truth for schema) | `supabase/migrations/*.sql` |
| Edge functions | `supabase/functions/*/index.ts` |
| Shared edge-function helpers (CORS, auth, Sentry) | `supabase/functions/_shared/` |
| Current schema snapshot (tables, enums, generated columns) | `.claude/schema-registry.json` |
| Quote→order→delivery→invoice rules | `docs/workflows/QUOTE_TO_DELIVERY.md` |
| Inventory math & transaction types | `docs/workflows/INVENTORY_RULES.md` |
| RLS / SECURITY DEFINER pattern | `docs/workflows/RLS_SECURITY_GUIDE.md` |
| Migration checklist | `docs/workflows/DATABASE_CHANGE_CHECKLIST.md` |
| UI conventions (modals, toasts, tables) | `docs/workflows/UI_PATTERNS.md` |
| Multi-file/risky-change process | `docs/workflows/SAFE_DEVELOPMENT_RULES.md` |
| Agent/Codex collaboration mechanics | `docs/workflows/AGENT_COLLABORATION.md` |
| Hook + reviewer-agent reference | `docs/reference/agent-guardrails.md` |
| Project-specific known gotchas | `docs/reference/gotchas.md` |
| Shared agent contract and routing | `AGENTS.md` |
| Change history | `docs/changelog.d/` and the historical `docs/CHANGELOG.md` |
| Past architecture audits | `docs/audits/` |
