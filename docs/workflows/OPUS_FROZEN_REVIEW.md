# Optional Claude review from a trusted staging checkout

Use only when directed by `.claude/commands/claude-review.md` Step 2. Preserve its checkout checks, exact model and capture validation. This is only for separately requested reviews. It has no role in the required staging review pair.

Use a dedicated worktree in the lander's clone. Verify both worktrees share the same absolute Git common directory and the lander can read the saved output and per-run capture. Before generating either diff check for external diff settings and text converters applicable to the changed paths. Stop if any apply or if uncertain. The second diff must reproduce the wrapper's own invocation. All linked worktrees share the staging reference. If another session advances it during the run, discard the result and rerun on the refreshed staging revision.

**Trusted frozen-diff fallback.** When the trusted files differ or staging lacks the normal review scope, Claude coordinates a separate read-only Opus session. Codex hands this step to Claude. Use a dedicated checkout without external diff drivers or text converters. Verify that the checkout stays clean and pinned throughout, including after the review. Discard the result on any uncertainty. From a clean checkout of `origin/staging` (so the wrapper and guidance are the trusted ones, with the same local-guidance check), freeze the PR's whole diff as one commit whose parent is the merge base and whose files are the PR head's, prove the wrapper will see exactly the bytes of the PR diff (no diff driver or text conversion; it then decodes and trims them as for every scope), then review that commit, saving the binding, the exact command and the full terminal output in a new file in this clone's git folder. The binding is the PR diff's blob hash, which anyone can recompute from the head and merge base; the frozen commit itself is never needed again. The reviewer's checkout holds the staging versions of every file, so it sees the PR's changes only in the diff: afterwards the lander checks the candidate context, reading the PR head's version (`git show <head>:<path>`) of every file the changed behavior depends on, including unchanged dependencies, and confirming the conclusion holds, and notes that in the disposition details. Record `findings: trusted frozen-diff fallback: diff <blob>; <short summary>; details: <link>` in the private review record.

```powershell
$head = '<40-character PR head>'
git fetch origin refs/heads/staging:refs/remotes/origin/staging
if ($LASTEXITCODE -ne 0) { throw 'Could not refresh origin/staging' }
git fetch origin "refs/pull/<number>/head"
if ($LASTEXITCODE -ne 0 -or (git rev-parse FETCH_HEAD) -ne $head) { throw 'The PR head could not be fetched or has moved' }
$dirty = git status --porcelain
if ($LASTEXITCODE -ne 0 -or $dirty -or (git rev-parse HEAD) -ne (git rev-parse origin/staging)) { throw 'Use a clean checkout of origin/staging' }
$local = git ls-files --others --ignored --exclude-standard -- '*CLAUDE.local.md' .claude/settings.local.json
if ($LASTEXITCODE -ne 0 -or $local) { throw 'Use a fresh checkout without local Claude guidance or settings. Preserve existing files.' }
$base = git merge-base origin/staging $head
if ($LASTEXITCODE -ne 0 -or $base -notmatch '^[0-9a-f]{40}$') { throw 'No merge base' }
$frozen = git commit-tree "$head^{tree}" -p $base -m "Frozen whole PR diff of $head"
if ($LASTEXITCODE -ne 0 -or $frozen -notmatch '^[0-9a-f]{40}$') { throw 'Could not freeze the PR diff' }
$dir = New-Item -ItemType Directory (Join-Path $env:TEMP "opus-final-$([guid]::NewGuid().ToString('N'))")
git diff --no-ext-diff --no-textconv --binary $base $head "--output=$dir\exact.diff"
if ($LASTEXITCODE -ne 0) { throw 'Could not write the PR diff' }
git diff --binary $base $frozen "--output=$dir\as-run.diff"
if ($LASTEXITCODE -ne 0) { throw 'Could not write the diff as the wrapper sees it' }
$blob = git hash-object "$dir\exact.diff"
$asRun = git hash-object "$dir\as-run.diff"
if ((Get-Item "$dir\exact.diff").Length -eq 0 -or $blob -notmatch '^[0-9a-f]{40}$' -or $blob -ne $asRun) { throw 'The diffs are empty or differ (a diff driver or text conversion); stop' }
$saved = Join-Path (git rev-parse --git-common-dir) "opus-final-$head-$($dir.Name).txt"
$pinned = git rev-parse HEAD
$cmd = @('scripts/run-claude-review.mjs', '--scope', 'commit', '--commit', $frozen, '--model', 'claude-opus-5-5', '--effort', 'high', '--timeout-ms', '900000', '--reason', "Trusted frozen-diff fallback: whole PR diff of $head vs origin/staging. This checkout is origin/staging, so files on disk are the old versions: judge the changed code from the diff.")
# One encoding for the terminal and the saved file (UTF-8) on Windows PowerShell 5.1 and PowerShell 7.
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
"head $head`nmerge-base $base`ndiff $blob`ncommand: node $($cmd | ConvertTo-Json -Compress)" | Out-File -LiteralPath $saved -Encoding utf8 -ErrorAction Stop
node @cmd 2>&1 | ForEach-Object { $line = "$_"; $line; $line | Out-File -LiteralPath $saved -Append -Encoding utf8 -ErrorAction Stop }
$dirty = git status --porcelain
if ($LASTEXITCODE -ne 0 -or $dirty -or (git rev-parse HEAD) -ne $pinned -or (git rev-parse origin/staging) -ne $pinned) { throw 'The checkout changed during the review; discard the result' }
git fetch origin "refs/pull/<number>/head"
if ($LASTEXITCODE -ne 0 -or (git rev-parse FETCH_HEAD) -ne $head) { throw 'The PR head moved or could not be fetched after the review; discard the result' }
"post-run: clean, pinned at $pinned, PR head unchanged" | Out-File -LiteralPath $saved -Append -Encoding utf8 -ErrorAction Stop
```

Return to Step 2 for capture validation and the lander's settlement and recording requirements.
