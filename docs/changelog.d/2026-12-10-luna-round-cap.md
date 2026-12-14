## 2026-12-10 - Enforce Luna's round cap in detached and overlapping reviews

Whole-branch Luna reviews in detached checkouts count by commit. When a review already owns a branch's slot, a second review exits before starting the model and can be retried. Both worktrees use the counter in their shared Git folder. The existing guard and Sol-list caps still apply. See #3332.
