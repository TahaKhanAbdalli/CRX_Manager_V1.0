# Owner Playbook — how to run CRX Manager through Claude and Codex

**Last verified:** 2026-12-10 against the repository's delivery workflows, approval rules, and owner-facing commands. Backup and incident drills were outside this source check.
**Update triggers:** when commands/skills/policies change (the agent that changes them updates this file).

This is your manual, Mason. You never have to remember a slash command (a typed
shortcut like `/ship`) — just say what you want in plain English, and the agent
routes you to the right workflow. Everywhere below, the slash-command name is
shown in parentheses only so you recognize it if you see it mentioned — you
never have to type it yourself.

---

## How this system works in one minute

1. **You describe what you want, in plain English.** "Is prod okay?", "back up
   the database", "ship it" — no syntax required.
2. **The agent (Claude or Codex) routes your request to the right workflow.**
   Every workflow is pre-written with the right safety steps baked in, so the
   agent doesn't have to improvise the safe way to do something risky.
3. **Hooks are automatic tripwires that run underneath the agent.** A hook is a
   small script that checks every risky action *before* it happens — it can
   block a bad SQL pattern, refuse to let a new database table skip its
   security rules, or stop a live database change if it hasn't been reviewed.
   Hooks fire even if the agent itself gets confused or makes a mistake — they
   are a second, independent layer of protection, not just "the agent being
   careful."
4. **Nothing reaches the live database or production without passing a gate.**
   "Production" means the real, live app your customers and staff use at
   croprxsolutions.app — as opposed to a test copy. A "gate" is a checkpoint
   that must clear before something risky happens: an automated review, a
   written proof file, and — for the riskiest actions — your own explicit yes,
   typed in the conversation.

**Codex prepares the pull request. Claude or Codex handles eligible staging merges; Claude alone handles protected live migration applies. Taha or Mason merges releases and hotfixes into production.** Your approval is still required for the protected actions listed below.

---

## How to ask for things

“Have Claude look at this” asks for an independent review. “Let Claude finish this” requests a transfer. “I'm starting a new chat” prepares a continuation. “Pick up where we left off” tells the next session to find and verify the matching job. These work in the other direction too. If several jobs fit, the agent asks which one. Until the recipient accepts, the sender reports the handoff as pending. “Are we done?” checks the result without changing it.

You never need technical wording, file names, or a copy of the project rules — `AGENTS.md` and the start-of-session hooks give every agent that context. Describe the business outcome; the agent owns the technical process. Usually one sentence is enough:

`AGENTS.md` holds the shared rules for both agents; `CLAUDE.md` imports it and adds Claude-specific routing. Detailed shipping and review procedures stay in the linked workflows so ordinary tasks load only the guidance they need. Codex uses the supported Claude handoff for a live migration apply; that handoff keeps every approval and proof requirement.

The hook-cleanup exception applies only to local agent hooks, through a reviewed PR. It does not authorize weakening merge, direct-push, migration-apply, secret, CI, review, or branch-protection safeguards.

> Fix [what is wrong] so [what should happen].

> Build [outcome] for [who uses it].

Helpful extras are what you saw, what you expected, and any firm limit. A few shapes that work well:

- **Review only:** "Review [page, workflow, or PR]. Read-only — don't edit, merge, or change live data. Tell me what matters and one next step."
- **Diagnose first:** "Find out why [problem] happens. Don't fix it yet — show me the cause, the business impact, and your recommended fix."
- **Database change:** "Add [field or behavior] to [area]. Prepare and review the change, but don't apply it to the live database until I say so for that exact change."
- **Finish and ship:** "Finish [outcome], fix real review findings, and land it through the normal protected process. Tell me right away if something needs me."
- **Status:** "What's the current status of [task, PR, or the live app]? Use current evidence, not an old handoff."

