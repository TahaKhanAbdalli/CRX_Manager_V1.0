# Keep retries attached to the original request

Based on staging db3794a42e, #3468 and #3461. One screen PR. No changed grants, server actions, schema, history or live calls. Revert the screen PR to roll back.

## Product chemistry

Only admins see EpaLookupPanel. Before starting, read the parent again through fetchParentEpaState. If the latest lookup changed since the displayed snapshot, show the new state and require another deliberate action. Never replace a known pending request under 30 minutes, including from Look up all or the review dialog. Offer a status refresh and let only its initiating admin continue it by ID. Keep start keys across uncertain starts until reconciled or refused. A confirmed failure or expiry allows an explicit new start. Resolve a refusal only with a confirmed result for the same number beyond its pre-start history, or the exact recorded ID for a lost reply. A read error starts nothing.

The server checks the admin, link and registration, serializes starts and marks pending predecessors abandoned. The Edge Function checks ownership and records the server answer by lookup ID. The screen cannot serialize two admins starting simultaneously between read and write. No change to proposal approval or chemistry.

## Customer documents

CustomerDetail keeps the customer and actor keyed form alive across folds. Refresh on reopen. Guard simultaneous submits synchronously, keep the next draft editable and preserve edits made in flight. Admin and sales rep access remains enforced by customer-document-files and table policies. The server allocates a random path, PostgreSQL enforces its uniqueness. After an uncertain metadata insert read back the active row by path, customer and uploader. Reuse the uploaded path for the same unconfirmed file and submission, including when confirmation reads fail. Confirm success and log once only with the matching receipt. An active name and size match on a fresh read after reselect or reload requires explicit confirmation before uploading a separate copy. No automatic deletion or permanent ban on legitimate copies. Unconfirmed byte transfers can still leave inaccessible bytes. Independent tabs or devices starting together are separate submissions.

## Local proof

- When a reply disappears, verify the same pending ID survives, a different admin cannot resume, a newer completed lookup supersedes a refusal and older or unrelated results do not. Exercise expiry, failed reads and batch actions.
- When Documents closes mid-upload, reopen, prepare the next draft, lose the committed reply, verify one row, one transfer and the next draft. Retry a failed insert, reload and check duplicates and distinct files. Check sign-out with a draft in one and two tabs.
- Use component tests and the two focused Docker browser specs with invented admin data. The local lane simulates remote calls, with real PostgreSQL reads and writes. Verify the existing role restrictions locally. No production verification.

## Review clarifications

Mason chose to skip pending numbers and continue the rest on December 13. Batch skips all pending rows, even apparently expired ones. Only the original admin can continue, using requested_by with no profile lookup. Other admins can check until expiry. A separate, explicit replacement action appears after 30 minutes by the existing device clock. There is no server clock in this read contract, so a mis-set clock can misstate expiry. Recheck on demand and before writing. A status check or stale action never starts a replacement. The pre-start baseline is the newest server-ordered row for the number. Only an outcome joined to a recorded lookup newer than that baseline (or the exact known lookup ID) resolves the warning. Drop the uncertain key when the latest ID changes, including on expiry of the discovered request. Otherwise replay it on a retry. The record endpoint replays a completed ID. Two simultaneous starts can still race.

The fold reads only while open. A failed duplicate check stops the attempt. Include old active rows. Keep the original file object and frozen metadata for a retry until confirmed. Never overwrite bytes. A changed file selection is a new draft and still receives the duplicate check. Changed fields survive earlier confirmation. If the row is hidden or removed, a path conflict cannot confirm success and must not automatically allocate another path. Try activity logging once per confirmed save as today. When only a byte reply is lost, no metadata was sent.

Keep existing sign-out and navigation rules. Cancel keeps the draft. Confirm discards the unsaved draft across tabs. No draft persists outside its customer and actor. Already submitted writes can finish under their original authorization. Check expired and uncertain starts, unavailable confirmation, hidden rows and draft edits with component or local browser tests.

Keep each unconfirmed metadata save available by its original storage path, even after another file is submitted. Only retry the frozen details on that path. An unconfirmed byte transfer has no such receipt and may require another transfer. The existing start receipts default to 24 hours, longer than the EPA pending window.
