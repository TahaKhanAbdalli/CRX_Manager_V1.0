# Blend ticket save contract

- Opening a different ticket starts a fresh editor keyed to that ticket ID. While the destination loads, staff see the loading screen and Save Changes is disabled. The form, Save Fields, and actions such as Approve and Create Invoice only appear once the new ticket's own header, products, details, field rows and lock information have loaded.
- If a required read fails, staff see the existing error and can go back to the ticket list. An earlier editor's late reply cannot refill the new editor or reload its old ticket after navigation. The duplicate warning is informational. Its failure logs a warning and does not stop a loaded ticket from being edited.
- Both save actions keep their existing database permission and write rules. Save Changes keeps the concurrency token and same-ticket recovery after a save. The route ID identifies a ticket. The change adds no automatic writes or changes to invoice, quote or undo rules.
- Files are src/pages/BlendTicketDetail.tsx and its screen test. The risk is a stale ticket snapshot being saved, or valid ticket actions staying disabled after the destination loads.

## Proof

With invented tickets, follow the duplicate warning link and pause the destination field response. Click Save Changes while it is disabled and verify both saves, filing and billing are unavailable. Release the response and verify Save Changes sends the destination's own customer, date, acres, notes and products. If the destination read fails, verify the controls remain unavailable and can be reached by reopening the ticket. Run the existing same-ticket refresh and late-response tests.
