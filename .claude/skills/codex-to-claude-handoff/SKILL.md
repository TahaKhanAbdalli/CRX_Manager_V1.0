---
name: codex-to-claude-handoff
description: CRX continuation in either direction or a fresh chat. Use for “let Claude finish”, “have Codex take over”, “starting a new chat”, “pick up where we left off”, a handoff file or offline review packet. Direct second opinions use the named reviewer instead. For “let Codex finish this PR” keep Codex as the recipient.
---

# Codex To Claude Handoff

For a routine staging PR handoff, follow **Hand the PR to Claude** in `.claude/skills/screen-walkthrough/SKILL.md` even for non-screen PRs. Skip the durable packet unless explicitly requested or needed as an offline fallback.

Read `.claude/commands/codex-to-claude-handoff.md` from the active repository root completely and use it as the source of truth.

A routine PR handoff above means an outgoing transfer to Claude only. For “let Codex finish this PR”, use the command's continuation steps with Codex as recipient. For a received job, follow **Receive and resume**. Never change the named recipient. For a role restriction preserve the hold and report it.

For direct review phrasing such as "let Claude review", "have Claude look at this", or "ask Claude to double-check", prefer the `claude-review` skill first. Fall back to this durable handoff when the Claude CLI is unavailable, Mason wants a separate Claude session to continue, or a permanent audit packet is the deliverable.

Adapt Claude-specific wording to Codex tools when running from Codex. Follow the command's Step 3 for the packet location.

Remain read-only except for the handoff packet and workflow-maintenance files needed for this request. Do not push, deploy, apply live migrations, delete data, commit, or edit app code unless Mason explicitly changes scope in the current conversation.
