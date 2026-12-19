## 2026-12-14 — Optional printed precision

The comparison migration requires a matching strength only when an admin records printed precision. Existing imports can continue to omit the precision field. The constraint now tests the result of the strength comparison explicitly so the smoke check recognizes the field as optional.
