## 2026-12-14 — Brand vs Generic comparison limits and setup

**Severity:** MED. **Area:** Product comparisons. **Status:** PARTIAL, pending rollout.
**Owner:** Mason and product admins for catalog setup, CRX engineering for comparison follow-ups.

1. After the database and page are available, admins must verify actual printed strengths in **Correct from label**, confirm which product families are generic and select one size per chemical. Recheck older unequal strengths and ambiguous copies before using the comparisons. The initial reviewed list is empty.
2. If several forms contribute to a single chemical, the comparison requires an exact normalized total for that chemical. The individual rounding increments do not establish a verified rounding rule for their sum. This can omit a possible copy. Keep exact matching until a combined-label rule has been verified.
3. The withdrawal and restoration previews identify saved choices. They warn that automatic matches may change without listing every possible change in the number of matches. Recheck automatic copies after changing the reviewed list. A future preview could enumerate those changes as well.
4. With no approved comparison rate, per-acre prices and the equivalent-unit benchmark remain unavailable. Check the standalone inventory-unit price in Product Master. A future comparison could show it separately and explain why each unselected candidate failed to match.
5. Global navigation can still show Brand vs Generic to an admin with that page denied. The comparison and its reads and writes refuse access. Reconcile shared navigation separately if denied admin accounts are supported.
6. Label verification records the administrator's source and the registration link and date available at verification. A changed link or date requires a fresh check even when reversed. A document replaced in place without a change to either registration field needs a manual recheck.
7. Claude must confirm migration ordering against the live ledger before any separately authorized application, reconcile the record afterward and refresh the schema registry.
8. If several packages share one registration and the family has none, the current lookup selects a single package. Another size cannot borrow its check. An admin should verify the actual family registration and check it if it applies. Otherwise the affected size stays unavailable pending a package-specific lookup option.
9. A gap in the recorded pricing revisions, including after a notes-only change, can leave a genuine zero unconfirmed. Keep that comparison unavailable until the pricing history supports the whole sequence. A future pricing change could record unchanged amounts for such revisions.
10. A package can leave the active catalog between loading the picker and pricing a scenario. The server refuses an out-of-selection swap. Use Refresh to reload the available sizes and remove obsolete drafts. A later improvement could refresh automatically after that refusal.
11. The label editor accepts registrations linked through delivery brands. Those corrections remain valid catalog records, but their precision cannot support a close comparison unless the sellable registration also agrees. Repeating such a check can record an additional revision. Show this limitation before saving in a future label editor update.

12. The shared brand search control can move keyboard focus beyond the visible results. Narrow the search to keep the desired option visible. Track keyboard scrolling in the shared control separately.

13. During setup, run a fresh check for packages added to an existing family or moved before rollout. The comparison now waits for a check of the affected family or size. An ungrouped registration edit made before the family existed does not disqualify its later check.
14. If conflicting pricing records make a zero amount uncertain, the comparison now withholds that figure. Reconcile the history before relying on the amount. An unverified cost leaves an otherwise valid selling price available.

See the [package A contract](../../plans/2026-12-09-product-CMP2A-CONTRACT.md) for the evidence, unit and ranking rules.
