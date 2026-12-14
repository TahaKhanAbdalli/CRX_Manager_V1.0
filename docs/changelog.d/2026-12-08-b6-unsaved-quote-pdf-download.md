## 2026-12-08 — Require saved quote changes before PDF download (B6)

Download PDF now warns “You have unsaved changes. Save the quote before downloading the PDF.” and refuses to generate a download while the quote is dirty. The preview remains viewable; its Download button shares the guard. The preview renders canvases and has no print control. Existing missing-acres validation and auto-acres checks remain in place. Price math, save, email, rollover and templates are unchanged.

Proof: before the fix, both dirty saved-quote tests (page and preview downloads) failed with a successful PDF download instead of the warning; both clean saved-quote tests passed. After the fix, all three QuoteBuilder Vitest files pass (279 tests). Node 24.13.1: TypeScript (`npx tsc --noEmit -p .`) and ESLint on the three changed TypeScript files pass. The existing failed-save acres test now expects the save-required warning before acres confirmation.

No manual browser or real PDF-file inspection was performed. No live data, SQL, Supabase calls, push or PR was involved. No known-issues entry is needed for this fixed bug under the folder's open-issue convention.
