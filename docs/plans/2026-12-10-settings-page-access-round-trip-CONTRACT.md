# Settings Page Access round trip (#3392)

## Outcome and authority

An administrator editing a user sees the same restrictions in Settings that apply when the user opens a page. A temporary role selection leaves the restriction draft intact. Switching back before Save restores the previous switches and prevents an unintended grant.

Base checked at `aa0c79b759`, after #3396. `src/lib/pagePermissions.ts` already maps five old route names to three current page keys. `src/pages/SettingsPage.tsx` counts access with that helper and displays each switch from the literal stored string. It also deletes draft restrictions when the role selector changes. Reuse one map for route keys, effective access and the Settings draft. Keep existing consumers, roles and page assignments.

Only active admins can save through `admin_update_profile` (migration `20270416235000_admin_update_profile_stale_check.sql`, lines 75–105 and 140–179). Keep its idempotency key, target profile ID, expected update timestamp, server-owned actor check and stale-write refusal. The server's protected page set uses Reports, Sales Reports, Inventory and Customers keys (`20270417091500_page_access_customers.sql`, lines 63 and 93). The five aliases only map to other pages. The change is limited to preparing the form's existing inputs. No database change or rollout dependency. Both application files are on the Sol list.

## Draft and Save

- Read legacy receiving, prepay and integrity denials as denials of the current pages. Duplicate aliases represent one denied page. An unrelated name or phone change leaves the saved deny list alone except for the existing Office Customers cleanup. If the save sends any deny-list change, send the resulting deduplicated, sorted canonical keys. An Office Customers cleanup counts as a deny-list change and can canonicalize an existing Prepayments denial in the same write.
- Keep the full draft across role changes. Bulk actions change only switches the selected role offers, including old aliases of those pages. Always project visible edits onto the final role before Save. For the same role, keep the original stored restrictions whose canonical keys fall outside that role's full page list, including unfamiliar keys. Data Integrity is admin-only and offers no switch. Office Customers is inside Office's role page list and still clears on Save. Do not add hidden choices made in a temporary role. A confirmed change to a different role keeps only the destination role's switchable restrictions, and a confirmed change to Admin sends the existing empty list.
- Compare the original and final state by page identity so an alias rewrite alone looks like no access change. Keep the confirmation for actual access changes, role changes, and the Office Customers cleanup that enables server-side editing under #3396.
- Cancelling or closing discards the draft. The existing saving lock and stale-profile message still handle a double click, lost reply and another admin saving first. The server sees a change only when the admin confirms a real role or access edit and saves, or when the existing Office Customers cleanup is saved.

## Proof

- On a local migrated app, an invented sales rep with an old Receiving denial can be edited by the local test admin. The Receiving switch is off and the count agrees. Cycling through Admin and Office brings the same restriction back. When the admin saves an unrelated name change, the database keeps the stored denial and the same role, and Settings shows no access-change confirmation.
- Toggling a legacy denial on and then saving grants that page deliberately after one-page confirmation. A separate restriction survives. Real authorized Save writes the expected deny list and reload shows the resulting state.
- An invented Office user with Customers and an old Prepayments denial sees a confirmation for one more page and keeps the Prepayments restriction when the local admin saves the existing Customers cleanup. A temporary Office-only change made while editing a sales rep cannot add an Office-only restriction to that rep on Save.
- Focused tests cover all aliases, duplicate identities, unknown keys, bulk buttons, explicit role Save, Office Customers and stale-write behavior. Check alias and canonical route resolution against the same access helper used by the protected route and menus. Verify on the local app that both Receiving and Prepayments stay inaccessible to their respective invented users until a deliberate grant.

## Open business decisions

None. The outcome preserves the issue's stored restrictions and the existing Office exception. No new role or page is granted by the fix.
