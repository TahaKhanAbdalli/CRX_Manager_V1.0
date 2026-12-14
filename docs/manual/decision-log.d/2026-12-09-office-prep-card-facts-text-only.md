## 2026-12-09 — Office sees a verified fact's text on the Prep card, never its structured value

**Decision (Taha, 2026-12-09, in chat, answering Sol advisory HIGH on the Office Prep card change; refines `2026-12-09-office-prep-card-call-text.md`):** on the customer Call Prep card, Office gets each verified fact's `value_text` only. A fact's structured `value_json` is withheld from Office (null), and a fact that has only a `value_json` is left out of Office's list. Admin and sales rep are unchanged.
**Why:** `value_json` can hold arbitrary structured figures (the table allows text OR json, never both), so it could carry a number Office should not see under any key name; text a rep typed is what Taha accepted for Office.
**What this forbids/implies:** `get_customer_prep_card` must keep `value_json` out of Office's payload (the proof checks it with a marker value). JSON-only facts do not show on the card for Office; if Office ever needs them, decide a safe text form first.
