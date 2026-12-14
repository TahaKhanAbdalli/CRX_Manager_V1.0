## 2026-12-08 - UI rulebook and native-control ratchet

### What changed
- Added a short UI PR checklist near the top of `docs/workflows/UI_PATTERNS.md`, pointing to the existing component kit, design tokens, screen widths, states and accessibility checks.
- Code health now counts native JSX selects and literal date/time inputs per source file, excluding the shared UI kit and tests. New or increased counts fail with a link to the rulebook.
- Grandfathered 241 selects and 94 date/time inputs (native `<input>` and the kit `<Input>` with a date, datetime-local or time type). Baseline updates remain shrink-only; the first comparison derives allowances from staging commit `ffb0f5e9b`.
- No app behaviour changed. DatePicker handles calendar dates only; the rulebook calls out the need for a shared design before adding time controls.

### Proof
- Node 24.13.1 / npm 11.8.0: `npm run check:code-health`, TypeScript checks and ESLint on the three changed scripts.
- Ratchet tests cover new selects and date inputs, increased and grandfathered counts, improvements, kit/test exclusions, literal attributes and parse failures.

### Not verified
- No browser walkthrough: this change edits documentation and the code-health check only.
