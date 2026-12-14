# Office always keeps Customers — behavior contract

Read at `origin/staging` f77ca89814 (2026-12-10).

## Outcome and authority

**Business result (Mason, 2026-12-10, answering Taha's 2026-12-09 audit):** an Office user can always open a customer's
contact details (phone, email, address) and log a call. Settings > Page Access must not strip either from Office.

**Smallest change: screens only, no database change.** Page Access can no longer turn Customers off for an Office user.

- `src/lib/pagePermissions.ts`: one list of pages a role always keeps (`office: ['customers']`). `hasPageAccess` answers
  yes for them whatever `denied_pages` holds, so the route guard, the menus, the customer drawer and every other screen
  that asks it let Office in. `getPagesForRole` keeps its meaning (every page the role can open); a new
  `getSwitchablePagesForRole` leaves out the always-kept pages, and only Settings uses it.
- `src/pages/SettingsPage.tsx`: the Page Access panel for Office shows no Customers switch, counts and "Disable All"
  cover only switchable pages, and a line reads "Always on for this role: Customers." On Save, a page the *final* role
  always keeps is never sent as denied, so a stored Office Customers denial is cleared (the Save button is on and the
  confirm line reads "Give <name> access to 1 more page"). Changing an Office user to sales rep keeps a stored Customers denial.
- Tests: `src/lib/pagePermissions.test.ts`, `src/pages/SettingsPage.saving.test.tsx`.

No other role changes: admins already have everything; a sales rep's Customers switch still works.

**Who may act, and the server.** Facts, newest definitions:
- Reading customers, contacts and addresses: `customers_select` (20270417190000), `customer_contacts_select`
  (20270405130000), `addresses_select` (20270417180000) allow `is_office()` with no Page Access check.
- Logging a call: `log_customer_interaction` (20270417140000, newest) allows an active Office user, calls only, on any
  customer; no Page Access check. Office logs calls only from the Customer page (`CustomerDetail.tsx` LogInteractionModal).
- Customer *edits* (`save_customer`, the `customers`/`customer_addresses`/`customer_contacts` write policies,
  20270417091500) and the M14 opening-balance read (20270420180000) still check `caller_page_allowed('customers')`.
  After this change no Office user can be given a new Customers denial from Settings, and an old one is cleared on the
  next Save of that user, so these agree with the screens. The screen never offers more than the server allows except
  for a stale stored denial (next bullet).

**Existing rows.** Production has no active Office users (read-only query, 2026-12-10:
`select role, count(*) filter (where 'customers' = any(denied_pages)) … from profiles where is_active group by role`
→ no `office` row). Staging is UNVERIFIED. An Office profile that already stores `customers` in `denied_pages` will, after
this change, open the customer pages and log calls (Mason's rule), but the database still refuses its customer *edits*
and its opening-balance card with "You do not have access to Customers" until an admin opens and saves that user. This is
narrower than intended, never wider, and is a named follow-up rather than a migration.

**Timing / undo:** none: no write path, lock, or record lifecycle changes.

## Delivery

One screen PR to `staging`. No migration, so no database-first split and no live apply. Sol list: yes
(`src/lib/pagePermissions.ts`, `src/pages/SettingsPage.tsx`).

## Proof cases

1. When an Office user has `customers` in `denied_pages`, then `hasPageAccess('office', ['customers'], 'customers')` is
   true. Unit test.
2. When an Office user has another page denied (e.g. `ar-aging`), that page stays closed. Unit test (existing case kept).
3. When a sales rep has `customers` denied, Customers stays closed for them. Unit test.
4. When an admin opens Settings for an Office user, no Customers switch is shown, and the count reads N of N. Browser.
5. When an Office user with `customers` stored in `denied_pages` signs in locally, then they can open /customers,
   open a customer, see phone/email/address, and log a call that appears in the call history. Docker walkthrough as
   the real Office user.
6. When that Office user's edit form is opened and saved, then `customers` is gone from their stored `denied_pages`.
   Local database query after the Save.

## Business decisions

- **Settled (Mason, 2026-12-10, answer "A"):** Office always has the full Customers page: view contact details, log
  calls, and edit as approved for Office on 2026-12-04. Page Access shows no Customers switch for Office and can no
  longer stop one Office person editing customers. Balances shown there are already visible to Office on its own AR pages.

## Cold challenge (Astra gpt-6.2-astra high, 36 findings) — how each was settled

- DECISION 1 (can the switch still withhold editing) and 2 (financial details): Mason chose A above. Office already opens
  Accounts Receivable, Aging and Customer Transactions, so the drawer's balance and credit tier reveal nothing new.
- DECISION 3 (which customers) and 4 (what a call includes): unchanged from today: Office reads every customer row
  (`customers_select`) and logs calls only (`log_customer_interaction`); follow-ups and Call Lists stay as they are.
- DEFECT 17/19/20/21/22 (Settings): fixed as described above. Cleanup now happens at Save using the final role, not at
  open; `getPagesForRole` is unchanged; counts use switchable pages; the always-on line explains the remaining access.
  A stale stored denial does turn the Save button on: that is deliberate, since Mason's rule makes it void.
- DEFECT 5/6/7/8/26/28/29 and MISSING-EVIDENCE 23/24 (stored denials, two answers, rollback): only an Office profile that
  already stores `customers` is affected; production has no active Office users. Such a profile opens the customer
  pages at once; its edits and opening-balance card are refused by the database ("You do not have access to Customers",
  `errorSanitizer.ts`) until an admin saves that user once. Follow-up: check staging for such profiles after merge.
  Rollback is a code revert; a cleared denial is not restored, which is correct under Mason's rule.
- MISSING-EVIDENCE 9–15, 31, 32 (screens actually work): proved in the local Docker walkthrough below.
- MISSING-EVIDENCE 25 (stale admin form): `admin_update_profile` already refuses a stale save
  (`p_expected_updated_at`, 20270416235000); unchanged.
- MISSING-EVIDENCE 27/30/33/34 (live sessions, deployed definitions, retries, delivery): unchanged paths; call retries
  use the existing idempotency key in `LogInteractionModal`; delivery is the normal staging → release flow.
- SUGGESTION 35 (keep the switch for editing): declined by Mason's choice of A. SUGGESTION 36 (database helpers too):
  declined: no database change is needed for Mason's rule, and it would add a migration for profiles that do not exist
  in production.
