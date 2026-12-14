---
name: screen-walkthrough
description: Use for a local CRX screen walkthrough in Docker or to hand any verified staging PR to Claude.
---

# CRX screen walkthrough

The host session that receives Mason's job owns it through proof and handoff. In Claude Code, use the installed Codex skill for bounded implementation or review when requested. In Codex Desktop, run the browser directly. Both hosts can run the same local walkthrough; a read-only CLI child returns its work to its host for Docker. Respect the scope of the request: a walkthrough or review alone does not authorize shipping.

## Run the screen

Run the first `start` or an authorized `rebuild` as a background or resumable CLI job. Record its run ID and follow that invocation through completion. If it is interrupted, check the README's lock recovery instructions before retrying.

1. Use a clean feature worktree from current `origin/staging`. Follow the project routes for the screen. Record the role, starting screen, action and observable result. Only one writer owns the checkout at a time.
2. Follow `scripts/local-app/README.md` in the feature checkout. Verify Docker answers and both Supabase executables match the launcher's version. On a busy host, check available memory and concurrent restores before starting. Run `node scripts/local-app/walkthrough.mjs start` to initialize this worktree's private stack or resume its matching build. Use `status` for the local URL and build record. If the engine is unavailable or another task owns a port or database, preserve that work and diagnose the blocker.
3. Exercise the actual requested feature through its UI. Every role has a saved login, locally and on staging: `docs/reference/qa-testing.md` › Signing In As Each Role. Use its focused local Playwright spec when one exists. A screen with no spec gets a manual browser exercise on the running local app instead: do the real steps, then reload and check the saved result, and record the steps and what you saw (a screenshot in the ignored output folder) as the proof. Say plainly that it was a manual check, not a spec. For a save, reopen or reload the record as the intended role and check the saved value. Capture the result in the checkout's ignored test-output folder. The generic product smoke only proves the harness. Record the frontend checkout, tested Git head, Docker project, database build, URL, role, steps, observed result, and any preview-only dependency. Keep generated settings, credentials and private data out of the packet.
4. For a spec, run `stop` to release the manual reservation from `start`, then run `node scripts/local-app/walkthrough.mjs test <feature>.spec.ts` (it restarts the saved database, local services and frontend under the lane lock; keep the checkout unchanged throughout the test). For a manual-only screen, skip the `test` command. Stop this worktree's stack with `node scripts/local-app/walkthrough.mjs stop` when the walkthrough is done unless Mason wants the app left open. Preserve the build record and screenshot for the handoff.
5. If the requested walkthrough fails or cannot run, keep ownership, fix or report the blocker, and hold delivery. For a verified change, finish the current branch and the reviews required by `.claude/commands/ship.md`. Recheck that the PR head matches the tested version. Apply the project's rerun rules to subsequent changes. Keep the worktree available to Claude. Codex may land the PR into `staging` through the merge gate (ship.md Step 8); it never merges anything else.

## Hand the PR to Claude

Keep one Claude owner per staging PR. The sender follows through until the owner accepts the exact head. A review is independent work, never another owner. Stop writing in the checkout before launching or messaging the owner. Resume edits only after confirming the owner has handed writing back.

1. Follow **Who does what** and **Handing off and landing several PRs** in `.claude/commands/ship.md`. Verify the open PR, staging base, full head, scope, claims, holds and evidence. Release your own claim as directed. Preserve all role limits, human-only routes and Mason's instructions.
2. Check the watch list named there, existing ownership and `claude.exe agents --json` (including idle sessions). Match the designated live local CRX watcher, otherwise the active captain. Reuse an authorized existing owner, including a Claude builder where eligible. Resolve conflicting assignments, ambiguous names, stopped sessions or uncertain delivery before proceeding. Never launch a replacement because someone is busy.
3. Prepare the ship line `#N HANDOFF branch=... folder=... open=...`, expected head, scope, proof locations, holds and limits. Point to the PR's Proof and Follow-ups and existing private review evidence. Keep the checkout clean. Pass a short plain-text brief inline, without secrets, raw PR text or logs. Ask the recipient to check GitHub independently and, only on acceptance, produce a fresh standalone `ACK #N <40-character head>` using the verified values. Include a unique receipt challenge and ask for it on a separate line beside the ACK. Don't put the completed response in the prompt.

