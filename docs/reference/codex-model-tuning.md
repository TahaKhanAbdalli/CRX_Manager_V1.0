# Codex Model Tuning

Read this only when choosing a Codex (OpenAI) model or reasoning effort, writing a Codex prompt, or changing a script that runs `codex`. The shared owner, safety, delivery, and verification rules remain in `AGENTS.md`; the Claude equivalent is `docs/reference/claude-model-tuning.md`.

Source check 2026-12-12. Use this table for project assignments. Desktop defaults and general subagent preferences are separate. Confirm the actual model and effort in the run output. Report missing evidence as unknown.

## Project review policy

Follow `ship.md` for required reviews, exceptions and round limits. Every Codex push needs its recorded review, including docs changes. An advisory opinion cannot satisfy the independent Sol requirement. For ship’s blind staging pair use fresh GPT-6.3 Astra High and GPT-6.2 Sol High sessions in addition to the existing reviews. Exclude builder models and use only ship’s specified conflict replacements in order (`gpt-6.1-terra` High, `gpt-6-luna` xhigh, `gpt-6.2-astra` High, `gpt-6.1-sol` High). On wording-only branches skip Terra and Luna for this pair to preserve their round budget. No final reviewer replaces a required local Sol receipt. See the [selection history](../manual/decision-log.d/2026-12-12-review-routing-history.md) and [Astra 6.3 decision](../manual/decision-log.d/2026-12-12-astra-6-3.md).

## Which model does which job

For a risky plan, follow `plan-contract` Step 3. Claude asks Astra for an independent challenge. Codex asks Claude. Keep the challenge separate from reviews of the implementation.

| Job | Model | Effort | Where it is pinned |
|---|---|---|---|
| Iterating code review and the Codex pre-push review | `gpt-6-luna` | `xhigh` | `scripts/luna-review.mjs` `LUNA_MODEL` (`/codex-review` Step 3A), `scripts/overnight-codex-gate.mjs` |
| Early escalation of one review round for genuinely complex work (say why) | `gpt-6.2-sol` | `high` | `overnight-codex-gate.mjs --sol` |
| Independent proof for listed changes (coverage and carry-forward rules in `ship.md`) | `gpt-6.2-sol` | `high` | `scripts/write-codex-push-proof.mjs`, `.claude/hooks/codex-push-lib.mjs`, `.claude/hooks/migration-apply-lib.mjs`, `.codex/hooks/production-action-guard.mjs` |
| Builder for a standard or mechanical unit | `gpt-6-luna` | `xhigh` | `scripts/codex-build.mjs` default |
| Builder for a job handed over with the `terra-build` skill (Mason, 2026-12-09); reviewed by Luna, never by Terra | `gpt-6.1-terra` | `xhigh` (script default) | `.claude/skills/terra-build/SKILL.md` passes `--model gpt-6.1-terra` |
| Builder for a money, database, or complex unit | `gpt-6.2-sol` | `xhigh` (script default) | the mission doc passes `--model gpt-6.2-sol` |
| Read-only bug hunter | `gpt-6-luna` | not pinned (CLI default) | `scripts/codex-hunt.mjs` |
| On-demand second opinion when Mason asks ("have Astra review this"); advisory, never a round or a gate | `gpt-6.3-astra` | `high` | `scripts/luna-review.mjs` `ASTRA_MODEL` (`--astra`) |
| Plan, spec, or architecture review; a problem two review rounds could not settle | `gpt-6.3-astra` | `high`; `max` only for a foundation-wide or money-critical plan | run by hand (no script), e.g. `docs/plans/2026-09-11-open-pr-backlog-plan.md` |

Never lower effort on a money, RLS, or migration path to save tokens. Never run a Luna round through `scripts/write-codex-push-proof.mjs`: it unlinks the existing proof for that HEAD when it starts.

Use a fresh independent session for required Sol review, including when Sol built the change. An on-demand Astra opinion consumes no Luna round. Its serious findings count toward the shared stop rule.

A successful process exit alone proves neither a clean verdict nor acceptance by the gate. Check the recorded verdict and applicable proof for the reviewed commit.

## Prompting GPT-6 well

OpenAI's GPT-6 guidance (September 2026) matches this repository's design; keep it that way.

- **Keep instructions lean.** GPT-6 follows long instructions well and does not need handholding written for weaker models. Do not add "read these five documents before every edit" rules; `AGENTS.md` routes guidance by task.
- **Contradictions are the main hazard.** GPT-6 is more sensitive to instructions in contextual files (`AGENTS.md`, skills, hook reminders, project docs). When two sources disagree it may pause, change direction, or follow the wrong one. `AGENTS.md` sets the priority order; fix a conflicting lower source rather than adding another rule on top.
- **State the finish line.** Every Codex prompt says what done looks like, what the model may decide alone, and when to stop. `AGENTS.md` defines done by task type and the stop rule; review prompts end with a machine-readable verdict line.
- **Give review prompts a frozen input.** Review a frozen diff file from a neutral directory with the CRX failure classes inlined. Never run an advisory review with `-C <repo>`: the repository's own instruction files tell the reviewer to start a review, and it recurses (observed 2026-08-23).
- **Pin the model and effort in new scripted calls.** The existing read-only hunter pins only its model and ignores user configuration. Do not infer its effort from desktop preferences.

## Changing a pinned model later

- Probe new names with a known-bogus control in the same batch: a valid model reaches the usage-limit or answer stage, an invalid one stops at "not supported". The refusal text alone proves nothing.
- The proof identity is an exact string match. Move every enforcement point listed in the table above, the `.codex/` mirror, and every test fixture together, and keep negative tests proving the cheap tier cannot satisfy the gate.
- A PR that changes the gate model cannot satisfy its own new requirement, because the merge guard runs from `main`. Mason merges that PR by hand. Do not widen a validator to accept both models to get around it.
- Update this table, `docs/reference/agent-guardrails.md`, a `docs/manual/DECISION_LOG.md` entry, and a `docs/changelog.d/` entry in the same change, then run `node scripts/sync-agent-workflows.mjs --write`.

## External guidance

- OpenAI, "Introducing GPT-6 Sol and Luna": `https://openai.com/index/introducing-gpt-6-sol-and-luna/`
- OpenAI, "GPT-6 Astra": `https://openai.com/index/gpt-6-astra/`
- OpenAI Developers, "Rethinking skills and prompts for GPT-6 Astra": `https://developers.openai.com/blog/rethinking-skills-and-prompts-for-gpt-6-astra`
