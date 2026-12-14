## 2026-12-09 - Agent tooling: Codex pushes no longer need a pre-push Opus review

What changed: `ship.md`'s Codex delivery policy, the codex-review skill, the owner playbook and the guardrail reference no longer ask for a clean Claude Opus 5.5 review before each Codex push. `.claude/hooks/review-receipt-lib.mjs` stops checking for an Opus receipt. Codex's push guard (`.codex/hooks/production-action-guard.mjs`) now REFUSES a push whose commit has no whole-branch Luna xhigh review or clean Sol review on record, instead of warning; it fails closed, and text that only mentions a push counts as one (a narrower check was bypassable). A clean Sol run now records its receipt (`recordSolReceipt` in `scripts/write-codex-push-proof.mjs`).

Why: Mason, 2026-12-09. Across 32 of these reviews it found one real serious code problem.

Proof: `.codex/hooks/production-action-guard.test.mjs` covers the refusal naming only Luna, Opus and Terra receipts not counting, a clean Sol standing in, a Luna on another commit not counting, fail-closed refusals, and end to end a real unreviewed commit refused (plain, nested and after another command) until Luna runs on it. `scripts/write-codex-push-proof.test.mjs` covers the Sol receipt.
