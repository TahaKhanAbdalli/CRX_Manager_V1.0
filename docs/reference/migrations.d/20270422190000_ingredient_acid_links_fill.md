**APPLIED LIVE 2026-12-14 09:00:03 UTC (3:00 AM Central)**, ledger version `20261214090003` carrying name `20270422190000_ingredient_acid_links_fill` (release v0.4.0, #3453, row 9 of 33; read-back 2026-12-14: 33 ledger rows, names equal the release files in stamp order). No PR yet: `20270422190000_ingredient_acid_links_fill.sql` (SQL sha256: `447a794e36d8bffbdbe28f67f890432e1999ce52b651c1112b41857fdced7345`). Data only: links the 31 salt and ester ingredient forms to their acid with the acid share, creates 16 acid records, flags 5 existing ones as acids, and renames the glufosinate-ammonium record (Mason, 2026-12-09, CMP2-9). No product ingredient row changes.

Stamped after `20270422120000_merge_zeta_cypermethrin_duplicates.sql` (no shared rows). Pre-apply read-only checks (2026-12-09, live):
- 30/30 form CAS found once;
- the CAS-less form found once by name;
- no new acid CAS or name taken;
- 0 retired ingredients;
- 0 acid-equivalent rows;
- no duplicate active names among the forms;
- approver is an active admin.

Proof: `node scripts/smoke/prove-ingredient-acid-links-fill-real-schema.mjs` → `INGREDIENT_ACID_LINKS_FILL_PROOF_PASS`.
