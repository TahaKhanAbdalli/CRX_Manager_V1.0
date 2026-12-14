## 2026-12-11 - Searching a workflow run's log is no longer refused

`literalReadOnlySearch` in `.claude/hooks/read-only-search-lib.mjs` now accepts `gh run view <id> --log` (or `--log-failed`) as the first stage of a plain search, the same way it accepts a `Get-ChildItem` listing. Before, a search of a staging Database run's log whose pattern held the words `supabase db push` was refused as if it were that command. Only the run id, one log flag, and `--repo`/`-R`, `--job` or `--attempt` with plain values are allowed; any other `gh` command or flag, a redirect, a wildcard or a `;` chain gets every ordinary check as before.

Proof: the new tests in `read-only-search-lib.test.mjs` fail against the library on `origin/staging` and pass after the change; `bash-safety.test.mjs` (601 assertions) passes, including the exact refused command and a run-log search chained to `supabase db push`, which is still denied.
