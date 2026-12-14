# db-invariant-sweeps (C1 control)

Standing, read-only **database-invariant sweeps** that run the "definitive predicates" against the
**live** Supabase catalog and fail if any one returns a violation that isn't justified in the
allowlist.

## Why this exists

Per `docs/audits/2026-06-10-error-prevention-review.md` (§2 RC1/RC2, §4 C1): **no deterministic gate
ever looks at the live database.** Every local SQL check (`validate-sql.sh`, the PreToolUse hooks) is
regex over *migration files* — but the finding classes that keep coming back from Codex
(anon/authenticated-executable SECURITY DEFINER mutators, forgeable `p_performed_by` authorization,
ungated-but-auth-bound mutators, stale overloads, missing `search_path`, status-literal latent breaks)
live in `pg_proc` / `proacl` / `pg_constraint` on the **live** catalog. EXECUTE grants are auto-issued
on `CREATE FUNCTION` and are invisible in migration files. Every sweep escape in the history was
findable by one catalog query — but that query only ever ran *after* Codex pushed back.

This runner makes those queries **standing executable gates** that run **before** the handoff.

## What it is

- `run-sweeps.mjs` — a zero-dependency Node runner. It **discovers** `predicates/*.sql` dynamically
  (other teams/agents can drop a new `.sql` file in and it's picked up automatically), runs each one
  read-only, subtracts `allowlist.json`, and exits non-zero on any unallowlisted violation.
- `predicates/*.sql` — one file per invariant class. Each returns **rows = violations** and must output
  a stable **`violation_key`** column (a routine identity like `fn_name(arg types)`).
- `allowlist.json` — per-predicate exemptions, each with a dated justification.
- `allowlist-match.mjs` — shared deterministic matcher and read-only contract query. Actor exceptions
  match the exact parameter and every reviewed function/dependency definition, owner, direct ACL and
  effective `anon`/`authenticated`/`service_role` EXECUTE surface. A missing or changed contract
  leaves the violation visible. Predicate detection SQL and its approved fingerprints are unchanged.

### Predicates shipped

| File | Class | Expectation |
|---|---|---|
| `anon-exec-secdef.sql` | (a) every anon-executable SECDEF | only the documented RLS-helper / trigger / sequence / self-gating-report set (allowlist) |
| `ungated-secdef-mutators.sql` | (b) authenticated SECDEF that mutates and references no auth.uid()/role helper | **zero** (the round-2 definitive predicate, standing) |
| `actor-forgery.sql` | (c) function/procedure actor-param role-check/COALESCE/MERGE/callable or operator forwarding before an executable, uncaught ACTOR_MISMATCH refusal | over-broad by design; allowlist semantic-safe |
| `actor-forgery-fin-audit.sql` | (i) function/procedure actor param referenced inside a `financial_audit_log` INSERT before an executable, uncaught ACTOR_MISMATCH refusal (blind-spot closer for (c)) | over-broad by design; allowlist verified attribution-only |
| `auth-bound-role-ungated.sql` | (d) auth.uid()-bound mutator with no role check (the `create_direct_order` W1 variant) | **zero** |
| `secdef-searchpath.sql` | (e) SECDEF missing `search_path` | **zero** (no allowlist case) |
| `overloads.sql` | (f) public proname with >1 signature | **zero** (no allowlist case) |
| `status-literals.sql` | (g) function writes a literal outside a column's CHECK set | **zero** (regex approximation — see file header for FP/FN modes) |
| `plpgsql-check.sql` | (h) 42703/42804/missing-relation static analysis | **ACTIVE** — extension installed 2026-06-10 (`20260610192229`); first scan: **30 errors / 11 live functions** (see `docs/audits/2026-06-10-error-prevention-execution-log.md` §4 — each needs its own /ship fix; treat that list as the baseline until fixed, do NOT allowlist) |
| `commission-admin-active.sql` | commission payment admin RLS uses the active-aware `is_admin()` helper | **zero** (missing or role-only policies are violations) |
| `returns-lifecycle-rpc-owned.sql` | return lifecycle fields, creation, and line mutations stay behind canonical RPCs/triggers | **zero** (catches direct `returns` INSERT policy/grant drift and direct `return_items` mutation policy/grant drift) |
| `save-field-actor-binding.sql` | exact reviewed `save_field(uuid,jsonb,jsonb,uuid,text)` actor-binding body | **zero** (missing signature or any body drift fails closed) |
| `product-name-vs-return-policy.sql` | a product whose **name** asserts it cannot be returned is classified `return_policy = 'no_return'` | **zero** (a business-**data** predicate — emits the product **id** only, never the name or SKU; see *Output containment* below) |
| `audit-log-completeness.sql` | a money-mutating SECDEF function that writes no audit or activity row, or `financial_audit_log:actor-contract` for a changed actor default, trigger, or rewrite rule | **zero**. Never allowlist the actor-contract row. |
| `cost-exposure-review.sql` | a signed-in-executable function that names a cost, profit or margin field (or turns a cost-bearing row into JSON), directly or through any helper it calls; the key fingerprints every reached function (identity, owner, settings, body) | **zero** after the allowlist (each reviewed key cites `docs/audits/2026-11-02-cost-margin-definer-function-audit.md`; a changed chain re-flags for review). The five functions `20261102200000` fixes carry their post-apply keys, so they show until that migration is applied |
| `dispatch-sync-nonqualifying-profile.sql` | an open job assigned to a profile that is not an active applicator, leaving a field with no dispatch row (so it never reaches the Dispatch Board) | **zero** in normal operation (measures a known trigger gap that is not yet fixed; emits ids only) |
| `office-only-pricing-secdef-gates.sql` | `compute_application_service_fee` and `get_program_completion` keep their in-body office-role gate, SECURITY DEFINER, and pinned `search_path` | **zero** |
| `profile-role-lock-insert-arm.sql` | the profile role-lock trigger covers INSERT as well as UPDATE (closes the delete-and-reinsert-as-admin path) | **zero** |
| `quote-price-lock-boundary.sql` | `_assert_quote_prices_as_sent` keeps its shape, reviewed body and four callers; `quote_price_changes` is browser read-only with RLS on and `save_quote` as its only writer; the browser cannot write `quotes.expires_at` | **zero** |
| `browser-table-maintenance.sql` | `anon` or `authenticated` can TRUNCATE, TRIGGER or MAINTAIN a public table or view by any route, or belongs to another role | **zero** once `20261123130000` is applied (before it, the 462 grants it removes all show) |
| `quote-versions-rpc-owned.sql` | `quote_versions` has no browser write path; only the owner-side RPC writes version snapshots | **zero** |
| `return-credit-intent-binding.sql` | the six return RPC entry points and the shared credit-reversal helper are the exact reviewed actor/intent wrappers | **zero** |
| `section9-po-ap-controls.sql` | PO on-order cache equals the open PO remainder; browsers cannot mutate vendors or vendor bills; active bills do not reference deleted vendors or draft/cancelled POs; the remediated AP RPCs keep their fail-closed controls | **zero** |
| `stock-matches-history.sql` | a product's stock (summed over its warehouse rows) differs from its signed movement history; `returned` is signed (KI-159) | **zero** |

The `fin-*.sql` predicates (money identities) are documented separately in
[`FIN-README.md`](FIN-README.md).

The actor-forgery predicates treat grouping, casts, field/subscript access, and
reverse operands as transparent around actor-bearing symbolic operators. They
strip SQL comments, ignore notice/string text, and stop only at a recognized
strict-actor `IF ... RAISE EXCEPTION 'ACTOR_MISMATCH'` statement. Any routine
containing an exception handler stays fail-closed because that handler may catch
the refusal. A helper, operator, or financial-audit write before a valid refusal
therefore remains a finding, while ordinary forwarding after a proven early,
uncaught refusal does not. That refusal must also be **unconditional**: every
`IF`/`LOOP`/`CASE` opened before it has to be closed before it, and the refusal
statement itself may open none, so a guard buried under `IF false THEN` no
longer ends the scan. The reader counts block keywords rather than parsing
PL/pgSQL, so a `CASE` *expression* ahead of the refusal reads as an unclosed
block and costs an extra finding — it cannot hide one.
A `v_actor := auth.uid()` binding is required before
a local-actor refusal, but the scanned prefix ends at the refusal's `IF`, not at
the binding, so intervening forwarding remains visible. Positional `$n` aliases
use full PL/pgSQL declaration order, including preceding `OUT` parameters. A
refusal is trusted only when the catalog proves the actor argument is
`pg_catalog.uuid` and any local identity binding is declared `uuid`; custom
types can overload equality. Before refusal analysis, a length-preserving lexer
masks comments and ordinary, escape, Unicode, and dollar-quoted data strings.
Backslash escapes are honoured only inside `E'...'`, and only when the `E` is
not word-adjacent — in every other string a trailing backslash is data, so
`'ends with \'` closes at its own quote. Getting that wrong did not fail closed:
the lexer swallowed the closing quote, ran to the next one, and masked the
executable statements in between, silently clearing the routine. That is the
`actor_backslash_guard_forward` / `actor_word_adjacent_escape_forward` pair in
`actor-forgery-predicates.test.mjs`; both fail against the pre-fix regex.
An unterminated string, an unterminated dollar quote, and nested-comment residue
do fail closed — the routine is emitted as a finding rather than skipped.

The `save_field` predicate also has a disposable mutation proof that deliberately installs unsafe,
late-guard, comment-only, and altered bodies and requires the predicate to fail closed. Run both
that guard-of-the-guard and the rollback behavior smoke with
`npm run proof:save-field-actor`.

## Output containment (the repo is public)

Reviewed role-wrapper exceptions can pin the wrapper, identity source, and authorization dependencies through `reviewed_contracts`, just like actor exceptions. Actor exceptions additionally require the exact `suspect_param`; role predicates do not emit that field. Missing or changed contracts never clear either kind of reviewed exception. The five-argument order-edit wrapper was rechecked against live definitions on 2026-10-29 after its concurrency migration changed the signature.

`CRX_Manager_V1.0` is a **public** GitHub repository. Predicates split into two groups by what their
output contains, and the difference decides where that output may be pasted:

- **Catalog predicates** read `pg_proc` / `pg_policy` / `pg_constraint` and emit function and policy
  identities. Their output is safe to paste into a tracked file, an issue, or a PR comment.
- **Business-data predicates** read customer, invoice, quote, commission, and product rows. Several
  of them deliberately emit human-readable business detail so a finding is actionable — for example
  `fin-commission-split-sum.sql` emits a customer `farm_name` and the raw `commission_split` JSON,
  and `fin-invoice-balance-identity.sql` emits customer ids, invoice numbers, and cent amounts. That
  is correct for triage and **wrong for anywhere public**. Today the business-data predicates are
  `fin-allocations-bounded`, `fin-ar-statement-balance`, `fin-commission-split-sum`,
  `fin-invoice-balance-identity`, `fin-money-whole-cents` (order numbers and amounts),
  `fin-po-receipt-identity` (PO numbers, product names, and quantities), `fin-prepay-balance`,
  `fin-quote-override-survival`, `fin-vendor-bill-balance-identity` (bill numbers and cent
  amounts), `product-name-vs-return-policy`, and `stock-matches-history` (product names and
  quantities). `dispatch-sync-nonqualifying-profile` and
  `section9-po-ap-controls` also read business rows but emit only opaque ids.

**Never paste raw business-data sweep output into a tracked file, a commit message, an issue, or a
PR comment.** Read it in the session, act on it, and record only the `violation_key` — and only when
that key is an opaque id. `product-name-vs-return-policy` is written so its key always is one: it
projects the product id and never the name or SKU, enforced by a test that audits the projected
expressions themselves (`src/__tests__/predicate-product-name-vs-return-policy.test.ts`). The other
business-data predicates carry no such guard, so treat their whole output as private.

## When it runs

1. **Post-apply in `/ship`** — right after a reviewed migration is applied live, before the commit.
2. **Before EVERY Codex handoff** — so round 1 starts from a clean live catalog instead of Codex
   rediscovering a deterministic class.
3. **Weekly** — drift check against accumulated live state.

## How to run it

Two modes, auto-selected:

- **Claude mode (default / practical).** With no `SUPABASE_DB_URL`+`psql`, the runner prints each
  predicate's SQL inside a bannered block. The practical caller is **Claude Code via the Supabase MCP**:
  run each wrapped SELECT read-only with `mcp__…__execute_sql` (project `rhyzpcqhnizqbxphqdkr`). Each
  returns a `sweep_result` packet containing `predicate`, `rows`, and `function_contracts` from one
  database statement/snapshot. Capture those packets as a private local JSON array and run
  `node scripts/db-invariant-sweeps/run-sweeps.mjs --adjudicate <captured.json>` over the FULL
  predicate set. **`--only <names>` is diagnostic-only.** It excludes predicates, so a filtered
  adjudication cannot prove every invariant class is clean and is NOT valid evidence for the
  migration, ship, or review gates — an unselected predicate could be holding an unallowlisted
  violation. Iterate with it, then re-run unfiltered for gate evidence.
  Missing/duplicate/unknown packets are errors, and so is a packet that omits either `rows` or
  `function_contracts` — one statement emits both, so an absent key means the wrong or an older
  query, not an empty catalog. Do **not** compare keys alone: the same parameter/contract matcher
  runs in MCP adjudication and linked-psql execution, and every exception is bound to the predicate
  it was reviewed under as well as to its key. Captured JSON is not proof of freshness: actual
  read-only execution must still occur in the current session.
  An `execute_sql` result of `{"status":"declined"}` with no prompt comes from the Supabase MCP
  server, not a repo hook: its destructive-SQL heuristic flagged the text and asked for a
  confirmation this app cannot show. `mcp-destructive-sql.test.mjs` runs a port of that heuristic
  over every printed query, so a predicate that would be declined fails the guard suite instead.

  Send each wrapped query **exactly as printed**. The live-data guard
  (`.claude/hooks/live-testdata-lib.mjs`) allows it only by rebuilding the runner's envelope from a
  fingerprinted predicate, that predicate's own name, and plain `public.`/`auth.` function-key
  literals, and comparing byte for byte. Line endings may differ; any other edit, or extra text
  before or after the query, sends it through the ordinary classifier, which refuses these queries.
  The envelope (`renderSweepQuery`, `functionContractSql`) is defined in the guard, and
  `allowlist-match.mjs` imports it, so the runner and the guard cannot disagree about its shape.

  ```
  node scripts/db-invariant-sweeps/run-sweeps.mjs
  ```

- **Live script (preferred on Mason's PC).** `npm run db-sweeps:live` runs
  `run-live.mjs`: it takes the wrapped queries from this runner's print, refuses any that fails
  `isKnownSweepQuery`, POSTs each to the Management API with `read_only: true`, saves every
  `sweep_result` untouched to a git-ignored capture under `.claude/`, then runs `--adjudicate` over it. The token is read in memory from Windows Credential
  Manager and never printed or saved. Any HTTP error or missing packet stops it.

- **psql / CI mode.** If `SUPABASE_DB_URL` is set and `psql` is on PATH, the runner executes each
  predicate itself and exits non-zero on any unallowlisted violation.

  ```
  SUPABASE_DB_URL='postgresql://…' node scripts/db-invariant-sweeps/run-sweeps.mjs
  SUPABASE_DB_URL='postgresql://…' node scripts/db-invariant-sweeps/run-sweeps.mjs --json
  ```

Other modes:

```
node scripts/db-invariant-sweeps/run-sweeps.mjs --list                 # predicates + allowlist counts
node scripts/db-invariant-sweeps/run-sweeps.mjs --explain <predicate>  # header + SQL + allowlist entries
```

> **Read-only, always.** Predicates are `SELECT`-only and the runner refuses to execute a file that
> contains a write/DDL statement (defense-in-depth). NEVER run DDL/DML against the live DB from here.

## How to add a predicate

1. Drop a new `predicates/<class>.sql` file. It is discovered automatically — no runner edit needed.
2. Start with a `--` header comment block that names: the invariant, **which historical findings it
   would have caught** (cite ids/dates from `docs/audits/2026-06-10-error-prevention-review.md`), the
   expectation (zero rows / allowlist), and any approximation/false-positive modes.
3. The query MUST be read-only and MUST output a `violation_key` column (a stable identity — function
   identity strings are the convention so the allowlist key survives across runs).
4. Run `--explain <class>` to eyeball it.
5. Authorise its fingerprint, or the live-data guard will refuse to run it. The guard recognises
   predicates by the sha256 of their text after normalising line endings, a leading UTF-8 BOM and
   trailing whitespace (any other change, including case or internal spacing, is a new fingerprint),
   from a list kept inside `.claude/hooks/live-testdata-lib.mjs`. Each fingerprint is listed with its
   file name, and a wrapped sweep query is accepted only under that name. Name the file with letters,
   digits, `.`, `_` and `-` only: the name is written into the guard, so the generator refuses
   anything else.
   Run `node scripts/db-invariant-sweeps/write-predicate-fingerprints.mjs`; it **never changes the
   guard itself**. Exit 0 means the list is already current. Exit 1 with a printed block is the
   expected result after adding or editing a predicate: review the SQL, then replace the guard's
   marked block (BEGIN line through END line) with the printed one using an ordinary edit to that
   hook file (an approval-gated edit). If you added or removed a file, also update the pinned
   predicate count in `predicate-fingerprints.test.mjs`. Then run
   `node scripts/db-invariant-sweeps/predicate-fingerprints.test.mjs` and confirm it passes. Editing
   an existing predicate needs the same step whenever the generator reports the list out of date;
   an edit that only touches line endings or trailing whitespace does not.
6. Run it live via MCP. Seed `allowlist.json` for anything it legitimately flags today (with a
   justification), and **report — do not allowlist — any real hole.**

## Allowlist discipline (non-negotiable)

`allowlist.json` is `{ "entries": [ { predicate, violation_key, justification, dated } ] }`.

- Every entry needs a **dated** justification that **cites the live `pg_get_functiondef` semantics**
  proving the flag is not a real hole (e.g. "self-gates on auth.uid()", "trigger fn — anon EXECUTE
  inert", "attribution-only param, authorizes off auth.uid() — allocate_payment precedent").
- **NEVER allowlist a genuine escalation or data leak.** If a predicate flags a function with no real
  gate, fix it (a `CREATE OR REPLACE` migration through the review gate, or a `REVOKE`) or report it as
  a finding. Allowlisting a real hole defeats the entire control.
- **Re-verify** an entry whenever the underlying function is next edited — a body change can turn a
  safe disposition into a live hole while the allowlist still says "safe."
- Actor exceptions additionally require `suspect_param` and `reviewed_contracts`, a map of exact
  schema-qualified function identities to database-side contract digests. Include the public function,
  `auth.uid()`, and every private/role helper materially relied on in the semantic review. Identity-only
  actor exceptions are refused, even if an old entry remains. Never refresh pins merely to make a gate
  green: inspect and independently review the changed function/dependency first. Remove stale unused
  exceptions instead of preserving a future suppression path.
- Run `node scripts/db-invariant-sweeps/allowlist-match.test.mjs` for parameter/contract fail-closed
  checks and the actual captured-result CLI. It is registered in `test:correction-guards` on Linux and
  Windows. This is an allowance-narrowing change, not a reopening of capped detector/lexer hardening.
- Run `npm run proof:actor-allowlist` for networkless disposable PostgreSQL proof using the real
  detector, contract SELECT and matcher. Public actor-check removal and private-helper-only drift
  must actually allow forged attribution in the disposable mutant and remain unallowlisted. New
  direct/inherited EXECUTE permission, owner, identity-source and missing-dependency drift must
  also fail closed. The command also verifies audit actor configuration drift in a separate
  disposable database. No live schema/data or detector predicate is changed by this proof.
- **Re-keying after a shared-helper change** (`cost-exposure-review` keys hash every reached helper):
  first re-read the changed chain live, then save the sweep output and re-key from it:
  `npm run db-sweeps:live > sweep-output.txt`, then
  `node scripts/db-invariant-sweeps/rekey-allowlist.mjs sweep-output.txt --note "Re-read live <date> after <migration> (PR #<n>, ledger <version>): ..."`
  (`--predicate` defaults to `cost-exposure-review`). It swaps each key and appends the note, and
  refuses, writing nothing, on an undated note or any violation that is not exactly one existing
  same-signature entry; a new function still needs a review. Test: `rekey-allowlist.test.mjs`.
- The allowlist is itself a Codex artifact: hand Codex the allowlist **diff** to attack (per §5 of the
  review) — adjudicating exemptions is exactly what a second model is good at.

## Seeded state (2026-06-10, first live validation)

| Predicate | Flagged live | Allowlisted | Real findings |
|---|---|---|---|
| anon-exec-secdef | 53 | 53 | 0 |
| ungated-secdef-mutators | 2 | 2 | 0 |
| actor-forgery | 4 | 4 | 0 |
| auth-bound-role-ungated | 1 | 0 | **1 → CLOSED 2026-06-11** (`generate_rup_sales_records`, revoked — see below) |
| secdef-searchpath | 0 | 0 | 0 |
| overloads | 0 | 0 | 0 |
| status-literals | 0 | 0 | 0 |
| plpgsql-check | 30 errors / 11 functions (2026-06-10 first scan) | 0 | 30 — baseline queue in the execution log §4, fix via /ship, never allowlist |

On 2026-12-10, the reviewed stock-split helper-gated case adds one contract-bound `ungated-secdef-mutators` exception. Its five pinned contracts must continue to match; the table above remains the original 2026-06-10 baseline. See [the disposition contract](../../docs/plans/2026-12-10-stock-split-sweep-CONTRACT.md).

**RESOLVED 2026-06-11 — was an open `auth-bound-role-ungated` finding:** `generate_rup_sales_records(p_invoice_id uuid,
p_idempotency_key text)` is an `authenticated`-EXECUTE-able SECDEF that inserts `rup_sales_records`,
binds `auth.uid()` for `created_by`, but has **no role gate**. Its only legitimate caller is
`post_invoice` (which is itself gated), and there is **no UI/Edge callsite** (grep: only test files
reference it). Recommended fix: `REVOKE EXECUTE ON FUNCTION generate_rup_sales_records(...) FROM
authenticated, anon, PUBLIC; GRANT … TO service_role;` (server-internal helper) — through the
migration review gate. Low severity (insert-only, idempotent NOT-EXISTS guard, no data exfiltration,
no money/privilege impact) but it is exactly the W1 structural class predicate (d) exists to catch, so
it is reported, not allowlisted. **Update — CLOSED live 2026-06-11 by migration
`20260611001248_revoke_generate_rup_sales_records`: `REVOKE EXECUTE … FROM authenticated, anon, PUBLIC`
applied, so live grants are now `service_role`/`postgres` only and the `auth-bound-role-ungated` sweep
returns 0 unallowlisted rows (re-confirmed by the 2026-06-17 sections 2-15 gauntlet, LOW-3).**

## Update 2026-06-17 — `actor-forgery-fin-audit` added; link/unlink un-allowlisted

The Live Foundation Gauntlet **Section 1** found `link_blend_ticket_to_order` /
`unlink_blend_ticket_from_order` forging the audit actor: they wrote a caller-supplied `p_performed_by`
into `financial_audit_log.actor_user_id` (+ `activity_feed.performed_by`, + the `actor_role` lookup)
with no `ACTOR_MISMATCH` guard. They had been **allowlisted** under `actor-forgery` as "attribution-only"
since 2026-06-10, which is exactly what suppressed the catch. Fixed live (migration `20260617171500`,
canonical strict-actor block) and the two stale allowlist entries **removed**, so `actor-forgery` now
actively guards them again — a revert that drops `ACTOR_MISMATCH` re-flags them (the regression fixtures
the Section 1 report asked for).

New predicate **`actor-forgery-fin-audit`** closes the blind spot predicate (c) had for *attribution-only*
writes into the immutable money ledger: predicate (c) only fires when the param sits near a `role`
derivation or `COALESCE`, so a raw `…actor_user_id, … VALUES (…, p_performed_by, …)` with no `role` word
nearby slips it. This predicate keys on the `financial_audit_log` sink itself.

Live seed 2026-06-17 — **1 flagged / 1 allowlisted / 0 real:** `create_invoice_from_delivery` (forges the
role LABEL only, not the actor identity; authorization is off `auth.uid()` and independently cleared by
predicates (b)/(d)). Allowlisted as a **hardening candidate** — the clean end-state is to apply the same
strict-actor block to it (bundle with the Section-6 gauntlet finding that it declares-but-doesn't-use the
idempotency helper), then remove the allowlist entry.
