## 2026-12-10 — Mixer tablet: seven deferred recipe-panel findings closed (mr-a, b, c, e, f, g, h)

The `/mixer` screen is still switched off. No database, price, cost or stock-rule change; the tablet only picks safer starting values.

- **mr-a, stale acres:** tapping "Mix a load" reads the ticked jobs again first, so the plan totals use today's acres. A ticked job that has closed since stops the start with a message.
- **mr-b, mr-c, correction plan read:** a plan read from an earlier opening of a correction is ignored. If the read fails while a substituted row needs it, Save correction stays off and a "Try again" link rereads the plan, so a customer product is never sent as a CRX substitute by mistake.
- **mr-e, warehouse:** picking the planned product again on a substituted row puts back the planned line's warehouse, not the substitute's.
- **mr-f:** already fixed by the fresh-tank-after-office-save change (#3331); a gone line id starts the tank fresh.
- **mr-g:** every job's plan read is finished before deciding, so a closed job is always named even if another job's read timed out first.
- **mr-h:** a planned line with no rate unit opens with its own quantity unit in the Unit box.

Still open: mr-d (a partly billed shared tank), which waits on the field billing workflow.

Proof: unit tests in `mixerLoadDraft.test.ts`, `MixerLoadView.test.tsx` and `MixerTablet.test.tsx` (the mr-b and mr-g tests fail without the fix).
