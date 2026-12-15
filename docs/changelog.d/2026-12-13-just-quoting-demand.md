## 2026-12-13 — Keep Just quoting out of Purchasing demand (#3577)

Inventory → Purchasing excludes price-only passes, including copies added after a partial order. A scheduled job counts its actual quantity once and uses any Firm or Maybe allowance for that product. With 4 gallons ordered and 6 left Firm, the buy plan counts 10. The Could add column is removed. Migration 20270429050000 changes the buying estimate without rewriting stored holds or invoice prices.
