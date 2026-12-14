## 2026-12-10 - Job cost uses the full catalog rate

Job saves use the product's recorded stock unit and round internal cost once per chemical line after multiplying by quantity. If the catalog cost cannot be converted to the line's unit, the save stops and asks for a supported unit or an admin-entered line cost. When an admin moves a Customer line to another supplier and the catalog has no cost, the editor asks for a cost instead of filling zero. Customer pricing is unchanged. (#3330)

The editor keeps an entered rate with its own line and keeps an automatic calculation active when the admin chooses a supplier.
