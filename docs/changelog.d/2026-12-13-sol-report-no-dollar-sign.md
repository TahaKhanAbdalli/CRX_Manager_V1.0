## 2026-12-13 - Sol's clean-report instructions now say to write money without a dollar sign

- The final review's strict clean report already allowed no `$` in a finding, but its instructions never said so. On PR 3592 Sol wrote "$20 line", the report was refused, and the clean review had to be rerun.
- The instructions now list `$` among the forbidden characters and say to write money in words ("20 dollars"). The report check itself is unchanged and still refuses a dollar sign.
- Tests: a finding with "$20" is refused, and the instructions must carry the new line.
