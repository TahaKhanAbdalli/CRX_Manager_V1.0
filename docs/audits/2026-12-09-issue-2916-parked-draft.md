> **PARKED DRAFT — NOT APPROVED FOR IMPLEMENTATION.** This draft predates the review findings recorded in [the parked issue handoff](2026-12-09-parked-issues-handoff.md). Revalidate the facts and resolve those findings before use.

# Blend-ticket route hydration contract

## Outcome

On a switch to another ticket, do not offer or perform ticket actions using the previous ticket's form or products. A ticket is ready only when its header, products and form have been loaded for the current route. A failed load must not unlock the new ticket with the old ticket's values; staff can leave and reopen it.

## Existing authority and boundaries

`BlendTicketDetail.tsx` calls the existing `save_blend_ticket` RPC with a ticket ID, form and products. The RPC remains responsible for permissions, concurrency and atomic writes. This change does not alter the RPC, its grants, stored records, prices or invoice rules. The route ID and loaded ticket ID are locators, not proof of authorization.

## Timing and failure

- A route change immediately makes the old form unavailable, even before the new request finishes.
- A late answer from an older request must not unlock or populate the current route.
- A failed new-ticket load must not allow an old form to be saved against the new ticket.
- Same-ticket refresh after a save keeps its existing recovery behavior; no idempotency or receipt rules change.

## Proof

- In a headless screen test, load ticket A, switch to B, pause B after its header arrives but before its form and products are hydrated, and verify Save cannot call the RPC. Finish B's load and verify Save uses B's values.
- Fail B's load and resolve an older A request late; neither may make A's values save against B.
- Existing save, reload, duplicate and access tests remain green. No live business data or external messages are used.
