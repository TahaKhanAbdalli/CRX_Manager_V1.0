## 2026-12-14 — PR #3819 an unsaved sales rep pick is thrown away when a quote's status changes

**Decision (Mason, 2026-12-14):** When a quote is declined, closed, reopened or revised while the Sales rep box holds an unsaved pick, the pick is thrown away for good and the box shows the saved rep again. He chose this over making Decline and Close ask to save first. Then Sol runs one more round (round 7) on #3819.
**Sol rerun approved by Mason:** yes
**Why:** Sol rounds 5 and 6 both found a HIGH from an unsaved pick outliving a status change. Discarding it removes that path, so a pick nobody saved can never return and print on a PDF.
**What this forbids/implies:** The quote screen never keeps an unsaved rep pick across a status change. Asking to save before Decline or Close stays a separate question.