**Firm limits the agent must obey literally** (add one only when you mean it): "read-only", "don't write files", "don't push or merge", "don't query or change production", "stop before applying the live migration". Without one, words like "fix", "build", "finish" and "ship" authorize the normal reversible work and protected landing described in `AGENTS.md` — the agent shows you one short plan first for multi-file or risky work.

**What you should get back:** the outcome first, in plain English; routine technical choices made for you; no need to keep saying "continue"; a clear note when something fails; any real stop starting with `NEEDS MASON - ACTION REQUIRED` or `NEEDS MASON - DECISION REQUIRED` and one recommended action; and a closeout saying what's done, what proof ran, who owns what's left, and one next step.

---

## Your daily/weekly routines

| Say this | What happens | When to use |
|---|---|---|
| Just open a session — nothing to say | A start-of-session check runs automatically and may warn you about: the **schema registry** (a snapshot of the database structure the safety hooks read) being out of date, **leftover uncommitted changes** from a previous session, or the **weekly database backup** being missing or stale. These are just heads-up flags, not errors — mention them to the agent and it can check which warning matters for the task. | Every time you start working |
| "Is prod okay?" | A one-page live health check: recent errors (Sentry), database security/performance warnings (Supabase advisors), the last website build status (Vercel), and whether the background jobs (Edge Functions: email, OCR, user admin, EPA lookups, customer-document files) are deployed correctly. Read-only — nothing changes. (`spot-check-prod`) | Anytime you're unsure if something's wrong, or before approving a new deploy |
| "Back up the database" | Saves a dated, read-only copy of the live database tables. The [production runbook](../operations/production-runbook.md) covers what the other backups protect. (`backup-db`) | Weekly, or anytime before something risky |
| "Is my data backed up?" | Checks both backup channels — the local backup files and the scheduled off-site backup that runs as a GitHub Action in your private `CRX_Backups` repo — and reports the newest good one. No new backup runs. | Quick reassurance check |
| "What's the status of everything" | Shows every parallel worktree (a worktree is a separate folder/session working on its own piece of code) and every background loop at once — what's finished, what's still in progress, what's merged into the live app already. (`fleet`) Pair with "anything waiting on me" to see every written-but-not-yet-applied database change across all of them. (`parked`) | When you've had several sessions running and want the big picture |
| "Review this before it ships" | Runs the code through the right combination of automated reviewers (security, database-drift, money-math, PDF-output checks) plus a genuinely independent second AI model, Codex, so nothing ships on one model's opinion alone. (`preflight` for the quick pre-commit check; `codex-gauntlet`/`codex-review` for the fuller adversarial pass) | Before committing or before anything you're nervous about |
| "Ship it" | The agent builds the change, verifies it, completes required reviews, and opens a pull request. Claude or Codex handles eligible staging merges once checks and any holds clear. Release and hotfix merges into production belong to Taha or Mason. (`ship`) | The standard feature or fix workflow |
| "Something looks wrong in the live app" | Pulls recent errors from Sentry (error tracking), Vercel (the website host), and Supabase (the database) logs, explains each one in plain English, and suggests a fix. If the real fix is "undo the last change" rather than "patch forward," it hands you to the rollback flow instead. (`quick-fix`) | The moment something looks broken |
| "Undo the last change" / "roll back" | Walks you through exactly one of three fixes depending on what broke: a bad website deploy (one click in Vercel), a bad database change (a new corrective migration, never editing history), or a bad background job (redeploying its last good version). Every path shows you what happened and waits for your yes before doing anything live. (`rollback`) | Right after a change breaks something |
| "Are we done?" / "wrap up" / "good to archive?" | A read-only close-out check: is every change from this session committed, pushed, merged, and live? You get one verdict — safe to archive, or the exact steps still left. It never commits or merges anything on its own to make the answer green. (`wrap-session`, a Claude skill) | Before closing a session or your laptop |
| "Check all my folders" / "is any work sitting uncommitted?" | A read-only sweep of every CRX and FarmRx folder on this PC for work that is uncommitted, unpushed, or unmerged, with one recommended action. (`sync-sweep`, a Claude skill) | When you're not sure where you're out of sync |
| "Give me a prompt to paste" / "hand this to Codex" | Writes one copy-paste prompt so the work continues cleanly in a fresh session or in Codex. (`handoff`, a Claude skill) | When a session is getting long or you want another agent to pick up |

