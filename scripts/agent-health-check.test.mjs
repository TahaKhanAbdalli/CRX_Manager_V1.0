#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { normalizeEol } from "./normalize-eol.mjs";
// Every `git` and guard child process below MUST get this scrubbed environment.
// A git hook exports the repository-local GIT_* variables (GIT_DIR, GIT_INDEX_FILE,
// GIT_CONFIG_*, ...) pointing at the REAL repository, and GIT_DIR outranks both cwd
// and `-C <dir>`. Unscrubbed, this file's fixture setup lands on C:/CRX_Manager
// itself: `git init` marks the shared checkout core.bare=true (breaking every linked
// worktree with "must be run in a work tree"), `git config core.hooksPath` writes the
// real repo so the fixture read below returns FAIL instead of PASS, and the
// installRepo block's `git config user.email/user.name` silently overwrites the
// repository's commit identity. It passes standalone AND in CI because neither sets
// GIT_DIR — only the pre-commit path is destructive, so a green CI proves nothing here.
// Reproduce with: GIT_DIR=$(git rev-parse --absolute-git-dir) node <this file>
// (a relative GIT_DIR=.git re-resolves against the child's cwd and falsely passes).
import { scratchHookEnvironment } from "../.claude/hooks/git-test-env.mjs";

import {
  checkClaudeAuth,
  checkCodexAuth,
  checkBranchStaleness,
  checkBranchBases,
  checkReviewerPaths,
  REQUIRED_REVIEWERS,
  checkCodexHookPortability,
  checkCodexRuntimeHooks,
  checkFilesPresent,
  checkGitHooksInstalled,
  HAND_OFF_HOOKS,
  hookHandOff,
  compareCodexHooks,
  compareSyncedFiles,
  checkCodexCli,
  probeCodexHooks,
  resolveTrustedCodexBinary,
  summarizeChecks,
} from "./agent-health-check.mjs";
import { localCodexExecutable } from "./lib/local-codex.mjs";
import { clearWorktreeOverride } from "./install-git-hooks.mjs";
import { gitLocalEnvironmentNames } from "../.claude/hooks/git-test-env.mjs";
import { tempDir } from "./lib/test-temp-dir.mjs";

// Git exports GIT_DIR (and friends) to hook child processes. This file builds
// throwaway repositories and calls checkGitHooksInstalled() IN-PROCESS, so an
// inherited GIT_DIR makes both halves target the real repository instead of the
// fixture: the fixture's `git config core.hooksPath` writes there, and
// agent-health-check.mjs reads core.hooksPath from there. Standalone runs and CI
// have no GIT_DIR and pass; the bug exists only on the git-hook path, which CI
// does not exercise. Scope, precisely: main's own .husky/pre-commit does NOT run
// this test, so it never blocked commits here. It blocked worktrees whose
// core.hooksPath pointed at the abandoned PR #432 Codex checkout, whose older
// pre-commit runs `npm run test:agent-workflows` unconditionally; those runs
// failed at the first PASS assertion. It also leaves the real repo marked
// core.bare=true. Scrub before the first call rather than passing
// `env` per child, because the in-process reader has no child to scrub.
// See KNOWN_ISSUES and .claude/hooks/git-test-env.mjs (7 other test files use
// scratchHookEnvironment() for the spawned-child form of this same bug).
for (const name of gitLocalEnvironmentNames()) delete process.env[name];
for (const name of Object.keys(process.env)) {
  if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(name)) delete process.env[name];
}

const root = tempDir("crx-agent-health-");

