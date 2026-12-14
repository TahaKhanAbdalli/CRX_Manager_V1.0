## 2026-12-10 - Sol clean proofs need a strict report format (#3337)

Three reports each found a different way a reply ending in `CODEX_PROOF_VERDICT: CLEAN` could still list a current BLOCKER or HIGH, so Mason approved replacing the free-form checks with one fixed format. A Sol run now mints a clean proof only when its whole reply is:

- first line `SOL_REVIEW_REPORT v1`;
- zero or more `FINDING MED: <file:line> - <summary>` or `FINDING LOW: <file:line> - <summary>` lines;
- `FOLLOW_UP <severity> [<tag>]: <file:line> - <summary>` lines, only where that review allows the tag: `[PRE-EXISTING]` for a normal whole-branch review; `[LIVE-UNCHANGED]`, `[SELF-ABORT]` and each `[KNOWN-ISSUE #<id>]` in `RELEASE_KNOWN_ISSUES` for a release review; none for the merge-collision check, the post-apply records check, or the migration reviewer charters;
- last line `CODEX_PROOF_VERDICT: CLEAN`.

Blank lines do not count. Any other line refuses the proof: prose, Markdown, indentation, a BLOCKER or HIGH `FINDING`, an unknown severity or tag, a second header or verdict line, or a case variant. Nothing falls back to the old free-form CLEAN. A genuine clean review in the wrong shape is refused and the wrapper says to rerun it.

Reserved control words (Terra on `93755c7d4c`): a `FINDING` or `FOLLOW_UP` summary may not contain the whole word `BLOCKER` or `HIGH` (any case, plural too, even inside Markdown or punctuation), and neither a summary nor a `file:line` may contain `CODEX_PROOF_VERDICT`, `SOL_REVIEW_REPORT`, `SOL_FINDING` or `SOL_FINDING_COUNT`. A row's severity lives only in its severity field, so a MED row cannot hide a current HIGH and no row can carry a second verdict. Longer words such as `highlighter` stay allowed, and the header and verdict lines are unchanged. The refusal names the line number only. Every prompt lists these reserved words and asks for each summary to be one sentence naming what triggers the problem and the wrong result.

Plain-ASCII grammar (Luna on `3877e70b5d`): the wrapper checks every nonblank line for printable ASCII and refuses trailing padding. A summary may use only ASCII letters, digits, spaces and `. , : ; ! ? ( ) ' " / - = + %`; Markdown, HTML and entity characters (`` [ ] _ * ` \ < > & # ~ ``) are outside this format. A `file:line` is a repo-relative path (no leading slash) of ASCII letters, digits and `/ . - _ % + @`; the prompt asks reviewers to write spaces or non-ASCII characters in file names as percent-encoded UTF-8 (`caf%C3%A9%20notes.md:3`) rather than lose a valid finding. The refusal still names the line number only.

A BLOCKERS reply keeps its free-form shape, its `SOL_FINDING` lines and its `SOL_FINDING_COUNT`, so Mason's skip path is unchanged; it never mints a clean proof. All four prompts (`buildCodexReviewPrompt`, `buildCollisionCheckPrompt`, `buildPostApplyCheckPrompt`, `buildReviewerCharterPrompt`) end with the same two-form block (`solReportFormatLines`), which sits with the shared parser (`parseSolCleanReport`) in the protected `scripts/write-codex-push-proof.mjs`. The clean summary prints the `FOLLOW_UP` lines. Luna's own format does not change.

Checks: `node scripts/write-codex-push-proof.test.mjs` and `node scripts/write-apply-proofs.test.mjs`.
