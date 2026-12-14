## 2026-12-14 - No-return and full-tote settings on the products added today

Migration `20270427160100_dec14_new_products_no_return_policy.sql` marks the 7 sizes added on 2026-12-14 from the 2027 pricing sheet as no return, and 3 of them as full totes only. The app has no screen for these two settings, so the change is a reviewed migration on the same locked path as `20270423210000`, addressed by product id only. Mason approved it on 2026-12-14 and asked for it to ship as a hotfix to `main`.

Not verified: the live run, which happens at the hotfix apply. "Full totes only" is a label; no screen enforces it.
