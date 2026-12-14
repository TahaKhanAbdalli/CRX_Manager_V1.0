# Crew customer columns: behavior contract

Status: settled after one cold challenge (Astra gpt-6.2-astra high, 40 findings, 2026-12-06; settlement in §4). Read at `origin/staging` 77d8785ea; local Docker copy rebuilt from the same commit
(483 migrations). Addresses Taha's MED 1 from #2802, fixed in [PR #3142](https://github.com/croprxsolutions/CRX_Manager_V1.0/pull/3142).

## 1. Outcome and authority

**Business result (Mason, 2026-12-06, item 3):** field crew (applicators and dispatched crew) receive only the customer
fields field work needs. Today the `customers` read rules hand them every column (commission split, prepay balance,
credit limit, terms, notes, finance-charge settings, addresses, email) for each customer on their recent or dispatched jobs.

**Facts (local DB at 77d8785ea, `pg_policies`):**
- `customers_select` (FOR SELECT TO public): `is_admin() OR is_office() OR is_sales_rep() OR (is_applicator() AND EXISTS (jobs_crew j: j.customer_id = customers.id AND j.applicator_id = auth.uid() AND j.job_date >= CURRENT_DATE - 7 days))`.
- `customers_select_location_dispatchee` (TO authenticated): `EXISTS (jobs_crew j: j.customer_id = customers.id AND _is_dispatched_to_me(j.id))`.
- No other SELECT/ALL policy on `customers`. Every app user is the Postgres role `authenticated`, so a column grant cannot
  differ by app role; RLS hides rows, not columns. Same reason the job crew views exist (`20270308040000`).

