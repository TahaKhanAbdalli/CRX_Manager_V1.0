## 2026-12-09 - Supplier quote price-jump warning compares exact package sizes

Supplier Pricing's "Check this price" warning (more than 40% above or below the current approved price, never blocking) now compares the new quote with the approved one using both package sizes exactly when both quotes are in the same unit, so a few-cents-per-unit quote in a different package size is neither missed nor flagged wrongly. When the two package prices are what show the swing, the warning names each with its own size. Migration `20270422130000_supplier_evidence_package_quantity.sql`. (#2561)
