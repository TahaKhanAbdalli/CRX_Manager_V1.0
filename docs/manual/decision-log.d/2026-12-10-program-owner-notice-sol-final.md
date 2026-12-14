## 2026-12-10 — Program owner notice: only the server writes it; notices keep their text after Page Access changes

**Decision (Taha, 2026-12-10, answering Sol's final review of the program owner notice):** (1) only `set_job_payer_program_link` may write a `payer_program_link` notice: a restrictive insert policy on `notifications` refuses that type from the browser's role, as `po_damaged_received` already is. (2) Accepted as a known limit: a notice keeps the text it was sent with. If an admin turns the owner's Jobs page off after a full notice was sent, the owner can still read that notice (the bell's read rule checks only the recipient), as with every other notice in the app.
**Why:** a rep must not be able to send a notice that looks like a real program link; redacting stored notices on read would change every notice type, not this one.
**What this forbids/implies:** no browser insert of `payer_program_link`; the short-notice rule (`2026-12-09-program-owner-notice-jobs-page-off.md`) applies when the notice is sent, not when it is read.

## 2026-12-10 — Program owner notice: full notice only for an owner who can read the link

**Decision (Taha, 2026-12-10, "go", answering Sol's final-head HIGHs; refines `2026-12-09-program-owner-notice-jobs-page-off.md`):** the full notice (job number, field, farm, sender) goes only to an owner who could read the link in the app: an active admin, or an active sales rep with neither `jobs` nor `program-tracker` in `denied_pages` (the rule of `_can_read_job_payer_programs(ARRAY['jobs', 'program-tracker'])`). Everyone else gets the short notice about the quote.
**Why:** Settings drops page keys a new role does not have, so an owner moved to office or driver had no `jobs` entry to check; and the links themselves need Program Tracker too.
**What this forbids/implies:** no job details in the notice for an owner with Jobs or Program Tracker off, an office, driver or applicator owner, or a deactivated owner.
