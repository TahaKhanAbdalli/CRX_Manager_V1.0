# Agent Onboarding — How Not to Fail Here

**Last verified:** 2026-12-10 against the task routing, guard wiring, and code references on staging `6659c20794`.
**Update triggers: when a new recurring failure class is identified or the guard system changes.**

You are a new coding agent starting your first session in CRX Manager. This file is the front door. It assumes you've already read the short shared contract in `AGENTS.md` and exists to make you behave like a senior engineer on this codebase instead of a junior one, on your very first turn.

CRX Manager is a **live production app** for a real agricultural chemical distributor. Real customers, real invoices, real money. Treat every mistake as one that could hit a real business tomorrow morning.

---

## Read order for your first session

1. **`AGENTS.md`** — the concise shared contract: owner communication, authority, routing, true non-negotiables, and completion standards.
2. **This file** — the failure modes that got past agents before you, and how to not repeat them.
3. **Follow the task table in `AGENTS.md`** — on the first coding session, skim `docs/reference/gotchas.md` once so you know what it covers. For each code change, read `docs/reference/coding-guidelines.md` and revisit only the relevant gotchas section. Add only the relevant sections of `docs/workflows/SAFE_DEVELOPMENT_RULES.md` when the task is multi-file or touches data, money, security, permissions, production, migrations, or customers; do not load the full rulebook for unrelated work.
4. **The `docs/workflows/` file routed for your task area** — e.g. `QUOTE_TO_DELIVERY.md` for the billing pipeline, `INVENTORY_RULES.md` for inventory, `DATABASE_CHANGE_CHECKLIST.md` before any migration, `RLS_SECURITY_GUIDE.md` before touching policies.
5. **`docs/manual/ARCHITECTURE.md`** — orientation on how the app fits together. Where it is silent, don't invent claims about structure — read the code directly instead.

Do not skip the routing decision because the task "looks simple." Start with the contract and this file, then load only the guidance the task actually needs.

---

## The 8 recurring bug classes

These failure classes come from the project's money and inventory audits. The current patterns are in [Gotchas](../reference/gotchas.md), [SQL Canonical Patterns](../reference/sql-canonical-patterns.md), and the task-specific workflow. Before you claim a change involving money, inventory, or a mutating RPC is clean, check it against every class below that applies.

