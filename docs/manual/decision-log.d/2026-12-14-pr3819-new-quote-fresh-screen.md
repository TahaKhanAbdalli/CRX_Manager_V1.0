## 2026-12-14 — PR #3819 a new quote opened from an open quote starts a fresh screen

**Decision (Mason, 2026-12-14):** Opening a new quote while another quote is open (the top bar's New → Quote/Booking, or any link to a new quote) starts the quote screen fresh, so nothing from the old quote carries over: not its id, rep, sections or send target. The unsaved-changes warning still asks first. Then Sol runs round 9 on #3819.
**Sol rerun approved by Mason:** yes
**Why:** Sol rounds 7 and 8 both found a HIGH from the screen reusing the old quote's id after New, including an email recorded against the old quote. A fresh screen removes that path, and it also fixes the older case where New could email the previous draft.
**What this forbids/implies:** The quote screen never carries a saved quote's state into a new quote. A new quote's first save still opens its saved page on the same screen, so an edit typed during that save is kept.
