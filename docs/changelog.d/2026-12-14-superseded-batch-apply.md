## 2026-12-14 - A release migration that fails its live review goes live only with its fix, in one transaction

- New `node scripts/write-apply-proofs.mjs --superseded-batch <first> <last> --original <name> ...`: reviews every migration from the first failed one through its newest fix-forward as one ordered sequence and writes one `superseded-batch-proof-*.json` bound to that exact list and bytes.
- New `node scripts/apply-migration-file.mjs --batch <file> ... [--confirm]`: every member through the full apply gate, then one transaction that locks the migration ledger, refuses if anything moved or any member is already live, and records each member.
- The batch proof is read only by the batch door, only for the named originals, and only when the whole reviewed run is applied together; the MCP hook, a one-file apply and older gate copies never read it. Nothing about ordinary proofs, Sol, the landing gate or owner approvals changed.
- Why: v0.5.0 carried three staged migrations that failed their live review; CI forbids editing or deleting them, so there was no safe way to release (`ship.md` › Release-day applies).
