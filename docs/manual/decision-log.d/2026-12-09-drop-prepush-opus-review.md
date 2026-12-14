## 2026-12-09 — The pre-push Opus review for Codex pushes is dropped

**Decision (Mason, 2026-12-09):** "Drop it" — the read-only Claude Opus 5.5 review that ran before every Codex push.

- Codex pushes still get the adversarial Luna xhigh review on the pushed commit (or a clean Sol review in its place), then Terra or Sol as the change needs, and the Codex GitHub App on the PR.
- Codex's push guard no longer checks for an Opus receipt.
- **Luna is now required, not just expected** (Mason, 2026-12-09: "Luna required, hard block … make sure using luna High reasoning"): the guard refuses a Codex push when no whole-branch Luna xhigh review (or clean Sol review) is on record for the exact commit. Luna stays at xhigh, one step above high. A Terra review does not count, since Terra is the model Codex builds with.

**Why:** across 32 of these reviews it found one real serious code problem; the other reviews come from different models than the one that built the code.

**What this implies:** nothing else changes. The Sol gate, CI and Taha's Approve stay as they are.
