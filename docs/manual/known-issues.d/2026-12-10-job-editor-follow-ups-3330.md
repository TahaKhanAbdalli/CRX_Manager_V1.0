## 2026-12-10 — Existing job editor follow-ups found during #3330

- **Rep job edit ownership.** Confirm which staff may edit another rep's job, then enforce that rule. This was also recorded during #3331.
- **Recipe cost units.** Use the product's stock cost and the recipe line's unit when setting the initial costing method for an admin recipe import.
- **Crop program cost precision.** Carry the catalog cost through to the total when an admin imports a crop program.
- **Edits made during a save.** Keep a later edit visible when an earlier successful save reloads the job.
- **Retry after changing a pending save.** Resolve the earlier save's receipt before replacing its retry key.
- **Canceled recipe import.** Keep the current chemical lines if a canceled recipe import finishes after the dialog closes.
- **Cost read ownership.** Keep the current load's retry panel when an older cost read finishes.
- **Canceled crop-program import.** Ignore a late product fetch after the import closes or the editor moves to another job for the same customer.
- **Save as Recipe retries.** Resolve the earlier receipt before a reopened dialog starts a fresh recipe save.
- **Late Save as Recipe responses.** Ignore a completion after the editor moves to another job.
- **Older editors with conflicting ordinary lines.** A saved exact rate can be lost when an editor sends no line IDs and duplicate product and unit rows have different rates. Current editors send IDs. Track a way to retain different rates without assigning one line's cost to another.
- **Ordinary Customer lines with missing catalog costs.** The editor asks the admin to enter a rate before saving. Track a way to leave the rate unset until the line becomes billable.
- **Reselecting an ordinary line's product with a missing catalog cost.** The editor can ask for a cost even when the saved line still has one. Keep displaying the saved cost while the line, product and unit still match.
- **Direct maintenance edits.** When an authorized maintenance update clears a line's cost basis, recalculate its job header as part of the same update. Normal job saves already calculate the line and header together.
- **Registered job-cost smoke chain.** Add a release-safe version of the #3330 smoke to the registered `save_job` chain. The current local fixture changes a synthetic login's role and the local stock-path switch to exercise both writers. Keep those changes in local Docker.
- **Staging check before the batch switch turns on.** #3548's staging walkthrough checked the exact catalog cost and the admin cost for an unsupported conversion. It could not check two cases behind the "Sourced from" picker, because `field_batch_stock_enabled` is off on staging and production (Mason, 2026-12-12: leave it off). Before the switch turns on anywhere, confirm on staging that agreed saved supplier rates are reused, conflicting rates ask for an admin cost, and a missing catalog cost stays blank when a Customer line becomes chargeable.