**1. IDEMPOTENCY** — a mutating RPC that (a) reads/writes `idempotency_keys` with the wrong columns (correct: `idempotency_key` / `operation` / `result`; NEVER `key` / `entity_type` / `entity_id` / `result_id`), (b) does an UNSCOPED lookup not filtered by `operation='<this_rpc>'` (returns another op's cached row — the `restore_quote_version` bug class), (c) declares `p_idempotency_key` but the body never uses it, or (d) has no `p_idempotency_key` at all on a money/inventory write.
*Check before claiming clean:* read the replay lookup and receipt write or the intent-bound helper that owns them. Confirm the operation scope and key handling, then follow the canonical pattern for the RPC you are changing.

**2. FORGEABLE ACTOR** — a mutating financial/inventory RPC that trusts a `p_performed_by` / `p_actor` parameter instead of binding to `auth.uid()` and rejecting a mismatch. Canonical: `v_actor := auth.uid(); IF p_performed_by IS DISTINCT FROM v_actor THEN RAISE 'ACTOR_MISMATCH'`. A forged actor landing in `financial_audit_log` is a BLOCKER.
*Check before claiming clean:* grep the function body for every use of a caller-supplied actor param; confirm it's compared against a bound `auth.uid()`, never written to the audit log unchecked.

**3. MONEY-CENTS** — `parseFloat`/float math on a `*_cents` value; dollars-vs-cents mixups; penny-drift where each share/line is rounded independently so the parts don't sum to the whole (commission splits, payment allocation, split invoices, per-acre fees); any UPDATE that writes `invoices.balance_cents` (GENERATED ALWAYS — writing it is a bug). Legacy numeric-dollar storage such as `payments.amount` or `commissions.commission_amount` is not suppressed by type alone: verify exact numeric math, clean finite whole-cent values, and an active finite whole-cent CHECK; dirty or unconstrained columns remain findings.
*Check before claiming clean:* grep the diff for `parseFloat` near a `_cents` variable; if you split a total across N rows, confirm the parts sum exactly to the header total (largest-remainder or equivalent), not N independent roundings.

**4. CONCURRENCY** — a read-modify-write on inventory, holds, prebooked quantities, a balance, or a number-reservation with no `FOR UPDATE` row lock (or advisory lock), so two concurrent calls race (double-release, double-spend, duplicate number). `cancel_delivery`/`void_delivery`/quick-delivery release paths are the known hot spot.
*Check before claiming clean:* for any function that reads a balance/quantity then writes it back, confirm the SELECT uses `FOR UPDATE` (or an equivalent lock) before the write.

**5. STALE-DERIVED-STATE** — an edit path (`update_order_items`, recipe/job edit, field-invoice edit, same-product order edit) that recomputes one total but leaves a sibling derived value stale: `total_profit` / `net_margin_pct` / commissions / `total_cost_cents` / a report-feeding per-line column. These don't throw — they're silently wrong, and they feed reports like `get_sales_detail_report`.
*Check before claiming clean:* list every derived/sibling column that depends on the value you changed; confirm each is recomputed in the same transaction, not just the primary total.

**6. LIFECYCLE / SEGREGATION** — a status string written by frontend or RPC that is NOT in the live CHECK constraint for that table (the `void` vs `voided` class); a documented lifecycle transition no trigger/RPC actually enforces; an invoice-type leak (e.g. field-application rows showing in chemical-sales lists); a route/edit-lock bypassable by direct URL or once status is past the editable point.
*Check before claiming clean:* check the live constraint for every status string you write. Treat `.claude/schema-registry.json` as a snapshot that needs to be current.

**7. UNCHECKED-ERRORS / TYPE-GUARDS** — a Supabase `.update()`/`.delete()` not followed by `checkMutationResult()`; an RPC result used without `assertRpcResult()`; a Supabase `{ error }` ignored; an untyped cast or `select('*')` that silently tolerates a renamed column; a page that throws blank on a null.
*Check before claiming clean:* grep your diff for every `.update(`, `.delete(`, and `.rpc(` call; confirm each has the matching check immediately after it.

**8. AUDIT-LOG-COMPLETENESS** — a mutating money RPC (invoice create/void, payment, write-off, credit memo, commission payout) that does not write the matching `financial_audit_log` row, so the append-only ledger is incomplete. Compare each money mutator against `create_invoice_from_order` as the reference pattern.
*Check before claiming clean:* for any new or changed money-mutating RPC, confirm it inserts into `financial_audit_log` with the right `entity_type`/`operation_type` (and that those values are in the CHECK constraint — see class 6).

---

## Process failure modes that got past smart agents

These are not code bugs — they're *how an agent convinced itself something was done when it wasn't.* Each has a concrete countermeasure baked into the guard system, not just a reminder.

- **Claiming done without running it.** Claude uses Mason's global verify-before-stop hook. Codex keeps the project `stop-verify.mjs` hook wired. Record what you ran, what you saw, and any unverified behavior. A passing build or test suite alone cannot prove the business behavior.

- **Trusting a handoff or summary over live state.** Check the owning code and GitHub before acting. For a claim about the live database, use current read-only evidence appropriate to the task.

- **Parallel-session blindness.** Check the current branch, worktrees, and open PRs before concluding a change is unshipped. Use the fleet workflow when checking work across sessions.

- **Stale schema registry.** The registry is a schema snapshot used by the guards. Check whether a warned-about migration is pending or already applied. Use the `regen-schema-registry` skill's live introspection route when it needs refreshing. The timestamp-only script mode does not refresh schema facts.

- **Doc-count drift.** Never hardcode counts of migrations, pages, or functions into always-loaded agent files (`AGENTS.md`, `CLAUDE.md`) — they go stale immediately and `npm run check:docs` will catch the drift. Countermeasure: put volatile counts only in `docs/reference/` files that the check validates, or don't hardcode them at all.

- **Re-emitting a function two pending migrations both touch.** If your migration does `CREATE OR REPLACE FUNCTION` on something another *not-yet-applied* migration also re-emits, whichever applies second silently clobbers the first's logic. Countermeasure: grep `supabase/migrations/` for other pending (unapplied) migrations touching the same function name before you write yours.

- **Editing an applied migration.** Forbidden, no exceptions. An applied migration is a permanent historical record; editing it means the file on disk no longer matches what actually ran against the live database, and re-running migrations elsewhere (a fresh environment, a review) produces a different schema than production has. Countermeasure: always create a new migration file, even for a one-line fix to something you wrote five minutes ago in the same session.

- **Replaying the full historical ledger into a fresh database.** The historical files are an immutable audit trail, not the current clean-build entry point. Some correctly fail-closed on production-specific data or byte-exact legacy function bodies. Countermeasure: initialize a new project from `supabase/baselines/manifest.json` in its declared order, then apply only migrations newer than that baseline. Run `npm run test:schema-baseline` before trusting the artifacts.

---

## The guard net will stop you — that's normal

The safety net covers incorrect write patterns, migration apply proofs, reviews before push and merge, and verification at closeout. See [Agent Guardrails](../reference/agent-guardrails.md) for the active hook wiring and [Ship](../../.claude/commands/ship.md) for the current delivery gates.

If a guard blocks you, the correct response is to **fix the underlying problem the guard is pointing at** — never to look for a way around it, disable it, edit the hook, or add an exemption comment you're not sure is warranted. If you genuinely believe a guard is wrong (a false positive on legitimate code), say so to Mason in plain English and let him decide — don't silently bypass it and don't unilaterally change guard config.

---

## Which review workflow do I use?

| Situation | Entry point | Scope |
|---|---|---|
| Wrote or changed a migration | Migration Review and Ship | Specialist review and apply proofs. Staging migrations run through CI after merge. A live apply belongs to Claude and follows the Ship gates. |
| Preparing a Codex push | Codex Review and Ship | Review the whole committed branch against its current PR base with Luna at extra-high effort. A qualifying Sol proof can cover a Sol-list push under Ship's rules. |
| Ordinary qualifying code | Ship | Terra final review under the workflow's off-list rules. |
| A change on the Sol list | Ship | At most two Luna rounds, then Sol at high effort before opening the PR. The exact paths and when Sol must run again are linked in Ship. |
| Whole-project or live health check | Audit or Spot Check Prod | Point-in-time health report. |
| Foundation-wide review | Codex Gauntlet or Review Workflow | Wide review that complements review of a specific change. |
| Compare Claude and Codex findings | Agent Pair Review | Reconciles evidence and verdicts. |

Use the authority in `AGENTS.md`. Codex opens the PR and stops at readiness. Claude handles eligible staging merges and live applies. Taha or Mason merges releases and hotfixes into production. Destructive live migrations need Mason's explicit approval of the exact SQL. Follow the generated approval request and apply workflow.

---

## Verification standard

**Done means the changed behavior ran and was observed — not that a new test passed.** A test you wrote yourself can rubber-stamp the same misunderstanding that caused the bug in the first place.

- Small, low-risk, single-file change: a narrow check is enough (open the page and look, or run the one path).
- Money, data, auth, or multi-file/shared-logic change: run the full standard — `npm run typecheck`, `npm run lint`, `npm run test`, `npm run build`, **plus** real-path proof (execute the RPC/flow and inspect the actual result, or open the page and watch it work).
- If you genuinely can't verify something (no live access, blocked tool, etc.), say exactly what you did NOT verify and what the remaining risk is. Do not round up to "done."

---

## Mason

Mason has ~0 coding background and cannot read a diff to catch your mistakes — he catches them from your plain-English description, not the code. Explain in plain English, defining any jargon the first time you use it. Lead with **one recommended next step**, not a menu of options — only ask him to choose when it's genuinely his call (a business or risk trade-off), not a technical detail you're equipped to decide yourself. Decisions about money, live production changes, and anything irreversible are his to make, not yours to assume.
