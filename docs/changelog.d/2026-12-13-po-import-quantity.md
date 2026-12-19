## 2026-12-13 - Hold incomplete supplier PO lines for review

Bulk PO Import keeps an order in review if any line shown has a blank, zero, negative or invalid quantity or lacks a product match. Other complete orders can still save. A scan can miss lines. Compare every draft with the original supplier document before use.

This fixes #3760 and removes the known issue “Supplier PO import can silently omit an edited line” from the open list.
