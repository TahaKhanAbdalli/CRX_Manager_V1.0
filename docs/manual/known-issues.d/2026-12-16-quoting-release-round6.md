## 2026-12-16 — Quoting release: small items left from Sol rounds 6 to 10 (#4123)

**Severity:** MED–LOW. **Area:** Quotes / bookings (`_booking_line_remaining`, `_job_chemical_unit_convertible`, `pdfLineRate`). **Status:** OPEN.
**Owner:** Taha. **Tracked:** #4123.

- **MED: an old booking line counted in another unit can hold its full quantity again.** A Firm line saved as 10 quarts on a product now stocked in gallons, with 4 already drawn, held 6 and holds 10 the next time its hold is rebuilt: `_booking_line_remaining` (`20270427160300`) leaves such a line out of the draws, because a gallon draw cannot come off quarts, and returns its whole booked number. Both numbers are in the wrong unit. A product with an order, delivery, stock movement or active hold cannot change its stock unit (`20270121120000`), so only lines older than that rule can be in this state; live had no open booking on 2026-12-16. `booking-draws-review.sql` and `just-quoting-review.sql` list them before the apply.
- **LOW: a customer-supplied job line from a booking may carry a unit the stock cannot read.** The trigger returns before its unit check, so grams against a pound product is accepted there. Such a line takes nothing from the shed.
- **LOW: a price per acre that really rounds to $0.00 prints as a dash.** On a hand-typed line so small that both ounces and price per acre round to zero (0.004 oz at $10/lb), the PDF takes the zero for an old unfigured price.
- **LOW: a rep who leaves a booking while its job is being scheduled gets no job number message when they come back.** The job badge is read again with the booking.
- **ACCEPTED (Mason, 2026-12-16): a job takes a quantity entered by hand even when rate × acres is less or more.** The quote screen shows both numbers and the rep confirms before the job is created; the database function does not check, so a tab opened before the release schedules without being asked. Decision: `docs/manual/decision-log.d/2026-12-16-pr4123-typed-quantity-job-confirm.md`.
- **MED: the schedule confirm shows the quantities on this screen.** If an admin saves other quantities while the rep has the confirm open on a draft, the job takes the newer ones. `create_job_from_quote_section` takes no expected row version.
- **MED: a job scheduled with a confirmed quantity that differs from rate × acres cannot be saved from the job editor until one of the figures changes.** `save_job` refuses a rate and quantity that disagree, also when only the notes changed.
- **MED: a section's price per acre reads the product's current stock unit.** If an admin corrects the stock unit of a product with no history after a quote was saved, the section's price per acre is figured from the saved price in the old unit.
- **MED: a quote sent from the old screen after the migration and before the new screen is live can reprint another price per acre.** The migration's check ends at its commit. Nobody sends a quote in that window (Mason agreed, 2026-12-16), and sent quotes are counted again once the new screen is live.
- **MED: a half-typed number such as `12e` saves as 12** when the rep saves before finishing it.
- **MED: a preview opened before the unit list has loaded can leave out a section's price per acre** until it is opened again.
- **MED: a write that skips the screen can store a fraction of a cent in `price_per_acre` on a rate line.** The new check only refuses non-finite numbers.
- **LOW: a rate × acres line figured on fewer acres than the section's largest is scheduled without a question.** The job is planned on the largest acres and takes the line's own quantity, as it did before this release.
- **MED: a late answer to Schedule job can show "(new)" for the job number** to a rep without the Job Schedule page who reopened the same booking in between. A reload shows the number.
- **MED: a quote that was cancelled as a draft counts as sent in the migration's check.** It can only stop the apply, never change a quote.
- **LOW: the schedule confirm says the quantity entered by hand is billed.** A job finished on fewer acres bills less.
- **LOW: the Expires box on an already sent quote can show the next season-end date** while the header and PDF show the stored one.
- **LOW: with a rate but no acres anywhere, Schedule job asks first and then refuses.** Safe, one click too many.
- **MED: after a rep without the Job Schedule page schedules a job and stays on the booking, the next save can be refused as out of date.** Scheduling moves the booking's version on; a reload clears it.
- **MED: scheduling a job at the moment `20270427160300` is applied can make one of the two stop and roll back** (opposite lock order). Apply it while nobody is scheduling; a stopped apply changes nothing and is run again.
- **LOW: two live sweep fingerprints** (the actor check and the cost call chain of the scheduling function) **need a re-read after the apply** (`scripts/db-invariant-sweeps/allowlist.json`).