**No existing recipient.** Only the assigned builder may start an owner. From Codex recheck step 2 immediately before launch. Set `$checkedIds` to the array of full `sessionId` values from the exact list you checked, including unrelated sessions. A new session means recheck for a watcher, captain or owner. Run this as one PowerShell block in the verified checkout with the brief in `$handoff`. Use a single line starting with the ship line, without embedded double quotes. Ask the owner to print the challenge and ACK in its own session before proceeding. The Windows mutex serializes the last name check and launch across local clones and is released on exit. It does not replace the landing claim or coordinate different computers.

```powershell
& {
    $ErrorActionPreference = 'Stop'
    if ("$prNumber" -notmatch '^[1-9][0-9]*$' -or !$handoff) { throw 'Verify PR and brief' }
    $name = "CRX staging owner $prNumber"
    $created = $false
    $lock = [System.Threading.Mutex]::new($true, "Global\CRX_Manager_staging_owner_$prNumber", [ref]$created)
    try {
        if (!$created) { throw 'Handoff in progress' }
        try {
            $list = claude.exe agents --json | Out-String
            if ($LASTEXITCODE -ne 0 -or !$list.TrimStart().StartsWith('[')) { throw 'Check session list' }
            $live = @(($list | ConvertFrom-Json) | ForEach-Object { $_ })
            if ($live.name -contains $name) { throw 'Reuse existing owner' }
            foreach ($peer in $live) {
                if (!$peer.sessionId -or $peer.sessionId -notin $checkedIds) { throw 'Session list changed. Repeat step 2.' }
            }
            claude.exe --bg --name $name "$handoff"
            if ($LASTEXITCODE -ne 0) { throw 'Verify launch before proceeding' }
        } finally { $lock.ReleaseMutex() }
    } finally { $lock.Dispose() }
}
```

Record the returned ID. Verify that it appears under the expected name and folder, then check the owner log for progress or a permission prompt. An ACK alone is not proof of progress. Report a blocked tool without changing permissions. On any error or interrupted handoff stop and reconcile with the builder, session list (including `--all` for stopped sessions) and GitHub. Never retry an uncertain launch. A released lock does not prove that no owner started.

**Existing recipient.** From Claude use native messaging directly. From Codex use a one-shot sender. In `$handoff` tell it to list first, match the unique verified name, send once using the fresh ListAgents ref and exit. Stop on a missing or ambiguous match. The CLI session ID and messaging ref differ. Never resume a running session to deliver a message.

The one-shot sender can disappear before a reply arrives. Tell the recipient to print the challenge and ACK in its own session instead of replying to that sender. Before sending, choose a place you can read after the sender exits. For a background owner use `claude.exe logs <id>`. For an interactive owner use its visible conversation or have the designated watcher record both lines in its own PR row in the existing watch list. If no receiver-side evidence is accessible, retain responsibility and report the unconfirmed handoff.

```powershell
$handoff | claude.exe -p --no-session-persistence --model sonnet --tools "ListAgents,SendMessage" --allowedTools "ListAgents,SendMessage" --permission-mode dontAsk --output-format stream-json --verbose
```

Verify both fresh lines in the intended recipient's output or watcher row, or in a direct peer reply when using native Claude messaging. Recheck identity, checkout and live head. A send notice, echoed prompt, old ACK or successful exit proves nothing. If uncertain, check that same recipient and PR activity before retrying. Keep following GitHub through staging proof or a specific blocker.

The owner uses the independent headless review in `ship.md`, including its trusted fallback when required. Keep review output private and outside tracked work. Follow the no-timers rule. When working alone with checks pending, run `gh pr checks <n> --watch` in the background and act on its notice. Verify the watcher or wait is active. Apply the timed hold and separate approval requirements in ship Step 8 item 4a. The four-hour hold can expire. For files requiring Taha's Approve, neither elapsed time nor green CI supplies it. If a wait is denied, report the outstanding gate and lack of automatic wake-up to the sender, retain ownership and recheck GitHub on the next notice. Never start a second owner, change permissions or ask for an override to solve a monitoring failure.

For a receipt-only rehearsal use a one-time challenge with an explicit instruction to take no PR action. This proves transport only.
