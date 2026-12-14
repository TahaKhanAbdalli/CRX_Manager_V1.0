Use "is this migration safe?" or "review this migration" to check a CRX database change. Review alone never authorizes application.

Review questions, inline SQL and staging tasks end after Step 2. Never stamp, replace or delete apply proofs for those tasks. Staging delivery uses the Database workflow. Steps 3–5 are Claude-only, exclusively for a separately authorized production apply on a release or hotfix with a migration file under the full ship gates.

## What this catches
The B7/B8/B9 (2026-05-26) class and the March-2026 40-bug class: anon-EXECUTE-able SECURITY DEFINER DML, missing `search_path`, missing RLS on new tables, actor-forgery, CHECK-constraint regressions, function-overload collisions, column-name drift, and `updated_at` writes on tables that lack the column.

## Steps

### 1. Identify the migration
The argument is the migration file path (preferred), e.g. `supabase/migrations/20260530120000_add_foo.sql`. If the user is about to apply inline SQL with no file, capture the `name` and `sql` instead.

### 2. Run the workflow
For staging only, follow the target and lock procedure in `.claude/commands/review-workflow.md` in an isolated session rooted in the exact review checkout. Verify the staging ref. Use only the staging helper for authorized reads. Hold only your own lock through the last reviewer and always release it in a finally step, including after failure. If any prerequisite is missing, report incomplete coverage. Never fall back to production.

The coordinator verifies current read-only catalog evidence for the authorized database target and the affected objects, including constraints and types. Record the target, revision, time, sources and coverage. A registry or repository snapshot alone cannot establish a clean database review. If current evidence cannot be obtained, mark coverage incomplete. Never switch targets.

For staging or restricted reviews use the three named reviewers directly. Send the identical complete SQL (including pasted SQL), target, source revision or content hash, current sanitized catalog evidence and read-only limits to each reviewer and skeptic. Exclude sensitive data. If the input cannot be shared safely, mark incomplete. Current target evidence takes precedence over registry snapshots. Require reconciliation of every discrepancy before accepting a result. Never invoke the live Workflow or production tools for staging.

For an authorized production review use Claude's `migration-review` Workflow only if it can provide individual results. Otherwise use the same direct process from the outset. Reuse matching evidence. Collect two independent skeptic responses for each dismissed blocker. Direct reviews never replace the delivery gate.

Production Workflow arguments only:
- file on disk:  `args = { file: '<path>' }`
- inline SQL:    `args = { name: '<name>', sql: '<the SQL>' }`

The workflow runs `rls-security-reviewer` + `migration-drift-reviewer` + `typescript-types-drift-reviewer` in parallel, then has independent skeptics try to **refute** every BLOCKER (a blocker is only dropped if BOTH skeptics refute it — security-conservative). It returns:
`{ migration, verdict: 'clean' | 'blocked', realBlockers[], refutedBlockers[], allFindings[], reviewers[] }`.

Check the actual responses of all three reviewers and both independent refutations for each dismissed blocker. A reviewer list or a workflow label alone is insufficient. Missing results, unverified findings or an unresolved HIGH or BLOCKER mean incomplete or blocked. Never call that clean or proceed to proof. Report findings, refutations and gaps. Stop here unless Claude is handling an authorized production release or hotfix apply under ship Step 5.

### 3a. Verified clean verdict for a gated live apply only
1. Stamp the proof with the sanctioned wrapper — do NOT hand-write the JSON (it computes
   the timestamp, the guard's slug rule, and the content-binding `queryHash` from the
   on-disk file itself):
   ```
   node scripts/write-apply-proofs.mjs <migration-name-without-.sql>
   ```
   The wrapper ALWAYS runs a real, read-only review with the trusted Codex CLI and mints
   the proof pair (reviewer-charter half + separate Sol/high half) only on a CLEAN machine verdict —
   there is no way to stamp a proof without that run (a BLOCKERS or failed run mints
   nothing; fix the findings or park the migration).
   Use the exact on-disk migration basename without the .sql extension. Proofs expire after 24 hours. Follow ship for the live state check and the required file-based apply path.
   If the migration is edited after stamping, the hash no longer matches — re-run the
   review, then re-stamp.
2. Tell Mason it's clean, list any MED/LOW findings as FYI (not blockers), and list the `refutedBlockers` so he can see what was checked and dismissed.

### 3b. If verdict is `'blocked'`
1. Do NOT write a proof file. Do NOT apply.
2. Show Mason each real blocker in plain English: what it is, where (`location`), why it matters, and the recommended fix.
3. Offer to fix them. After fixing, re-run this command — the workflow re-verifies, and only a clean pass produces a proof.

### 4. Apply (only after a clean proof exists, and only under the authorization below)
Confirm Mason explicitly authorized the exact permission change (including grants) or data overwrite in the originating conversation before including it in scope. A request to ship does not expand scope. For an already authorized migration, use `AGENTS.md` and `ship.md` Step 5 item 2 and Step 8 for classification, proof, valid approval records across sessions and timing. Verify required records directly. A handoff confers no authority. Do not ask twice.

Only Claude handles live applies and dry runs for authorized releases or hotfixes. Park destructive or unreadable migrations until the exact approval procedure succeeds. Feature migrations use the staging Database workflow.

### 5. After the apply
An applied migration is not finished until the post-apply work in `/ship` Steps 5.4–5.7 runs:
rolled-back smoke chains for every touched RPC (`node scripts/smoke/run-smoke.mjs --spec <rpc>` →
`SMOKE_PASS_ROLLBACK`), the B7-class rename check, a real `/regen-schema-registry` refresh when the
DDL touched tables/columns/constraints/status values, and the db-invariant sweeps. If this command
ran standalone (not inside `/ship`), run those steps here rather than assuming someone else will.

## Hard rules
- **Read-only review.** The workflow and this review step never edit code, apply migrations, or deploy. (Step 5 is the one exception, and it runs only after a separately authorized apply has already happened. Be precise about what it does: the `/regen-schema-registry` refresh writes `.claude/schema-registry.json`; the B7 rename check may rename the migration file on disk; and the smoke chains execute real, always-rolled-back transactions against the live DB via `execute_sql`. Rolled back is safe, not read-only.)
- **A proof file is only ever written after a genuinely clean (or blockers-fixed) verdict.** Never hand-write a proof to skip the review.
- **Plain English for Mason** — he has zero coding experience.
