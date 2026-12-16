## 2026-12-13 - Quotes: a Sales rep box, and the PDF's "Prepared by" names the quote's rep (Quote Page Upgrades PR 3b)

The quote screen's Details card has a **Sales rep** box, the screen half of #3656 (contract: `docs/plans/2026-12-13-quote-sales-rep-CONTRACT.md`).

- An admin can name any active sales rep or admin, or clear it. A new quote shows the customer's assigned rep (if that person is an active sales rep or admin) and follows a change of customer until the admin picks someone. A saved quote keeps its rep when its customer changes; the admin changes the box by hand (Mason 2026-12-13).
- A sales rep sees the box locked. They may put their own name on their own saved quote only when it names no rep (the server also refuses a rolled-over booking).
- A changed box counts as an unsaved change and is sent with the save; a box left alone is not sent, so the server's default or the saved rep stands. The box then shows the rep the server stored. A saved rep who has left shows by name, marked inactive.
- Starting from a template after picking a rep by hand asks first, and Rewind says the sales rep stays as it is.
- Declining, closing, reopening or revising a quote throws away an unsaved rep pick; the box shows the saved rep again (Mason 2026-12-14).
- Opening a new quote while another is open (the top bar's New) starts a fresh quote screen: nothing of the old quote carries over, so its rep, sections and send target can no longer leak into the new one. This holds from an unsaved new quote too: after Discard changes, New opens a blank quote (Mason 2026-12-14).
- The three refusals (`QUOTE_REP_NOT_ALLOWED`, `QUOTE_REP_NOT_ELIGIBLE`, `QUOTE_REP_INVALID`) show plain messages.
- The quote PDF's "Prepared by" prints the quote's rep, else its creator, else leaves the line out, on preview, download and email. It used to print whoever was signed in.
- The box reads the staff directory on its own, so the order screens' rep list (sales reps only) is unchanged.

Browser proof: `scripts/local-app/e2e/quote-sales-rep.spec.ts`.
