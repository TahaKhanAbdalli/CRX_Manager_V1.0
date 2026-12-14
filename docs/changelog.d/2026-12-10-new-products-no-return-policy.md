## 2026-12-10 - No-return and full-tote settings on the products added today

Migration `20270423210000_new_products_no_return_policy.sql` marks 19 of the 26 sizes added on 2026-12-10 as no return, and 11 of those as full totes only. The app has no screen for these two settings, so the change is a reviewed migration using the same locked path as earlier no-return classifications, addressed by product id only. Mason approved it on 2026-12-10. The other 7 new sizes stay unset.

Proof: a rolled-back run on a throwaway local copy of the database structure showed it skips when the products are absent (staging), refuses if any target is missing or already set differently, sets exactly these values with change-history rows, does nothing on a second run, and its undo block puts the rows back.

Not verified: the live run, which happens with the release that carries it. "Full totes only" is a label; no screen enforces it.
