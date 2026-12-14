## 2026-12-13 - RLS reviewer CHECK 11: database enforcement of protected business rules

The `rls-security-reviewer` agent gains CHECK 11. When a migration adds or changes a business rule about who may change a stored value, which values or transitions are allowed, or what change history must be kept, the reviewer judges the final database state for the release, not only the function that holds the rule. A rule inside a function can be skipped if a signed-in user can still write the column directly.

It reports HIGH only when evidence shows the database breaks the rule, accepts any working protection, and says "Needs orchestrator verification" naming the missing proof instead of guessing.

Smaller edits keep the rest of the file consistent: the trigger description covers grant, policy and business-rule changes; "the 10 checks" became "the checks defined above"; the apply recommendation now withholds apply for HIGH findings and open verification items; and the live-unchanged downgrade covers only findings inside a byte-identical function body, not the grants or policies around it.

Reference incident: PR #3656 (`quotes.salesman_id`). The Codex role file points at the same instructions, so it needed no change.