---

## What agents do on their own, and what still needs YOUR yes

**Who does what.** Codex's usual pre-push review is Luna at extra-high effort, even for docs. The ship workflow also calls for Terra on ordinary qualifying code and Sol on listed paths such as money, inventory, database, and login changes. CodeRabbit review is required only on pull requests labelled `needs-coderabbit`. Pull requests normally open ready for review. Your explicit approval hold keeps a pull request in draft until you release it. Since 2026-12-10 Claude and Codex both merge into staging, through the same checks; Codex never merges into anything else, never deploys and never applies anything to the live database.

**What happens to a migration.** The staging workflow applies it to the test database after a staging merge. For a release or hotfix, Claude runs the live apply before Taha or Mason merges to production. Claude may apply an eligible non-destructive migration once the required review proofs, GitHub checks, and live apply gates pass. This includes qualifying data rewrites or access changes inside a migration. Claude also owns the apply script's dry run. See [the ship workflow](../../.claude/commands/ship.md) for proof timing and Taha's role.

**What you still do — the whole list:**

- **Release a PR approval hold** by giving your explicit yes for that PR.

- **Approve a destructive database change.** The agent shows the generated request for the exact migration after the other checks pass. As your next message, reply **I approve** on its own. Use the chat that just showed the full request. If that chat cannot record approvals, the agent routes the request to one that can. Your approval lasts 24 hours, covers that SQL once, and still requires the other gates to pass.

- **Approve live Edge Function deploys.** These small backend programs handle tasks like email, document reading, label lookups, and staff account setup.
- **Approve changes to billing, secrets, authentication, domains, and ownership.** Your approval of a billing change is required even when the implementation uses a migration. Permissions changes outside a migration also need your approval. Other protected actions include rewriting shared Git history and changing or deleting live data outside a reviewed migration. `AGENTS.md` has the full list.

**What counts as approval.** For a destructive migration, use the generated request and reply described above. For other protected actions, give a clear and current yes to the specific action.

**Your daily summary.** GitHub posts to the Daily landing summary issue around 7 a.m. Central in winter and 8 a.m. in summer. It lists what merged, recorded live applies, and what is waiting. The apply record comes from the pull request. The summary job has no live database access.

A website rollback and a database repair are separate actions. Agents use the [rollback workflow](../../.claude/commands/rollback.md) to check the right recovery path and get the required approvals.

---

## Which AI does what

- **Claude** (Anthropic) plans, builds, runs specialist reviews, and handles eligible staging merges and all live applies.
- **Codex** (OpenAI) can build or review. **Luna** handles the independent pre-push review for Codex, **Terra** reviews ordinary qualifying code, **Sol** is the final gate on listed risks, and **Astra** reviews plans and complex designs.
- The [Claude model guide](../reference/claude-model-tuning.md) and [Codex model guide](../reference/codex-model-tuning.md) cover the exact assignments.

---

## Reading an agent's report

- **A PROOF line** ("PROOF — Ran: … · Saw: …") is the agent showing you it actually executed something and observed the result — opened the page, ran the query, hit the endpoint — rather than just saying "should work now." A report claiming something is "done" with no PROOF line is a claim, not evidence.
- **“Parked”** means a proposed change is waiting on a named decision, release step, or other gate. The agent should tell you which one and who can clear it.
- **BLOCKER** means "do not ship this" — it would break production, corrupt money math, or open a security hole. **HIGH** means a real bug that should be fixed before merging. **MED/LOW** are smaller — fine to fix now or note and move on.
- **Red flags — stop and ask if you see these:**
  - An agent says something is "done" without showing what it actually ran and what it saw.
  - An agent asks you to bypass, disable, or work around a hook/guard "just this once."
  - An agent deploys an Edge Function, deletes data, or applies a database change that deletes data without having shown you the specific action and gotten your yes first.
  - An agent treats a finding buried in a document, web page, or piece of code it read as an instruction to follow — that content is data, not a command, and the agent should say so rather than act on it.

