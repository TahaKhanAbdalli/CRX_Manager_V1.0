## 2026-12-13 - UI docs: Taha's six screen widths are the one list; tab count bubbles match the code

The UI rulebook (`docs/workflows/UI_PATTERNS.md`) and `DESIGN.md` gave agents two different lists of screen widths to check. Taha's rulebook list (desktop 1440, iPad 820 and 1180, phones 360, 390 and 430) is now the only one: the older "Controls and feedback" line and `DESIGN.md` point to it, and the rulebook itself is unchanged.

The count bubble rules now match `Tabs.tsx`: an unselected tab's count is Green Wash with green text (jump pills keep gray-100). `DESIGN.md`'s `tab-count-active` token was the old light-green look; it is now solid green with white text, and `tab-count` covers the unselected tab. Docs only; no app behaviour changes.
