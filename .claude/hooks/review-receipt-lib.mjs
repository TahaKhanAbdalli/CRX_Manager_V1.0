// Head-bound receipts for the review the Codex delivery policy wants before every Codex push
// (ship.md, "Codex delivery policy"): a whole-branch Luna xhigh round, a model other than Codex's
// builder (Terra). A clean Sol proof on the same commit stands in for it (Sol-list changes stop
// Luna after two rounds). Codex's push guard REFUSES a push with neither (Mason, 2026-12-09:
// "Luna required, hard block"); before that it only warned (2026-12-03). The Opus 5.5 pre-push
// review was dropped the same day; run-claude-review.mjs still writes its receipt (a clean Opus 5.5 base-main or
// base-staging run on the commit, whatever its effort), which only pr-readiness's final Opus review line reads, as a hint
// (final-opus-review-lib.mjs, 2026-12-13).
// A receipt marks that a review ran on this computer. It is a guard against a forgotten review,
// not a proof: the Sol gate's own proof file is what the merge gates check.
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

export const RECEIPT_DIR = "crx-review-receipts";
export const PRE_PUSH_REVIEWS = Object.freeze({ luna: "Luna xhigh" });
const RECEIPT_KINDS = new Set(["luna", "sol", "opus"]);
const MAX_RECEIPTS = 400;
const SHA_RE = /^[0-9a-f]{40}$/i;

// Kept in the git common dir, so a review run in one worktree counts for a push of the same commit
// from another. One file per commit and review, so two reviews finishing together cannot overwrite each other.
export function receiptDirFor(gitCommonDir) {
  return path.join(gitCommonDir, RECEIPT_DIR);
}

function receiptPath(dir, head, kind, verdict) {
  return path.join(dir, `${String(head).toLowerCase()}-${kind}-${verdict === "clean" ? "clean" : "ran"}`);
}

export function recordReviewReceipt({ dir, kind, head, verdict }) {
  if (!RECEIPT_KINDS.has(kind)) throw new Error(`unknown review kind: ${kind}`);
  if (!SHA_RE.test(String(head))) throw new Error(`review receipt needs a 40-character head, got: ${head}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(receiptPath(dir, head, kind, verdict), new Date().toISOString());
  const files = readdirSync(dir);
  if (files.length <= MAX_RECEIPTS) return;
  // Drop the oldest past the cap; a file another writer already removed is fine.
  const aged = files.map((name) => {
    try { return { name, at: statSync(path.join(dir, name)).mtimeMs }; } catch { return null; }
  }).filter(Boolean).sort((a, b) => a.at - b.at);
  for (const { name } of aged.slice(0, aged.length - MAX_RECEIPTS)) rmSync(path.join(dir, name), { force: true });
}

// Whether this computer holds that receipt; the final Opus review warning reads it as a hint, never proof.
export function hasReviewReceipt({ dir, head, kind, verdict }) {
  return SHA_RE.test(String(head)) && existsSync(receiptPath(dir, head, kind, verdict));
}

// Names of the pre-push reviews with no receipt for this head: Luna with any verdict (its findings are
// settled under ship.md Step 6), or a clean Sol in its place.
export function missingPrePushReviews({ dir, head }) {
  const lunaRan = ["clean", "findings"].some((verdict) => existsSync(receiptPath(dir, head, "luna", verdict)));
  const solClean = existsSync(receiptPath(dir, head, "sol", "clean"));
  return lunaRan || solClean ? [] : [PRE_PUSH_REVIEWS.luna];
}

export function prePushReviewRefusal(head, missing) {
  if (!missing.length) return "";
  return `CODEX PUSH GATE: no record that ${missing.join(" or ")} reviewed ${String(head).slice(0, 12)} on this computer `
    + "(ship.md, Codex delivery policy; Mason, 2026-12-09). The push is refused. Commit, then run the whole-branch "
    + "review on this exact commit: node scripts/luna-review.mjs (a clean Sol proof on the commit also counts), and push again.\n";
}
