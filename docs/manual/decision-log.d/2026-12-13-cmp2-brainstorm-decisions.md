## 2026-12-13 — Brand vs Generic package A

**Decision (Mason, 2026-12-13)** Admins see customer savings and which option earns CRX more per acre. Sales reps see selling comparisons only. Both can try a different generic or rate without saving. Other roles have no access.

**Why** A customer saving can reduce CRX profit. A direct generic copy and a build from individual chemicals are distinct options.

**What this changes** Each sellable brand size gets its own row. An admin picks one specific generic size per chemical for everyone. This replaces automatic cheapest-size selection in CMP2-5. Check identical chemical sets and strengths within label precision separately for direct copies. List multiple matches for an admin to resolve. Log admin choices and clears, refuse stale edits and never save a what-if. The database withholds internal economics from sales reps. See the [updated contract](../../plans/2026-12-09-product-CMP2A-CONTRACT.md).

**CMP2-11** Mason chose A. Preserve the decimal places printed on a verified label, including trailing zeros. Unequal normalized strengths require verified precision for a close match. Never infer lost digits from stored numbers. Existing exact matches remain eligible.

**Access and pricing checks (Mason, 2026-12-14)** Hide comparisons while admin controls are open and during fresh access or pricing checks. Keep drafts within the same login. Show figures only after a fresh authorized response. Keep the administrator’s choice history private.

**Registration history (Mason, 2026-12-14)** A changed PDF link or acceptance date expires verification for close matches even if restored. An admin must check the label again. Unrelated changes leave verification alone. A simultaneous choice can be recorded, but the next read must flag an invalid choice and withhold its comparison. Exact normalized matches remain available.

**Package moves (Mason, 2026-12-14)** Hold the moved size until a new EPA check of the receiving family or the size confirms it. A lookup already in progress cannot verify the new membership. Leave unrelated verified sizes available.

**Shared choices (Mason, 2026-12-14)** Include a distinguishing code alongside every shared choice and confirmation, even when this takes additional room. Keep legitimate choices available when names look alike.
