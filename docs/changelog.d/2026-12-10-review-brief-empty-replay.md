## 2026-12-10 - Luna and Sol check that data migrations still replay on an empty database

The shared review brief (`REVIEW_FAILURE_CLASS_LINES` in `scripts/write-codex-push-proof.mjs`, read by both Luna and Sol) now names a data migration that raises when its expected live rows are missing. That breaks every full-replay proof harness. On PR #3382, Luna (twice) and Sol missed this, and only the optional Codex GitHub App caught it (Mason, 2026-12-10 retro).
