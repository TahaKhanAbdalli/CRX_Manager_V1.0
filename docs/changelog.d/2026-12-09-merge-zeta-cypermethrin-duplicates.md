## 2026-12-09 - Ingredients: merge the three duplicate Zeta-Cypermethrin records (#2515)

- Migration `20270422120000_merge_zeta_cypermethrin_duplicates.sql` (data only; not yet applied live): once applied, Hero and Gen Mustang Maxx point at the same Zeta-Cypermethrin ingredient record as Mustang Maxx (`adbebef3`); the two emptied records are then retired, not deleted. Live had three records with no CAS, so the resistance-group loads, which match by name only when exactly one active record has that name, skipped Zeta-Cypermethrin.
- How: as Mason (who approves the merge), through the same reviewed functions the admin screens use: the same-name swap (`correct_parent_chemistry`) and `retire_active_ingredient`. Strength, unit, basis, source and note carry over unchanged; the old product rows stay as history; one `corrected` chemistry event per product and one `retired` ingredient event per record.
- Safe: refuses whole unless live is exactly as reviewed on 2026-12-09; all or nothing; a second run writes nothing; staging and fresh databases skip.
- Proof: `node scripts/smoke/prove-zeta-cypermethrin-merge-real-schema.mjs` (`ZETA_MERGE_PROOF_PASS`, local Docker). Contract: `docs/plans/2026-12-09-zeta-cypermethrin-merge-CONTRACT.md`.
- Not yet: applied live (needs Mason's yes); the kept record's CAS and IRAC 3A group; the D747 duplicate pair.