**Design (reuses the `jobs_crew` pattern exactly):**
1. New view `public.customers_crew`, owned by `postgres`, `security_barrier`, explicit columns:
   `id, farm_name, account_number, phone, contact_name, shipping_address, is_active` (Mason, 2026-12-06; Astra 1/40: no pricing tier or default service; crew never price
   or create jobs, so Job Detail's tier read and the tier/default-service columns stay on the office branch).
   Row filter = today's two read rules verbatim, OR'd, plus "current role bypasses RLS" (as the job crew views).
   `SELECT` to `authenticated`, `service_role`; everything revoked from `PUBLIC`, `anon`.
2. `customers_select` keeps only `is_admin() OR is_office() OR is_sales_rep()`; `customers_select_location_dispatchee` is dropped.
3. Every crew-reachable screen read of `customers` moves to `customers_crew` (inventory below). Office branches stay on `customers`.

**Who may act:** read-only change. Write policies (`customers_insert/update/delete`), grants on `customers`, and data are untouched.
Actor comes from `auth.uid()` and the existing role helpers inside the view; screens send only locators (customer ids, filters).

**Crew-reachable reads (inventory of `src/`, routes from `src/appPages.tsx`: applicators open jobs, jobs/:id, dispatch,
application-records, field; drivers open no job screen):**

| Read | Columns | Change |
|---|---|---|
| JobDetail crew job read (`jobs_crew` embed) | farm_name | embed `customers_crew` |
| JobDetail `loadLookups` active-customer list | id, farm_name, account_number (crew) | crew → `customers_crew` |
| JobDetail unlisted-customer tier read | id, assigned_tier | skipped for crew (pricing only) |
| Jobs crew list (`jobs_crew` embed) | farm_name, account_number, phone | embed `customers_crew` |
| Jobs Customers filter list | id, farm_name | crew → `customers_crew` |
| DispatchBoard crew read (`jobs_crew` embed) | farm_name | embed `customers_crew` |
| FieldView legacy assigned jobs (`jobs_crew` embed) | farm_name | embed `customers_crew` |
| ApplicationRecords filter list + record embed | id, farm_name | `customers_crew` (all roles; same rows for office) |
| Chemical Application Report / applicator sheet crew read | farm_name, account_number | embed `customers_crew` |
| Field-map customer names (`jobMapImages`) | id, farm_name | `customers_crew` (all roles; same rows for office) |

Database side (local `pg_proc`, non-definer functions reading `customers`): none is reachable by crew except
`get_notes_for_entity('customer', …)`, used only on office customer pages. Triggers reading `customers`
(`jobs_snapshot_commission_split` BEFORE INSERT on jobs) run only on job inserts, which have no crew INSERT policy.
Definer RPCs (dispatch board, billed customers, team board) run as owner and are unaffected.

## 2. State and failure

- **Existing rows:** no data change. Crew see the same customer rows as today, with 7 columns instead of 33.
- **Office:** admin, office and sales rep read `customers` exactly as today; reads moved to the view for all roles return
  the same rows (filter includes the office branch) and the same columns those reads already select.
- **Rollout window:** one PR (view, rule change and screens). On staging the `Database` workflow applies it minutes after
  merge. On release day the migration is applied before the release code deploys (Taha's quiet-hours window, 00:00–05:00
  Chicago); for those minutes an applicator on the old app sees blank farm names and empty customer filter lists (embeds
  come back null, lists empty; no error page, nothing saved wrong). A tab open from before the deploy shows the same until
  it reloads. Accepted instead of a three-PR, two-release split (the #2162 driver precedent accepted the same window).
- **Timing / undo:** read-only; no idempotency or concurrency surface. Recovery: a reviewed corrective migration running
  `scripts/smoke/crew-customer-columns-reverse.sql` restores both old rules and drops the view (only while the new app is
  not deployed, or the crew screens lose customer names).

## 3. Proof cases (local Docker DB, real roles via `SET ROLE authenticated` + JWT claims; and PostgREST for embeds)

1. When an applicator reads `customers` directly, then 0 rows (before: their recent-job customers).
2. When an applicator reads `customers_crew`, then exactly the customer ids they could read from `customers` before, and only the 7 columns.
3. When a dispatched non-applicator reads `customers_crew`, then exactly the rows the dispatchee rule gave before.
4. When an applicator asks `customers_crew` for `default_commission_split`/`prepay_balance_cents`, then an error (column does not exist).
5. When admin, office or sales rep read `customers`, then the same row count as before; `customers_crew` gives them the same ids.
6. When an applicator's job is older than 7 days and not dispatched, then that customer is in neither.
7. When `anon` reads `customers_crew`, then permission denied.
8. When the applicator loads Jobs, Job Detail, Dispatch, Field and Application Records through PostgREST, then the
   `customers_crew` embeds resolve (farm names present), no request errors.
9. Postflight: exactly one SELECT rule on `customers`, office-only; RLS on and not forced; view owner `postgres`, `security_barrier`.

## 4. Challenge settlement (Astra, 40 findings)

- **Adopted:** 1/40 (narrower view: tier and default service dropped); 3 (view is read-only: only SELECT granted; postflight
  refuses any write, TRUNCATE, REFERENCES or TRIGGER privilege; proof: an applicator UPDATE through the view is refused);
  37 (postflight pins the exact seven columns and counts SELECT and ALL rules); 21 (proof adds an `office` user and compares
  exact payloads per office role); 38/4/23 (proof compares exact customer ids and full JSON per user, three unrelated crew
  identities, a 30-day-old job that never qualifies).
- **Disproved with evidence:** 14 (PostgREST on the local Docker copy after the migration, as an applicator:
  `jobs_crew?select=id,customer:customers_crew(farm_name,account_number,phone)` and
  `application_records?select=id,customer:customers_crew(farm_name)` return the customer object; `customers` returns `[]`;
  `customers_crew?select=prepay_balance_cents` returns 42703 column does not exist; admin reads both unchanged).
  10/11/12/13 (local `pg_proc`/`pg_trigger`: logbook RPCs call `_require_page_access('reports')`, `get_load_out_snapshot`
  requires admin or sales rep, delivery labels come from the definer helper `_delivery_list_customer_labels` since #2162,
  `orders` reads are office-only already, `jobs_snapshot_commission_split` is BEFORE INSERT on jobs and `jobs` has no
  INSERT policy (inserts run in definer RPCs as owner), `stamp_commission_split_recipient_ids` reads only NEW, contact,
  address and invoice triggers fire on office-only writes; office writes keep a passing SELECT rule for RETURNING).
  15 (every branch keeps today's role split: Job Detail `isEditable`, the others `usesOfficeJobReads`; `office` profiles
  that reach a crew branch read the view, whose filter includes `is_office()`, so they get the same rows).
  17/18/19/22–26/28/30 (row rule copied verbatim and unchanged; field-owner names, split payers, dates, cancellation,
  dispatch paths and cost behave exactly as today; split-payer names come from the definer `get_job_billed_customers`).
- **Pre-existing, not changed here (follow-up):** 27 — the Record Book shows an applicator's own old records whose customer
  no longer qualifies with a blank farm name (true today: the 7-day rule already hides that customer row).
- **Accepted behavior change:** 9 — crew get no customer-linked notes from `get_notes_for_entity('customer')`; no crew
  screen calls it (only office customer pages), and losing customer-record access is the point of the change.
- **Out of scope:** 5/6/7 (definer RPCs and copies of customer text typed into job notes were the job crew lockdown's scope
  and are unchanged); 39 (staging proof after merge is the `Database` run plus a crew walkthrough).
- **Went to Mason as decisions:** 1/2 (field list, phone) and 31–35 (one-PR rollout window); answers below.
  Recovery (35): before the new app deploys, the reverse script; after, fix forward on the view (never restore the old rules).

## Open business decisions

1. **Which customer fields crew see.** ANSWERED (Mason, 2026-12-06): farm name, account number, phone, and also the
   shipping address and contact name ("crew needs to see their shipping address as well and contact names"). No crew
   screen shows contact name or shipping address yet; this change makes them readable, showing them is a screen follow-up.
2. **Rollout window.** ANSWERED (Mason, 2026-12-06): "Yes, one PR". One PR, so the lock goes live with the next release; for the few minutes between the
   database change and the new app on release night (quiet hours), crew on the old app see blank farm names (nothing saved
   or billed wrong). Alternative: two PRs, no window, and the lock goes live one release later.
