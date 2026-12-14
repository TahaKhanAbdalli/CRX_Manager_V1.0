> **PARKED DRAFT — NOT APPROVED FOR IMPLEMENTATION.** This draft predates the review findings recorded in [the parked issue handoff](2026-12-09-parked-issues-handoff.md). Revalidate the facts and resolve those findings before use.

# Recipe editor loading and save contract

## Outcome

While a recipe's ingredients load or its save is pending, prevent edits that could be lost or applied over an unfinished save. Show ingredient loading. If the read returns an error or throws, stop loading and show the error; no incomplete recipe may be saved.

## Boundaries

Keep the existing `save_blend_recipe` RPC, authorization, payload, price validation and idempotency behavior. Do not change how an uncertain save is retried (#3136). The database remains responsible for who may save and for atomic writes.

## Timing and proof

- A pending save cannot be cancelled or replaced by reopening an editor, and its fields cannot change until it finishes.
- During an ingredient read, metadata and item controls cannot be edited; Cancel still works. A late result from an earlier editor cannot change the current editor.
- Returned and thrown read errors both end loading and report failure without letting an incomplete recipe be saved.
- Headless tests hold a read and a save open, attempt editing and reopening, reject the read, and check normal save and cancellation behavior. No production data or messages are used.
