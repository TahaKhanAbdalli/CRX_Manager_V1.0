## 2026-12-14 — Standardize the sign-in error for starting and completing jobs

Start and Complete return the same recognizable error when the supplied user is missing or differs from the signed-in user. The existing message remains after the code for offline compatibility. Who can act, what gets filed and how retries work stay the same.

The field job test checks signed-in activity, filed notes, refused writes and queued completions. Offline Start remains unsupported. Only the disposable local runner tests invoice creation. Local source comparisons verified both function bodies and grants. The database rollback test still needs a local PostgreSQL run.
