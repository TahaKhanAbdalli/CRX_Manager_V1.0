# Stock-split sweep disposition

## Outcome and authority

The live security sweep should recognize the existing, verified authorization on `split_product_stock` without hiding a future change to that authorization. This addresses one of the five sweep findings investigated with #3324. It does not change stock, permissions, the function, its callers, migrations, or live data.

At source commit `65f734effd680583bc8a00d1f11c4ba583d55494`, the `ungated-secdef-mutators` predicate flags the operation because it searches for a short list of role-helper names. A read-only `pg_get_functiondef` check on 2026-12-10 against project `rhyzpcqhnizqbxphqdkr` confirmed that `split_product_stock` calls `_product_stock_split_actor` before any write and again after its locks. The helper requires `auth.uid()`, an active admin or Office profile, and the Products page for Office; a refusal aborts the transaction. The live `is_admin`, `is_office`, and `auth.uid` bodies were also read. The existing predicate and its protected fingerprint must not be changed.

## Boundaries and failure

Add one narrowly scoped, contract-bound entry to `scripts/db-invariant-sweeps/allowlist.json`: pin the exact function and materially relied-on helper contracts, including `auth.uid`, the actor helper and both role helpers. Those contracts include body, owner, settings, direct ACL and effective execution privileges for anon, authenticated and service_role. Missing, malformed or changed pins must leave the finding visible. The exception does not grant execution or change authorization. Other sweep findings remain visible; no blanket re-key or allowance is permitted. Profile role and page protection depend on table policies and triggers outside these function pins; the standing profile-role sweep passed, but a full profile-policy audit is not claimed. Refresh and review the identity pin if Supabase changes `auth.uid()`.

## Proof

- When the exact reviewed live function and helper contracts from project `rhyzpcqhnizqbxphqdkr` are present, the stock-split finding is classified as the reviewed helper-gated case; all other unreviewed findings remain.
- A regression test reads the real entry and requires exactly the function, actor helper, both role helpers and `auth.uid()` pins; deleting or changing any pin must fail the test, and altering any captured contract must leave the row visible. Run the existing contract-matcher tests as well.
- Add a dated note after the original 2026-06-10 baseline table, preserving its historical counts. Rerun the actual read-only sweep against the same project and inspect the individual stock-split result. Run the required Luna and, when classified as Sol-list, Sol reviews before pushing. The remaining four failing predicates stay tracked separately and still block the full sweep.

### Separate cost-exposure proof (2026-12-10)

The cost-exposure findings for the stock-split preview and writer remain open; the actor exception above does not resolve them. The live preview and writer bodies matched the original migration when checked read-only. In a disposable database, `node scripts/smoke/prove-product-stock-split-real-schema.mjs` and `node scripts/smoke/prove-product-stock-split-followups-real-schema.mjs` passed with an added check: changing only synthetic product costs did not change the Office target list, complete preview, preview hash, or stale-preview error detail, while the admin preview reflected the changed costs. The checks replayed 463 and 517 migrations respectively. They do not prove the full live dependency chain, API or log behavior, effective privileges, or every retry and permission-change race; do not add a cost-exposure exception on this proof alone.

## Open business decisions

None. This records an existing authorization rule; it does not alter who may split stock.
