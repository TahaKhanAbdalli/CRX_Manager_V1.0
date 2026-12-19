## 2026-12-17: A rep or admin who loses access while a quote send or a job from a booking is waiting can still finish it

**Severity:** MED. **Area:** Quotes, jobs. **Status:** OPEN, follow-up after v0.5.0.
**Owner:** Taha (CRX engineering).

1. `_create_job_from_quote_section_replay_impl_20261015` reads the caller's role again after the quote lock but does not hold the profile row. `next_job_number()` then waits on a global lock before the job is saved.
2. `_create_quote_version_owner_impl` accepts any active admin or sales rep. Its wrapper decides ownership from a role it read before its locks, so an admin changed to sales rep during the wait can send another rep's quote.
3. Effect: one save already in progress finishes after the access change. A new save is refused. No money moves.
4. Both bodies are the ones live runs today, and `20270427160600` requires them unchanged when v0.5.0 commits, so the fix is a separate migration after v0.5.0.
5. Fix: hold the profile row `FOR SHARE` in both, and require admin or the quote's creator in the second. Add a two-session test like `scripts/smoke/prove-release-apply-review-fixes-8-real-schema.mjs`.
