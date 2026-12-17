## 2026-12-15 — Mark as presented and Book still save a rolled-over draft before its first send

**Severity:** LOW. **Area:** Quotes (first send). **Status:** OPEN.
**Owner:** Taha. **Tracked:** KI-193 (#2182), decision D1 (Taha, 2026-12-11).

D1 says a rolled-over draft goes out as it was rolled over, with no save first: a save works the copied
quantities out again from rounded acres and can slip past B7's Send check. Email to grower follows D1
(`quote_is_rollover_draft` skips the save). Mark as presented and Book do not: they save first, as they
did before KI-193. The stored-vs-screen check stops the first attempt and asks for a reload; after the
reload the screen shows the recalculated quantities and the next attempt sends those. Nothing new: both
paths saved before KI-193 too. Fix: give Mark as presented and Book the same rollover skip as the email
path in `src/pages/QuoteBuilder.tsx`, with a test per path, and delete this file.
