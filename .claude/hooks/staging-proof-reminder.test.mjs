import { test } from "node:test";
import assert from "node:assert/strict";
import { dueNote, isPrMerge, mergedPrNumber, stagingProofState } from "./staging-proof-reminder.mjs";

test("reads the PR number a merge names", () => {
  assert.equal(mergedPrNumber("gh pr merge 3370 --squash --delete-branch --match-head-commit abc"), 3370);
  assert.equal(mergedPrNumber("gh pr merge https://github.com/o/r/pull/42 --squash"), 42);
  assert.equal(mergedPrNumber("gh pr merge --squash"), null);
  assert.equal(isPrMerge("gh pr merge --squash"), true);
  assert.equal(isPrMerge("gh pr view 12"), false);
  assert.equal(mergedPrNumber("GH.exe pr merge 7 --squash"), 7);
});

const pr = (over) => ({ state: "MERGED", baseRefName: "staging", headRefName: "claude/x", body: "", comments: [], labels: [], ...over });

test("only a merged staging PR without proof is due", () => {
  assert.equal(stagingProofState(pr()), "unverified");
  assert.equal(stagingProofState(pr({ state: "OPEN" })), "not-staging");
  assert.equal(stagingProofState(pr({ baseRefName: "main" })), "not-staging");
  assert.equal(stagingProofState(null), "not-staging");
  assert.equal(stagingProofState(pr({ headRefName: "main" })), "not-staging");
  // A label without its proof line is still due, as the release gate reads it.
  assert.equal(stagingProofState(pr({ labels: [{ name: "verified-on-staging" }] })), "missing");
  const proof = { body: "Staging proof: https://example.com/shot", authorAssociation: "MEMBER", author: { login: "someone" } };
  assert.equal(stagingProofState(pr({ labels: [{ name: "verified-on-staging" }], comments: [proof] })), "verified");
  // A proof line from someone without repository access, or from a bot, does not count (the release gate's rule).
  assert.equal(stagingProofState(pr({ labels: [{ name: "verified-on-staging" }], comments: [{ ...proof, authorAssociation: "NONE" }] })), "missing");
  assert.equal(stagingProofState(pr({ labels: [{ name: "verified-on-staging" }], comments: [{ ...proof, author: { login: "app/crx-release-bot" } }] })), "missing");
  assert.equal(stagingProofState(pr({ labels: [{ name: "held-off" }], body: "Held off: #123" })), "held");
});

test("the note names every PR and both ways to finish", () => {
  const note = dueNote([1, 2]);
  assert.match(note, /#1, #2/);
  assert.match(note, /verified-on-staging/);
  assert.match(note, /held-off/);
});
