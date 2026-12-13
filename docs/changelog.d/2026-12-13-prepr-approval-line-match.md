## 2026-12-13 - Match the pre-PR Sol approval line as plain text

- `scripts/write-codex-push-proof.mjs` now finds Mason's `**Sol rerun approved by Mason:** yes` line by comparing whole lines as text instead of building a pattern from it. This clears the last CodeQL "incomplete string escaping" finding on the release. The match is unchanged: exact case, nothing else on the line, LF or CRLF line ends. New tests check the old pattern and the new comparison give the same answer.
