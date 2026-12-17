## 2026-12-17 - Release gate: no second Sol review, and no false alarm on a search for "truncate" (tooling only)

- The live apply gate no longer asks for a Sol review of the release PR's own head (Mason, 17 Dec). Hotfixes still need one, and every other release check stays.
- A migration that only searches function text for the word "truncate" is no longer treated as one that empties a table. That false alarm on `20270429130000` would have refused the whole v0.5.0 batch apply.
