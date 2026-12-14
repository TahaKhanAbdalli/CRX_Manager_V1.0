---
name: claude-review
description: From Codex, get a second opinion on CRX work when Mason says “have Claude look”, “send this to Opus for review”, “double-check” or asks for an independent review. Read-only. Use pair review for both agents and handoff for continuation.
---

# Claude Review

Read `.claude/commands/claude-review.md` from the active repository root completely and use it as the source of truth.

Natural-language triggers are enough. If Mason says "let Claude review", "have Claude look at this", "ask Claude to double-check", "Claude's opinion", or similar wording, use this skill automatically unless the request is clearly for a durable handoff packet.

Use `node scripts/run-claude-review.mjs` for direct review. It keeps Claude read-only by default. Use its unique per-run capture.

Fallback to `codex-to-claude-handoff` when the Claude CLI is unavailable, Mason wants Claude to continue in a separate session, or a permanent handoff file is the deliverable.

Do not push, deploy, apply live migrations, delete data, commit, or expose secrets.
