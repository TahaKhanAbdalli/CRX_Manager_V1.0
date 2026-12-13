## 2026-12-13 - UI docs: loading and error lines match the rulebook; DESIGN.md names the Style D page title

`docs/workflows/UI_PATTERNS.md` › Common UI patterns still said "show a spinner or skeleton" while loading and "show error message in red text" on errors, against the UI rulebook, Controls and feedback and `DESIGN.md`. Those lines now say skeleton rows (never a lone spinner), `LoadFailedState` for a failed read, a toast for a failed action, and red-600 helper text for a field error.

`DESIGN.md` described only the 1.5rem semibold page title. It now also lists the Style D title (`PageHeader large`, Barlow 700 at 2.25rem, as `PageHeader.tsx` renders it) with a `page-title-large` type token. Docs only; no app behaviour changes.