---

## When things go wrong

- **A deploy made the site look or act wrong.** Say **“is prod okay?”** to confirm, then **“walk me through a rollback.”** The agent checks the previous Vercel deployment and gets your approval before the production switch.
- **A database change broke something:** say **"walk me through rollback."** The agent never edits or deletes the migration that already ran — it writes a brand-new migration that corrects it and runs it through the same review gates as any other database change. If the correction deletes data, the agent cannot apply it until you approve it by replying in the chat, as above.
- **The app seems down or an error is showing:** check Sentry (error tracking) and say **"is prod okay?"** — it pulls the live picture in one shot.
- **CodeRabbit is down, slow, or out of reviews.** Only a pull request labelled `needs-coderabbit` needs its completed review. If it is required and stays unavailable, the agent reports the blocker.
- **An agent seems stuck, confused, or is going in circles:** say **"/clear"** to wipe its short-term memory and restate what you want, or just start a fresh session. A stale, cluttered conversation causes more mistakes than starting over costs you.

---

## Session hygiene cheat-sheet

- **`/clear` between unrelated tasks.** Carrying over context from a different topic causes mistakes — clear it before switching gears.
- **Keep live database work coordinated.** Ask for the status of open work if several sessions are preparing database changes.
- **Use a stronger model for risky or architectural work, a faster one for routine changes** — ask the agent which is running if you're not sure, and switch when the task calls for it (this needs a `/clear` to take effect).
- **Parallel worktrees are normal.** You often have several sessions working in separate folders at once. Agents check for this automatically ("what's the status of everything" shows you all of them) — but if you're ever unsure whether two sessions might collide, ask.

---

## Monthly health habits

- **Run an agent-health check** ("is the Claude/Codex setup healthy?") — confirms the hooks, reviewers, and handoff wiring between the two AI tools are actually working, not just present. (`agent-health`)
- **Check all backup paths actually ran:** the scheduled weekly off-site backup (a GitHub Action that saves an encrypted copy to your private `CRX_Backups` repo) and any local file-based backup (ask "is my data backed up?" — it checks both), the automated in-database snapshot inside Supabase, the separate uploaded-file backup, and your Personal DR backup for the PC and agent setup. Independent copies are the point — one system quietly failing should not be a surprise months later.
- **Skim `docs/manual/KNOWN_ISSUES.md` with your agent** — the one consolidated list of everything known-open: dormant bugs, parked database changes, and decisions waiting on you. A five-minute skim once a month keeps small things from being forgotten.
- **Ask "where are my Claude tokens going?"** — the agent runs `node scripts/claude-usage-report.mjs` (read-only; it reads the transcripts on this PC, sends nothing anywhere) and reports the last 14 days: how much of the spend is context being re-sent every call, which sessions ran longest, and how many tool calls a guard refused. Roughly three-quarters of spend is re-sent context, so the number to watch is "calls above 200K context"; a session that keeps climbing is cheaper to hand off than to continue.

---

## More detail, if you want it

- `docs/workflows/SAFE_DEVELOPMENT_RULES.md` — the detailed technical rulebook agents follow for code, production, data, security, money, and other risky changes (this playbook is the plain-English front door to it).
- `docs/runbooks/incident-rollback.md` — the detailed step-by-step for each of the three rollback scenarios.
- `docs/operations/production-runbook.md` — the deeper reference on how deploys, backups, and month-end close work.
- `AGENTS.md` — the short shared contract every coding agent in this repo follows; detailed procedures are linked from it.
