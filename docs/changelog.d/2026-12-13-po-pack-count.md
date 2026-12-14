## 2026-12-13 - Distinguish package counts from order quantities

Added a supplier order line reader for the bulk import screen. It keeps package counts in product descriptions and rejects ambiguous quantity and price columns. This first step has no effect on saved orders. The screen will use the reader when the document and price checks are connected. Keep checking imported orders against the original until then. See #3781.
