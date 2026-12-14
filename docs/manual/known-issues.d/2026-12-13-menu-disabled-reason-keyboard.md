## 2026-12-13 — Greyed-out menu items' reasons are skipped by keyboard arrows

**Severity:** LOW. **Area:** Shared action menu (`src/components/ui/ActionMenu`). **Status:** OPEN.
**Owner:** unassigned. **Tracked:** Quote Page Upgrades PR 1 (Opus UI review).

Arrow keys skip greyed-out items in the shared action menu, so a keyboard user does not hear the
reason under them (for example "Save first." or "A section with a scheduled job keeps its place.").
Mouse, touch and screen-reader browse mode do show it. The reason text is also faded with the item.
Fixing it changes the shared component every menu uses, so it needs its own change.
