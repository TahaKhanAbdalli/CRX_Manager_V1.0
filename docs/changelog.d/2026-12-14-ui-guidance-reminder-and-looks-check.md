## 2026-12-14 - UI guidance reminder hook and "looks generated" code-health check

- **Reminder hook.** New `.claude/hooks/ui-guidance-reminder.mjs`, routed from `posttool-router.mjs` for
  Claude `Write`/`Edit`/`MultiEdit` and Codex `apply_patch`. On the first edit of a session to a screen
  file (`.tsx` under `src/pages/` or `src/components/`, tests excluded) it adds a short note to the
  agent's context: follow `docs/workflows/UI_PATTERNS.md`, `DESIGN.md` (including "Looks generated:
  avoid"), reuse the shared kit, start new pages from the `new-page` Style D starters. It only adds
  context, never blocks, and fires once per session (marker file in the temp folder).
- **Code-health check.** `scripts/check-code-health-lib.mjs` now also counts emoji or symbol icons
  (✓ ✕ ⚠ ★ and picture emoji) and gradients (`bg-gradient-to-*`, `bg-clip-text`, CSS gradients) in the
  strings and JSX text of `.tsx` screen code. The kit, tests, comments and `.ts` files (PDF builders,
  helpers) are not counted. New ones fail like native controls do; existing ones are grandfathered in
  `scripts/code-health-baseline.json` (QuickReceivePanel 1, PurchaseOrderDetail 2 and VendorBills 1
  emoji, all Sol-list files; Dashboard progress bar and Quotes scroll fade, 1 gradient each). When the
  base branch's baseline predates these counts, `baselineGrowth` seeds them from the base branch's own
  source, so a PR cannot raise them.
- `DESIGN.md` "Looks generated: avoid" states what the check enforces.

Proof: `npm run check:code-health` passes against `origin/main` and `origin/staging`; a temporary
`🚀` plus `bg-gradient-to-r` added to `src/pages/Reports.tsx` failed with both lines named; raising the
Quotes gradient allowance to 5 failed the base-branch comparison. Hook unit and router tests pass
(`ui-guidance-reminder.test.mjs`, `hook-router.test.mjs`).

Not verified: the reminder appearing in a live Claude desktop or Codex session (only the hook's output
was tested); Codex review gates, which cannot run in this cloud session.
