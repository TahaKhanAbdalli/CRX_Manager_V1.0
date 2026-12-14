# Blend Ticket duplicate warning access contract

## Outcome and authority

Issue #3420 adopts the Blend Ticket screen’s existing access rules for duplicate warnings. An active admin or an active sales rep with the Blend Tickets page enabled can see warnings for tickets they can open. Office, drivers, applicators, inactive profiles, and users without the page receive no match. Keep the existing match by ticket number and date and exclude deleted tickets.

`src/appPages.tsx`, `src/components/auth/ProtectedRoute.tsx`, and `src/lib/pagePermissions.ts` establish the page rules. The Blend Ticket detail calls `check_duplicate_blend_ticket(text,date)` with the saved number and date. Those values select possible matches. The database derives the caller from their session and checks their own active profile. Admins retain the page even if stored deny-list data includes it. For sales reps, the exact `blend-tickets` key removes lookup access on the next request. Replace `SECURITY DEFINER` with `SECURITY INVOKER`, keep the explicit `public, pg_temp` search path, and mark this read-only function `STABLE`. The ticket read policies introduced by `20260714230100_blend_ticket_access_and_atomicity.sql` decide which rows the caller may read. The shared `caller_page_allowed` and `_require_page_access` helpers both omit the page, and the latter raises an error. Keep the check local so denied lookups return the ordinary empty result.

## Delivery and recovery

A database-only PR replaces the function in place and retains its signature and returned columns. Abort if the prior definition has changed. Check the installed function's security mode, search path, stability and execute grants. Authenticated and service-role callers retain execute permission. A service-role call without an eligible signed-in profile returns an empty result. Anonymous callers cannot execute. Ticket records, uniqueness and other Blend Ticket permissions sit outside this change. The PR includes a migration record, changelog entry, RPC reference update and rolled-back smoke chain. Recovery is a reviewed forward migration that retains the caller checks.

## Local proof

- Use the real lookup in the local Docker screen to confirm the allowed caller receives the matching row. The current database enforces unique ticket numbers. Supply a simulated extra result after verifying the real response to check the existing duplicate warning and View action without changing that constraint.
- When an active sales rep loses Blend Tickets page access, an authenticated lookup returns zero matches. Check the RPC on invented tickets as admin, allowed sales rep, denied sales rep, office, driver, applicator, inactive or missing profile, and service role without a user. Check catalog security mode, active row security and the execute grants after migration.
- When a number or date differs, or the matching ticket is deleted, the lookup returns no match.

## Cold challenge settlement

The cold challenge called for the caller's permissions to govern the query and for a catalog check to enforce that choice. The targeted recheck found no remaining defects. A separate local catalog read confirmed ticket numbers are unique, so the browser proof exercises the existing warning with a controlled extra result after the real query succeeds. The access cases use the real lookup throughout.

## Open business decisions

None. The issue directs this lookup to follow the existing screen rules.