try {
  for (const dir of [
    ".claude/commands",
    ".claude/skills/claude-review",
    ".agents/skills/claude-review",
    ".codex",
  ]) {
    mkdirSync(path.join(root, dir), { recursive: true });
  }

  writeFileSync(path.join(root, ".claude/commands/claude-review.md"), "review command");
  writeFileSync(path.join(root, ".claude/skills/claude-review/SKILL.md"), "same");
  writeFileSync(path.join(root, ".agents/skills/claude-review/SKILL.md"), "same");

  const present = checkFilesPresent(root, [
    ".claude/commands/claude-review.md",
    ".claude/skills/claude-review/SKILL.md",
    ".agents/skills/claude-review/SKILL.md",
  ]);
  assert.equal(present.every((check) => check.status === "PASS"), true);

  const synced = compareSyncedFiles(root, [
    [".claude/skills/claude-review/SKILL.md", ".agents/skills/claude-review/SKILL.md"],
  ]);
  assert.equal(synced[0].status, "PASS");

  // A CRLF-vs-LF difference is NOT drift. sync-agent-workflows.mjs has normalized line
  // endings before comparing since 2026-07-16; this check still compared raw bytes, so
  // one commit could FAIL here while the generator reported everything in sync. Both
  // now share scripts/normalize-eol.mjs.
  const syncedPair = [".claude/skills/claude-review/SKILL.md", ".agents/skills/claude-review/SKILL.md"];
  writeFileSync(path.join(root, syncedPair[0]), "line one\r\nline two\r\n");
  writeFileSync(path.join(root, syncedPair[1]), "line one\nline two\n");
  assert.equal(compareSyncedFiles(root, [syncedPair])[0].status, "PASS");

  // ...but a real content difference must still FAIL, EOL style notwithstanding.
  writeFileSync(path.join(root, syncedPair[1]), "line one\nline two CHANGED\n");
  assert.equal(compareSyncedFiles(root, [syncedPair])[0].status, "FAIL");

  writeFileSync(path.join(root, syncedPair[0]), "same");
  writeFileSync(path.join(root, syncedPair[1]), "same");

  // The shared normalizer is deliberately narrow, and that narrowness is the
  // safety argument: it can only turn a real difference into a false alarm,
  // never a real difference into a false pass.
  assert.equal(normalizeEol("a\r\nb"), "a\nb");
  assert.equal(normalizeEol("a\rb"), "a\rb", "a lone CR is left alone, so it still reads as drift");
  assert.throws(() => normalizeEol(undefined), TypeError, "non-string input must throw, not coerce");

  // HARD guard on the single definition. Both mirror comparisons must import
  // normalizeEol from the one module: a local copy in either script is exactly
  // how the two checks diverged between 2026-07-16 and 2026-08-19, and nothing
  // else in this suite would notice it happening again.
  const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
  for (const caller of ["agent-health-check.mjs", "sync-agent-workflows.mjs"]) {
    const source = readFileSync(path.join(scriptsDir, caller), "utf8");
    assert.match(
      source,
      /import \{ normalizeEol \} from "\.\/normalize-eol\.mjs";/,
      `${caller} must import the shared normalizeEol`,
    );
    assert.equal(
      /(?:const|let|function)\s+normalizeEol\b/.test(source),
      false,
      `${caller} must not define its own normalizeEol`,
    );
  }

  const staleHooks = {
    hooks: {
      SessionStart: [
        {
          hooks: [
            {
              type: "command",
              command: "node C:\\CRX_Manager\\.codex\\hooks\\copied-hook.mjs",
            },
          ],
        },
      ],
    },
  };
  const freshHooks = {
    hooks: {
      PreToolUse: [
        {
          hooks: [
            {
              type: "command",
              command: "node \"$(git rev-parse --show-toplevel)/.codex/hooks/codex-hook-adapter.mjs\" \".claude/hooks/sql-safety.mjs\"",
              commandWindows: "powershell -Command shared-hook",
            },
            {
              type: "command",
              command: "node \"$(git rev-parse --show-toplevel)/.codex/hooks/production-action-guard.mjs\"",
              commandWindows: "powershell -Command production-action-guard.mjs",
            },
            {
              type: "command",
              command: "node \"$(git rev-parse --show-toplevel)/.codex/hooks/codex-hook-adapter.mjs\" \".claude/hooks/review-proof-guard.mjs\"",
              commandWindows: "powershell -Command review-proof-guard.mjs",
            },
          ],
        },
      ],
    },
  };

  assert.equal(checkCodexHookPortability(staleHooks).status, "FAIL");
  assert.equal(checkCodexHookPortability(freshHooks).status, "PASS");
  assert.equal(checkBranchStaleness(() => "0 2").status, "PASS");
  assert.equal(checkBranchStaleness(() => "3 1").status, "WARN");
  assert.equal(checkBranchStaleness(() => "bad output").status, "WARN");
  const branchChecks = (branch, staging) => checkBranchBases(args => {
    if (args[0] === "branch") return branch;
    if (args.at(-1) === "origin/main...HEAD") return "0 241";
    assert.equal(args.at(-1), "origin/staging...HEAD");
    if (!staging) throw new Error("missing ref");
    return staging;
  });
  assert.deepEqual(branchChecks("staging", "13 0").map(c => c.status), ["PASS", "WARN"]);
  assert.match(branchChecks("codex/feature", "3 1")[1].note, /3 commit.*behind origin\/staging; 1 ahead/);
  assert.equal(branchChecks("codex/feature", "0 2")[1].status, "PASS");
  assert.match(branchChecks("codex/feature")[1].note, /could not compare origin\/staging/);
  assert.equal(branchChecks("")[1].status, "WARN");
  for (const branch of ["hotfix/fix", "release/next", "main"]) {
    assert.deepEqual(branchChecks(branch).map(c => c.status), ["PASS"]);
  }
  const hasWarning = pattern => checkReviewerPaths(root).some(result => pattern.test(result.note));
  assert.ok(hasWarning(/missing shared reviewer/));
  const roles = path.join(root, ".codex/agents");
  const sources = path.join(root, ".claude/agents");
  mkdirSync(sources, { recursive: true });
  assert.ok(hasWarning(/missing Codex reviewer/));
  mkdirSync(roles, { recursive: true });
  assert.ok(hasWarning(/missing Codex reviewer/));
  const roleText = (name, source = name) =>
    `name = "${name}"\ndescription = "Test"\nmodel_reasoning_effort = "high"\ndeveloper_instructions = """\nUse .claude/agents/${source}.md\n"""\n`;
  for (const name of REQUIRED_REVIEWERS) {
    writeFileSync(path.join(sources, `${name}.md`), "test");
    writeFileSync(path.join(roles, `${name}.toml`), roleText(name));
  }
  assert.deepEqual(checkReviewerPaths(root), []);
  const [name, other] = REQUIRED_REVIEWERS;
  const reviewer = path.join(roles, `${name}.toml`);
  const shared = path.join(sources, `${name}.md`);
  writeFileSync(reviewer, "  \n");
  assert.ok(hasWarning(/empty Codex reviewer/));
  writeFileSync(reviewer, 'description = "Read .Codex/schema-registry.json"');
  assert.ok(hasWarning(/missing .Codex\/schema-registry/));
  assert.ok(hasWarning(/expected instructions/));
  writeFileSync(reviewer, roleText(name, other));
  assert.ok(hasWarning(/expected instructions/));
  writeFileSync(reviewer, roleText(name, "missing-reviewer"));
  assert.ok(hasWarning(/missing .claude\/agents/));
  writeFileSync(reviewer, roleText(name));
  writeFileSync(shared, "---\r\nname: test\r\n---\r\n");
  assert.ok(hasWarning(/empty shared reviewer/));
  rmSync(reviewer);
  rmSync(shared);
  assert.ok(hasWarning(/missing shared reviewer/));
  assert.ok(hasWarning(/missing Codex reviewer/));
  const badRoot = path.join(root, "broken");
  for (const dir of [".codex", ".claude"]) {
    mkdirSync(path.join(badRoot, dir), { recursive: true });
    writeFileSync(path.join(badRoot, dir, "agents"), "not a directory");
  }
  assert.equal(checkReviewerPaths(badRoot).filter(c => c.note === "unreadable reviewer directory").length, 2);

  assert.equal(
    summarizeChecks([
      { name: "a", status: "PASS" },
      { name: "b", status: "WARN" },
    ]).exitCode,
    0,
  );
  assert.equal(
    summarizeChecks([
      { name: "a", status: "PASS" },
      { name: "b", status: "FAIL" },
    ]).exitCode,
    1,
  );

  // ── CLI auth smokes (delegate to the CLI's own authoritative status command) ──
  // The checks shell out to `codex login status` / `claude auth status`; tests inject a
  // fake runner so every outcome (logged in / out / malformed / CLI-missing) is deterministic.

  // Codex: PASS on exit 0 (codex prints "Logged in" to STDERR and signals success via the
  // exit code — so the check must not depend on stdout content); everything else FAILs.
  assert.equal(checkCodexAuth(() => ({ ok: true, stdout: "", stderr: "Logged in using ChatGPT" })).status, "PASS");
  assert.equal(checkCodexAuth(() => ({ ok: false, stdout: "Not logged in", stderr: "" })).status, "FAIL");
  // Malformed/expired tokens — codex exits non-zero with "missing field id_token" → FAIL (the
  // exact case a JSON-shape smoke would have falsely PASSed).
  assert.equal(checkCodexAuth(() => ({ ok: false, stdout: "", stderr: "Error checking login status: missing field `id_token`" })).status, "FAIL");
  // Binary not found → FAIL.
  assert.equal(checkCodexAuth(() => ({ ok: false, stdout: "", stderr: "trusted Codex CLI not found" })).status, "FAIL");

  // Claude: PASS only on loggedIn:true; logged-out/unparseable/CLI-missing → WARN (env or
  // apiKeyHelper auth may still work for non-interactive `claude -p`).
  assert.equal(checkClaudeAuth(() => ({ ok: true, stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }), stderr: "" })).status, "PASS");
  assert.equal(checkClaudeAuth(() => ({ ok: true, stdout: JSON.stringify({ loggedIn: false }), stderr: "" })).status, "WARN");
  // Empty/malformed claudeAiOauth would make a shape-check PASS, but `claude auth status` reports
  // loggedIn:false → WARN (the round-2 P3 case).
  assert.equal(checkClaudeAuth(() => ({ ok: true, stdout: JSON.stringify({ loggedIn: false, claudeAiOauth: {} }), stderr: "" })).status, "WARN");
  assert.equal(checkClaudeAuth(() => ({ ok: true, stdout: "not json", stderr: "" })).status, "WARN");
  assert.equal(checkClaudeAuth(() => ({ ok: false, stdout: "", stderr: "unknown command 'auth'" })).status, "WARN");

  // checkGitHooksInstalled — exercised against a real throwaway repo, because the
  // whole failure mode is that git silently runs nothing when core.hooksPath
  // resolves to a directory that is not there. Each FAIL branch is asserted, not
  // just the happy path: on 2026-08-31 fourteen live worktrees were in one of
  // these states, all reporting perfectly normal `git commit` output.
  const hooksRepo = tempDir("crx-hooks-");
  try {
    const git = (...args) =>
      execFileSync("git", ["-C", hooksRepo, ...args], {
        stdio: "ignore",
        env: scratchHookEnvironment(hooksRepo),
      });
    git("init");
    // Unset → git falls back to .git/hooks, where this repo installs nothing.
    assert.equal(checkGitHooksInstalled(hooksRepo).status, "FAIL");

    // The exact regression: husky's generated, gitignored .husky/_ is absent in
    // any worktree that never ran `npm install`.
    // writeFileSync creates 0644, which is itself a FAIL on POSIX — the hooks have
    // to be made executable or every assertion below would be measuring the wrong
    // branch on Linux CI while passing on Windows.
    const writeHook = (dir, name) => {
      const file = path.join(dir, name);
      writeFileSync(file, "#!/usr/bin/env sh\n");
      chmodSync(file, 0o755);
    };
    mkdirSync(path.join(hooksRepo, ".husky"), { recursive: true });
    writeHook(path.join(hooksRepo, ".husky"), "pre-commit");
    writeHook(path.join(hooksRepo, ".husky"), "pre-push");
    git("config", "core.hooksPath", ".husky/_");
    const missingUnderscore = checkGitHooksInstalled(hooksRepo);
    assert.equal(missingUnderscore.status, "FAIL");
    // Rejected as "not the tracked .husky" before the missing-hooks branch is even
    // reached — .husky/_ fails the allowlist on its own. The missing-hooks message is
    // covered by the partial-install case below, where the path IS .husky.
    assert.match(missingUnderscore.note, /tracked \.husky/);

    // The tracked directory is the correct target and needs no husky runtime.
    git("config", "core.hooksPath", ".husky");
    assert.equal(checkGitHooksInstalled(hooksRepo).status, "PASS");

    // Partial installs still FAIL — pre-push carries typecheck/build.
    rmSync(path.join(hooksRepo, ".husky/pre-push"));
    const partial = checkGitHooksInstalled(hooksRepo);
    assert.equal(partial.status, "FAIL");
    assert.match(partial.note, /pre-push/);
    writeHook(path.join(hooksRepo, ".husky"), "pre-push");

    // Present but not executable is skipped by git just as silently on POSIX.
    // Windows has no executable bit, so that platform must never report it.
    assert.equal(checkGitHooksInstalled(hooksRepo, "win32").status, "PASS", "win32 does not inspect the executable bit");
    if (process.platform !== "win32") {
      chmodSync(path.join(hooksRepo, ".husky/pre-commit"), 0o644);
      const notExecutable = checkGitHooksInstalled(hooksRepo, "linux");
      assert.equal(notExecutable.status, "FAIL");
      assert.match(notExecutable.note, /non-executable/);
      chmodSync(path.join(hooksRepo, ".husky/pre-commit"), 0o755);
    }

    // An absolute path into another checkout resolves to real hook files, so an
    // existence-only check would PASS it while the guards that ran belonged to a
    // different branch. Six live worktrees pointed at an abandoned Codex checkout.
    git("config", "core.hooksPath", path.join(hooksRepo, ".husky"));
    assert.equal(checkGitHooksInstalled(hooksRepo).status, "PASS", "own worktree by absolute path is still this worktree");
    const foreign = tempDir("crx-foreign-hooks-");
    try {
      mkdirSync(path.join(foreign, ".husky"), { recursive: true });
      writeHook(path.join(foreign, ".husky"), "pre-commit");
      writeHook(path.join(foreign, ".husky"), "pre-push");
      git("config", "core.hooksPath", path.join(foreign, ".husky"));
      const outside = checkGitHooksInstalled(hooksRepo);
      assert.equal(outside.status, "FAIL");
      assert.match(outside.note, /tracked \.husky/);

      // The desktop app writes the main checkout's .husky; hooks that START with the
      // exact hand-off to this worktree's own copy make that safe.
      writeHook(path.join(hooksRepo, ".husky"), "commit-msg");
      for (const name of HAND_OFF_HOOKS) {
        writeFileSync(path.join(foreign, ".husky", name), "#!/usr/bin/env sh\n# CRX_OWN_HOOK hand-off\n");
      }
      assert.equal(checkGitHooksInstalled(hooksRepo).status, "FAIL", "a marker without the hand-off code is not a hand-off");
      for (const name of HAND_OFF_HOOKS) {
        writeFileSync(path.join(foreign, ".husky", name), `${hookHandOff(name)}exit 1\n`);
        chmodSync(path.join(foreign, ".husky", name), 0o755);
      }
      const handsOff = checkGitHooksInstalled(hooksRepo);
      assert.equal(handsOff.status, "PASS", "hooks that hand off to this worktree's copy are safe");
      assert.match(handsOff.note, /hands off/);
      if (process.platform !== "win32") {
        // git runs the configured copy first; a 0644 one is skipped before it can hand off.
        chmodSync(path.join(foreign, ".husky/pre-push"), 0o644);
        assert.match(checkGitHooksInstalled(hooksRepo, "linux").note, /non-executable pre-push/);
      }
      for (const name of HAND_OFF_HOOKS) chmodSync(path.join(foreign, ".husky", name), 0o755);
      rmSync(path.join(foreign, ".husky/commit-msg"));
      assert.equal(checkGitHooksInstalled(hooksRepo).status, "FAIL", "every hook, commit-msg included, must hand off");
      writeFileSync(path.join(foreign, ".husky/commit-msg"), hookHandOff("commit-msg"));
      chmodSync(path.join(foreign, ".husky/commit-msg"), 0o755);
      rmSync(path.join(hooksRepo, ".husky/pre-push"));
      assert.equal(checkGitHooksInstalled(hooksRepo).status, "FAIL", "hand-off needs this worktree's own hooks");
      writeHook(path.join(hooksRepo, ".husky"), "pre-push");

      // Any other in-worktree directory holding two executable hooks would pass a
      // containment test while git bypassed the tracked .husky entirely.
      mkdirSync(path.join(hooksRepo, ".other-hooks"), { recursive: true });
      writeHook(path.join(hooksRepo, ".other-hooks"), "pre-commit");
      writeHook(path.join(hooksRepo, ".other-hooks"), "pre-push");
      git("config", "core.hooksPath", ".other-hooks");
      const otherDir = checkGitHooksInstalled(hooksRepo);
      assert.equal(otherDir.status, "FAIL", "only the tracked .husky is accepted");
      assert.match(otherDir.note, /tracked \.husky/);

      // `.husky` itself replaced by a link into another checkout. Canonicalizing BOTH
      // sides would make this compare equal, so it pins the asymmetry in the check:
      // the expected path keeps `.husky` literal, the configured one is resolved.
      // Junctions need no privilege on Windows; if the link cannot be made, skip
      // rather than assert a false pass.
      const linkedRepo = tempDir("crx-linked-husky-");
      try {
        const linkedEnv = scratchHookEnvironment(linkedRepo);
        execFileSync("git", ["-C", linkedRepo, "init"], { stdio: "ignore", env: linkedEnv });
        let linked = true;
        try {
          symlinkSync(path.join(foreign, ".husky"), path.join(linkedRepo, ".husky"), "junction");
        } catch {
          linked = false;
        }
        if (linked) {
          execFileSync("git", ["-C", linkedRepo, "config", "core.hooksPath", ".husky"], {
            stdio: "ignore",
            env: linkedEnv,
          });
          const viaLink = checkGitHooksInstalled(linkedRepo);
          assert.equal(viaLink.status, "FAIL", "a .husky linked into another checkout is not this worktree's .husky");
          assert.match(viaLink.note, /tracked \.husky/);
        }
      } finally {
        rmSync(linkedRepo, { recursive: true, force: true });
      }
    } finally {
      rmSync(foreign, { recursive: true, force: true });
    }
  } finally {
    rmSync(hooksRepo, { recursive: true, force: true });
  }

  // Regression check against THIS repository's own tracked hooks, not a fixture.
  // The fixtures above chmod their hooks to 0755, which is exactly what masked the
  // real condition: .husky/pre-commit and .husky/pre-push were committed 100644
  // while .husky/commit-msg was 100755, so pointing core.hooksPath at the tracked
  // directory would have made POSIX skip both silently — the bug this work exists
  // to remove, reintroduced. Windows cannot observe it; the index mode can, on any
  // platform, which is why this asserts the mode git records rather than the mode
  // the filesystem reports.
  const repoRoot = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
  const trackedHooks = execFileSync(
    "git",
    ["-C", repoRoot, "ls-files", "--stage", ".husky/pre-commit", ".husky/pre-push", ".husky/commit-msg"],
    // Read-only, and repoRoot IS the real repository — but scrub anyway so `-C repoRoot`
    // decides which index is read. Under a hook, an inherited GIT_DIR/GIT_INDEX_FILE
    // points at the *calling worktree*, so this would silently assert against that
    // worktree's index instead of the one it names.
    { encoding: "utf8", env: scratchHookEnvironment(repoRoot) },
  ).trim();
  const trackedLines = trackedHooks.split(/\r?\n/).filter(Boolean);
  assert.equal(trackedLines.length, 3, `expected three tracked hooks, got: ${trackedHooks}`);
  for (const line of trackedLines) {
    assert.match(line, /^100755 /, `tracked hook is not executable in the index — git skips it on POSIX: ${line}`);
  }
  // Pins the real hooks to the hand-off agent-health accepts (and keeps the three in step).
  for (const hook of HAND_OFF_HOOKS) {
    const text = normalizeEol(readFileSync(path.join(repoRoot, ".husky", hook), "utf8"));
    assert.ok(text.startsWith(hookHandOff(hook)), `.husky/${hook} must start with hookHandOff("${hook}")`);
  }

  // scripts/install-git-hooks.mjs — the `prepare` script. A per-worktree
  // core.hooksPath OUTRANKS the shared local value, so writing the shared value
  // alone leaves a stale foreign override effective and `npm install` reports
  // success while repairing nothing. Exercised against a real repository with a
  // real linked worktree, because that precedence is the whole point.
  const installRepo = tempDir("crx-install-hooks-");
  const installWorktree = tempDir("crx-install-wt-");
  try {
    // Scrubbed per-call, keyed to the directory being acted on: this block spans two
    // fixture repositories, and the `git config user.email/user.name` calls just below
    // are the ones that silently rewrote the real repository's commit identity on
    // 2026-08-26 when GIT_DIR leaked in.
    const g = (dir, ...args) =>
      execFileSync("git", ["-C", dir, ...args], { stdio: "ignore", env: scratchHookEnvironment(dir) });
    const effective = (dir) =>
      execFileSync("git", ["-C", dir, "config", "--get", "core.hooksPath"], {
        encoding: "utf8",
        env: scratchHookEnvironment(dir),
      }).trim();

    g(installRepo, "init");
    g(installRepo, "config", "user.email", "hooks-test@example.invalid");
    g(installRepo, "config", "user.name", "Hooks Test");
    mkdirSync(path.join(installRepo, ".husky"), { recursive: true });
    for (const hook of ["pre-commit", "pre-push"]) {
      const file = path.join(installRepo, ".husky", hook);
      writeFileSync(file, "#!/usr/bin/env sh\n");
      chmodSync(file, 0o755);
    }
    g(installRepo, "add", "-A");
    g(installRepo, "commit", "-m", "init");
    // rmdir first: git worktree add refuses an existing non-empty path, and mkdtemp
    // has already created it.
    rmSync(installWorktree, { recursive: true, force: true });
    g(installRepo, "worktree", "add", "--detach", installWorktree);

    // The exact state CodeRabbit reproduced: worktree-scoped override winning.
    g(installWorktree, "config", "extensions.worktreeConfig", "true");
    g(installWorktree, "config", "--worktree", "core.hooksPath", path.join(installRepo, "..", "elsewhere"));
    assert.notEqual(effective(installWorktree), ".husky", "precondition: the override is in effect");

    // The guard UNDER TEST, and the scrub that is easiest to omit. The git helpers
    // above fail loudly when GIT_DIR leaks; this one fails *silently* — the spawned
    // script would inspect and repair the real repository, and the assertion below
    // could then pass for entirely the wrong reason. scratchHookEnvironment also sets
    // CLAUDE_PROJECT_DIR, which is what points install-git-hooks.mjs at the fixture.
    execFileSync(process.execPath, [path.join(repoRoot, "scripts", "install-git-hooks.mjs")], {
      cwd: installWorktree,
      stdio: "ignore",
      env: scratchHookEnvironment(installWorktree),
    });
    assert.equal(effective(installWorktree), ".husky", "prepare must clear the worktree override, not just set the shared value");
    assert.equal(checkGitHooksInstalled(installWorktree).status, "PASS");

    // Linked worktrees live UNDER the main checkout in this repository
    // (.claude/worktrees/<name>), so an absolute path into one is CONTAINED by the
    // root. A containment test passes it while git runs that other branch's guards.
    const nested = path.join(installRepo, "nested-worktree");
    g(installRepo, "worktree", "add", "--detach", nested);
    try {
      g(installRepo, "config", "core.hooksPath", path.join(nested, ".husky"));
      const viaNested = checkGitHooksInstalled(installRepo);
      assert.equal(viaNested.status, "FAIL", "a nested worktree's .husky is another checkout's hooks");
      assert.match(viaNested.note, /tracked \.husky/);
    } finally {
      execFileSync("git", ["-C", installRepo, "worktree", "remove", "--force", nested], {
        stdio: "ignore",
        env: scratchHookEnvironment(installRepo),
      });
      g(installRepo, "config", "core.hooksPath", ".husky");
    }
  } finally {
    try {
      execFileSync("git", ["-C", installRepo, "worktree", "remove", "--force", installWorktree], {
        stdio: "ignore",
        env: scratchHookEnvironment(installRepo),
      });
    } catch {
      /* best effort — the directory removal below is what matters */
    }
    rmSync(installWorktree, { recursive: true, force: true });
    rmSync(installRepo, { recursive: true, force: true });
  }

  // clearWorktreeOverride must distinguish "there was nothing to clear" from a real
  // failure. Swallowing the second leaves a foreign override winning over the shared
  // value while the install reports success — the silent state this work removes.
  assert.equal(clearWorktreeOverride(() => ({ status: 0, stderr: "" })).cleared, true);
  // 5 = the key is not set in this scope. Normal.
  assert.equal(clearWorktreeOverride(() => ({ status: 5, stderr: "" })).cleared, true);
  // No per-worktree scope exists at all. Also normal.
  assert.equal(
    clearWorktreeOverride(() => ({ status: 128, stderr: "fatal: --worktree can only be used with extensions.worktreeConfig" })).cleared,
    true,
  );
  const lockFailure = clearWorktreeOverride(() => ({ status: 255, stderr: "error: could not lock config file" }));
  assert.equal(lockFailure.cleared, false, "a real git failure must not be swallowed");
  assert.match(lockFailure.reason, /could not lock config file/);
  const spawnFailure = clearWorktreeOverride(() => ({ error: new Error("spawn git ENOENT") }));
  assert.equal(spawnFailure.cleared, false);
  assert.match(spawnFailure.reason, /ENOENT/);

  // Live hook inventory: the manifest only says what is registered; these prove the
  // check reports what Codex would really run. Commands are built to match the real
  // manifest shape, and the Windows spelling is what Codex lists on Windows.
  {
    const hook = (script) => ({
      type: "command",
      command: `node "$(git rev-parse --show-toplevel)/.codex/hooks/codex-hook-adapter.mjs" ".claude/hooks/${script}"`,
      commandWindows: `powershell -Command "node (Join-Path (git rev-parse --show-toplevel) '.codex/hooks/codex-hook-adapter.mjs') '.claude/hooks/${script}'"`,
    });
    const manifest = {
      hooks: {
        PreToolUse: [{ matcher: "*", hooks: [hook("sql-safety.mjs")] }],
        SessionStart: [{ hooks: [hook("session-context-reminder.mjs")] }],
      },
    };
    const live = (eventName, script, overrides = {}) => ({
      eventName,
      command: hook(script).commandWindows,
      source: "project",
      enabled: true,
      trustStatus: "trusted",
      ...overrides,
    });
    const globalStop = (overrides = {}) => ({
      eventName: "stop",
      command: 'node "C:\\home\\.codex\\hooks\\global-verify-before-stop.mjs"',
      source: "user",
      enabled: true,
      trustStatus: "trusted",
      ...overrides,
    });
    const clean = [live("preToolUse", "sql-safety.mjs"), live("sessionStart", "session-context-reminder.mjs")];

    const pass = compareCodexHooks(manifest, { hooks: [...clean, globalStop()], warnings: [], errors: [] });
    assert.equal(pass.status, "PASS");
    assert.match(pass.note, /2\/2 required hooks enabled and trusted; global Stop verify hook active/);
    assert.match(compareCodexHooks(manifest, { hooks: clean }).note, /no global Stop verify hook/, "machines without the global hook still pass");
    assert.equal(compareCodexHooks(manifest, { hooks: clean }).status, "PASS");
    for (const command of [
      'echo "global-verify-before-stop"',
      'echo "node C:/home/.codex/hooks/global-verify-before-stop.mjs"',
      'node "C:/home/.codex/hooks/global-verify-before-stop.mjs.backup"',
      'node "C:/home/.codex/hooks/global-verify-before-stop.mjs"; echo done',
    ]) {
      assert.match(compareCodexHooks(manifest, { hooks: [...clean, globalStop({ command })] }).note,
        /no global Stop verify hook/, "a mention or compound command is not the registered global script");
    }
    assert.match(compareCodexHooks(manifest, { hooks: [...clean,
      globalStop({ command: 'node /home/mason/.codex/hooks/global-verify-before-stop.mjs' })] }).note,
    /global Stop verify hook active/);

    // POSIX spelling, for a machine where Codex lists `command`.
    const posix = clean.map((item, index) => ({ ...item, command: [hook("sql-safety.mjs"), hook("session-context-reminder.mjs")][index].command }));
    assert.equal(compareCodexHooks(manifest, { hooks: posix }).status, "PASS");

    const missing = compareCodexHooks(manifest, { hooks: clean.slice(0, 1) });
    assert.equal(missing.status, "FAIL");
    assert.match(missing.note, /1\/2 required hooks would run; missing: SessionStart session-context-reminder\.mjs/);

    const disabled = compareCodexHooks(manifest, { hooks: [clean[0], { ...clean[1], enabled: false }] });
    assert.equal(disabled.status, "FAIL");
    assert.match(disabled.note, /disabled: SessionStart session-context-reminder\.mjs/);

    const untrusted = compareCodexHooks(manifest, { hooks: [{ ...clean[0], trustStatus: "untrusted" }, clean[1]] });
    assert.equal(untrusted.status, "FAIL");
    assert.match(untrusted.note, /untrusted: PreToolUse sql-safety\.mjs/);

    // The same script somewhere else does not count: a different event, or a user
    // hook that happens to share the command, is not this project's registration.
    assert.equal(compareCodexHooks(manifest, { hooks: [clean[0], { ...clean[1], eventName: "stop" }] }).status, "FAIL");
    assert.equal(compareCodexHooks(manifest, { hooks: [clean[0], { ...clean[1], source: "user" }] }).status, "FAIL");
    assert.equal(compareCodexHooks(manifest, { hooks: [{ ...clean[0], matcher: "Read" }, clean[1]] }).status, "FAIL",
      "the same command with narrower tool coverage is not the configured hook");
    assert.equal(compareCodexHooks(manifest, { hooks: [{ ...clean[0], matcher: "*" }, clean[1]] }).status, "PASS");
    assert.equal(compareCodexHooks(manifest, null).status, "FAIL");

    const hookError = compareCodexHooks(manifest, { hooks: clean, errors: [{ path: "x" }] });
    assert.equal(hookError.status, "FAIL");
    assert.match(hookError.note, /1 hook load error/);
    assert.equal(compareCodexHooks(manifest, { hooks: clean, warnings: ["x"] }).status, "WARN");
    assert.equal(compareCodexHooks({ hooks: {} }, { hooks: clean }).status, "FAIL", "an empty manifest must not read as all present");

    // Installed but not running: report the lost global reminder explicitly.
    const inactive = compareCodexHooks(manifest, { hooks: [...clean, globalStop({ trustStatus: "untrusted" })] });
    assert.equal(inactive.status, "WARN");
    assert.match(inactive.note, /installed but will not run/);

    const failed = await checkCodexRuntimeHooks("C:/repo", manifest, async () => ({ error: "no answer from codex app-server within 15s" }));
    assert.equal(failed.status, "FAIL");
    assert.match(failed.note, /could not read the live hook list: no answer/);
    assert.equal((await checkCodexRuntimeHooks("C:/repo", manifest, async () => ({ entry: { hooks: clean } }))).status, "PASS");
    assert.equal((await checkCodexRuntimeHooks("C:/repo", manifest, async () => { throw new Error("private diagnostic"); })).status, "FAIL");

    // The protocol itself, against a scripted child. `script` answers each request
    // written to stdin; returning nothing leaves the request unanswered.
    const fakeServer = (script) => {
      const calls = { sent: [], ended: 0, killed: 0, spawnArgs: null };
      const spawnChild = (command, args, options) => {
        calls.spawnArgs = { command, args, options };
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stdin = new EventEmitter();
        child.stdin.write = (text) => {
          const message = JSON.parse(text);
          calls.sent.push(message);
          for (const line of script(message, calls) ?? []) setImmediate(() => child.stdout.emit("data", Buffer.from(line)));
        };
        child.stdin.end = () => { calls.ended += 1; };
        child.kill = () => { calls.killed += 1; };
        return child;
      };
      return { calls, spawnChild };
    };
    const server = (hooks = clean, id2 = null) => (message, calls) => {
      if (message.id === 1) return [`${JSON.stringify({ id: 1, result: { codexHome: "C:\\Users\\private", userAgent: "secret-agent" } })}\n`];
      if (message.id === 2) {
        assert.equal(calls.ended, 0, "stdin must stay open until hooks/list is answered");
        return [id2 ?? `${JSON.stringify({ id: 2, result: { data: [{ cwd: "C:/repo", hooks, warnings: [], errors: [] }] } })}\n`];
      }
      return [];
    };

    const cleanRun = fakeServer(server());
    const answered = await probeCodexHooks("C:/repo", { codex: "codex.exe", spawnChild: cleanRun.spawnChild, timeoutMs: 2000 });
    assert.equal(answered.entry.hooks.length, 2);
    assert.deepEqual(cleanRun.calls.spawnArgs.args, ["app-server"]);
    assert.equal(cleanRun.calls.spawnArgs.options.cwd, "C:/repo");
    assert.deepEqual(cleanRun.calls.sent.map((message) => message.method), ["initialize", "initialized", "hooks/list"]);
    assert.deepEqual(cleanRun.calls.sent[0].params.capabilities, { experimentalApi: true });
    assert.equal(cleanRun.calls.sent[0].params.clientInfo.name, "crx-agent-health");
    assert.deepEqual(cleanRun.calls.sent[2].params, { cwds: ["C:/repo"] });
    assert.equal(cleanRun.calls.killed, 1, "the child must be ended once");
    assert.equal(cleanRun.calls.ended, 1);
    assert.doesNotMatch(JSON.stringify(answered), /private|secret-agent/, "the initialize result must not be kept");

    // Noise and a split line: a log line between responses, and JSON cut mid-chunk.
    const split = JSON.stringify({ id: 2, result: { data: [{ cwd: "C:/repo", hooks: clean }] } });
    const noisy = fakeServer((message) => {
      if (message.id === 1) return ["starting up\n", `${JSON.stringify({ method: "notice" })}\n`, `${JSON.stringify({ id: 1, result: {} })}\n`];
      if (message.id === 2) return [split.slice(0, 20), `${split.slice(20)}\n`];
      return [];
    });
    assert.equal((await probeCodexHooks("C:/repo", { codex: "codex.exe", spawnChild: noisy.spawnChild, timeoutMs: 2000 })).entry.hooks.length, 2);

    const rejected = fakeServer(server(clean, `${JSON.stringify({ id: 2, error: { code: -32601, message: "token sk-private leaked" } })}\n`));
    const protocolError = await probeCodexHooks("C:/repo", { codex: "codex.exe", spawnChild: rejected.spawnChild, timeoutMs: 2000 });
    assert.equal(protocolError.error, "hooks/list returned error code -32601", "server error text must not be repeated");
    assert.equal(rejected.calls.killed, 1);
    const invalidCode = fakeServer(server(clean, `${JSON.stringify({ id: 2, error: { code: "sk-private", message: "private" } })}\n`));
    const sanitized = await probeCodexHooks("C:/repo", { codex: "codex.exe", spawnChild: invalidCode.spawnChild, timeoutMs: 2000 });
    assert.equal(sanitized.error, "hooks/list returned error code unknown");
    assert.doesNotMatch(JSON.stringify(sanitized), /private/);

    const shapeless = fakeServer(server(clean, `${JSON.stringify({ id: 2, result: { data: [] } })}\n`));
    assert.match((await probeCodexHooks("C:/repo", { codex: "codex.exe", spawnChild: shapeless.spawnChild, timeoutMs: 2000 })).error, /no hook list/);
    const wrongCwd = fakeServer(server(clean, `${JSON.stringify({ id: 2, result: { data: [{ cwd: "C:/other", hooks: clean }] } })}\n`));
    assert.match((await probeCodexHooks("C:/repo", { codex: "codex.exe", spawnChild: wrongCwd.spawnChild, timeoutMs: 2000 })).error, /no hook list/);

    const silent = fakeServer(() => []);
    const timedOut = await probeCodexHooks("C:/repo", { codex: "codex.exe", spawnChild: silent.spawnChild, timeoutMs: 20 });
    assert.match(timedOut.error, /no answer from codex app-server/);
    assert.equal(silent.calls.killed, 1, "a timeout must end the child");

    const exiting = fakeServer(() => []);
    const crashed = probeCodexHooks("C:/repo", {
      codex: "codex.exe",
      spawnChild: (...args) => {
        const child = exiting.spawnChild(...args);
        setImmediate(() => child.emit("exit", 1, null));
        return child;
      },
      timeoutMs: 2000,
    });
    assert.match((await crashed).error, /exited before answering/);

    const flood = fakeServer((message) => (message.id === 1 ? ["x".repeat(5 * 1024 * 1024)] : []));
    assert.match((await probeCodexHooks("C:/repo", { codex: "codex.exe", spawnChild: flood.spawnChild, timeoutMs: 2000 })).error, /more output/);

    const unspawnable = await probeCodexHooks("C:/repo", { codex: "codex.exe", spawnChild: () => { throw new Error("EACCES C:\\Users\\private"); }, timeoutMs: 2000 });
    assert.equal(unspawnable.error, "codex app-server could not start");
    assert.match((await probeCodexHooks("C:/repo", { codex: null })).error, /trusted Codex CLI not found/);
  }

  // The health check, codex-build, codex-hunt and the overnight gate all start the same local
  // Codex (lib/local-codex.mjs over the shared codexExecutable): the Store app copy, else the
  // newest real AppData version folder, and never a `codex` on PATH or a planted binary.
  {
    const STORE_DIR = "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1210.1.0_x64__2p2nqsd0c76g0";
    const STORE_EXE = `${STORE_DIR}\\app\\resources\\codex.exe`;
    const HOME = "C:\\Users\\someone";
    const APPDATA_EXE = `${HOME}\\AppData\\Local\\OpenAI\\Codex\\bin\\old\\codex.exe`;
    const windows = (overrides) => () => localCodexExecutable({
      platform: "win32",
      home: HOME,
      readDir: () => { throw new Error("ENOENT"); },
      storeInstallDirs: () => { throw new Error("Store lookup found no OpenAI.Codex package"); },
      pathExists: () => true,
      statFn: () => ({ mtimeMs: 1 }),
      realPath: (candidate) => candidate,
      ...overrides,
    });

    // Missing install: no binary, the finder's reason is kept, and nothing falls back to PATH.
    const missing = resolveTrustedCodexBinary(windows({}));
    assert.equal(missing.codex, null);
    assert.match(missing.problem, /Trusted Codex CLI not found/);
    assert.match(missing.problem, /PATH shims and env overrides are intentionally refused/);
    const missingCli = checkCodexCli({ resolved: missing, platform: "win32", version: () => assert.fail("must not run a missing binary") });
    assert.equal(missingCli.status, "FAIL");
    assert.match(missingCli.note, /Trusted Codex CLI not found/);

    // A repository copy or a user-writable alias is not trusted even when the Store lookup names it.
    const planted = path.join(root, "planted-binary");
    mkdirSync(planted);
    writeFileSync(path.join(planted, "codex.exe"), "");
    assert.equal(resolveTrustedCodexBinary(windows({ storeInstallDirs: () => [planted] })).codex, null);
    assert.equal(resolveTrustedCodexBinary(windows({
      storeInstallDirs: () => [`${HOME}\\AppData\\Local\\Microsoft\\WindowsApps\\OpenAI.Codex_26.1210.1.0_x64__2p2nqsd0c76g0`],
    })).codex, null);

    // Windows with the Store app: that copy wins over AppData, and the check passes as is.
    const store = resolveTrustedCodexBinary(windows({ storeInstallDirs: () => [STORE_DIR], readDir: () => ["old"] }));
    assert.equal(store.codex, STORE_EXE);
    const storeCli = checkCodexCli({ resolved: store, platform: "win32", version: (codex) => ({ status: "PASS", name: "Codex CLI", note: `codex-cli 0.177.4 (${codex === STORE_EXE})` }) });
    assert.deepEqual(storeCli, { status: "PASS", name: "Codex CLI", note: "codex-cli 0.177.4 (true)" });

    // Windows without the Store app: the AppData copy runs, but the check warns it can be stale.
    const appData = resolveTrustedCodexBinary(windows({ readDir: () => ["old"] }));
    assert.equal(appData.codex, APPDATA_EXE);
    const appDataCli = checkCodexCli({ resolved: appData, platform: "win32", version: () => ({ status: "PASS", name: "Codex CLI", note: "codex-cli 0.167.0-alpha" }) });
    assert.equal(appDataCli.status, "WARN");
    assert.match(appDataCli.note, /0\.167\.0-alpha; Codex Store copy unavailable, so this is the AppData copy, which can be an old build/);

    // The local finder skips linked AppData version folders: a junction to a newer codex.exe
    // elsewhere loses to the real (older) version folder, and links alone count as no install.
    {
      // Real folders on the host (Windows in dev, Ubuntu in CI), so the host's platform and
      // executable name; "junction" is a directory link on Windows and ignored elsewhere.
      const exe = process.platform === "win32" ? "codex.exe" : "codex";
      const binRoot = path.join(root, "appdata-bin");
      const elsewhere = path.join(root, "linked-target");
      mkdirSync(path.join(binRoot, "real"), { recursive: true });
      mkdirSync(elsewhere);
      writeFileSync(path.join(binRoot, "real", exe), "");
      writeFileSync(path.join(elsewhere, exe), "");
      utimesSync(path.join(binRoot, "real", exe), 1, 1);
      symlinkSync(elsewhere, path.join(binRoot, "zz-linked"), "junction");
      const noStore = { platform: process.platform, binRoot, storeInstallDirs: () => { throw new Error("Store lookup found no OpenAI.Codex package"); } };
      assert.equal(
        resolveTrustedCodexBinary(() => localCodexExecutable(noStore)).codex,
        path.join(binRoot, "real", exe),
        "a linked version folder must never be chosen",
      );
      // The newer linked copy is what an unfiltered listing would pick: the skip is what wins.
      assert.equal(
        resolveTrustedCodexBinary(() => localCodexExecutable({ ...noStore, readDir: readdirSync })).codex,
        path.join(binRoot, "zz-linked", exe),
      );
      rmSync(path.join(binRoot, "real"), { recursive: true });
      const onlyLinked = resolveTrustedCodexBinary(() => localCodexExecutable(noStore));
      assert.equal(onlyLinked.codex, null, "a linked version folder alone is no install");
      assert.match(onlyLinked.problem, /Trusted Codex CLI not found/);
    }
    // A version command that fails stays a FAIL, never softened to the stale-copy WARN.
    assert.equal(checkCodexCli({ resolved: appData, platform: "win32", version: () => ({ status: "FAIL", name: "Codex CLI", note: "boom" }) }).status, "FAIL");
    // Linux/macOS installs have no Store copy, so no stale-copy warning there.
    assert.equal(checkCodexCli({ resolved: { codex: "/home/x/.local/share/OpenAI/Codex/bin/a/codex", problem: "" }, platform: "linux", version: () => ({ status: "PASS", name: "Codex CLI", note: "ok" }) }).status, "PASS");

    // codex-build, codex-hunt and the overnight gate start the same local finder and stop when it
    // finds nothing; none calls the unfiltered finder directly or keeps a PATH `codex` or a
    // hard-coded install folder as a fallback. (Each is a CLI that acts on import, so its wiring is
    // pinned from source; the finder's behavior is exercised above and in write-codex-push-proof.test.mjs.)
    const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
    const noPathOrFixedFolder = (script, source) => {
      assert.doesNotMatch(source, /=\s*['"]codex['"]|return ['"]codex['"]/, `${script} must not fall back to a PATH codex`);
      assert.doesNotMatch(source, /AppData[\\/]+Local[\\/]+OpenAI|binRoot/i, `${script} must keep the finder's own per-user root`);
    };
    for (const script of ["codex-build.mjs", "codex-hunt.mjs"]) {
      const source = readFileSync(path.join(scriptsDir, script), "utf8");
      assert.match(source, /import \{ localCodexExecutable \} from '\.\/lib\/local-codex\.mjs'/, `${script} must import the local finder`);
      assert.match(source, /try \{\s*codex = localCodexExecutable\(\)\s*\} catch \(error\) \{[\s\S]{0,200}?\bfail\(error\.message\)/, `${script} must stop when no trusted Codex exists`);
      assert.doesNotMatch(source, /(?<!local)[Cc]odexExecutable\(/, `${script} must not call the unfiltered finder`);
      noPathOrFixedFolder(script, source);
    }
    // The overnight gate is a protected file, so it imports no unprotected helper it did not
    // already have: it calls the protected shared finder itself with the same real-folder filter.
    const gate = readFileSync(path.join(scriptsDir, "overnight-codex-gate.mjs"), "utf8");
    assert.deepEqual(
      [...gate.matchAll(/^import .* from '([^']+)'$/gm)].map((match) => match[1]),
      ["node:child_process", "node:fs", "./write-codex-push-proof.mjs", "./lib/codex-computer-use.mjs"],
      "overnight gate must not gain an import",
    );
    assert.match(gate, /try \{\s*codex = codexExecutable\(\{ readDir: realVersionDirs \}\)\s*\} catch \(error\) \{[\s\S]{0,200}?\bfail\(error\.message\)/);
    const linkFilter = ".filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())";
    assert.ok(gate.includes(linkFilter), "overnight gate must skip linked version folders");
    assert.ok(readFileSync(path.join(scriptsDir, "lib", "local-codex.mjs"), "utf8").includes(linkFilter), "the gate's filter must match the local finder's");
    noPathOrFixedFolder("overnight-codex-gate.mjs", gate);
    // Health uses the same local finder by default, and that finder depends only on the shared
    // resolver, never on health's other checks.
    const healthSource = readFileSync(path.join(scriptsDir, "agent-health-check.mjs"), "utf8");
    assert.match(healthSource, /resolveTrustedCodexBinary\(localCodexExecutable\)/);
    assert.doesNotMatch(healthSource, /(?<!local)[Cc]odexExecutable\(/, "health must not call the unfiltered finder");
    const localImports = [...readFileSync(path.join(scriptsDir, "lib", "local-codex.mjs"), "utf8").matchAll(/^import .* from "([^"]+)";$/gm)].map((match) => match[1]);
    assert.deepEqual(localImports, ["node:fs", "../write-codex-push-proof.mjs"]);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log("OK - agent-health-check helpers passed.");
