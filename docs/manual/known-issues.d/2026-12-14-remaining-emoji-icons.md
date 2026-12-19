## 2026-12-14 — Four warning-sign emoji still used as icons on receiving and bill screens

**Severity:** LOW. **Area:** UI (receiving, purchase orders, vendor bills). **Status:** OPEN.
**Owner:** unassigned. **Tracked:** #3885 (the check that grandfathers them), #3822 (the swap that fixed the other 12).

`DESIGN.md` › Looks generated: avoid bans emoji or symbol characters as icons. Four "⚠" signs remain:
one in `src/components/receiving/QuickReceivePanel.tsx`, two in `src/pages/PurchaseOrderDetail.tsx`
(the over-receive warnings) and one in `src/pages/VendorBills.tsx` (the overdue mark). They look
generated and a screen reader reads them as "warning sign". Swap each for a Lucide icon next to its
text label. These files are on the Sol list (inventory and money), so the change needs a Sol review.
`npm run check:code-health` grandfathers exactly these four in `scripts/code-health-baseline.json`;
after the swap, run `node scripts/check-code-health.mjs --update` in the same PR to lock in zero,
and delete this file.
